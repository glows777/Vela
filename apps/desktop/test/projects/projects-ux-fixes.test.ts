import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { HerdrTranscriptBody } from '../../src/renderer/herdr/herdr-transcript.tsx'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import {
  clampProjectOverviewWidth,
  loadProjectOverviewWidth,
  maxProjectOverviewWidth,
  OverviewCard,
  PROJECT_OVERVIEW_DEFAULT_WIDTH,
  PROJECT_OVERVIEW_MAIN_MIN_WIDTH,
  PROJECT_OVERVIEW_MAX_WIDTH,
  PROJECT_OVERVIEW_MIN_WIDTH,
  PROJECT_OVERVIEW_OVERLAY_BREAKPOINT,
  PROJECT_OVERVIEW_WIDTH_STORAGE_KEY,
  saveProjectOverviewWidth,
} from '../../src/renderer/projects/overview-card.tsx'
import { OverviewLibraryTab } from '../../src/renderer/projects/overview-library.tsx'
import { OverviewThreadsTab } from '../../src/renderer/projects/overview-threads.tsx'
import { ProjectEngineModelPicker } from '../../src/renderer/projects/project-engine-picker.tsx'
import { ProjectForwardedTurn } from '../../src/renderer/projects/project-forwarded-turn.tsx'
import {
  startAllProposedThreads,
  startProposedThread,
} from '../../src/renderer/projects/projects-actions.ts'
import {
  getProjectsStoreSnapshot,
  loadProjectDetail,
  resetProjectsStoreForTest,
  startProjectsStore,
  stopProjectsStore,
} from '../../src/renderer/projects/projects-store.ts'
import {
  buildDrilldownTranscriptView,
  ThreadDrilldown,
} from '../../src/renderer/projects/thread-drilldown.tsx'
import { velaFadeSlide, velaMotion } from '../../src/renderer/ui/motion.ts'
import { createOverlayStack } from '../../src/renderer/ui/overlay-stack.ts'
import type { Message } from '../../src/shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import type {
  P2PApprovalRequest,
  ProjectRecord,
  ProjectThreadProposal,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'
import { makeTerminal as makeBaseTerminal } from '../support/fixtures.ts'

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

function installMockStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => {
        store.set(key, String(val))
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    },
  })
  return store
}

function installMockWindowWidth(innerWidth: number) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      innerWidth,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  })
}

afterEach(() => {
  resetProjectsStoreForTest()
  if (originalWindow) {
    Object.defineProperty(globalThis, 'window', originalWindow)
  } else {
    Reflect.deleteProperty(globalThis, 'window')
  }
  if (originalDocument) {
    Object.defineProperty(globalThis, 'document', originalDocument)
  } else {
    Reflect.deleteProperty(globalThis, 'document')
  }
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
  applyLocalePreference('en', undefined, false)
})

function makeThread(
  overrides: Partial<ProjectThreadRef> = {},
): ProjectThreadRef {
  const now = Date.UTC(2026, 11, 28, 10, 0, 0)
  return {
    id: 'th-agy-1',
    projectSlug: 'vela-core',
    title: 'Audit pipeline',
    terminalAddress: 'local/proj-vela-core-th-agy-1',
    machine: null,
    engine: 'agy',
    status: 'working',
    pinned: false,
    branch: 'feat/audit',
    worktreePath: '/tmp/wt/audit',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  const now = Date.UTC(2026, 11, 28, 10, 0, 0)
  return makeBaseTerminal({
    address: 'local/proj-vela-core-th-agy-1',
    machine: null,
    engine: 'agy',
    name: 'Audit pipeline',
    title: 'Audit pipeline',
    argv: ['agy'],
    cwd: '/tmp/wt/audit',
    created_ms: now,
    pid: 101,
    rows: 36,
    turn: 2,
    status: { state: 'idle', app: 'agy' },
    status_ms: now + 5_000,
    identity: 'id-agy-1',
    ...overrides,
  })
}

function makeMultiStepMessages(sessionId: string): Message[] {
  const t0 = Date.UTC(2026, 11, 28, 10, 0, 0)
  return [
    {
      id: 'u1',
      sessionId,
      role: 'user',
      text: 'Inspect auth guard and summarize findings',
      createdAt: new Date(t0).toISOString(),
    },
    {
      id: 'a1',
      sessionId,
      role: 'assistant',
      text: '',
      thinking: 'Checking auth middleware first',
      tools: [
        {
          id: 'tool-1',
          name: 'read',
          input: { path: 'src/auth.ts' },
          status: 'done',
        },
      ],
      createdAt: new Date(t0 + 1_000).toISOString(),
    },
    {
      id: 'a2',
      sessionId,
      role: 'assistant',
      text: '',
      tools: [
        {
          id: 'tool-2',
          name: 'bash',
          input: { command: 'bun test' },
          status: 'done',
        },
      ],
      createdAt: new Date(t0 + 3_000).toISOString(),
    },
    {
      id: 'a3',
      sessionId,
      role: 'assistant',
      text: 'Auth middleware passes all invariants.',
      createdAt: new Date(t0 + 6_000).toISOString(),
    },
  ]
}

function makeProject(): ProjectRecord {
  const now = Date.UTC(2026, 11, 28, 10, 0, 0)
  return {
    schemaVersion: 1,
    id: 'proj-vela-core',
    slug: 'vela-core',
    name: 'Vela Core',
    goal: 'Polish Projects v2',
    repos: [],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'claude-sonnet-4-6' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    p2pEnabled: true,
    useAccountMemory: true,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '',
    pinned: false,
    archived: false,
    mainTerminalAddress: null,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Fix 1: ThreadDrilldown canonical Herdr pipeline (live & offline projects.read)', () => {
  test('merges consecutive multi-step assistant messages into ONE canonical turn in both live and offline read-fallback paths while folding forwarded prompt', () => {
    const thread = makeThread()
    const raw = makeMultiStepMessages(thread.terminalAddress)

    // 1. Live HerdrTranscriptState without pre-computed canonicalTurns
    const liveState: HerdrTranscriptState<Message> = {
      terminal: thread.terminalAddress,
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'sess-agy',
        source: 'label',
      },
      messages: raw,
      hasEarlier: false,
      totalLines: raw.length,
    }
    const liveView = buildDrilldownTranscriptView(thread, liveState, [])
    expect(liveView.forwardedPrompt).toBe(
      'Inspect auth guard and summarize findings',
    )
    expect(liveView.transcriptState.messages.map((m) => m.id)).toEqual([
      'a1',
      'a2',
      'a3',
    ])
    expect(liveView.transcriptState.canonicalTurns).toHaveLength(1)
    expect(
      liveView.transcriptState.canonicalTurns![0]!.mergedMessageIds,
    ).toEqual(['a1', 'a2', 'a3'])
    expect(liveView.transcriptState.canonicalTurns![0]!.message.text).toBe(
      'Auth middleware passes all invariants.',
    )
    expect(
      liveView.transcriptState.canonicalTurns![0]!.message.tools?.map(
        (t) => t.id,
      ),
    ).toEqual(['tool-1', 'tool-2'])

    // 2. When hasEarlier is true, leading message is NOT treated as forwarded prompt
    const pagedView = buildDrilldownTranscriptView(
      thread,
      { ...liveState, hasEarlier: true },
      [],
    )
    expect(pagedView.forwardedPrompt).toBeNull()
    expect(pagedView.transcriptState.canonicalTurns).toHaveLength(2)

    // 3. Offline / sleeping thread hydrated via projects.read (liveState === null)
    const offlineView = buildDrilldownTranscriptView(thread, null, raw)
    expect(offlineView.forwardedPrompt).toBe(
      'Inspect auth guard and summarize findings',
    )
    expect(offlineView.transcriptState.binding.engine).toBe('agy')
    expect(offlineView.transcriptState.canonicalTurns).toHaveLength(1)
    expect(
      offlineView.transcriptState.canonicalTurns![0]!.mergedMessageIds,
    ).toEqual(['a1', 'a2', 'a3'])
    expect(offlineView.transcriptState.canonicalTurns![0]!.message.text).toBe(
      'Auth middleware passes all invariants.',
    )

    // 4. Rendering through HerdrTranscriptBody emits ONE Antigravity header & compact scroll container
    const html = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal(),
        title: thread.title,
        state: offlineView.transcriptState,
        place: `project-thread:vela-core:${thread.id}`,
        compact: true,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )
    const headerMatches = html.match(/<div[^>]*\bdata-turn-header\b/g) ?? []
    expect(headerMatches).toHaveLength(1)
    expect(html).toContain('Antigravity')
    expect(html).toContain('Auth middleware passes all invariants.')
    expect(html).toContain('data-conversation-scroll="true"')
    expect(html).toContain('px-4')

    // 5. ThreadDrilldown defaults to pure Messages stream and wraps HerdrTranscriptBody in Session mode
    const drillMessagesHtml = renderToStaticMarkup(
      createElement(ThreadDrilldown, {
        projectSlug: 'vela-core',
        thread,
        todoSummary: null,
        fullscreenOpen: false,
        onBack: () => {},
        onCloseOverview: () => {},
        onOpenFullscreen: () => {},
      }),
    )
    expect(drillMessagesHtml).toContain(
      'data-project-message-stream="vela-core:th-agy-1"',
    )
    expect(drillMessagesHtml).not.toContain('feat/audit')

    const drillSessionHtml = renderToStaticMarkup(
      createElement(ThreadDrilldown, {
        projectSlug: 'vela-core',
        thread,
        todoSummary: null,
        fullscreenOpen: false,
        initialViewMode: 'session',
        onBack: () => {},
        onCloseOverview: () => {},
        onOpenFullscreen: () => {},
      }),
    )
    expect(drillSessionHtml).toContain('data-conversation-scroll="true"')
    expect(drillSessionHtml).toContain('[--vela-fade-bg:var(--vela-paper)]')
    expect(drillSessionHtml).not.toContain('feat/audit')
  })
})

describe('Fix 2: ProjectEngineModelPicker native top-layer popover & Escape layering', () => {
  test('renders native <dialog popover="auto"> with popoverTarget & CSS Anchor auto-flip classes', () => {
    const html = renderToStaticMarkup(
      createElement(ProjectEngineModelPicker, {
        roleId: 'defaultThread',
        value: { engine: 'codex', model: 'gpt-5.4', effort: 'high' },
        onChange: () => {},
      }),
    )
    expect(html).toContain('data-settings-model-trigger="defaultThread"')
    expect(html).toMatch(/popovertarget=/i)
    expect(html).toContain('<dialog')
    expect(html).toContain('popover="auto"')
    expect(html).toContain('data-settings-model-popover="defaultThread"')
    expect(html).toContain('vela-popover')
    expect(html).toContain('[position-area:block-end_span-inline-start]')
    expect(html).toContain(
      '[position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline]',
    )
    expect(html).not.toContain('top-[calc(100%+6px)]')
  })

  test('Escape closes open native <dialog popover="auto"> first without dismissing ProjectSettingsDialog', () => {
    let popoverOpen = true
    let hideCalls = 0
    let settingsDismissed = 0

    const fakePopover = {
      hidePopover: () => {
        hideCalls += 1
        popoverOpen = false
      },
    }
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: null,
        querySelector: (selector: string) =>
          selector === '[popover]:popover-open' && popoverOpen
            ? fakePopover
            : null,
        getElementById: () => null,
      },
    })

    const stack = createOverlayStack()
    const release = stack.push({
      id: 'project-settings-dialog',
      kind: 'dialog',
      blocksAppShortcuts: true,
      onDismiss: () => {
        settingsDismissed += 1
      },
    })

    const makeEscape = () => {
      let defaultPrevented = false
      return {
        key: 'Escape',
        isComposing: false,
        keyCode: 27,
        get defaultPrevented() {
          return defaultPrevented
        },
        preventDefault: () => {
          defaultPrevented = true
        },
        stopPropagation: () => {},
      } as unknown as KeyboardEvent
    }

    // First Escape closes ONLY the native popover; ProjectSettingsDialog stays open
    expect(stack.handleKeyDown(makeEscape())).toBe(true)
    expect(hideCalls).toBe(1)
    expect(popoverOpen).toBe(false)
    expect(settingsDismissed).toBe(0)

    // Second Escape closes ProjectSettingsDialog
    expect(stack.handleKeyDown(makeEscape())).toBe(true)
    expect(settingsDismissed).toBe(1)
    release()
  })
})

describe('Fix 3: OverviewCard drag-resizable width clamping, persistence & overlay mode', () => {
  test('clamps OverviewCard width within [340, min(760, shell - 360)] and persists/resets via localStorage', () => {
    expect(PROJECT_OVERVIEW_DEFAULT_WIDTH).toBe(440)
    expect(PROJECT_OVERVIEW_MIN_WIDTH).toBe(340)
    expect(PROJECT_OVERVIEW_MAX_WIDTH).toBe(760)
    expect(PROJECT_OVERVIEW_MAIN_MIN_WIDTH).toBe(360)
    expect(PROJECT_OVERVIEW_OVERLAY_BREAKPOINT).toBe(980)

    // Wide shell (1440px) caps Overview at 760px
    expect(maxProjectOverviewWidth(1440)).toBe(760)
    expect(clampProjectOverviewWidth(900, 1440)).toBe(760)
    // Medium shell (1040px, i.e. 1280px window - 240px sidebar) preserves >= 360px center
    expect(maxProjectOverviewWidth(1040)).toBe(680)
    expect(clampProjectOverviewWidth(740, 1040)).toBe(680)
    expect(clampProjectOverviewWidth(200, 1040)).toBe(340)
    // Undefined container width falls back to 760px cap
    expect(maxProjectOverviewWidth(undefined)).toBe(760)

    // localStorage persistence, reset, and invalid-value cleanup
    const store = installMockStorage()
    expect(loadProjectOverviewWidth()).toEqual({ width: null, error: null })
    expect(saveProjectOverviewWidth(560)).toBeNull()
    expect(store.get(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)).toBe('560')
    expect(loadProjectOverviewWidth()).toEqual({ width: 560, error: null })

    expect(saveProjectOverviewWidth(null)).toBeNull()
    expect(store.has(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)).toBe(false)
    expect(loadProjectOverviewWidth()).toEqual({ width: null, error: null })

    store.set(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY, 'not-a-number')
    expect(loadProjectOverviewWidth()).toEqual({ width: null, error: null })
    expect(store.has(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)).toBe(false)

    store.set(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY, '9999')
    expect(loadProjectOverviewWidth()).toEqual({ width: null, error: null })
    expect(store.has(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)).toBe(false)

    // Throwing localStorage surfaces actionable read/save errors instead of swallowing them
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error('storage read blocked')
        },
        setItem: () => {
          throw new Error('QuotaExceededError')
        },
        removeItem: () => {
          throw new Error('storage remove blocked')
        },
      },
    })
    const loadErr = loadProjectOverviewWidth()
    expect(loadErr.width).toBeNull()
    expect(loadErr.error).toContain('storage read blocked')
    expect(saveProjectOverviewWidth(560)).toContain('QuotaExceededError')
    expect(saveProjectOverviewWidth(null)).toContain('storage remove blocked')
  })

  test('OverviewCard renders floating resizer handle above 980px and hides it in overlay mode (<= 980px)', () => {
    installMockStorage({ [PROJECT_OVERVIEW_WIDTH_STORAGE_KEY]: '520' })
    installMockWindowWidth(1280)
    const project = makeProject()
    const baseProps = {
      project,
      open: true,
      activeTab: 'threads' as const,
      activeThreadId: null,
      fullscreenThreadId: null,
      threads: [],
      terminalsByAddress: new Map(),
      todosByThreadId: {},
      worktreeMetaById: new Map(),
      onTabChange: () => {},
      onSelectThread: () => {},
      onBackToThreads: () => {},
      onOpenFullscreen: () => {},
      onOpenNewThread: () => {},
      onClose: () => {},
    }

    const desktopHtml = renderToStaticMarkup(
      createElement(OverviewCard, baseProps),
    )
    expect(desktopHtml).toContain('width:520px')
    expect(desktopHtml).toContain('aria-label="Resize Overview panel"')
    expect(desktopHtml).toContain('vela-panel-resizer-floating')
    expect(desktopHtml).toContain('aria-valuemin="340"')
    expect(desktopHtml).toContain('aria-valuenow="520"')

    // Overlay breakpoint (<= 980px): hides resizer and omits inline width
    installMockWindowWidth(980)
    const overlayHtml = renderToStaticMarkup(
      createElement(OverviewCard, baseProps),
    )
    expect(overlayHtml).not.toContain('<hr')
    expect(overlayHtml).not.toContain('width:520px')

    // Throwing localStorage renders a dismissible role="alert" banner inside OverviewCard
    installMockWindowWidth(1280)
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error('SecurityError: storage denied')
        },
        setItem: () => {},
        removeItem: () => {},
      },
    })
    const errHtml = renderToStaticMarkup(createElement(OverviewCard, baseProps))
    expect(errHtml).toContain('data-overview-storage-error="true"')
    expect(errHtml).toContain('role="alert"')
    expect(errHtml).toContain('SecurityError: storage denied')
    expect(errHtml).toContain('aria-label="Dismiss"')
  })
})

describe('Fix 4: Projects v2 Desktop motion & UI primitive alignment (app.md §3)', () => {
  test('velaFadeSlide omits exit by default, restores pointerEvents on animate when withExit=true, and collapses to 0ms under reduced motion', () => {
    const enterOnly = velaFadeSlide(false, { y: 6 })
    expect(enterOnly.initial).toEqual({ opacity: 0, y: 6 })
    expect(enterOnly.animate).toEqual({ opacity: 1, y: 0 })
    expect('exit' in enterOnly).toBe(false)

    const withExit = velaFadeSlide(false, { x: -6, exitX: -4, withExit: true })
    expect(withExit.animate).toEqual({
      opacity: 1,
      x: 0,
      pointerEvents: 'auto',
    })
    expect('exit' in withExit && withExit.exit).toMatchObject({
      opacity: 0,
      x: -4,
      pointerEvents: 'none',
    })

    const reduced = velaFadeSlide(true, { y: 6, withExit: true })
    expect(reduced.initial).toBe(false)
    expect(reduced.transition).toEqual(velaMotion.instant)
    expect('exit' in reduced && reduced.exit).toEqual({
      opacity: 0,
      pointerEvents: 'none',
      transition: velaMotion.instant,
    })

    // Non-interactive overlays (e.g. Library drag banner) can opt out of inline pointerEvents
    const nonInteractive = velaFadeSlide(false, {
      y: 6,
      exitY: 4,
      withExit: true,
      pointerEvents: false,
    })
    expect('pointerEvents' in nonInteractive.animate).toBe(false)
    expect(
      'exit' in nonInteractive &&
        nonInteractive.exit &&
        'pointerEvents' in nonInteractive.exit,
    ).toBe(false)
  })

  test('renderer/projects components render canonical motion markers without spin-class spinners', () => {
    const project = makeProject()
    const overviewHtml = renderToStaticMarkup(
      createElement(OverviewCard, {
        project,
        open: true,
        activeTab: 'threads',
        activeThreadId: null,
        fullscreenThreadId: null,
        threads: [makeThread()],
        terminalsByAddress: new Map(),
        todosByThreadId: {
          'th-agy-1': {
            completed: 1,
            total: 2,
            items: [{ id: '1', text: 'Check motion', status: 'completed' }],
          },
        },
        worktreeMetaById: new Map(),
        onTabChange: () => {},
        onSelectThread: () => {},
        onBackToThreads: () => {},
        onOpenFullscreen: () => {},
        onOpenNewThread: () => {},
        onClose: () => {},
      }),
    )
    expect(overviewHtml).toContain('data-overview-tab-indicator="true"')
    expect(overviewHtml).toContain('vela-collapsible')
    expect(overviewHtml).toContain('rotate-90')
    expect(overviewHtml).toContain('data-no-tactile="true"')
    expect(overviewHtml).not.toContain('animate-spin')

    const threadsHtml = renderToStaticMarkup(
      createElement(OverviewThreadsTab, {
        threads: [makeThread()],
        terminalsByAddress: new Map(),
        todosByThreadId: {},
        worktreeMetaById: new Map(),
        searchOpen: true,
        searchQuery: '',
        onSearchQueryChange: () => {},
        onOpenThread: () => {},
      }),
    )
    expect(threadsHtml).toContain('vela-collapsible')
    expect(threadsHtml).not.toContain('animate-spin')

    const libHtml = renderToStaticMarkup(
      createElement(OverviewLibraryTab, {
        project,
        threads: [],
        onOpenThread: () => {},
      }),
    )
    expect(libHtml).toContain('data-nav-pill="true"')
    expect(libHtml).not.toContain('animate-spin')

    const fwdHtml = renderToStaticMarkup(
      createElement(ProjectForwardedTurn, {
        item: { kind: 'forwarded_prompt', body: 'Run check' },
        messageId: 'm-fwd-1',
      }),
    )
    expect(fwdHtml).toContain('vela-collapsible')
    expect(fwdHtml).toContain('data-find-revealable="true"')
    expect(fwdHtml).toContain('hidden=""')
    expect(fwdHtml).not.toContain('animate-spin')
  })

  test('does not let an in-flight stale loadProjectDetail overwrite newly launched threads and syncs started threads from startAllProposedThreads/startProposedThread responses', async () => {
    let listener: ((ev: ProjectsBridgeEvent) => void) | null = null
    const project: ProjectRecord = {
      schemaVersion: 1,
      id: 'proj-vela-core',
      slug: 'vela-core',
      name: 'Vela Core',
      goal: '',
      repos: [],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'codex' },
      },
      useAccountMemory: true,
      p2pEnabled: false,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: false,
      archived: false,
      mainTerminalAddress: null,
      createdAt: 1,
      updatedAt: 1,
    }
    const th1 = makeThread({
      id: 'th-open-me',
      title: 'Open Me',
      status: 'working',
    })
    const th2 = makeThread({
      id: 'th-alpha',
      title: 'Immediate Alpha',
      status: 'working',
    })
    const th3 = makeThread({
      id: 'th-single',
      title: 'Single Start',
      status: 'working',
    })

    let infoCallCount = 0
    let resolveStaleInfo!: (val: {
      project: ProjectRecord
      instructions: string
      threads: ProjectThreadRef[]
      pendingProposals: ProjectThreadProposal[]
      pendingP2PApprovals: P2PApprovalRequest[]
      p2pGrants: []
    }) => void
    let serverThreads: ProjectThreadRef[] = []

    const bridge = {
      listProjects: async () => [project],
      info: async () => {
        infoCallCount += 1
        if (infoCallCount === 2) {
          return await new Promise((resolve) => {
            resolveStaleInfo = resolve
          })
        }
        return {
          project,
          instructions: '',
          threads: [...serverThreads],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      startAllProposedThreads: async () => {
        serverThreads = [th1, th2]
        return {
          proposal: {
            id: 'prop-batch',
            projectSlug: 'vela-core',
            status: 'resolved',
            items: [
              {
                id: 'i1',
                title: th1.title,
                status: 'started',
                threadId: th1.id,
              },
              {
                id: 'i2',
                title: th2.title,
                status: 'started',
                threadId: th2.id,
              },
            ],
            createdAt: 1,
            updatedAt: 2,
          },
          started: [{ thread: th1 }, { thread: th2 }],
          failed: [],
        }
      },
      startProposedThread: async () => {
        serverThreads = [th1, th2, th3]
        return {
          proposal: {
            id: 'prop-single',
            projectSlug: 'vela-core',
            status: 'resolved',
            items: [
              {
                id: 'i3',
                title: th3.title,
                status: 'started',
                threadId: th3.id,
              },
            ],
            createdAt: 3,
            updatedAt: 4,
          },
          launched: { thread: th3 },
        }
      },
      onEvent: (cb: (ev: ProjectsBridgeEvent) => void) => {
        listener = cb
        return () => {
          listener = null
        }
      },
    } as unknown as ProjectsBridge

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        vela: { projects: bridge },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    })

    startProjectsStore()
    await Bun.sleep(20)
    expect(
      getProjectsStoreSnapshot().detailsByKey['vela-core']?.threads,
    ).toEqual([])

    // Trigger an in-flight loadProjectDetail (call #2) that resolves with stale `threads: []`
    const staleLoad = loadProjectDetail('vela-core')

    // While call #2 is still in flight, live `thread_launched` arrives for th1
    serverThreads = [th1]
    listener!({
      type: 'thread_launched',
      projectSlug: 'vela-core',
      thread: th1,
    })
    expect(
      getProjectsStoreSnapshot().detailsByKey['vela-core']?.threads.map(
        (t) => t.id,
      ),
    ).toEqual(['th-open-me'])

    // Resolving call #2 with STALE empty threads must NOT clobber th1
    resolveStaleInfo({
      project,
      instructions: '',
      threads: [],
      pendingProposals: [],
      pendingP2PApprovals: [],
      p2pGrants: [],
    })
    await staleLoad
    expect(
      getProjectsStoreSnapshot().detailsByKey['vela-core']?.threads.map(
        (t) => t.id,
      ),
    ).toEqual(['th-open-me'])

    // startAllProposedThreads & startProposedThread sync returned threads immediately
    await startAllProposedThreads('vela-core', 'prop-batch')
    expect(
      getProjectsStoreSnapshot()
        .detailsByKey['vela-core']?.threads.map((t) => t.id)
        .sort(),
    ).toEqual(['th-alpha', 'th-open-me'])

    await startProposedThread('vela-core', 'prop-single', 'i3')
    expect(
      getProjectsStoreSnapshot()
        .detailsByKey['vela-core']?.threads.map((t) => t.id)
        .sort(),
    ).toEqual(['th-alpha', 'th-open-me', 'th-single'])

    stopProjectsStore()
  })
})
