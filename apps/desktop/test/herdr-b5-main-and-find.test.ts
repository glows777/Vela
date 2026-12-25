import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLIPBOARD_URI_LIST,
  type ClipboardItemLike,
  type ClipboardReaderLike,
  hasClipboardFiles,
  OS_CLIPBOARD_FILE_NAME_W,
  OS_CLIPBOARD_NS_FILENAMES,
  OS_CLIPBOARD_PUBLIC_FILE_URL,
  parseFileUriList,
  parseMacFilenamesXmlPlist,
  readClipboardAttachments,
  readClipboardAttachmentsFromPaths,
  readClipboardFilePaths,
} from '../src/main/clipboard-files.ts'
import {
  type CloseableMainWindow,
  createCloseLayerCoordinator,
} from '../src/main/close-layer-coordinator.ts'
import { readStyledScreenSnapshot } from '../src/main/herdr/attach-snapshot.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  HerdrNotificationController,
  type HerdrNotificationPayload,
} from '../src/main/herdr/notifications.ts'
import { createHerdrLaunchWorktree } from '../src/main/herdr/worktree.ts'
import { createNotificationLifecycleController } from '../src/main/notifications-model.ts'
import {
  dismissTopCloseLayer,
  installCloseLayerSync,
} from '../src/renderer/frame/close-layer.ts'
import {
  isNearBottomForFind,
  resolveInitialFindIndex,
  resolvePreservedFindIndex,
} from '../src/renderer/session/session-find.tsx'
import {
  createOverlayStack,
  overlayStack,
} from '../src/renderer/ui/overlay-stack.ts'
import type { Event, Session } from '../src/shared/bridge.ts'
import { extractClaudeSuggestion } from '../src/shared/claude-suggestion.ts'
import type {
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeClipboard(
  entries: Record<string, string | Buffer>,
  onRead?: () => void,
): ClipboardReaderLike {
  const item: ClipboardItemLike = {
    types: Object.keys(entries),
    async getType(type: string) {
      const value = entries[type]
      if (value === undefined) throw new Error(`missing ${type}`)
      if (typeof value === 'string') return new Blob([value])
      return new Blob([new Uint8Array(value)])
    },
  }
  return {
    async has(mimetype: string) {
      return mimetype in entries
    },
    async read() {
      onRead?.()
      return Object.keys(entries).length > 0 ? [item] : []
    },
  }
}

describe('Finder clipboard non-image file paste (clipboard-files)', () => {
  test('parseMacFilenamesXmlPlist decodes XML entities and rejects relative or NUL paths', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><array>
  <string>/Users/liam/docs/report &amp; notes.pdf</string>
  <string>/tmp/don&#39;t&#x20;touch.ts</string>
  <string>relative/path.md</string>
  <string>/tmp/bad\0name.json</string>
</array></plist>`
    expect(parseMacFilenamesXmlPlist(xml)).toEqual([
      '/Users/liam/docs/report & notes.pdf',
      "/tmp/don't touch.ts",
    ])
  })

  test('parseFileUriList decodes file:// URIs, skips comments, https URLs, and macOS bookmark refs', () => {
    const raw = [
      '# comment line',
      'https://example.com/file.pdf',
      'file:///.file/id=6571367.12345',
      'file:///tmp/hello%20world.md',
      'file:///tmp/config.json\r',
    ].join('\n')
    expect(parseFileUriList(raw)).toEqual([
      '/tmp/hello world.md',
      '/tmp/config.json',
    ])
  })

  test('hasClipboardFiles avoids reading plain text and ignores https-only uri-list', async () => {
    let reads = 0
    const plain = makeClipboard({ 'text/plain': 'hello' }, () => {
      reads += 1
    })
    expect(await hasClipboardFiles(plain, { platform: 'darwin' })).toBe(false)
    expect(reads).toBe(0)

    const webUrl = makeClipboard({
      [CLIPBOARD_URI_LIST]: 'https://velab.si/docs\n',
    })
    expect(await hasClipboardFiles(webUrl, { platform: 'darwin' })).toBe(false)
    expect(await hasClipboardFiles(webUrl, { platform: 'linux' })).toBe(false)

    const bookmarkOnly = makeClipboard({
      [OS_CLIPBOARD_PUBLIC_FILE_URL]: 'file:///.file/id=6571367.99',
    })
    expect(await hasClipboardFiles(bookmarkOnly, { platform: 'darwin' })).toBe(
      false,
    )
  })

  test('readClipboardFilePaths handles XML plist, binary plist hook, public.file-url, FileNameW, and text/uri-list', async () => {
    const dir = makeTempDir('vela-b5-clip-')
    const xmlCb = makeClipboard({
      [OS_CLIPBOARD_NS_FILENAMES]: `<plist><array><string>${dir}/a.ts</string><string>${dir}/a.ts</string><string>${dir}/b.pdf</string></array></plist>`,
    })
    expect(await hasClipboardFiles(xmlCb, { platform: 'darwin' })).toBe(true)
    expect(await readClipboardFilePaths(xmlCb, { platform: 'darwin' })).toEqual(
      [`${dir}/a.ts`, `${dir}/b.pdf`],
    )

    const bplistCb = makeClipboard({
      [OS_CLIPBOARD_NS_FILENAMES]: Buffer.from('bplist00fake-binary'),
    })
    expect(
      await readClipboardFilePaths(bplistCb, {
        platform: 'darwin',
        convertBinaryPlist: async () =>
          `<plist><array><string>${dir}/from-bplist.json</string></array></plist>`,
      }),
    ).toEqual([`${dir}/from-bplist.json`])

    const urlCb = makeClipboard({
      [OS_CLIPBOARD_PUBLIC_FILE_URL]: `file://${dir}/notes.md`,
    })
    expect(await readClipboardFilePaths(urlCb, { platform: 'darwin' })).toEqual(
      [`${dir}/notes.md`],
    )

    const winCb = makeClipboard({
      [OS_CLIPBOARD_FILE_NAME_W]: Buffer.from('/tmp/report.zip\0', 'ucs2'),
    })
    expect(await readClipboardFilePaths(winCb, { platform: 'win32' })).toEqual([
      '/tmp/report.zip',
    ])

    const linuxCb = makeClipboard({
      [CLIPBOARD_URI_LIST]: `file://${dir}/data.json\n`,
    })
    expect(
      await readClipboardFilePaths(linuxCb, { platform: 'linux' }),
    ).toEqual([`${dir}/data.json`])
  })

  test('readClipboardAttachments attaches non-image (.ts, .md, .json, .pdf, .zip) and image (.png) files and rejects directories', async () => {
    const dir = makeTempDir('vela-b5-files-')
    const tsPath = join(dir, 'sample.ts')
    const jsonPath = join(dir, 'config.json')
    const pdfPath = join(dir, 'spec.pdf')
    const pngPath = join(dir, 'shot.png')
    const subDir = join(dir, 'folder')
    writeFileSync(tsPath, 'export const x = 42\n')
    writeFileSync(jsonPath, '{"ok":true}')
    writeFileSync(pdfPath, '%PDF-1.7\n')
    writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    mkdirSync(subDir)

    const cb = makeClipboard({
      [OS_CLIPBOARD_NS_FILENAMES]: `<plist><array>
        <string>${tsPath}</string>
        <string>${jsonPath}</string>
        <string>${pdfPath}</string>
        <string>${pngPath}</string>
      </array></plist>`,
    })
    const attachments = await readClipboardAttachments(cb, {
      platform: 'darwin',
    })
    expect(attachments.map((a) => [a.name, a.isImage])).toEqual([
      ['sample.ts', false],
      ['config.json', false],
      ['spec.pdf', false],
      ['shot.png', true],
    ])
    expect(
      Buffer.from(attachments[0]!.dataBase64, 'base64').toString('utf8'),
    ).toBe('export const x = 42\n')
    expect(attachments[2]!.mimeType).toBe('application/pdf')

    await expect(readClipboardAttachmentsFromPaths([subDir])).rejects.toThrow(
      'not a regular file',
    )
  })
})

describe('Layered Cmd+W coordinator and overlay priority', () => {
  test('overlayStack.dismissCloseLayer dismisses find -> modal -> drawer while Escape skips drawer', () => {
    const stack = createOverlayStack()
    const dismissed: string[] = []

    const unDrawer = stack.push({
      id: 'herdr-drawer',
      kind: 'drawer',
      blocksAppShortcuts: false,
      onDismiss: () => {
        dismissed.push('drawer')
        unDrawer()
      },
    })
    const unDialog = stack.push({
      id: 'command-palette',
      kind: 'dialog',
      blocksAppShortcuts: true,
      onDismiss: () => {
        dismissed.push('dialog')
        unDialog()
      },
    })
    const unFind = stack.push({
      id: 'session-find',
      kind: 'find',
      blocksAppShortcuts: false,
      onDismiss: () => {
        dismissed.push('find')
        unFind()
      },
    })

    // Layered Cmd+W order: find -> dialog -> drawer -> false
    expect(stack.dismissCloseLayer()).toBe(true)
    expect(dismissed).toEqual(['find'])
    expect(stack.dismissCloseLayer()).toBe(true)
    expect(dismissed).toEqual(['find', 'dialog'])

    // With only drawer left, Escape MUST NOT close the persistent right-hand drawer.
    let escPrevented = false
    const escHandled = stack.handleKeyDown({
      key: 'Escape',
      keyCode: 27,
      isComposing: false,
      defaultPrevented: false,
      preventDefault: () => {
        escPrevented = true
      },
      stopPropagation: () => {},
    } as unknown as KeyboardEvent)
    expect(escHandled).toBe(false)
    expect(escPrevented).toBe(false)

    // Layered Cmd+W closes the drawer, then returns false so window hide proceeds.
    expect(stack.dismissCloseLayer()).toBe(true)
    expect(dismissed).toEqual(['find', 'dialog', 'drawer'])
    expect(stack.dismissCloseLayer()).toBe(false)
  })

  test('overlayStack.dismissCloseLayer closes unmanaged open dialogs before background drawers without locale-specific button labels', () => {
    const origDoc = globalThis.document
    const origKeyEvent = globalThis.KeyboardEvent
    let escapeDispatched = 0
    let dialogOpen = true
    const fakeDialog = {
      querySelector: () => null,
      dispatchEvent: (ev: { type?: string; key?: string }) => {
        if (ev.key === 'Escape') {
          escapeDispatched += 1
          dialogOpen = false
        }
        return true
      },
    }
    globalThis.KeyboardEvent = class FakeKeyboardEvent {
      key: string
      code: string
      constructor(_type: string, init?: { key?: string; code?: string }) {
        this.key = init?.key ?? ''
        this.code = init?.code ?? ''
      }
    } as unknown as typeof KeyboardEvent
    globalThis.document = {
      querySelector: (selector: string) => {
        if (selector.includes('[role="dialog"]') && dialogOpen) {
          return fakeDialog
        }
        return null
      },
      querySelectorAll: (selector: string) =>
        selector.includes('[role="dialog"]') && dialogOpen ? [fakeDialog] : [],
    } as unknown as Document

    try {
      const stack = createOverlayStack()
      let drawerClosed = 0
      const unDrawer = stack.push({
        id: 'bg-drawer',
        kind: 'drawer',
        blocksAppShortcuts: false,
        onDismiss: () => {
          drawerClosed += 1
          unDrawer()
        },
      })

      // 1st Cmd+W MUST dismiss the unmanaged dialog via Escape WITHOUT closing the background drawer.
      expect(stack.dismissCloseLayer()).toBe(true)
      expect(escapeDispatched).toBe(1)
      expect(drawerClosed).toBe(0)

      // 2nd Cmd+W closes the background drawer now that the dialog is gone.
      expect(stack.dismissCloseLayer()).toBe(true)
      expect(drawerClosed).toBe(1)
      expect(stack.dismissCloseLayer()).toBe(false)
    } finally {
      globalThis.document = origDoc
      globalThis.KeyboardEvent = origKeyEvent
    }
  })

  test('createCloseLayerCoordinator respects renderer ack, rejects wrong sender, and falls back on timeout', async () => {
    let seq = 0
    const coordinator = createCloseLayerCoordinator({
      timeoutMs: 30,
      idGenerator: () => `req-${++seq}`,
    })
    let closes = 0
    const sent: unknown[] = []
    const win: CloseableMainWindow = {
      isDestroyed: () => false,
      close: () => {
        closes += 1
      },
      webContents: {
        id: 7,
        isLoading: () => false,
        send: (_channel, payload) => {
          sent.push(payload)
        },
      },
    }

    // 1. Renderer consumes layer -> window does NOT close.
    coordinator.requestClose(win)
    expect(sent[0]).toEqual({
      type: 'close_layer_request',
      requestId: 'req-1',
    })
    // Wrong sender ignored.
    expect(
      coordinator.handleResponse(999, { requestId: 'req-1', handled: true }),
    ).toBe(false)
    expect(
      coordinator.handleResponse(7, { requestId: 'req-1', handled: true }),
    ).toBe(true)
    await Bun.sleep(50)
    expect(closes).toBe(0)

    // 2. Renderer reports unhandled -> window closes immediately.
    coordinator.requestClose(win)
    expect(
      coordinator.handleResponse(7, { requestId: 'req-2', handled: false }),
    ).toBe(true)
    expect(closes).toBe(1)

    // 3. Renderer unresponsive -> timeout closes window safely.
    coordinator.requestClose(win)
    await Bun.sleep(60)
    expect(closes).toBe(2)

    coordinator.dispose()
  })

  test('installCloseLayerSync routes close_layer_request through dismissTopCloseLayer', () => {
    let listener: ((event: Event) => void) | undefined
    const responses: Array<[string, boolean]> = []
    let drawerClosed = false
    const unDrawer = overlayStack.push({
      id: 'b5-sync-drawer',
      kind: 'drawer',
      blocksAppShortcuts: false,
      onDismiss: () => {
        drawerClosed = true
        unDrawer()
      },
    })
    const unsubscribe = installCloseLayerSync(
      (fn) => {
        listener = fn
        return () => {
          listener = undefined
        }
      },
      (requestId, handled) => responses.push([requestId, handled]),
      dismissTopCloseLayer,
    )

    listener?.({ type: 'close_layer_request', requestId: 'r-1' })
    expect(drawerClosed).toBe(true)
    expect(responses).toEqual([['r-1', true]])

    listener?.({ type: 'close_layer_request', requestId: 'r-2' })
    expect(responses).toEqual([
      ['r-1', true],
      ['r-2', false],
    ])
    unsubscribe()
  })
})

describe('HUD route auto-dismiss (qwNtRouteSync)', () => {
  test('Vela notification controller auto-dismisses active session HUD on route navigation or window focus', () => {
    let focused = false
    const dismissed: string[] = []
    const controller = createNotificationLifecycleController({
      onNavigateSession: () => {},
      getStyle: () => 'hud',
      isWindowFocused: () => focused,
      present: (card) => {
        return () => dismissed.push(card.title)
      },
      env: {},
    })

    const sessionA: Session = {
      channel: 'local',
      sessionId: 'sess-a',
      chatId: 'proj-1',
      chatKind: 'direct',
      projectId: 'proj-1',
      task: 'Build release',
      state: 'waiting',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-25T10:00:00.000Z',
    }
    controller.notifyRuntimeEvent({
      event: {
        type: 'approval_requested',
        sessionId: 'sess-a',
        approval: {
          id: 'apr-1',
          sessionId: 'sess-a',
          runId: 'r1',
          toolName: 'wait_for_input',
          kind: 'question',
          summary: 'Confirm deploy?',
          question: 'Confirm deploy?',
          createdAt: '2026-12-25T10:00:00.000Z',
        },
      },
      session: sessionA,
      windowFocused: false,
    })
    expect(dismissed).toEqual([])

    // Setting active route while unfocused keeps notification alive until user focuses.
    controller.setActiveSessions(['sess-a'])
    expect(dismissed).toEqual([])

    // Focusing window immediately dismisses the stale HUD card for the visible chat.
    focused = true
    controller.notifyWindowFocused()
    expect(dismissed).toHaveLength(1)

    // Fire another notification for sess-b while focused on sess-a, then navigate to sess-b.
    const sessionB: Session = {
      ...sessionA,
      sessionId: 'sess-b',
      task: 'Review diff',
    }
    controller.notifyRuntimeEvent({
      event: {
        type: 'approval_requested',
        sessionId: 'sess-b',
        approval: {
          id: 'apr-2',
          sessionId: 'sess-b',
          runId: 'r2',
          toolName: 'wait_for_input',
          kind: 'question',
          summary: 'Ship it?',
          question: 'Ship it?',
          createdAt: '2026-12-25T10:01:00.000Z',
        },
      },
      session: sessionB,
      windowFocused: true,
    })
    expect(dismissed).toHaveLength(1)
    controller.setActiveSessions(['sess-b'])
    expect(dismissed).toHaveLength(2)
  })

  test('HerdrNotificationController auto-dismisses lingering HUD card on terminal focus or navigation', async () => {
    let focused = false
    const dismissed: string[] = []
    const shown: HerdrNotificationPayload[] = []
    const settings: HerdrSettings = {
      enabled: true,
      socketPath: null,
      machines: [],
      mutedTerminals: [],
      mutedSpaces: [],
      notifyOnTurnComplete: true,
      notifyDedupWithHerdrApp: false,
      bypassPermissionsByDefault: false,
      defaultAgent: null,
    }
    const baseTerminal = (
      address: string,
      status: HerdrTerminal['status'],
    ): HerdrTerminal => ({
      address,
      machine: null,
      engine: 'claude',
      name: null,
      title: `Agent ${address}`,
      labels: {},
      argv: ['claude'],
      cwd: '/repo/vela',
      state: 'live',
      created_ms: 1,
      finished_ms: null,
      pid: 100,
      parent: null,
      cols: 80,
      rows: 24,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status,
      status_ms: 100,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: '',
    })
    const makeSnap = (terminals: HerdrTerminal[]): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.24',
      coreName: 'local',
      features: [],
      terminals,
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    })

    const controller = new HerdrNotificationController({
      getSettings: () => settings,
      isWindowFocused: () => focused,
      isHerdrFrontmost: async () => false,
      onNavigateTerminal: () => {},
      env: {},
      present: (payload) => {
        shown.push(payload)
        return () => dismissed.push(payload.address)
      },
    })

    // Seed baseline working snapshot, then transition t1 -> blocked while unfocused.
    controller.observeSnapshot(
      makeSnap([baseTerminal('t1', { state: 'working' })]),
    )
    controller.observeSnapshot(
      makeSnap([
        baseTerminal('t1', { state: 'blocked', msg: 'Approve tool?' }),
      ]),
    )
    await Bun.sleep(20)
    expect(shown.map((s) => s.address)).toEqual(['t1'])
    expect(dismissed).toEqual([])

    // Route matches t1 while unfocused -> stays until focused.
    controller.setActiveTerminal('t1')
    expect(dismissed).toEqual([])

    // Focusing Vela window immediately dismisses the HUD card for t1.
    focused = true
    controller.notifyWindowFocused()
    expect(dismissed).toEqual(['t1'])
  })
})

describe('Bottom-up Cmd+F helpers and Git worktree launcher', () => {
  test('isNearBottomForFind, resolveInitialFindIndex, and resolvePreservedFindIndex', () => {
    expect(isNearBottomForFind(0, 600, 400)).toBe(true)
    expect(isNearBottomForFind(880, 600, 1600)).toBe(true)
    expect(isNearBottomForFind(200, 600, 1600)).toBe(false)

    expect(resolveInitialFindIndex(5, true)).toBe(4)
    expect(resolveInitialFindIndex(5, false)).toBe(0)
    expect(resolveInitialFindIndex(0, true)).toBe(0)

    const anchors = [
      { readingId: 'm1', occurrenceInReading: 0 },
      { readingId: 'm2', occurrenceInReading: 0 },
      { readingId: 'm2', occurrenceInReading: 1 },
      { readingId: 'm3', occurrenceInReading: 0 },
    ]
    // Preserves active match anchor even when earlier/later streaming messages shift indices.
    expect(
      resolvePreservedFindIndex(
        anchors,
        { readingId: 'm2', occurrenceInReading: 1 },
        0,
      ),
    ).toBe(2)
    expect(
      resolvePreservedFindIndex(
        anchors,
        { readingId: 'deleted', occurrenceInReading: 0 },
        10,
      ),
    ).toBe(3)
  })

  test('createHerdrLaunchWorktree creates isolated branch & worktree and rejects non-git folders', async () => {
    const root = makeTempDir('vela-b5-wt-')
    const repo = join(root, 'demo-repo')
    const nonGit = join(root, 'plain-dir')
    const homeDir = join(root, 'fake-home')
    mkdirSync(repo)
    mkdirSync(nonGit)
    mkdirSync(homeDir)

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Vela Test',
      GIT_AUTHOR_EMAIL: 'test@vela.local',
      GIT_COMMITTER_NAME: 'Vela Test',
      GIT_COMMITTER_EMAIL: 'test@vela.local',
    }
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, env: gitEnv })
    writeFileSync(join(repo, 'README.md'), '# Demo\n')
    execFileSync('git', ['add', 'README.md'], { cwd: repo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, env: gitEnv })

    const created = await createHerdrLaunchWorktree(repo, 'claude', {
      home: homeDir,
      idSuffix: 'ab12cd',
    })
    expect(created.branchName).toBe('herdr/claude-ab12cd')
    expect(created.worktreePath).toBe(
      join(homeDir, '.vela', 'herdr-worktrees', 'demo-repo-claude-ab12cd'),
    )
    expect(existsSync(join(created.worktreePath, 'README.md'))).toBe(true)

    await expect(
      createHerdrLaunchWorktree(nonGit, 'claude', { home: homeDir }),
    ).rejects.toThrow('not a Git repository')
  })

  test('real hc observe-only readStyledScreenSnapshot preserves ANSI dim suggestions and rejects user-typed SGR 39/37 text', async () => {
    const hcBin = Bun.which('hc')
    if (!hcBin) return
    const dir = makeTempDir('vela-b5-hc-')
    const sock = join(dir, 'hc.sock')
    const subDirs = ['home', 'cfg', 'state', 'data', 'run', 'cache']
    for (const sub of subDirs) mkdirSync(join(dir, sub), { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: join(dir, 'home'),
      XDG_CONFIG_HOME: join(dir, 'cfg'),
      XDG_STATE_HOME: join(dir, 'state'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_RUNTIME_DIR: join(dir, 'run'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      HC_SOCKET: sock,
    }
    const hc = (...args: string[]) =>
      execFileSync(hcBin, args, {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      })

    hc('server', 'start')
    let client: HerdrClient | undefined
    const spawned: string[] = []
    try {
      const runDim = JSON.parse(
        hc(
          'run',
          '--bg',
          '--no-parent',
          '--',
          '/bin/sh',
          '-c',
          "printf '\\033[0m❯ \\033[2mVerify the edge cases with unit tests\\033[0m\\r\\n'; exec sleep 30",
        ),
      ) as { address: string }
      spawned.push(runDim.address)

      const runTyped = JSON.parse(
        hc(
          'run',
          '--bg',
          '--no-parent',
          '--',
          '/bin/sh',
          '-c',
          "printf '\\033[0m❯ \\033[90m \\033[39mUser typed secret command\\033[0m\\r\\n'; exec sleep 30",
        ),
      ) as { address: string }
      spawned.push(runTyped.address)

      await Bun.sleep(250)
      client = new HerdrClient({ socketPath: sock })
      client.start()
      const deadline = Date.now() + 5_000
      while (
        client.getSnapshot().connection !== 'connected' &&
        Date.now() < deadline
      ) {
        await Bun.sleep(25)
      }
      expect(client.getSnapshot().connection).toBe('connected')

      // Plain readScreen strips ANSI on real hc, whereas styled attach preserves SGR dim.
      const plain = await client.readScreen(runDim.address)
      expect(plain.text.includes('\x1b')).toBe(false)
      expect(extractClaudeSuggestion(plain.text)).toBeNull()

      const styledDim = await readStyledScreenSnapshot(client, runDim.address)
      expect(styledDim.complete).toBe(true)
      expect(styledDim.text.includes('\x1b')).toBe(true)
      expect(extractClaudeSuggestion(styledDim.text)).toBe(
        'Verify the edge cases with unit tests',
      )

      const styledTyped = await readStyledScreenSnapshot(
        client,
        runTyped.address,
      )
      expect(styledTyped.complete).toBe(true)
      expect(extractClaudeSuggestion(styledTyped.text)).toBeNull()
    } finally {
      client?.stop()
      for (const addr of spawned) {
        try {
          hc('kill', addr)
        } catch {}
        try {
          hc('rm', addr)
        } catch {}
      }
      try {
        hc('server', 'stop')
      } catch {}
    }
  })
})
