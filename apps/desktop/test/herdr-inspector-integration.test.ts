import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { composerDraft } from '../src/renderer/components/composer-drafts.ts'
import {
  appendHerdrFileMention,
  buildWorkspaceGitStatusMap,
  formatHerdrDrawerMeta,
} from '../src/renderer/herdr/herdr-inspector-state.ts'
import type { DesktopBridge, ProjectSummary } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  WorkspaceChangedFile,
  WorkspaceGitStatus,
} from '../src/shared/workspace-inspector.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __herdrInspectorTest?: {
      openInHerdrCalls: string[]
      copiedTexts: string[]
      gitStatusCalls: number
      gitLogCalls: number
      listDirCalls: number
    }
  }
}

describe('herdr-inspector-state helpers', () => {
  test('appendHerdrFileMention appends @path with clean spacing without clobbering draft', () => {
    const draft = composerDraft('herdr:t-mention-unit')
    draft.write('')
    appendHerdrFileMention('t-mention-unit', 'src/app.ts')
    expect(draft.text).toBe('@src/app.ts ')
    appendHerdrFileMention('t-mention-unit', 'src/utils.ts')
    expect(draft.text).toBe('@src/app.ts @src/utils.ts ')
    draft.write('Please check')
    appendHerdrFileMention('t-mention-unit', 'README.md')
    expect(draft.text).toBe('Please check @README.md ')
    appendHerdrFileMention('t-mention-unit', '   ')
    expect(draft.text).toBe('Please check @README.md ')
    draft.write('')
  })

  test('buildWorkspaceGitStatusMap deduplicates staged+unstaged entries and prefers working status', () => {
    const base = { additions: 2, deletions: 1, binary: false }
    const files: WorkspaceChangedFile[] = [
      {
        ...base,
        path: 'src/a.ts',
        status: 'A',
        staged: true,
        additions: 10,
        deletions: 0,
      },
      { ...base, path: 'src/a.ts', status: 'M', staged: false },
      {
        path: 'notes.md',
        status: '?',
        staged: false,
        additions: null,
        deletions: null,
        binary: false,
      },
    ]
    const status: WorkspaceGitStatus = {
      isRepo: true,
      branch: 'main',
      ahead: 2,
      behind: 0,
      files,
      totalAdditions: 12,
      totalDeletions: 1,
    }
    const map = buildWorkspaceGitStatusMap(status)
    expect(map.size).toBe(2)
    expect(map.get('src/a.ts')).toBe('M')
    expect(map.get('notes.md')).toBe('?')
    expect(buildWorkspaceGitStatusMap({ ...status, isRepo: false }).size).toBe(
      0,
    )
    expect(buildWorkspaceGitStatusMap(null).size).toBe(0)
  })

  test('formatHerdrDrawerMeta formats compact change, commit, and files summaries', () => {
    const status: WorkspaceGitStatus = {
      isRepo: true,
      branch: 'feat/inspector',
      ahead: 2,
      behind: 0,
      files: [],
      totalAdditions: 12,
      totalDeletions: 4,
    }
    expect(formatHerdrDrawerMeta('change', status, '/work/vela')).toBe(
      'feat/inspector · +12 −4',
    )
    expect(
      formatHerdrDrawerMeta(
        'change',
        { ...status, totalAdditions: 0, totalDeletions: 0 },
        '/work/vela',
      ),
    ).toBe('feat/inspector')
    expect(formatHerdrDrawerMeta('commit', status, '/work/vela')).toBe(
      'feat/inspector · ↑2 ahead',
    )
    expect(
      formatHerdrDrawerMeta('commit', { ...status, ahead: 0 }, '/work/vela'),
    ).toBe('feat/inspector')
    expect(formatHerdrDrawerMeta('files', status, '/work/vela')).toBe('vela')
  })
})

let page!: Page
const { openRenderer } = setupRendererHarness((readyPage) => {
  page = readyPage
})

async function settleFrames(p: Page) {
  await p.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

test('Herdr 1A + 2A + 4B inspector integration works end to end', async () => {
  const project: ProjectSummary = {
    channel: 'local',
    id: 'proj-vela',
    name: 'Vela',
    cwd: '/fixture/vela',
    hubSessionId: 'hub-1',
    defaultEngine: { driver: 'vela' },
  }

  const makeTerm = (
    address: string,
    overrides: Partial<HerdrTerminal> = {},
  ): HerdrTerminal => ({
    address,
    machine: null,
    id: address,
    name: null,
    title: address,
    state: 'live',
    cwd: '/fixture/vela',
    argv: ['claude'],
    pid: 1001,
    cols: 120,
    rows: 36,
    parent: null,
    created_ms: 1_700_000_000_000,
    exit_code: null,
    turn: 2,
    engine: 'claude',
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_010_000,
    foreground: { name: 'claude', argv: ['claude'], cwd: '/fixture/vela' },
    labels: { 'herdr.space': 'sp-vela', 'git.branch': 'main' },
    records: {},
    unread: false,
    ...overrides,
  })

  const liveAgent = makeTerm('t-agent', {
    title: 'Implement Inspector',
    labels: {
      'herdr.space': 'sp-vela',
      'git.branch': 'main',
      'vela.title': 'Implement Inspector',
    },
    records: {
      bg1: {
        app: 'build',
        state: 'working',
        title: 'Vite build',
        msg: 'bundling…',
      },
    },
  })
  const devProc = makeTerm('t-dev', {
    title: 'nr dev',
    argv: ['bun', 'run', 'dev'],
    engine: null,
    status: null,
    foreground: {
      name: 'bun',
      argv: ['bun', 'run', 'dev'],
      cwd: '/fixture/vela',
    },
    labels: { 'herdr.space': 'sp-vela' },
  })
  const pureShell = makeTerm('t-shell', {
    title: 'zsh',
    argv: ['zsh'],
    engine: null,
    status: null,
    foreground: { name: 'zsh', argv: ['zsh'], cwd: '/fixture/vela' },
    labels: { 'herdr.space': 'sp-vela' },
  })
  const finishedAgent = makeTerm('t-finished', {
    title: 'Done Agent',
    state: 'dead',
    exit_code: 0,
    labels: { 'herdr.space': 'sp-vela', 'vela.title': 'Done Agent' },
  })

  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['v1'],
    herdrAppAvailable: true,
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: '/fixture/vela',
            tabs: [
              { id: 'tab-1', name: '1', terminals: ['t-agent'] },
              { id: 'tab-2', name: '2', terminals: ['t-dev'] },
              { id: 'tab-3', name: '3', terminals: ['t-shell'] },
              { id: 'tab-4', name: '4', terminals: ['t-finished'] },
            ],
          },
        ],
      },
    },
    terminals: [liveAgent, devProc, pureShell, finishedAgent],
    sessionTitles: {},
  }

  const script = await page.addInitScript(
    ({ baseSettings, proj, seed }) => {
      const openInHerdrCalls: string[] = []
      const copiedTexts: string[] = []
      let gitStatusCalls = 0
      let gitLogCalls = 0
      let listDirCalls = 0

      let currentStatus: WorkspaceGitStatus = {
        isRepo: true,
        branch: 'main',
        ahead: 2,
        behind: 0,
        files: [
          {
            path: 'src/app.ts',
            status: 'M',
            staged: false,
            additions: 10,
            deletions: 3,
            binary: false,
          },
          {
            path: 'src/panel.ts',
            status: 'A',
            staged: true,
            additions: 2,
            deletions: 1,
            binary: false,
          },
        ],
        totalAdditions: 12,
        totalDeletions: 4,
      }

      let commits = [
        {
          sha: '1111111aaaaaaa',
          shortSha: '1111111',
          subject: 'Initial inspector foundation',
          author: 'Liam',
          relativeTime: '10m ago',
          unpushed: true,
        },
      ]

      window.__herdrInspectorTest = {
        get openInHerdrCalls() {
          return openInHerdrCalls
        },
        get copiedTexts() {
          return copiedTexts
        },
        get gitStatusCalls() {
          return gitStatusCalls
        },
        get gitLogCalls() {
          return gitLogCalls
        },
        get listDirCalls() {
          return listDirCalls
        },
      }

      const transcriptFor = (address: string): HerdrTranscriptState => {
        if (address === 't-agent' || address === 't-finished') {
          return {
            terminal: address,
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: `sess-${address}`,
              source: 'label',
            },
            messages: [
              {
                id: `${address}-u1`,
                sessionId: `sess-${address}`,
                role: 'user',
                text: 'Inspect repository changes',
                createdAt: '2026-12-19T03:00:00.000Z',
              },
              {
                id: `${address}-a1`,
                sessionId: `sess-${address}`,
                role: 'assistant',
                text: 'Ready to inspect.',
                createdAt: '2026-12-19T03:00:02.000Z',
              },
            ],
            hasEarlier: false,
            totalLines: 2,
          }
        }
        return {
          terminal: address,
          binding: { kind: 'unbound', engine: 'shell' },
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        }
      }

      const emptyStatus = (): WorkspaceGitStatus => ({
        isRepo: true,
        branch: 'main',
        ahead: 3,
        behind: 0,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      })

      const fail = async () => {
        throw new Error('unused')
      }
      const noopAsync = async () => {}
      const noopSub = () => () => {}
      const defaultHerdrSettings = {
        notificationsEnabled: true,
        suppressWhenHerdrFrontmost: true,
        defaultBypassPermissions: false,
        mutedTerminals: [] as string[],
      }

      const noopGet = async () => seed.terminals[0]!
      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...baseSettings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...baseSettings, ...patch }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        legacyProjects: async () => [proj],
        sessions: async () => [],
        messages: async () => ({ messages: [] }),
        searchMessages: async () => [],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        getProjectUsage: async () => ({
          runs: 0,
          records: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          knownCostUsd: 0,
          unknownCostRecords: 0,
        }),
        onEvent: noopSub,
        onNavigateSession: noopSub,
        onOpenSettings: noopSub,
        copyMessageCode: async (text: string) => {
          copiedTexts.push(text)
        },
        workspaceInspector: {
          gitStatus: async () => {
            gitStatusCalls += 1
            return { ...currentStatus, files: [...currentStatus.files] }
          },
          gitDiff: async (_target, options) => ({
            path: options.path,
            text: `--- a/${options.path}\n+++ b/${options.path}\n@@ -1,2 +1,3 @@\n export const ok = true\n+export const inspected = true\n`,
            binary: false,
            truncated: false,
          }),
          stage: async () => ({ ...currentStatus }),
          unstage: async () => ({ ...currentStatus }),
          discard: async () => ({ ...currentStatus }),
          commit: async (_target, message) => {
            const newSha = '2222222bbbbbbb'
            commits = [
              {
                sha: newSha,
                shortSha: '2222222',
                subject: message,
                author: 'Liam',
                relativeTime: 'just now',
                unpushed: true,
              },
              ...commits,
            ]
            currentStatus = emptyStatus()
            return { sha: newSha, status: currentStatus }
          },
          push: async () => ({ summary: 'Pushed to origin/main' }),
          gitLog: async () => {
            gitLogCalls += 1
            return {
              isRepo: true,
              branch: 'main',
              ahead: currentStatus.ahead,
              behind: 0,
              commits: [...commits],
            }
          },
          gitCommitDetail: async (_target, sha) => ({
            commit: commits.find((c) => c.sha === sha) ?? commits[0]!,
            files: [
              {
                path: 'src/app.ts',
                status: 'M' as const,
                additions: 10,
                deletions: 3,
                binary: false,
              },
            ],
          }),
          gitCommitDiff: async (_target, _sha, path) => ({
            path,
            text: `--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n export const ok = true\n+export const committed = true\n`,
            binary: false,
            truncated: false,
          }),
          listDir: async (_target, dir) => {
            listDirCalls += 1
            return {
              rootName: 'vela',
              dir: dir ?? '',
              entries:
                dir === 'src'
                  ? [
                      {
                        name: 'app.ts',
                        path: 'src/app.ts',
                        kind: 'file',
                        size: 120,
                      },
                      {
                        name: 'panel.ts',
                        path: 'src/panel.ts',
                        kind: 'file',
                        size: 90,
                      },
                    ]
                  : [
                      { name: 'src', path: 'src', kind: 'dir' },
                      {
                        name: 'README.md',
                        path: 'README.md',
                        kind: 'file',
                        size: 42,
                      },
                    ],
              truncated: false,
            }
          },
          searchFiles: async () => ({
            rootName: 'vela',
            entries: [
              { name: 'app.ts', path: 'src/app.ts', kind: 'file', size: 120 },
            ],
            truncated: false,
          }),
          readFile: async (_target, path) => ({
            path,
            content: `// ${path}\nexport const inspected = true\n`,
            size: 40,
            binary: false,
            truncated: false,
            lineCount: 2,
          }),
        },
        herdr: {
          getSnapshot: async () => seed,
          onSnapshot: noopSub,
          reconnect: noopAsync,
          run: noopGet,
          get: noopGet,
          kill: noopGet,
          rm: noopAsync,
          label: noopGet,
          rename: noopGet,
          markSeen: noopAsync,
          markUnread: noopAsync,
          setPinned: noopGet,
          send: async () => ({
            terminal: 't-agent',
            sent: true,
            bytes: 0,
            turn: 2,
          }),
          keys: async () => ({ terminal: 't-agent', sent: true }),
          interrupt: async () => ({ terminal: 't-agent', interrupted: true }),
          put: async () => ({ path: '/tmp/file', bytes: 0 }),
          readAttachmentImage: async () => undefined,
          readScreen: async () => ({
            terminal: 't-agent',
            lines: ['$ ready'],
            cols: 120,
            rows: 36,
          }),
          openInHerdr: async (address: string) => {
            openInHerdrCalls.push(address)
          },
          renameSpace: noopAsync,
          machineConnect: fail,
          machineAdd: fail,
          machineRename: fail,
          machineRm: noopAsync,
          attach: async (opts, onEvent) => {
            const matched =
              seed.terminals.find((t) => t.address === opts.terminal) ??
              seed.terminals[0]!
            queueMicrotask(() => {
              onEvent({
                type: 'data',
                data: new TextEncoder().encode('$ ready\r\n'),
              })
            })
            return {
              terminal: matched,
              automaticInput: false,
              resizeNotifications: Boolean(opts.resizeNotifications),
              write: () => {},
              resize: () => {},
              focus: () => {},
              ack: () => {},
              close: async () => {},
            }
          },
          getTranscript: async (address) => transcriptFor(address),
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async (address) => transcriptFor(address),
          listTranscriptCandidates: async () => [],
          bindTranscript: async (address) => transcriptFor(address),
          onTranscriptUpdate: () => () => {},
          onLivePreview: () => () => {},
          getApproval: async () => null,
          resolveApproval: async () => ({ ok: true }),
          setActiveTerminal: async () => {},
          onNavigateTerminal: () => () => {},
          getSettings: async () => defaultHerdrSettings,
          saveSettings: async () => defaultHerdrSettings,
          askSideChat: async (input) => ({
            ok: true,
            answer: `Answered: ${input.question}`,
            via: 'fork',
            thread: null,
          }),
          cancelSideChat: async () => {},
          closeSideChat: async () => {},
          getModelControl: async () => null,
          applyModelChange: async () => ({ ok: true, applied: false }),
          listCommands: async () => [],
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    { baseSettings: initialSettings, proj: project, seed: snapshot },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    if (pageErrors.length > 0)
      throw new Error(`Page errors: ${pageErrors.join('; ')}`)
    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: /Implement Inspector/ }).click()
    await page
      .getByRole('heading', { name: 'Implement Inspector', exact: true })
      .waitFor()

    // 1. Topbar: [ Chat | Terminal ] mode switch, direct [Files] [Change 2] [Commit] icons, and ⋯ overflow menu.
    const viewModeGroup = page.getByRole('radiogroup', { name: 'View mode' })
    await viewModeGroup.waitFor()
    const changeTrigger = page.locator('[data-inspector-trigger="change"]')
    await changeTrigger.locator('[data-changed-count="2"]').waitFor()

    // Overflow ⋯ menu: Open in Herdr, Switch Chat / Terminal, Copy terminal address, Escape dismiss.
    const moreBtn = page.getByRole('button', {
      name: 'More actions',
      exact: true,
    })
    await moreBtn.click()
    const menu = page.getByRole('menu', { name: 'More actions' })
    await menu.waitFor()
    await menu
      .getByRole('menuitem', { name: /Switch Chat \/ Terminal/ })
      .waitFor()
    await menu.getByRole('menuitem', { name: 'Open in Herdr' }).click()
    expect(
      await page.evaluate(() => window.__herdrInspectorTest?.openInHerdrCalls),
    ).toEqual(['t-agent'])

    await moreBtn.click()
    await menu.getByRole('menuitem', { name: 'Copy terminal address' }).click()
    expect(
      await page.evaluate(() => window.__herdrInspectorTest?.copiedTexts),
    ).toEqual(['t-agent'])

    const menuDom = page.locator('[role="menu"][aria-label="More actions"]')
    await moreBtn.click()
    await menu.waitFor()
    expect(await menu.getAttribute('data-state')).toBe('open')
    expect(
      await menu.evaluate((el) => el.classList.contains('vela-dropdown')),
    ).toBe(true)
    await page.keyboard.press('Escape')
    await menuDom.waitFor({ state: 'detached' })

    // Background tasks popover uses the same CSS dropdown presence and exits cleanly.
    const bgTasksBtn = page.getByRole('button', { name: '1 bg task' })
    await bgTasksBtn.click()
    const bgTasksDialog = page.getByRole('dialog', {
      name: 'Background tasks',
    })
    const bgTasksDom = page.locator(
      '[role="dialog"][aria-label="Background tasks"]',
    )
    await bgTasksDialog.waitFor()
    expect(await bgTasksDialog.getAttribute('data-state')).toBe('open')
    expect(
      await bgTasksDialog.evaluate((el) =>
        el.classList.contains('vela-dropdown'),
      ),
    ).toBe(true)
    await page.keyboard.press('Escape')
    await bgTasksDom.waitFor({ state: 'detached' })

    // /btw Side Chat card & folded pill transition cleanly and detach without exit stalls.
    const composerBox = page.getByRole('textbox', {
      name: 'Message Implement Inspector',
      exact: true,
    })
    await composerBox.fill('/btw check motion exit')
    await composerBox.press('Enter')
    const sideCard = page.locator('[data-side-chat-card]').first()
    await sideCard.waitFor()
    await sideCard.getByText('Answered: check motion exit').waitFor()
    await sideCard.getByRole('button', { name: 'Fold side question' }).click()
    const sidePill = page.locator('[data-side-chat-pill]').first()
    await sidePill.waitFor()
    await sideCard.waitFor({ state: 'detached' })
    await sidePill.click()
    await sideCard.waitFor()
    await sideCard.getByRole('button', { name: 'Close side question' }).click()
    await sideCard.waitFor({ state: 'detached' })
    await page
      .locator('[data-herdr-side-chat-stack="t-agent"]')
      .waitFor({ state: 'hidden' })

    // 2. Direct icon triggers open/switch right sidebar and clicking active icon closes it; NO duplicate internal tabs.
    await changeTrigger.click()
    const changesDrawer = page.getByRole('complementary', {
      name: 'Changes drawer',
    })
    await changesDrawer.waitFor()
    await changesDrawer.getByText('main · +12 −4', { exact: true }).waitFor()
    expect(await changesDrawer.getByRole('tablist').count()).toBe(0)
    expect(await changesDrawer.getAttribute('data-drawer-wide')).toBe('false')

    // Click Refresh in drawer header bumps revision and refetches gitStatus.
    const statusCallsBeforeRefresh = await page.evaluate(
      () => window.__herdrInspectorTest?.gitStatusCalls ?? 0,
    )
    await changesDrawer
      .getByRole('button', { name: 'Refresh', exact: true })
      .click()
    await page.waitForFunction(
      (prev) => (window.__herdrInspectorTest?.gitStatusCalls ?? 0) > prev,
      statusCallsBeforeRefresh,
    )

    // Toggle active icon off closes drawer.
    await changeTrigger.click()
    await changesDrawer.waitFor({ state: 'detached' })

    // 3. Re-open Changes, switch to Terminal mode via [ Chat | Terminal ] -> right sidebar stays open side-by-side!
    await changeTrigger.click()
    await changesDrawer.waitFor()
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    const termStage = page.locator('[data-herdr-terminal-stage="true"]')
    await termStage.waitFor()
    expect(await changesDrawer.isVisible()).toBe(true)
    expect(await page.locator('form.vela-composer-anchor').count()).toBe(0)
    await termStage
      .getByRole('tablist', { name: 'Workspace terminals' })
      .waitFor()

    // 4. Cross-panel navigation: ChangePanel Open file -> FilesPanel at src/app.ts (same outer drawer element, no remount/re-enter!) -> @ Mention switches back to Chat & focuses Composer!
    await changesDrawer.evaluate((el) => {
      el.setAttribute('data-test-same-drawer', 'kept')
    })
    await changesDrawer.getByRole('button', { name: 'Open file' }).click()
    const filesDrawer = page.getByRole('complementary', {
      name: 'Files drawer',
    })
    await filesDrawer.waitFor()
    expect(await filesDrawer.getAttribute('data-test-same-drawer')).toBe('kept')
    await filesDrawer.getByText('vela', { exact: true }).first().waitFor()
    // Adaptive 4B split check on Files drawer when dragging wide >= 580px!
    // Wait for the motion.aside slide-in (x: 20 -> 0) to settle before grabbing the 5px resizer.
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>(
        'aside[aria-label="Files drawer"]',
      )
      if (!el) return false
      const tx = new DOMMatrixReadOnly(getComputedStyle(el).transform).m41
      return Math.abs(tx) < 0.5
    })
    const filesResizer = filesDrawer.getByRole('separator', {
      name: 'Resize drawer',
    })
    const frBox = (await filesResizer.boundingBox())!
    await page.mouse.move(frBox.x + frBox.width / 2, frBox.y + 120)
    await page.mouse.down()
    await page.mouse.move(frBox.x + frBox.width / 2 - 180, frBox.y + 120)
    await page.mouse.up()
    await settleFrames(page)
    expect(await filesDrawer.getAttribute('data-drawer-wide')).toBe('true')
    expect(await filesDrawer.locator('[data-layout="wide"]').count()).toBe(1)

    // Clicking @ Mention while in Terminal mode appends @src/panel.ts (first selected staged file), switches to Chat, and focuses Composer!
    await filesDrawer.getByRole('button', { name: '@ Mention' }).click()
    await termStage.waitFor({ state: 'hidden' })
    const composer = page.getByRole('textbox', {
      name: 'Message Implement Inspector',
      exact: true,
    })
    await composer.waitFor()
    expect(await composer.inputValue()).toBe('@src/panel.ts ')
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-label') ===
        'Message Implement Inspector',
    )

    // FilesPanel View diff -> switches right sidebar back to Changes!
    await filesDrawer.getByRole('button', { name: 'View diff' }).click()
    await changesDrawer.waitFor()
    expect(await changesDrawer.getAttribute('data-drawer-wide')).toBe('true')

    // 5. Commit in ChangePanel -> switches right sidebar to Commits at new SHA AND clears topbar Change N badge!
    await changesDrawer
      .getByRole('textbox', { name: 'Commit message' })
      .fill('Ship inspector integration')
    await changesDrawer
      .getByRole('button', { name: 'Commit', exact: true })
      .click()
    const commitsDrawer = page.getByRole('complementary', {
      name: 'Commits drawer',
    })
    await commitsDrawer.waitFor()
    await commitsDrawer.getByText('main · ↑3 ahead', { exact: true }).waitFor()
    await commitsDrawer
      .getByText('Ship inspector integration')
      .first()
      .waitFor()
    expect(await commitsDrawer.getAttribute('data-drawer-wide')).toBe('true')
    expect(await changeTrigger.locator('[data-changed-count]').count()).toBe(0)

    // 6. ⌘J toggles Terminal mode cleanly while Commits drawer stays open side-by-side!
    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const mod = isMac ? 'Meta' : 'Control'
    await page.keyboard.press(`${mod}+j`)
    await termStage.waitFor()
    expect(await commitsDrawer.isVisible()).toBe(true)
    if (!isMac) {
      // On Linux/Windows, Ctrl+J inside [data-terminal-pane] is intentionally forwarded to the shell.
      await commitsDrawer.getByRole('heading', { name: 'Commits' }).click()
    }
    await page.keyboard.press(`${mod}+j`)
    await termStage.waitFor({ state: 'hidden' })

    // Reduced-motion exit cleanup check for topbar dropdowns, HerdrChatDrawer, and /btw side chat.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    try {
      await moreBtn.click()
      await menu.waitFor()
      await page.keyboard.press('Escape')
      await menuDom.waitFor({ state: 'detached' })

      await bgTasksBtn.click()
      await bgTasksDialog.waitFor()
      await page.keyboard.press('Escape')
      await bgTasksDom.waitFor({ state: 'detached' })

      await composerBox.fill('/btw reduced motion check')
      await composerBox.press('Enter')
      await sideCard.waitFor()
      await sideCard.getByText('Answered: reduced motion check').waitFor()
      await sideCard
        .getByRole('button', { name: 'Close side question' })
        .click()
      await sideCard.waitFor({ state: 'detached' })

      await page.locator('[data-inspector-trigger="commit"]').click()
      await commitsDrawer.waitFor({ state: 'detached' })
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }

    // Maximized HerdrChatDrawer overlays with position:absolute so closing directly from maximized never splits <main> 50/50.
    await page.locator('[data-inspector-trigger="commit"]').click()
    await commitsDrawer.waitFor()
    await commitsDrawer.getByRole('button', { name: 'Expand drawer' }).click()
    expect(
      await commitsDrawer.evaluate((el) => getComputedStyle(el).position),
    ).toBe('absolute')
    const shellWidth = await page
      .locator('[data-herdr-terminal="t-agent"]')
      .evaluate((el) => Math.round(el.getBoundingClientRect().width))
    await commitsDrawer.getByRole('button', { name: 'Close drawer' }).click()
    const mainWidthRightAfterClose = await page
      .locator('[data-herdr-terminal="t-agent"] > main')
      .evaluate((el) => Math.round(el.getBoundingClientRect().width))
    expect(mainWidthRightAfterClose).toBe(shellWidth)
    await commitsDrawer.waitFor({ state: 'detached' })

    // Switching agents while a drawer is open unmounts the prior drawer immediately (0ms, no ghost drawer on target).
    await page.locator('[data-inspector-trigger="commit"]').click()
    await commitsDrawer.waitFor()

    // 7. Pure shell and finished terminal hide [ Chat | Terminal ] while keeping inspector icons!
    await sidebar.getByRole('button', { name: /Terminals/ }).click()
    await page.getByRole('button', { name: /zsh/ }).click()
    await page.getByRole('heading', { name: 'zsh', exact: true }).waitFor()
    expect(await page.locator('aside[data-drawer-tab]').count()).toBe(0)
    expect(
      await page
        .locator('main header [role="radiogroup"][aria-label="View mode"]')
        .count(),
    ).toBe(0)
    expect(await page.locator('[data-inspector-trigger="files"]').count()).toBe(
      1,
    )

    // Finished terminal via ⌘K also hides [ Chat | Terminal ].
    await page.keyboard.press(`${mod}+k`)
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.waitFor()
    await palette.getByRole('combobox').fill('Done Agent')
    await palette.getByRole('option', { name: /Done Agent/ }).click()
    await page.locator('[data-herdr-finished-bar="t-finished"]').waitFor()
    expect(
      await page
        .locator('main header [role="radiogroup"][aria-label="View mode"]')
        .count(),
    ).toBe(0)
    expect(
      await page.locator('[data-inspector-trigger="commit"]').count(),
    ).toBe(1)
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    if (pageErrors.length > 0)
      console.error('[herdr-inspector-test pageErrors]', pageErrors)
    await script.dispose()
    await page.evaluate(() => {
      localStorage.removeItem('vela.herdr.drawerWidth')
    })
  }
}, 60_000)
