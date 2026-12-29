import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type HerdrArchiveClient,
  HerdrArchiveService,
} from '../src/main/herdr/archive-service.ts'
import {
  type HerdrScheduledSendClient,
  HerdrScheduledSendService,
} from '../src/main/herdr/scheduled-send.ts'
import {
  discardComposerDraft,
  getComposerDraftPresenceRevision,
  hasComposerDraft,
  seedComposerDraft,
  subscribeComposerDraftPresence,
} from '../src/renderer/components/composer-drafts.ts'
import { cycleLandmarkFocus } from '../src/renderer/frame/landmark-focus.ts'
import {
  getVisibleSidebarJumpTargets,
  invokeSidebarJumpTarget,
  parseJumpDigitKey,
  registerSidebarJumpTargets,
  resetSidebarJumpRegistryForTest,
} from '../src/renderer/frame/sidebar-jump.ts'
import {
  formatScheduledWhen,
  parseScheduledDateTime,
} from '../src/renderer/herdr/herdr-scheduled-send.tsx'
import {
  buildHerdrSidebarModel,
  countHerdrUnreadAgents,
  filterHerdrSidebarModelUnread,
  herdrActiveAgents,
} from '../src/renderer/herdr/herdr-sidebar-model.ts'
import {
  buildHerdrStatusSidebarView,
  reconcileWorkingPinState,
} from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import { isSettledAgentRow } from '../src/renderer/herdr/sidebar-agent-row.tsx'
import {
  createAltModifierState,
  createTerminalKeyHandler,
} from '../src/renderer/herdr/terminal-keys.ts'
import {
  deriveLightPanelBackground,
  isDarkFullCanvasBuffer,
  isDarkNeutralCssColor,
  isDarkNeutralPanelRgb,
  isDimMidGreyRgb,
  type LightPanelCellLike,
  shouldRescueLightPanelCell,
  shouldRescueRenderedLightPanelSpan,
} from '../src/renderer/herdr/terminal-light-panel.ts'
import { resolveTerminalAppearance } from '../src/renderer/herdr/terminal-theme.ts'
import {
  computeGa1FollowScrollTop,
  computeGa1ScrollToShow,
  findChangedTerminalRows,
  GA1_FOLLOW_INPUT_MS,
} from '../src/renderer/herdr/terminal-viewport-helpers.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetSidebarJumpRegistryForTest()
  discardComposerDraft('herdr:b4-draft-test')
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: {},
    argv: ['claude'],
    cwd: '/repo/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'idle' },
    status_ms: 1_700_000_000_100,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

describe('B4 sidebar anti-jump Working pinning, unread filter, drafts & settled actions', () => {
  test('reconcileWorkingPinState keeps viewed agent pinned in Working until navigation or blocked', () => {
    let state = { address: '', pinnedWorking: false }
    state = reconcileWorkingPinState(state, 't1', 'running')
    expect(state).toEqual({ address: 't1', pinnedWorking: true })

    // Transition working -> idle while still viewing t1 stays pinned.
    state = reconcileWorkingPinState(state, 't1', 'idle')
    expect(state).toEqual({ address: 't1', pinnedWorking: true })

    // Transition to unread also stays pinned while viewing t1.
    state = reconcileWorkingPinState(state, 't1', 'unread')
    expect(state).toEqual({ address: 't1', pinnedWorking: true })

    // Entering waiting (blocked/error) releases pin so Needs input surfaces.
    const unpinnedBlocked = reconcileWorkingPinState(state, 't1', 'waiting')
    expect(unpinnedBlocked).toEqual({ address: 't1', pinnedWorking: false })

    // Navigating away to t2 (idle) releases pin.
    const switched = reconcileWorkingPinState(state, 't2', 'idle')
    expect(switched).toEqual({ address: 't2', pinnedWorking: false })

    // Navigating away to Home (null) releases pin.
    const left = reconcileWorkingPinState(state, null, null)
    expect(left).toEqual({ address: '', pinnedWorking: false })
  })

  test('buildHerdrStatusSidebarView pins active finished agent in Working until unpinned', () => {
    const t1 = makeTerminal('t1', {
      title: 'Finished while open',
      status: { state: 'done' },
      turn: 2,
      labels: { 'herdr.seen': '2' },
    })
    const t2 = makeTerminal('t2', {
      title: 'Idle peer',
      status: { state: 'idle' },
      turn: 1,
      labels: { 'herdr.seen': '1' },
    })
    const snap = makeSnapshot([t1, t2])
    const model = buildHerdrSidebarModel(snap)

    const pinned = buildHerdrStatusSidebarView(model, undefined, {
      pinnedRunningAddress: 't1',
    })
    expect(
      pinned.sections
        .find((s) => s.tone === 'running')
        ?.items.map((e) => e.item.terminal.address),
    ).toEqual(['t1'])
    expect(
      pinned.sections
        .find((s) => s.tone === 'idle')
        ?.items.map((e) => e.item.terminal.address),
    ).toEqual(['t2'])

    // Once user navigates away, t1 settles into Idle.
    const unpinned = buildHerdrStatusSidebarView(model, undefined, {
      pinnedRunningAddress: null,
    })
    expect(unpinned.sections.find((s) => s.tone === 'running')).toBeUndefined()
    expect(
      unpinned.sections
        .find((s) => s.tone === 'idle')
        ?.items.map((e) => e.item.terminal.address)
        .sort(),
    ).toEqual(['t1', 't2'])

    // Active agents helper respects pinnedRunningAddress too.
    expect(herdrActiveAgents(snap, 't1')[0]?.address).toBe('t1')
  })

  test('unread counter & filter preserve active open row and settled row guard protects working/blocked', () => {
    const unread = makeTerminal('u1', {
      turn: 3,
      labels: { 'herdr.seen': '2' },
      status: { state: 'done' },
    })
    const idleActive = makeTerminal('a1', {
      turn: 2,
      labels: { 'herdr.seen': '2' },
      status: { state: 'idle' },
    })
    const working = makeTerminal('w1', {
      turn: 1,
      status: { state: 'working' },
    })
    const blocked = makeTerminal('b1', {
      turn: 1,
      status: { state: 'blocked', kind: 'permission' },
    })
    const model = buildHerdrSidebarModel(
      makeSnapshot([unread, idleActive, working, blocked]),
    )
    expect(countHerdrUnreadAgents(model)).toBe(1)

    const filtered = filterHerdrSidebarModelUnread(model, 'a1')
    const kept = filtered.machines
      .flatMap((m) => m.spaces)
      .flatMap((s) => s.items)
      .map((i) => i.terminal.address)
    expect(kept.sort()).toEqual(['a1', 'u1'])

    const allItems = model.machines
      .flatMap((m) => m.spaces)
      .flatMap((s) => s.items)
    const byAddr = new Map(allItems.map((i) => [i.terminal.address, i]))
    expect(isSettledAgentRow(byAddr.get('u1')!)).toBe(true)
    expect(isSettledAgentRow(byAddr.get('a1')!)).toBe(true)
    expect(isSettledAgentRow(byAddr.get('w1')!)).toBe(false)
    expect(isSettledAgentRow(byAddr.get('b1')!)).toBe(false)
  })

  test('composer draft presence revision flips only on empty <-> non-empty transitions', () => {
    let calls = 0
    const unsub = subscribeComposerDraftPresence(() => {
      calls += 1
    })
    try {
      const key = 'herdr:b4-draft-test'
      const rev0 = getComposerDraftPresenceRevision()
      expect(hasComposerDraft(key)).toBe(false)

      seedComposerDraft(key, 'hello')
      expect(hasComposerDraft(key)).toBe(true)
      expect(getComposerDraftPresenceRevision()).toBe(rev0 + 1)
      expect(calls).toBe(1)

      // Typing more text does not bump presence revision again.
      seedComposerDraft(key, 'hello world')
      expect(getComposerDraftPresenceRevision()).toBe(rev0 + 1)
      expect(calls).toBe(1)

      discardComposerDraft(key)
      expect(hasComposerDraft(key)).toBe(false)
      expect(getComposerDraftPresenceRevision()).toBe(rev0 + 2)
      expect(calls).toBe(2)
    } finally {
      unsub()
    }
  })
})

describe('B4 sidebar jump targets, terminal shortcut passthrough & scheduled/archived services', () => {
  test('sidebar jump registry orders projects before agents up to 9 and parses digits cleanly', () => {
    const hits: string[] = []
    registerSidebarJumpTargets('projects', [
      { key: 'p1', activate: () => hits.push('p1') },
      { key: 'p2', activate: () => hits.push('p2') },
    ])
    registerSidebarJumpTargets(
      'agents',
      Array.from({ length: 10 }, (_, i) => ({
        key: `a${i + 1}`,
        activate: () => hits.push(`a${i + 1}`),
      })),
    )

    expect(getVisibleSidebarJumpTargets().map((t) => t.key)).toEqual([
      'p1',
      'p2',
      'a1',
      'a2',
      'a3',
      'a4',
      'a5',
      'a6',
      'a7',
    ])
    expect(invokeSidebarJumpTarget(1)).toBe(true)
    expect(invokeSidebarJumpTarget(3)).toBe(true)
    expect(invokeSidebarJumpTarget(10)).toBe(false)
    expect(hits).toEqual(['p1', 'a1'])

    expect(parseJumpDigitKey({ key: '5', code: 'Digit5' })).toBe(5)
    expect(parseJumpDigitKey({ key: '¡', code: 'Digit1' })).toBe(1)
    expect(parseJumpDigitKey({ key: '0', code: 'Digit0' })).toBeNull()
  })

  test('terminal key handler lets F6, Cmd+Opt+A (å), and macOS Cmd+1..9 bubble to app shortcuts', () => {
    const handler = createTerminalKeyHandler({
      isMac: true,
      getOptionAsMeta: () => 'both',
      altState: createAltModifierState(),
      hasSelection: () => false,
      getSelection: () => '',
      copyText: () => {},
      sendData: () => {},
      clearTerminal: () => {},
      openFind: () => {},
    })
    const mk = (extra: Record<string, unknown>) => ({
      type: 'keydown',
      key: '',
      code: '',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {},
      stopPropagation() {},
      ...extra,
    })

    expect(handler(mk({ key: 'F6' }))).toBe(false)
    expect(handler(mk({ key: 'F6', shiftKey: true }))).toBe(false)
    expect(
      handler(mk({ key: 'å', code: 'KeyA', metaKey: true, altKey: true })),
    ).toBe(false)
    expect(handler(mk({ key: '1', code: 'Digit1', metaKey: true }))).toBe(false)
  })

  test('HerdrScheduledSendService persists across reload, defers while working, and fires when idle', async () => {
    const dir = makeTempDir('vela-sched-')
    const sent: Array<{ terminal: string; text: string }> = []
    let snap = makeSnapshot([
      makeTerminal('t1', { status: { state: 'working' } }),
    ])
    const published: number[] = []
    const client: HerdrScheduledSendClient = {
      getSnapshot: () => snap,
      get: async (addr) => snap.terminals.find((t) => t.address === addr)!,
      send: async () => ({ delivered: true, settled: true }),
      keys: async () => ({ delivered: true, settled: true }),
      setScheduledSends: (entries) => {
        published.push(Object.keys(entries).length)
      },
    }

    const svc1 = new HerdrScheduledSendService({
      client,
      userDataDir: dir,
      deliver: async (terminal, text) => {
        sent.push({ terminal, text })
      },
    })
    const dueSoon = Date.now() + 30
    svc1.setScheduledSend({
      terminal: 't1',
      text: 'Continue',
      sendAt: dueSoon,
    })
    expect(Object.keys(svc1.getSnapshot())).toHaveLength(1)
    svc1.dispose()

    // Reload into fresh service instance (simulates app/renderer restart).
    const svc2 = new HerdrScheduledSendService({
      client,
      userDataDir: dir,
      deliver: async (terminal, text) => {
        sent.push({ terminal, text })
      },
    })
    try {
      expect(Object.keys(svc2.getSnapshot())).toHaveLength(1)
      await new Promise((r) => setTimeout(r, 60))
      // Still working -> deferred, not dispatched yet.
      expect(sent).toEqual([])

      // Terminal finishes turn -> auto-dispatches immediately.
      snap = makeSnapshot([makeTerminal('t1', { status: { state: 'done' } })])
      svc2.observeSnapshot(snap)
      await new Promise((r) => setTimeout(r, 30))
      expect(sent).toEqual([{ terminal: 't1', text: 'Continue' }])
      expect(Object.keys(svc2.getSnapshot())).toHaveLength(0)
      expect(published.at(-1)).toBe(0)
    } finally {
      svc2.dispose()
    }

    // Time helpers round-trip cleanly.
    const parsed = parseScheduledDateTime('2026-12-25', '09:30')
    expect(parsed).not.toBeNull()
    expect(formatScheduledWhen(parsed!, parsed! - 60_000)).toBe('09:30')
  })

  test('HerdrScheduledSendService does not spin a 10ms timer when a due entry waits on a working terminal', async () => {
    const dir = makeTempDir('vela-sched-nospin-')
    const sent: string[] = []
    const nowMs = 1_700_000_000_000
    let snap = makeSnapshot([
      makeTerminal('t1', { status: { state: 'working' } }),
      makeTerminal('t2', { status: { state: 'idle' } }),
    ])
    const client: HerdrScheduledSendClient = {
      getSnapshot: () => snap,
      get: async (addr) => snap.terminals.find((t) => t.address === addr)!,
      send: async () => ({ delivered: true, settled: true }),
      keys: async () => ({ delivered: true, settled: true }),
      setScheduledSends: () => {},
    }

    const armedDelays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      armedDelays.push(Number(delay ?? 0))
      return origSetTimeout(fn, delay, ...args)
    }) as typeof setTimeout

    const svc = new HerdrScheduledSendService({
      client,
      userDataDir: dir,
      now: () => nowMs,
      deliver: async (terminal, text) => {
        sent.push(`${terminal}:${text}`)
      },
    })
    try {
      // Already-due entry on working terminal must NOT arm a 10ms spin timer.
      svc.setScheduledSend({
        terminal: 't1',
        text: 'Wait for idle',
        sendAt: nowMs - 500,
      })
      await svc.sendScheduledNow('t1')
      await new Promise((r) => origSetTimeout(r, 40))
      expect(armedDelays).toEqual([])
      expect(sent).toEqual([])

      // Adding a future entry on t2 arms ONLY the 5000ms timer, never a 10ms spin for due t1.
      svc.setScheduledSend({
        terminal: 't2',
        text: 'Later',
        sendAt: nowMs + 5_000,
      })
      expect(armedDelays).toEqual([5_000])

      // When t1 settles, observeSnapshot dispatches t1 immediately.
      snap = makeSnapshot([
        makeTerminal('t1', { status: { state: 'done' } }),
        makeTerminal('t2', { status: { state: 'idle' } }),
      ])
      svc.observeSnapshot(snap)
      await new Promise((r) => origSetTimeout(r, 20))
      expect(sent).toEqual(['t1:Wait for idle'])
    } finally {
      svc.dispose()
      globalThis.setTimeout = origSetTimeout
    }
  })

  test('cycleLandmarkFocus skips hidden main when right drawer is maximized and avoids Sidebar trap', () => {
    const origNode = Object.getOwnPropertyDescriptor(globalThis, 'Node')
    const origHtml = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement')

    class FakeNode {
      parent: FakeElement | null = null
      children: FakeElement[] = []
      contains(target: unknown): boolean {
        let cur = target as FakeNode | null
        while (cur) {
          if (cur === this) return true
          cur = cur.parent
        }
        return false
      }
    }
    class FakeElement extends FakeNode {
      attrs = new Map<string, string>()
      classes = new Set<string>()
      constructor(
        public tagName: string,
        private readonly doc: { activeElement: FakeElement | null },
        attrs: Record<string, string> = {},
        classes: string[] = [],
      ) {
        super()
        for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v)
        for (const c of classes) this.classes.add(c)
      }
      append(child: FakeElement) {
        child.parent = this
        this.children.push(child)
        return child
      }
      hasAttribute(name: string) {
        return this.attrs.has(name)
      }
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null
      }
      setAttribute(name: string, val: string) {
        this.attrs.set(name, val)
      }
      matches(selector: string): boolean {
        return selector.split(',').some((raw) => {
          const s = raw.trim()
          if (s.includes('.hidden')) return this.classes.has('hidden')
          if (s.includes('data-vela-sidebar="true"')) {
            return (
              this.tagName === 'ASIDE' &&
              this.attrs.get('data-vela-sidebar') === 'true' &&
              this.attrs.get('data-collapsed') !== 'true'
            )
          }
          if (s.includes('data-vela-right-drawer="true"')) {
            return (
              this.tagName === 'ASIDE' &&
              this.attrs.get('data-vela-right-drawer') === 'true' &&
              this.attrs.get('data-collapsed') !== 'true'
            )
          }
          if (s === 'main') return this.tagName === 'MAIN'
          if (s.startsWith('textarea')) return this.tagName === 'TEXTAREA'
          if (s.startsWith('button')) return this.tagName === 'BUTTON'
          return false
        })
      }
      closest(selector: string): FakeElement | null {
        let cur: FakeElement | null = this
        while (cur) {
          if (cur.matches(selector)) return cur
          cur = cur.parent
        }
        return null
      }
      querySelectorAll(selector: string): FakeElement[] {
        const out: FakeElement[] = []
        const walk = (node: FakeElement) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }
      querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
      focus() {
        this.doc.activeElement = this
      }
    }

    Object.defineProperty(globalThis, 'Node', {
      configurable: true,
      value: FakeNode,
    })
    Object.defineProperty(globalThis, 'HTMLElement', {
      configurable: true,
      value: FakeElement,
    })

    try {
      const fakeDoc: {
        activeElement: FakeElement | null
        root?: FakeElement
        querySelector: (s: string) => FakeElement | null
        querySelectorAll: (s: string) => FakeElement[]
      } = {
        activeElement: null,
        querySelector: (s) => fakeDoc.root!.querySelector(s),
        querySelectorAll: (s) => fakeDoc.root!.querySelectorAll(s),
      }
      const root = new FakeElement('DIV', fakeDoc)
      fakeDoc.root = root
      const sidebar = root.append(
        new FakeElement('ASIDE', fakeDoc, { 'data-vela-sidebar': 'true' }),
      )
      const sidebarBtn = sidebar.append(new FakeElement('BUTTON', fakeDoc))
      const main = root.append(new FakeElement('MAIN', fakeDoc, {}, ['hidden']))
      const composer = main.append(new FakeElement('TEXTAREA', fakeDoc))
      const drawer = root.append(
        new FakeElement('ASIDE', fakeDoc, { 'data-vela-right-drawer': 'true' }),
      )
      const drawerBtn = drawer.append(new FakeElement('BUTTON', fakeDoc))

      // Drawer maximized (<main class="hidden">): F6 and Shift+F6 cycle cleanly Sidebar <-> Drawer.
      sidebarBtn.focus()
      expect(cycleLandmarkFocus(1, fakeDoc as unknown as Document)).toBe(
        'drawer',
      )
      expect(fakeDoc.activeElement).toBe(drawerBtn)

      expect(cycleLandmarkFocus(1, fakeDoc as unknown as Document)).toBe(
        'sidebar',
      )
      expect(fakeDoc.activeElement).toBe(sidebarBtn)

      expect(cycleLandmarkFocus(-1, fakeDoc as unknown as Document)).toBe(
        'drawer',
      )
      expect(fakeDoc.activeElement).toBe(drawerBtn)

      // Restore split view (<main> visible): cycles Sidebar -> Content -> Drawer -> Sidebar.
      main.classes.delete('hidden')
      sidebarBtn.focus()
      expect(cycleLandmarkFocus(1, fakeDoc as unknown as Document)).toBe(
        'content',
      )
      expect(fakeDoc.activeElement).toBe(composer)
      expect(cycleLandmarkFocus(1, fakeDoc as unknown as Document)).toBe(
        'drawer',
      )
      expect(fakeDoc.activeElement).toBe(drawerBtn)
    } finally {
      if (origNode) Object.defineProperty(globalThis, 'Node', origNode)
      else Reflect.deleteProperty(globalThis, 'Node')
      if (origHtml) Object.defineProperty(globalThis, 'HTMLElement', origHtml)
      else Reflect.deleteProperty(globalThis, 'HTMLElement')
    }
  })

  test('HerdrArchiveService archives, persists, previews read-only, reopens, and forgets', async () => {
    const dir = makeTempDir('vela-archive-')
    const fakeHome = join(dir, 'home')
    const sessionId = '33333333-3333-4333-8333-333333333333'
    const transcriptDir = join(fakeHome, '.claude', 'projects', '-repo-vela')
    mkdirSync(transcriptDir, { recursive: true })
    const transcriptPath = join(transcriptDir, `${sessionId}.jsonl`)
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'user',
        uuid: 'u1',
        sessionId,
        cwd: '/repo/vela',
        timestamp: '2026-12-25T00:00:00.000Z',
        message: { role: 'user', content: 'Hello archived world' },
      })}\n${JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        cwd: '/repo/vela',
        timestamp: '2026-12-25T00:00:01.000Z',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Read-only preview reply' }],
        },
      })}\n`,
      'utf8',
    )

    const killed: string[] = []
    const runCalls: unknown[] = []
    const t1 = makeTerminal('t1', {
      title: 'Refactor router',
      cwd: '/repo/vela',
      status: { state: 'done' },
      labels: { 'claude.session_id': sessionId },
    })
    let liveTerminals: HerdrTerminal[] = [t1]
    const client: HerdrArchiveClient = {
      getSnapshot: () => makeSnapshot(liveTerminals),
      get: async (addr) => liveTerminals.find((t) => t.address === addr)!,
      run: async (input) => {
        runCalls.push(input)
        return makeTerminal('t2', { title: 'Refactor router' })
      },
      kill: async (addr) => {
        killed.push(addr)
        liveTerminals = liveTerminals.filter((t) => t.address !== addr)
        return makeTerminal(addr, { state: 'finished' })
      },
      rm: async (addr) => {
        liveTerminals = liveTerminals.filter((t) => t.address !== addr)
      },
      label: async () => makeTerminal('t2'),
      fileRead: async ({ path }) => {
        const text = readFileSync(path, 'utf8')
        const count = text.split('\n').filter(Boolean).length
        return {
          text,
          first: 1,
          last: count,
          lines: count,
        }
      },
      machineExec: async () => ({
        stdout: '',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 0,
      }),
      setArchivedChats: () => {},
    }

    const svc1 = new HerdrArchiveService({
      client,
      userDataDir: dir,
      homeDir: fakeHome,
      transcriptService: {
        resolveActiveBinding: async () => ({
          terminal: t1,
          binding: {
            kind: 'file',
            engine: 'claude',
            path: transcriptPath,
            sessionId,
          },
        }),
        getCachedBinding: () => ({
          kind: 'file',
          engine: 'claude',
          path: transcriptPath,
          sessionId,
        }),
      },
    })

    const archived = await svc1.archiveTerminal('t1')
    expect(archived.title).toBe('Refactor router')
    expect(archived.canReopen).toBe(true)
    expect(killed).toContain('t1')

    // Reload from disk and verify read-only preview loads real transcript messages.
    const svc2 = new HerdrArchiveService({
      client,
      userDataDir: dir,
      homeDir: fakeHome,
    })
    expect(await svc2.listArchivedChats()).toHaveLength(1)
    const preview = await svc2.getArchivedTranscript(archived.id)
    expect(preview.binding.kind).toBe('file')
    expect(preview.messages.length).toBeGreaterThanOrEqual(2)

    const reopenRes = await svc1.reopenArchivedChat(archived.id)
    expect(reopenRes.resumed).toBe(true)
    expect(runCalls.length).toBe(1)
    expect(await svc1.listArchivedChats()).toHaveLength(0)

    // Archive again and forget permanently.
    liveTerminals = [t1]
    const second = await svc1.archiveTerminal('t1')
    expect(await svc1.listArchivedChats()).toHaveLength(1)
    expect(await svc1.forgetArchivedChat(second.id)).toBe(true)
    expect(await svc1.listArchivedChats()).toHaveLength(0)

    // Custom agyDataDir is forwarded to assertUnderAllowedRoot during archived preview.
    const customAgyDir = join(dir, 'custom-agy-data')
    const agyConvId = '44444444-4444-4444-8444-444444444444'
    const agyLogDir = join(
      customAgyDir,
      'brain',
      agyConvId,
      '.system_generated',
      'logs',
    )
    mkdirSync(agyLogDir, { recursive: true })
    const agyPath = join(agyLogDir, 'transcript.jsonl')
    writeFileSync(agyPath, '', 'utf8')
    const agyTerm = makeTerminal('t-agy', {
      engine: 'agy',
      argv: ['agy'],
      title: 'Agy archived',
      status: { state: 'done' },
    })
    liveTerminals = [agyTerm]
    const agySvc = new HerdrArchiveService({
      client,
      userDataDir: join(dir, 'agy-store'),
      homeDir: fakeHome,
      agyDataDir: customAgyDir,
      transcriptService: {
        resolveActiveBinding: async () => ({
          terminal: agyTerm,
          binding: {
            kind: 'file',
            engine: 'agy',
            path: agyPath,
            sessionId: agyConvId,
          },
        }),
        getCachedBinding: () => null,
      },
    })
    const archivedAgy = await agySvc.archiveTerminal('t-agy')
    const agyPreview = await agySvc.getArchivedTranscript(archivedAgy.id)
    expect(agyPreview.binding.kind).toBe('file')
  })
})

describe('B4 Codex light-theme dark-panel rescue & terminal original-mode ga1Follow', () => {
  function mockCell(opts: {
    bgRgb?: [number, number, number]
    bgPalette?: number
    fgDefault?: boolean
    fgRgb?: [number, number, number]
    inverse?: boolean
  }): LightPanelCellLike {
    const bg = opts.bgRgb
      ? (opts.bgRgb[0] << 16) | (opts.bgRgb[1] << 8) | opts.bgRgb[2]
      : (opts.bgPalette ?? 0)
    const fg = opts.fgRgb
      ? (opts.fgRgb[0] << 16) | (opts.fgRgb[1] << 8) | opts.fgRgb[2]
      : 0
    return {
      getWidth: () => 1,
      getChars: () => 'a',
      isInverse: () => Boolean(opts.inverse),
      isBgRGB: () => Boolean(opts.bgRgb),
      isBgPalette: () => opts.bgPalette !== undefined,
      getBgColor: () => bg,
      isFgDefault: () => opts.fgDefault ?? !opts.fgRgb,
      isFgRGB: () => Boolean(opts.fgRgb),
      getFgColor: () => fg,
    }
  }

  test('hdtLightPanel rescues dark-neutral Codex panels while preserving badges and full-dark TUIs', () => {
    expect(isDarkNeutralPanelRgb(45, 45, 48)).toBe(true)
    expect(isDarkNeutralPanelRgb(90, 20, 20)).toBe(false)
    expect(isDimMidGreyRgb(132, 132, 136)).toBe(true)
    expect(isDimMidGreyRgb(245, 245, 245)).toBe(false)
    expect(deriveLightPanelBackground('#f7f8f7', '#142526')).toMatch(
      /^#[0-9a-f]{6}$/,
    )

    // Codex dark-neutral panel with default fg -> rescued.
    expect(
      shouldRescueLightPanelCell(
        mockCell({ bgRgb: [45, 45, 48], fgDefault: true }),
      ),
    ).toBe(true)
    // Codex dark-neutral panel with dimmed mid-grey fg (/btw) -> rescued.
    expect(
      shouldRescueLightPanelCell(
        mockCell({
          bgRgb: [45, 45, 48],
          fgDefault: false,
          fgRgb: [130, 130, 134],
        }),
      ),
    ).toBe(true)
    // Deliberate dark badge with crisp white RGB fg -> NOT rescued.
    expect(
      shouldRescueLightPanelCell(
        mockCell({
          bgRgb: [32, 32, 36],
          fgDefault: false,
          fgRgb: [255, 255, 255],
        }),
      ),
    ).toBe(false)
    // Inverse video selection/cursor -> NOT rescued.
    expect(
      shouldRescueLightPanelCell(
        mockCell({ bgRgb: [45, 45, 48], fgDefault: true, inverse: true }),
      ),
    ).toBe(false)

    // Rendered DOM span guards preserve text selection and Cmd+F search highlights!
    expect(isDarkNeutralCssColor('rgb(45, 45, 48)')).toBe(true)
    expect(isDarkNeutralCssColor('#2d2d30')).toBe(true)
    expect(isDarkNeutralCssColor('rgb(207, 227, 218)')).toBe(false) // selection
    expect(isDarkNeutralCssColor('rgb(242, 234, 208)')).toBe(false) // Cmd+F match
    expect(isDarkNeutralCssColor('rgba(45, 45, 48, 0.2)')).toBe(false)

    const panelCell = mockCell({ bgRgb: [45, 45, 48], fgDefault: true })
    const noClasses = { contains: () => false }
    const decorationClasses = {
      contains: (c: string) => c === 'xterm-decoration-top',
    }
    const cursorClasses = { contains: (c: string) => c === 'xterm-cursor' }

    expect(
      shouldRescueRenderedLightPanelSpan(
        panelCell,
        'rgb(45, 45, 48)',
        noClasses,
      ),
    ).toBe(true)
    // Selected span painted light mint over a dark-neutral buffer cell -> NOT overwritten.
    expect(
      shouldRescueRenderedLightPanelSpan(
        panelCell,
        'rgb(207, 227, 218)',
        noClasses,
      ),
    ).toBe(false)
    // Cmd+F decoration span -> NOT overwritten even if dark bg.
    expect(
      shouldRescueRenderedLightPanelSpan(
        panelCell,
        'rgb(45, 45, 48)',
        decorationClasses,
      ),
    ).toBe(false)
    // Cursor span -> NOT overwritten.
    expect(
      shouldRescueRenderedLightPanelSpan(
        panelCell,
        'rgb(45, 45, 48)',
        cursorClasses,
      ),
    ).toBe(false)

    // 5/24 dark rows (Codex prompt bar) -> NOT full dark canvas.
    const makeBufTerm = (darkRowCount: number, totalRows: number) => ({
      rows: totalRows,
      cols: 10,
      buffer: {
        active: {
          viewportY: 0,
          getLine: (y: number) => ({
            length: 10,
            getCell: () =>
              y < darkRowCount
                ? mockCell({ bgRgb: [36, 36, 40], fgDefault: true })
                : mockCell({ fgDefault: true }),
          }),
        },
      },
    })
    expect(isDarkFullCanvasBuffer(makeBufTerm(5, 24))).toBe(false)
    // 18/24 dark rows (75% -> full-screen dark TUI) -> protected.
    expect(isDarkFullCanvasBuffer(makeBufTerm(18, 24))).toBe(true)

    // Light terminal surface sets minimumContrastRatio 4.5, dark sets 1.
    const lightApp = resolveTerminalAppearance({
      themeMode: 'light',
      appearanceMode: 'system',
      snapshot: {
        configuredApp: 'auto',
        appearanceMode: 'system',
        detectedDefaultApp: null,
        resolvedApp: null,
        resolutionSource: 'fallback',
        installedApps: [],
        profile: {
          sourceAppId: 'kaku',
          sourceAppName: 'Kaku',
          configPaths: [],
          fontFamilies: [],
          optionAsMeta: 'none',
          lightPalette: { background: '#f7f8f7', foreground: '#142526' },
        },
      },
    })
    expect(lightApp.minimumContrastRatio).toBe(4.5)
    expect(lightApp.surface.lightPanelBackground).toBe(
      deriveLightPanelBackground('#f7f8f7', '#142526'),
    )
    const darkApp = resolveTerminalAppearance({
      themeMode: 'dark',
      appearanceMode: 'vela',
    })
    expect(darkApp.minimumContrastRatio).toBe(1)
  })

  test('original-mode ga1Follow keeps top-anchored /resume pickers visible within 1500ms', () => {
    const prev = Array.from({ length: 48 }, (_, i) =>
      i === 47 ? 'status-bar' : '',
    )
    const next = prev.slice()
    for (let i = 1; i <= 10; i += 1) next[i] = `Resume session ${i}`

    expect(findChangedTerminalRows(prev, next)).toEqual({ first: 1, last: 10 })
    // Region taller than viewport top-aligns.
    expect(computeGa1ScrollToShow(40, 600, 500, 300, 700, 20)).toBe(20)

    const fakeTerm = {
      rows: 48,
      buffer: {
        active: {
          viewportY: 0,
          cursorY: 46,
          getLine: (y: number) => ({
            translateToString: () => next[y] ?? '',
          }),
        },
      },
    }
    const wrap = {
      scrollTop: 560, // currently pinned at bottom (960 - 400 = 560)
      clientHeight: 400,
      scrollHeight: 960, // 20px per row
    }

    // Within 1500ms after keypress, hidden cursor + top picker rows -> scrolls up to top picker!
    const follow = computeGa1FollowScrollTop({
      wrap,
      term: fakeTerm,
      prevRows: prev,
      nextRows: next,
      cursorVisible: false,
      lastInputAtMs: 10_000,
      nowMs: 10_000 + GA1_FOLLOW_INPUT_MS - 100,
    })
    expect(follow.handled).toBe(true)
    if (follow.handled) {
      expect(follow.scrollTop).toBe(0)
      expect(follow.pinnedAtBottom).toBe(false)
    }

    // After 1500ms window expires -> no longer hijacks scroll.
    const expired = computeGa1FollowScrollTop({
      wrap,
      term: fakeTerm,
      prevRows: prev,
      nextRows: next,
      cursorVisible: false,
      lastInputAtMs: 10_000,
      nowMs: 10_000 + GA1_FOLLOW_INPUT_MS + 1,
    })
    expect(expired).toEqual({ handled: false })
  })
})
