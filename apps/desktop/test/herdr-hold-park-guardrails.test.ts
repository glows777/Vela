import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyDesktopPreferences,
  type ExternalAppRunner,
} from '../src/main/desktop-maintenance.ts'
import {
  attachFileDragIpcListener,
  FALLBACK_FILE_DRAG_ICON_DATA_URL,
  type FileDragIpcLike,
  type FileDragSenderLike,
  validateLocalDragFilePath,
} from '../src/main/file-drag.ts'
import {
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/attach-registry.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import type { HerdrAttachHandlers } from '../src/main/herdr/commands.ts'
import {
  type HerdrParkedHold,
  ParkedHolds,
  ViewHold,
} from '../src/main/herdr/hold-park.ts'
import {
  createPowerAwakeController,
  hasLocalWorkingHerdrAgent,
  type PowerSaveBlockerLike,
} from '../src/main/power-awake.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  collectUserTurnElements,
  computeTurnJumpTarget,
  findActiveConversationScrollElement,
} from '../src/renderer/components/conversation-turn-jump.ts'
import { localFileDragProps } from '../src/renderer/components/file-drag.ts'
import {
  isErroredOrInterruptedHerdrTurn,
  normalizeGhostSuggestion,
  reconcileHerdrInterruptedState,
  resolveHerdrComposerHints,
} from '../src/renderer/herdr/herdr-composer-hints.ts'
import {
  buildLinkedHostPathMap,
  resolveLibraryRevealPath,
} from '../src/renderer/projects/library-tree-view.tsx'
import { START_FILE_DRAG } from '../src/shared/bridge.ts'
import type {
  HerdrAttachEvent,
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

void (undefined as unknown as ExternalAppRunner)

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: address.includes('/') ? address.split('/')[0]! : null,
    title: address,
    argv: ['claude'],
    cwd: '/tmp/workspace',
    pid: 1234,
    cols: 100,
    rows: 30,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_000_000,
    identity: `id-${address}`,
    ...overrides,
  })
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  connection: HerdrSnapshot['connection'] = 'connected',
): Pick<HerdrSnapshot, 'connection' | 'terminals'> {
  return { connection, terminals }
}

describe('Item 1: PowerAwakeController & power preferences', () => {
  test('persists keepAwakeWhileAgentsWork (default true) and keepAwakeForMobile (default false)', () => {
    const userDataDir = makeTempDir('vela-a5b-prefs-')
    expect(
      loadPreferences(userDataDir).keepAwakeWhileAgentsWork,
    ).toBeUndefined()
    expect(loadPreferences(userDataDir).keepAwakeForMobile).toBeUndefined()

    const initial = applyDesktopPreferences(
      {
        folder: userDataDir,
        files: {
          config: join(userDataDir, 'config.json'),
          auth: join(userDataDir, 'auth.json'),
        },
        setup: { required: false },
        providers: [],
      },
      userDataDir,
      {
        name: 'Vela',
        version: '0.15.1',
        sdkVersion: '0.14.0',
        platform: 'darwin',
        arch: 'arm64',
        electron: '45.3.2',
        chromium: '134',
        node: '22',
      },
      ['en-US'],
    )
    expect(initial.keepAwakeWhileAgentsWork).toBe(true)
    expect(initial.keepAwakeForMobile).toBe(false)

    savePreferences(
      { keepAwakeWhileAgentsWork: false, keepAwakeForMobile: true },
      userDataDir,
    )
    const reloaded = loadPreferences(userDataDir)
    expect(reloaded.keepAwakeWhileAgentsWork).toBe(false)
    expect(reloaded.keepAwakeForMobile).toBe(true)

    // Restoring defaults omits redundant fields cleanly.
    savePreferences(
      { keepAwakeWhileAgentsWork: true, keepAwakeForMobile: false },
      userDataDir,
    )
    const reset = loadPreferences(userDataDir)
    expect(reset.keepAwakeWhileAgentsWork).toBeUndefined()
    expect(reset.keepAwakeForMobile).toBeUndefined()
  })

  test('holds prevent-app-suspension strictly for local working agents or active Mobile Bridge opt-in with zero leaks', () => {
    let nextId = 1
    const activeIds = new Set<number>()
    const startedTypes: string[] = []
    const stoppedIds: number[] = []

    const blocker: PowerSaveBlockerLike = {
      start(type) {
        startedTypes.push(type)
        const id = nextId++
        activeIds.add(id)
        return id
      },
      stop(id) {
        stoppedIds.push(id)
        activeIds.delete(id)
      },
      isStarted(id) {
        return activeIds.has(id)
      },
    }

    const ctrl = createPowerAwakeController(blocker)
    expect(ctrl.getState().active).toBe(false)
    expect(activeIds.size).toBe(0)

    // Remote SSH working agent must NOT hold local machine awake.
    const remoteWorking = makeTerminal('linux-box/t1', {
      machine: 'linux-box',
      status: { state: 'working', app: 'codex' },
    })
    expect(hasLocalWorkingHerdrAgent(makeSnapshot([remoteWorking]))).toBe(false)
    ctrl.observeSnapshot(makeSnapshot([remoteWorking]))
    expect(ctrl.getState().active).toBe(false)
    expect(startedTypes).toEqual([])

    // Local working agent starts prevent-app-suspension once.
    const localWorking = makeTerminal('t-local', {
      machine: null,
      status: { state: 'working', app: 'claude' },
    })
    expect(hasLocalWorkingHerdrAgent(makeSnapshot([localWorking]))).toBe(true)
    ctrl.observeSnapshot(makeSnapshot([localWorking]))
    ctrl.observeSnapshot(makeSnapshot([localWorking])) // idempotent
    expect(ctrl.getState().active).toBe(true)
    expect(startedTypes).toEqual(['prevent-app-suspension'])
    expect(activeIds.size).toBe(1)

    // Turning off keepAwakeWhileAgentsWork immediately releases blocker.
    ctrl.updatePreferences({
      keepAwakeWhileAgentsWork: false,
      keepAwakeForMobile: false,
    })
    expect(ctrl.getState().active).toBe(false)
    expect(activeIds.size).toBe(0)

    // Turning back on while local agent still works re-acquires.
    ctrl.updatePreferences({
      keepAwakeWhileAgentsWork: true,
      keepAwakeForMobile: false,
    })
    expect(ctrl.getState().active).toBe(true)
    expect(activeIds.size).toBe(1)

    // Finishing last local agent releases blocker.
    const localDone = makeTerminal('t-local', {
      machine: null,
      status: { state: 'done', app: 'claude' },
    })
    ctrl.observeSnapshot(makeSnapshot([localDone]))
    expect(ctrl.getState().active).toBe(false)
    expect(activeIds.size).toBe(0)

    // keepAwakeForMobile alone does NOT hold awake while Mobile Bridge is stopped.
    ctrl.updatePreferences({
      keepAwakeWhileAgentsWork: true,
      keepAwakeForMobile: true,
    })
    expect(ctrl.getState().active).toBe(false)

    // Enabling active Mobile Bridge acquires; stopping or dispose releases cleanly.
    ctrl.setMobileBridgeActive(true)
    expect(ctrl.getState().active).toBe(true)
    expect(activeIds.size).toBe(1)

    ctrl.dispose()
    ctrl.dispose() // idempotent
    expect(ctrl.getState().active).toBe(false)
    expect(activeIds.size).toBe(0)

    // Post-dispose updates never re-acquire.
    ctrl.observeSnapshot(makeSnapshot([localWorking]))
    ctrl.setMobileBridgeActive(true)
    expect(activeIds.size).toBe(0)
    expect(stoppedIds.length).toBe(startedTypes.length)
  })
})

type FakeHandleRecord = {
  id: number
  opts: HerdrAttachOptions
  handlers: HerdrAttachHandlers
  resizes: Array<{ cols: number; rows: number }>
  focuses: boolean[]
  acks: number[]
  closed: boolean
  triggerRemoteClose: (reason?: Record<string, unknown> | null) => void
  triggerData: (bytes: Uint8Array) => void
}

function createFakeAttachClient() {
  let seq = 0
  const handles: FakeHandleRecord[] = []
  const trace: string[] = []
  const client = {
    async attach(
      opts: HerdrAttachOptions,
      handlers: HerdrAttachHandlers,
    ): Promise<HerdrAttachHandle> {
      const id = ++seq
      const rec: FakeHandleRecord = {
        id,
        opts,
        handlers,
        resizes: [],
        focuses: [],
        acks: [],
        closed: false,
        triggerRemoteClose(reason = null) {
          rec.closed = true
          handlers.onClose?.(reason)
        },
        triggerData(bytes) {
          handlers.onData(bytes)
        },
      }
      handles.push(rec)
      return {
        terminal: makeTerminal(opts.terminal, {
          cols: opts.cols > 0 ? opts.cols : 100,
          rows: opts.rows > 0 ? opts.rows : 30,
        }),
        automaticInput: true,
        resizeNotifications: true,
        write() {},
        resize(cols, rows) {
          rec.resizes.push({ cols, rows })
          trace.push(`h${id}:resize:${cols}x${rows}`)
        },
        focus(focused) {
          rec.focuses.push(focused)
        },
        ack(bytes) {
          rec.acks.push(bytes)
        },
        async close() {
          rec.closed = true
          trace.push(`h${id}:close`)
        },
      }
    },
  } as unknown as HerdrClient
  return { client, handles, trace }
}

function createFakeSender(id: number) {
  const events: Array<{ streamId: string; event: HerdrAttachEvent }> = []
  let destroyed = false
  const sender: HerdrIpcSender = {
    id,
    isDestroyed: () => destroyed,
    sendEvent: (streamId, event) => {
      events.push({ streamId, event })
    },
  }
  return {
    sender,
    events,
    destroy: () => {
      destroyed = true
    },
  }
}

describe('Item 2: Parked PTY size holds (hold-park + HerdrAttachRegistry)', () => {
  test('ParkedHolds enforces bounded LRU eviction and ViewHold restores previous size on temporary release', () => {
    const closed: string[] = []
    const resizes: Array<{ name: string; cols: number; rows: number }> = []
    const makeHold = (
      name: string,
      cols: number,
      rows: number,
    ): HerdrParkedHold => {
      let ended = false
      let size = { cols, rows }
      return {
        get ended() {
          return ended
        },
        get size() {
          return size
        },
        resize(c, r) {
          size = { cols: c, rows: r }
          resizes.push({ name, cols: c, rows: r })
        },
        close() {
          if (ended) return
          ended = true
          closed.push(name)
        },
      }
    }

    const parked = new ParkedHolds(2)
    parked.park('t1', makeHold('h1', 100, 30))
    parked.park('t2', makeHold('h2', 110, 32))
    parked.park('t3', makeHold('h3', 120, 34))
    expect(closed).toEqual(['h1'])
    expect(parked.size).toBe(2)

    // Temporary mobile view takes h2, resizes for keyboard, then releases -> restores 110x32 and re-parks.
    const mobileView = new ViewHold(
      (cols, rows) => {
        const taken = parked.take('t2')
        if (!taken) return null
        const before = { ...taken.size }
        taken.resize(cols, rows)
        return { hold: taken, before }
      },
      (hold) => parked.park('t2', hold),
    )
    expect(mobileView.ask(44, 14, true)).toBe(true)
    mobileView.release(true)
    expect(resizes).toEqual([
      { name: 'h2', cols: 44, rows: 14 },
      { name: 'h2', cols: 110, rows: 32 },
    ])
    expect(parked.has('t2')).toBe(true)

    parked.clear()
    expect(parked.size).toBe(0)
    expect(closed).toEqual(['h1', 'h3', 'h2'])
  })

  test('parks closed Desktop holds, takes over on reopen, restores after mobile keyboard resize, and leaks 0 on exit/reset/dispose', async () => {
    const { client, handles } = createFakeAttachClient()
    const registry = new HerdrAttachRegistry(2)
    const desktop = createFakeSender(1)
    const mobile = createFakeSender(-1)

    // 1. Desktop attaches interactive, enters Wrap (96x28), then detaches -> parked (NOT closed).
    await registry.open(client, desktop.sender, 's1', {
      terminal: 'linux/t1',
      cols: 0,
      rows: 0,
      observe: false,
    })
    registry.control(1, { type: 'resize', streamId: 's1', cols: 96, rows: 28 })
    expect(registry.hasActiveAttach('linux/t1', true)).toBe(true)

    await registry.close(1, 's1')
    expect(handles[0]!.closed).toBe(false)
    expect(handles[0]!.focuses.at(-1)).toBe(false)
    expect(registry.hasActiveAttach('linux/t1')).toBe(false)
    expect(registry.hasParkedHold('linux/t1')).toBe(true)

    // Data arriving while parked replenishes CREDIT without reaching closed sender.
    const sentBefore = desktop.events.length
    handles[0]!.triggerData(new Uint8Array([65, 66, 67]))
    expect(desktop.events.length).toBe(sentBefore)
    expect(handles[0]!.acks).toEqual([3])

    // 2. Mobile opens with 0x0, resizes for keyboard (42x12), then releases (0x0) -> restores 96x28 & re-parks.
    await registry.open(client, mobile.sender, 'm1', {
      terminal: 'linux/t1',
      cols: 0,
      rows: 0,
      observe: false,
    })
    registry.control(-1, { type: 'resize', streamId: 'm1', cols: 42, rows: 12 })
    expect(registry.hasParkedHold('linux/t1')).toBe(false)
    expect(handles[0]!.resizes.at(-1)).toEqual({ cols: 42, rows: 12 })

    registry.control(-1, { type: 'resize', streamId: 'm1', cols: 0, rows: 0 })
    expect(handles[0]!.resizes.at(-1)).toEqual({ cols: 96, rows: 28 })
    expect(registry.hasParkedHold('linux/t1')).toBe(true)
    await registry.close(-1, 'm1')
    expect(handles[1]!.closed).toBe(true)

    // 3. New Desktop view opens at 0x0 (adopts parked hold), then closes -> re-parks hold and closes 0x0 stream.
    await registry.open(client, desktop.sender, 's2', {
      terminal: 'linux/t1',
      cols: 0,
      rows: 0,
      observe: false,
    })
    expect(registry.hasParkedHold('linux/t1')).toBe(false)
    await registry.close(1, 's2')
    expect(handles[2]!.closed).toBe(true)
    expect(handles[0]!.closed).toBe(false)
    expect(registry.hasParkedHold('linux/t1')).toBe(true)

    // 4. New Desktop view opens with explicit 120x40 -> replaces & closes old parked hold.
    await registry.open(client, desktop.sender, 's3', {
      terminal: 'linux/t1',
      cols: 120,
      rows: 40,
      observe: false,
    })
    expect(handles[0]!.closed).toBe(true)
    await registry.close(1, 's3')
    expect(handles[3]!.closed).toBe(false)
    expect(registry.hasParkedHold('linux/t1')).toBe(true)

    // 5. Observe view never touches parked holds.
    await registry.open(client, desktop.sender, 'obs1', {
      terminal: 'linux/t1',
      cols: 0,
      rows: 0,
      observe: true,
    })
    expect(registry.hasParkedHold('linux/t1')).toBe(true)
    await registry.close(1, 'obs1')
    expect(handles[4]!.closed).toBe(true)

    // 6. Terminal exit / evictParked closes parked hold cleanly.
    registry.evictParked('linux/t1')
    expect(handles[3]!.closed).toBe(true)
    expect(registry.parkedSize).toBe(0)

    // 7. Reconnect clearParked + closeAll leave zero open handles.
    await registry.open(client, desktop.sender, 's4', {
      terminal: 'linux/t2',
      cols: 90,
      rows: 24,
      observe: false,
    })
    await registry.close(1, 's4')
    expect(registry.parkedSize).toBe(1)
    registry.clearParked()
    expect(handles[5]!.closed).toBe(true)
    expect(registry.parkedSize).toBe(0)

    await registry.open(client, desktop.sender, 's5', {
      terminal: 'linux/t3',
      cols: 90,
      rows: 24,
      observe: false,
    })
    registry.closeAll()
    expect(handles.every((h) => h.closed)).toBe(true)
    expect(registry.parkedSize).toBe(0)
  })

  test('releases mobile 0x0 own-sized PTY holds across repeated cycles and resizes Desktop ownHold before abandoning adopted parked holds', async () => {
    const { client, handles, trace } = createFakeAttachClient()
    const registry = new HerdrAttachRegistry(4)
    const mobile = createFakeSender(-2)
    const desktop = createFakeSender(2)

    // 1. Mobile attaches at 0x0 with no parked hold, resizes 44x14 -> 0x0 -> 50x16 -> 0x0.
    await registry.open(client, mobile.sender, 'm-own', {
      terminal: 'linux/mob-only',
      cols: 0,
      rows: 0,
      observe: false,
    })
    registry.control(-2, {
      type: 'resize',
      streamId: 'm-own',
      cols: 44,
      rows: 14,
    })
    registry.control(-2, {
      type: 'resize',
      streamId: 'm-own',
      cols: 0,
      rows: 0,
    })
    registry.control(-2, {
      type: 'resize',
      streamId: 'm-own',
      cols: 50,
      rows: 16,
    })
    registry.control(-2, {
      type: 'resize',
      streamId: 'm-own',
      cols: 0,
      rows: 0,
    })
    expect(handles[0]!.resizes).toEqual([
      { cols: 44, rows: 14 },
      { cols: 0, rows: 0 },
      { cols: 50, rows: 16 },
      { cols: 0, rows: 0 },
    ])
    await registry.close(-2, 'm-own')
    expect(handles[0]!.closed).toBe(true)

    // 2. Desktop adopts parked hold (h2) via 0x0 attach (h3), then resizes -> h3 resizes BEFORE h2 closes.
    await registry.open(client, desktop.sender, 'd1', {
      terminal: 'linux/adopt',
      cols: 96,
      rows: 28,
      observe: false,
    })
    await registry.close(2, 'd1')
    await registry.open(client, desktop.sender, 'd2', {
      terminal: 'linux/adopt',
      cols: 0,
      rows: 0,
      observe: false,
    })
    trace.length = 0
    registry.control(2, {
      type: 'resize',
      streamId: 'd2',
      cols: 110,
      rows: 32,
    })
    expect(trace).toEqual(['h3:resize:110x32', 'h2:close'])
    registry.closeAll()
    expect(handles.every((h) => h.closed)).toBe(true)
    expect(registry.parkedSize).toBe(0)
  })
})

describe('Item 6: Local file drag-out validator & main-frame IPC guard', () => {
  test('validates local regular files inside allowed roots and rejects directories, remote paths, nonexistent paths, and escaping symlinks', () => {
    const root = makeTempDir('vela-a5b-drag-')
    const agentDir = join(root, 'vela-home')
    const workspaceDir = join(root, 'repo')
    const outsideDir = join(root, 'outside')
    mkdirSync(join(agentDir, 'projects/demo/library'), { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const libFile = join(agentDir, 'projects/demo/library/spec.md')
    const repoFile = join(workspaceDir, 'report.pdf')
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(libFile, '# Spec\n')
    writeFileSync(repoFile, '%PDF-1.7\n')
    writeFileSync(outsideFile, 'secret')

    const escapeLink = join(workspaceDir, 'escape.txt')
    const internalLink = join(workspaceDir, 'alias.pdf')
    const dirLink = join(workspaceDir, 'dir-link')
    const danglingLink = join(workspaceDir, 'dangling.txt')
    symlinkSync(outsideFile, escapeLink)
    symlinkSync(repoFile, internalLink)
    symlinkSync(workspaceDir, dirLink)
    symlinkSync(join(workspaceDir, 'missing.txt'), danglingLink)

    const opts = {
      agentDir,
      extraLocalRoots: [workspaceDir],
    }

    expect(validateLocalDragFilePath(libFile, opts).ok).toBe(true)
    expect(validateLocalDragFilePath(repoFile, opts).ok).toBe(true)
    expect(validateLocalDragFilePath(internalLink, opts).ok).toBe(true)

    // Security rejections:
    expect(validateLocalDragFilePath('', opts).ok).toBe(false)
    expect(validateLocalDragFilePath(null, opts).ok).toBe(false)
    expect(validateLocalDragFilePath('report.pdf', opts).ok).toBe(false)
    expect(validateLocalDragFilePath(`file://${repoFile}`, opts).ok).toBe(false)
    expect(validateLocalDragFilePath('ssh://host/tmp/a.pdf', opts).ok).toBe(
      false,
    )
    expect(validateLocalDragFilePath(`${repoFile}\0bad`, opts).ok).toBe(false)
    expect(validateLocalDragFilePath(workspaceDir, opts).ok).toBe(false)
    expect(
      validateLocalDragFilePath(join(workspaceDir, 'nope.pdf'), opts).ok,
    ).toBe(false)
    expect(validateLocalDragFilePath(outsideFile, opts).ok).toBe(false)
    expect(validateLocalDragFilePath(escapeLink, opts).ok).toBe(false)
    expect(validateLocalDragFilePath(dirLink, opts).ok).toBe(false)
    expect(validateLocalDragFilePath(danglingLink, opts).ok).toBe(false)

    // Fallback PNG icon data URL must be a valid PNG header.
    const pngBytes = Buffer.from(
      FALLBACK_FILE_DRAG_ICON_DATA_URL.replace('data:image/png;base64,', ''),
      'base64',
    )
    expect(pngBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  })

  test('main-frame IPC listener enforces authorization and calls startDrag only for valid local files', () => {
    const root = makeTempDir('vela-a5b-drag-ipc-')
    const agentDir = join(root, 'vela')
    mkdirSync(agentDir, { recursive: true })
    const validFile = join(agentDir, 'deliverable.pdf')
    writeFileSync(validFile, 'pdf')

    type Listener = (
      event: { sender: FileDragSenderLike; senderFrame: unknown },
      payload: unknown,
    ) => void
    const listeners = new Map<string, Set<Listener>>()
    const ipc: FileDragIpcLike<FileDragSenderLike> = {
      on(channel, fn) {
        let set = listeners.get(channel)
        if (!set) {
          set = new Set()
          listeners.set(channel, set)
        }
        set.add(fn)
      },
      removeListener(channel, fn) {
        listeners.get(channel)?.delete(fn)
      },
    }

    const dragged: Array<{ file: string; icon: unknown }> = []
    const sender: FileDragSenderLike = {
      isDestroyed: () => false,
      startDrag(item) {
        dragged.push(item)
      },
    }
    const fakeIcon = { id: 'native-icon' }

    const detach = attachFileDragIpcListener({
      channel: START_FILE_DRAG,
      ipc,
      isAuthorized: (_s, frame) => frame === 'main-frame',
      getValidationOptions: () => ({ agentDir }),
      getDragIcon: () => fakeIcon,
    })

    const emit = (frame: unknown, payload: unknown) => {
      for (const fn of listeners.get(START_FILE_DRAG) ?? []) {
        fn({ sender, senderFrame: frame }, payload)
      }
    }

    // Subframe rejected.
    emit('subframe', validFile)
    expect(dragged).toEqual([])

    // Invalid directory rejected.
    emit('main-frame', agentDir)
    expect(dragged).toEqual([])

    // Authorized main frame + valid regular file succeeds.
    emit('main-frame', validFile)
    expect(dragged.length).toBe(1)
    expect(dragged[0]!.icon).toBe(fakeIcon)
    expect(dragged[0]!.file.endsWith('deliverable.pdf')).toBe(true)

    detach()
    emit('main-frame', validFile)
    expect(dragged.length).toBe(1)
  })
})

describe('Pure renderer ergonomics helpers (Items 3, 4, 5, 6)', () => {
  test('Item 4: computeTurnJumpTarget navigates user turns cleanly and returns to bottom past last turn', () => {
    expect(computeTurnJumpTarget([100, 500, 900], 0, 16, 1)).toEqual({
      kind: 'target',
      top: 84,
      index: 0,
    })
    expect(computeTurnJumpTarget([16, 416, 816], 84, 16, 1)).toEqual({
      kind: 'target',
      top: 484,
      index: 1,
    })
    expect(computeTurnJumpTarget([-784, -384, 16], 884, 16, 1)).toEqual({
      kind: 'end',
    })
    expect(computeTurnJumpTarget([-784, -384, 16], 884, 16, -1)).toEqual({
      kind: 'target',
      top: 484,
      index: 1,
    })
    expect(computeTurnJumpTarget([60, 460], 40, 16, -1)).toEqual({
      kind: 'target',
      top: 0,
      index: -1,
    })
    expect(computeTurnJumpTarget([100, 500], 0, 16, -1)).toEqual({
      kind: 'none',
    })
  })

  test('Items 3 & 5: resolveHerdrComposerHints gates ghost suggestions and errored/interrupted Enter-to-continue strictly', () => {
    const baseTerminal = {
      state: 'live' as const,
      turn: 3,
      status: { state: 'idle', app: 'claude' },
    }
    const normalTranscript = {
      messages: [
        {
          id: 'm1',
          sessionId: 's1',
          role: 'assistant' as const,
          text: 'All checks passed.',
          createdAt: '2026-12-28T00:00:00Z',
        },
      ],
    }

    expect(normalizeGhostSuggestion('  Run\n  tests  ')).toBe('Run tests')
    expect(normalizeGhostSuggestion('   ')).toBeUndefined()

    const baseOpts = {
      terminal: baseTerminal,
      isLive: true,
      isGuiChat: true,
      isWorking: false,
      isBlocked: false,
      isSleeping: false,
      editingResend: false,
      composerEmpty: true,
      boundTranscript: normalTranscript,
      hasUsageLimit: false,
      interruptedLocally: false,
      replyChips: ['Run the full test suite', 'Summarize diff'],
    }
    expect(resolveHerdrComposerHints(baseOpts)).toEqual({
      canEnterContinue: false,
      ghostSuggestion: 'Run the full test suite',
    })
    expect(
      resolveHerdrComposerHints({
        ...baseOpts,
        composerEmpty: false,
        terminal: {
          ...baseTerminal,
          status: { state: 'error', app: 'claude', msg: 'Stream closed' },
        },
      }),
    ).toEqual({ canEnterContinue: false, ghostSuggestion: undefined })
    expect(
      resolveHerdrComposerHints({
        ...baseOpts,
        terminal: {
          ...baseTerminal,
          status: { state: 'error', app: 'claude', msg: 'Connection dropped' },
        },
      }),
    ).toEqual({ canEnterContinue: true, ghostSuggestion: undefined })
    expect(
      isErroredOrInterruptedHerdrTurn({
        ...baseOpts,
        interruptedLocally: true,
      }),
    ).toBe(true)
    expect(
      isErroredOrInterruptedHerdrTurn({
        ...baseOpts,
        boundTranscript: {
          messages: [
            {
              id: 'm-comp',
              sessionId: 's1',
              role: 'system',
              text: '[Compacted earlier context]\nSummary',
              createdAt: '2026-12-28T00:00:00Z',
            },
          ],
        },
      }),
    ).toBe(false)
    expect(
      isErroredOrInterruptedHerdrTurn({
        ...baseOpts,
        isWorking: true,
        interruptedLocally: true,
      }),
    ).toBe(false)

    // Real herdr-core increments terminal.turn on working -> idle/done: Stop must latch
    // the settled turn instead of wiping interrupted state when turn increments 1 -> 2.
    const started = { address: 't1', turn: 1, settled: false }
    expect(
      reconcileHerdrInterruptedState(started, { address: 't1', turn: 1 }, true),
    ).toBe(started)
    const latched = reconcileHerdrInterruptedState(
      started,
      { address: 't1', turn: 2 },
      false,
    )
    expect(latched).toEqual({ address: 't1', turn: 2, settled: true })
    expect(
      reconcileHerdrInterruptedState(
        latched,
        { address: 't1', turn: 2 },
        false,
      ),
    ).toBe(latched)
    expect(
      reconcileHerdrInterruptedState(latched, { address: 't1', turn: 2 }, true),
    ).toBeNull()
    expect(
      reconcileHerdrInterruptedState(
        latched,
        { address: 't1', turn: 3 },
        false,
      ),
    ).toBeNull()
    expect(
      reconcileHerdrInterruptedState(
        latched,
        { address: 't2', turn: 2 },
        false,
      ),
    ).toBeNull()
  })

  test('Item 6: Library host path resolution and drag-props helper guard non-local paths', () => {
    const linkedMap = buildLinkedHostPathMap([
      {
        path: '@linked/docs',
        name: 'docs',
        kind: 'linked_folder',
        sizeBytes: 0,
        updatedAt: 0,
        linkedFolderId: 'docs',
        linkedHostPath: '/Users/demo/docs',
        readOnly: true,
      },
    ])
    expect(
      resolveLibraryRevealPath(
        '/Users/demo/.vela/projects/p1/library',
        {
          path: '@linked/docs/sub/spec.pdf',
          name: 'spec.pdf',
          kind: 'file',
          sizeBytes: 120,
          updatedAt: 0,
          linkedFolderId: 'docs',
          readOnly: true,
        },
        linkedMap,
      ),
    ).toBe('/Users/demo/docs/sub/spec.pdf')
    expect(localFileDragProps('relative/report.pdf')).toBeUndefined()
    expect(localFileDragProps('/abs/report.pdf')).toBeUndefined()
    expect(typeof collectUserTurnElements).toBe('function')
    expect(typeof findActiveConversationScrollElement).toBe('function')
  })
})
