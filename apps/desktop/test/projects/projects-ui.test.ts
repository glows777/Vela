import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import tokensJson from '../../design/tokens.json'
import { DisplaySegmentsView } from '../../src/renderer/components/display-segments-view.tsx'
import {
  buildHerdrSidebarModel,
  herdrActiveAgents,
  herdrNeedsYou,
} from '../../src/renderer/herdr/herdr-sidebar-model.ts'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { OverviewCard } from '../../src/renderer/projects/overview-card.tsx'
import { OverviewThreadsTab } from '../../src/renderer/projects/overview-threads.tsx'
import { P2PApprovalCard } from '../../src/renderer/projects/p2p-approval-card.tsx'
import {
  collectInlineCardIds,
  ProjectInlineContext,
  type ProjectInlineContextValue,
} from '../../src/renderer/projects/project-inline-context.tsx'
import {
  computeProjectThreadCounts,
  getProjectsStoreSnapshot,
  loadProjectDetail,
  mergeProjectStatusMark,
  resetProjectsStoreForTest,
  resolveEffectiveThreadStatus,
  resolveProjectSidebarStatusMark,
  resolveThreadStatusMark,
  setProjectOverviewOpen,
  startProjectsStore,
  stopProjectsStore,
} from '../../src/renderer/projects/projects-store.ts'
import { ProposeThreadsCard } from '../../src/renderer/projects/propose-threads-card.tsx'
import { SidebarProjects } from '../../src/renderer/projects/sidebar-projects.tsx'
import { ThreadDrilldown } from '../../src/renderer/projects/thread-drilldown.tsx'
import { projectMarkdownDisplaySegments } from '../../src/shared/display-projection/projector.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import {
  formatProposalItemSummary,
  type P2PApprovalRequest,
  PROJECT_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadProposal,
  type ProjectThreadRef,
  type ProjectThreadTodoSummary,
  stripMarkdownToPlainExcerpt,
} from '../../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'

const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  resetProjectsStoreForTest()
  applyLocalePreference('en', undefined, false)
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = Date.UTC(2026, 11, 27, 8, 0, 0)
  return {
    slug: 'vela-core',
    name: 'Vela Core',
    goal: 'Ship Projects v2 cleanly',
    repos: [
      {
        id: 'repo-1',
        path: '/Users/dev/codes/Vela',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    p2pEnabled: true,
    useAccountMemory: true,
    autoSleepIdle: true,
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeThread(
  id: string,
  overrides: Partial<ProjectThreadRef> = {},
): ProjectThreadRef {
  const now = Date.UTC(2026, 11, 27, 8, 5, 0)
  return {
    id,
    projectSlug: 'vela-core',
    title: `Thread ${id}`,
    terminalAddress: `local/t-${id}`,
    machine: null,
    engine: 'codex',
    status: 'working',
    pinned: false,
    branch: `feat/${id}`,
    worktreePath: `/tmp/wt/${id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'codex',
    name: address,
    title: address,
    labels: {},
    argv: ['codex'],
    cwd: '/tmp/wt',
    state: 'live',
    created_ms: Date.UTC(2026, 11, 27, 8, 0, 0),
    finished_ms: null,
    pid: 42,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'working', app: 'codex', msg: 'Running test suite' },
    status_ms: Date.UTC(2026, 11, 27, 8, 6, 0),
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Slice E2 static guardrails (<=800L, tokens, renderer isolation, zero emojis)', () => {
  test('every file in renderer/projects obeys <=800L, valid CSS tokens, no node/electron imports, and zero emojis', () => {
    const desktopRoot = resolve(import.meta.dir, '../..')
    const projectsDir = resolve(desktopRoot, 'src/renderer/projects')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = readdirSync(projectsDir).filter(
      (f) => f.endsWith('.ts') || f.endsWith('.tsx'),
    )
    expect(files.length).toBeGreaterThanOrEqual(15)

    for (const file of files) {
      const src = readFileSync(resolve(projectsDir, file), 'utf8')
      const lines = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lines).toBeLessThanOrEqual(800)
      for (const m of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
        expect(knownTokens.has(m[1]!.slice(2))).toBe(true)
      }
      expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
      // Zero emojis in UI source (ignore comments; check JSX/string literals)
      expect(src).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u)
    }

    // App.tsx & herdr-chat-view.tsx remain <= 800 lines
    for (const rel of [
      'src/renderer/app.tsx',
      'src/renderer/herdr/herdr-chat-view.tsx',
      'src/renderer/herdr/herdr-space-menu.tsx',
      'src/renderer/herdr/sidebar-agents.tsx',
    ]) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lines = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lines).toBeLessThanOrEqual(800)
    }
  })
})

describe('Herdr sidebar AGENTS exclusion of vela.project terminals', () => {
  test('filters project-owned terminals from AGENTS sidebar, Needs You, and Active Agents', () => {
    const standalone = makeTerminal('standalone-1', {
      title: 'Standalone Codex',
      status: { state: 'blocked', app: 'codex' },
      labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
    })
    const standaloneWorking = makeTerminal('standalone-2', {
      title: 'Standalone Working',
      status: { state: 'working', app: 'codex' },
      labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
    })
    const projectMain = makeTerminal('proj-main', {
      title: 'Project Main Coordinator',
      status: { state: 'blocked', app: 'claude' },
      labels: {
        'herdr.space': 'sp-1',
        'vela.gui': '1',
        [PROJECT_LABEL_KEY]: 'vela-core',
      },
    })
    const projectThread = makeTerminal('proj-thread-1', {
      title: 'Project Worker Thread',
      status: { state: 'working', app: 'codex' },
      labels: {
        'herdr.space': 'sp-1',
        'vela.gui': '1',
        [PROJECT_LABEL_KEY]: 'vela-core',
      },
    })

    const snap: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/h.sock',
      version: '0.1.24',
      coreName: 'default',
      features: [],
      terminals: [standalone, standaloneWorking, projectMain, projectThread],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }

    const model = buildHerdrSidebarModel(snap)
    const allAgents = [
      ...model.machines.flatMap((m) =>
        m.spaces.flatMap((s) => s.items.map((i) => i.terminal.address)),
      ),
      ...model.other.map((i) => i.terminal.address),
    ].sort()
    expect(allAgents).toEqual(['standalone-1', 'standalone-2'])
    expect(herdrNeedsYou(snap).map((t) => t.address)).toEqual(['standalone-1'])
    expect(herdrActiveAgents(snap).map((t) => t.address)).toEqual([
      'standalone-2',
    ])
  })
})

describe('Projects v2 client store lifecycle & empty-project auto-expand', () => {
  test('subscribes to onEvent, collapses Overview for empty projects, auto-expands on thread_launched, and cleans up with leaks=0', async () => {
    const emptyProj = makeProject({ slug: 'empty-proj', name: 'Empty Proj' })
    let listener: ((ev: ProjectsBridgeEvent) => void) | null = null
    let unsubCalls = 0
    const threads: ProjectThreadRef[] = []

    const bridge = {
      listProjects: async () => [emptyProj],
      info: async () => ({
        project: emptyProj,
        instructions: '',
        threads: [...threads],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: (cb: (ev: ProjectsBridgeEvent) => void) => {
        listener = cb
        return () => {
          unsubCalls += 1
          listener = null
        }
      },
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    startProjectsStore()
    await Bun.sleep(20)

    let snap = getProjectsStoreSnapshot()
    expect(snap.ready).toBe(true)
    expect(snap.projects.map((p) => p.slug)).toEqual(['empty-proj'])
    // Empty project starts with Overview collapsed
    expect(snap.overviewOpenByKey['empty-proj']).toBe(false)

    // Launch a thread -> store auto-expands Overview
    const spawned = makeThread('t1', {
      projectSlug: 'empty-proj',
      status: 'working',
    })
    threads.push(spawned)
    listener?.({
      type: 'thread_launched',
      projectSlug: 'empty-proj',
      thread: spawned,
    })

    snap = getProjectsStoreSnapshot()
    expect(snap.overviewOpenByKey['empty-proj']).toBe(true)
    expect(snap.detailsByKey['empty-proj']?.threads.map((t) => t.id)).toEqual([
      't1',
    ])

    // Explicit user toggle closes Overview
    setProjectOverviewOpen('empty-proj', false)
    expect(getProjectsStoreSnapshot().overviewOpenByKey['empty-proj']).toBe(
      false,
    )

    // Effective status derives waiting_human when live Herdr terminal asks for input
    const waitingTerm = makeTerminal('local/t-t1', {
      status: { state: 'blocked', app: 'codex' },
    })
    expect(resolveEffectiveThreadStatus(spawned, waitingTerm)).toBe(
      'waiting_human',
    )
    expect(computeProjectThreadCounts([spawned], [waitingTerm], 1)).toEqual({
      waiting: 2,
      working: 0,
      ready: 0,
      done: 0,
    })

    // Unsubscribe cleans up cleanly (`leaks=0`)
    stopProjectsStore()
    expect(unsubCalls).toBe(1)
    expect(listener).toBeNull()
  })

  test('loadProjectDetail keeps actionable failed proposals in resolvedProposalsByKey without polluting pendingProposals and prunes stale failed entries on refresh', async () => {
    const proj = makeProject({ slug: 'fail-proj', name: 'Fail Proj' })
    const now = Date.UTC(2026, 11, 31, 4, 0, 0)
    const failedProposal: ProjectThreadProposal = {
      id: 'prop-failed',
      projectSlug: 'fail-proj',
      createdAt: now,
      status: 'resolved',
      items: [
        {
          index: 0,
          title: 'Retryable slice',
          prompt: 'Retry me',
          status: 'failed',
          error: 'git worktree failed',
        },
      ],
    }
    const pendingProposal: ProjectThreadProposal = {
      id: 'prop-pending',
      projectSlug: 'fail-proj',
      createdAt: now + 1,
      status: 'pending',
      items: [
        {
          index: 0,
          title: 'Pending slice',
          prompt: 'Start me',
          status: 'pending',
        },
      ],
    }
    let currentProposals: ProjectThreadProposal[] = [failedProposal]

    const bridge = {
      listProjects: async () => [proj],
      info: async () => ({
        project: proj,
        instructions: '',
        threads: [],
        pendingProposals: [...currentProposals],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    await loadProjectDetail('fail-proj')
    let snap = getProjectsStoreSnapshot()
    expect(snap.detailsByKey['fail-proj']?.pendingProposals).toEqual([])
    expect(snap.overviewOpenByKey['fail-proj']).toBe(false)
    expect(
      snap.resolvedProposalsByKey['fail-proj']?.['prop-failed']?.items[0]
        ?.error,
    ).toBe('git worktree failed')

    // Refresh after failed item is cleared and a new pending proposal arrives
    currentProposals = [pendingProposal]
    await loadProjectDetail('fail-proj')
    snap = getProjectsStoreSnapshot()
    expect(
      snap.detailsByKey['fail-proj']?.pendingProposals.map((p) => p.id),
    ).toEqual(['prop-pending'])
    expect(
      snap.resolvedProposalsByKey['fail-proj']?.['prop-failed'],
    ).toBeUndefined()
  })
})

describe('Projects v2 UI components & anti-regression redlines (en + zh-Hans)', () => {
  test('OverviewThreadsTab has ZERO greeting hero block, 4 groups with Done collapsed, and conditional native Todo pill only when non-null', () => {
    const waitingThread = makeThread('w1', {
      title: 'Fix P2P Lock',
      status: 'waiting_human',
      engine: 'claude',
    })
    const workingWithTodo = makeThread('wk1', {
      title: 'Build Desktop UI',
      status: 'working',
      engine: 'codex',
    })
    const workingNoTodo = makeThread('wk2', {
      title: 'Verify Dark Mono',
      status: 'working',
      engine: 'pi',
    })
    const readyThread = makeThread('rd1', {
      title: 'Sync Docs',
      status: 'ready_for_review',
      engine: 'vela',
    })
    const doneThread = makeThread('dn1', {
      title: 'Land E1 Bridge',
      status: 'done',
      engine: 'codex',
    })

    const todo: ProjectThreadTodoSummary = {
      completed: 2,
      total: 3,
      items: [
        { id: '1', text: 'Wire store', status: 'completed' },
        { id: '2', text: 'Render inline pills', status: 'completed' },
        { id: '3', text: 'Run E2E', status: 'in_progress' },
      ],
    }

    const htmlEn = renderToStaticMarkup(
      createElement(OverviewThreadsTab, {
        threads: [
          waitingThread,
          workingWithTodo,
          workingNoTodo,
          readyThread,
          doneThread,
        ],
        terminalsByAddress: new Map(),
        todosByThreadId: {
          wk1: todo,
          wk2: null,
        },
        worktreeMetaById: new Map([
          [
            'rd1',
            {
              isGitRepo: true,
              isWorktree: true,
              branchName: 'feat/rd1',
              defaultBranch: 'main',
              dirty: false,
              dirtyCount: 0,
              unpushedCount: 0,
              landed: false,
              pr: {
                number: 1254,
                title: 'Sync Docs',
                state: 'OPEN',
                isDraft: false,
                url: 'https://github.com/glows777/Vela/pull/1254',
                ci: 'passing',
                headRefName: 'feat/rd1',
                baseRefName: 'main',
              },
            },
          ],
        ]),
        searchOpen: false,
        searchQuery: '',
        onSearchQueryChange: () => {},
        onOpenThread: () => {},
      }),
    )

    // Anti-Regression #1: NO Welcome back greeting / hero summary block!
    expect(htmlEn).not.toContain('Welcome back')
    expect(htmlEn).toContain('data-thread-group="waiting_human"')
    expect(htmlEn).toContain('data-thread-group="working"')
    expect(htmlEn).toContain('data-thread-group="ready_for_review"')
    expect(htmlEn).toContain('data-thread-group="done"')
    // Done group is collapsed by default (aria-expanded="false", child not rendered)
    expect(htmlEn).toContain(
      'aria-expanded="false" data-thread-group-toggle="done"',
    )
    expect(htmlEn).not.toContain('Land E1 Bridge')
    // Native Todo pill rendered ONLY for wk1 (non-null), ZERO placeholder for wk2 (null)
    expect(htmlEn).toContain('data-thread-todo-pill="wk1"')
    expect(htmlEn).toContain('2/3')
    expect(htmlEn).not.toContain('data-thread-todo-pill="wk2"')
    // PR badge rendered for ready thread
    expect(htmlEn).toContain('data-thread-pr-pill="1254"')

    // zh-Hans bilingual check
    applyLocalePreference('zh-Hans', undefined, false)
    const htmlZh = renderToStaticMarkup(
      createElement(OverviewThreadsTab, {
        threads: [waitingThread, workingWithTodo, readyThread, doneThread],
        terminalsByAddress: new Map(),
        todosByThreadId: { wk1: todo },
        worktreeMetaById: new Map(),
        searchOpen: false,
        searchQuery: '',
        onSearchQueryChange: () => {},
        onOpenThread: () => {},
      }),
    )
    expect(htmlZh).toContain('等待确认')
    expect(htmlZh).toContain('执行中')
    expect(htmlZh).toContain('待审阅')
    expect(htmlZh).toContain('已完成')
  })

  test('ThreadDrilldown is pure conversation with ZERO engine/host/branch or Chat|Diff|Terminal sub-bar', () => {
    const thread = makeThread('t-drill', {
      title: 'Audit Security',
      engine: 'claude',
      branch: 'feat/audit-sec',
    })
    const html = renderToStaticMarkup(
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

    // Breadcrumb `Threads › Audit Security` + Messages composer + [Messages | Session] + Full session button
    expect(html).toContain('data-thread-drilldown-back="true"')
    expect(html).toContain('Audit Security')
    expect(html).toContain('Message this thread…')
    expect(html).toContain('data-project-mode-switch="thread:t-drill"')
    expect(html).toContain('Full session')
    // Anti-Regression #3: ZERO engine · host · branch or [Chat | Diff | Terminal] sub-bar!
    expect(html).not.toContain('feat/audit-sec')
    expect(html).not.toContain('>Diff<')
    expect(html).not.toContain('>Terminal<')
    expect(html).not.toContain('data-thread-native-todo')

    const sessionHtml = renderToStaticMarkup(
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
    expect(sessionHtml).toContain('Steer this thread…')
  })

  test('OverviewCard renders strictly 3 underline tabs (Threads, Library, Routines) with E3 mount slots', () => {
    const project = makeProject()
    const html = renderToStaticMarkup(
      createElement(OverviewCard, {
        project,
        open: true,
        activeTab: 'threads',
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
      }),
    )
    expect(html).toContain('data-overview-tab="threads"')
    expect(html).toContain('data-overview-tab="library"')
    expect(html).toContain('data-overview-tab="routines"')
    expect(html).not.toContain('Welcome back')
  })

  test('consumes H1 host-projected CanonicalDisplaySegment for inline pills, batch proposals, and 3-button P2P cards with zero duplicate regex parsers', () => {
    const thread = makeThread('th-1', {
      title: 'Auth Refactor',
      status: 'waiting_human',
    })
    const proposal: ProjectThreadProposal = {
      id: 'prop-1',
      projectSlug: 'vela-core',
      summary: 'Split UI work into 2 parallel slices',
      status: 'pending',
      items: [
        {
          id: 'item-1',
          title: 'Sidebar Integration',
          prompt: 'Build single-row PROJECTS list',
          engine: 'claude',
          status: 'pending',
        },
        {
          id: 'item-2',
          title: 'Overview Rail',
          prompt: 'Build 4-state Threads rail',
          engine: 'codex',
          status: 'pending',
        },
      ],
      createdAt: Date.UTC(2026, 11, 27, 8, 0, 0),
      updatedAt: Date.UTC(2026, 11, 27, 8, 0, 0),
    }
    const p2pReq: P2PApprovalRequest = {
      id: 'p2p-1',
      fromProjectSlug: 'vela-core',
      toProjectSlug: 'vela-website',
      mode: 'ask',
      body: 'Ready to sync Projects v2 docs?',
      status: 'pending',
      createdAt: Date.UTC(2026, 11, 27, 8, 0, 0),
    }

    const md = [
      'Waiting on [[thread:th-1|Auth Refactor]] before merging.',
      '',
      '```vela-project-propose',
      JSON.stringify({
        proposalId: 'prop-1',
        items: [
          { itemId: 'item-1', title: 'Sidebar Integration', prompt: 'Build' },
        ],
      }),
      '```',
      '',
      '```vela-project-p2p',
      JSON.stringify({
        requestId: 'p2p-1',
        fromProject: 'vela-core',
        toProject: 'vela-website',
        mode: 'ask',
        body: 'Ready to sync Projects v2 docs?',
      }),
      '```',
    ].join('\n')

    const projected = projectMarkdownDisplaySegments(md, {
      baseId: 'test-main',
      streaming: false,
    })
    const ids = collectInlineCardIds([
      { displaySegments: projected.displaySegments },
    ])
    expect(ids.inlineProposalIds.has('prop-1')).toBe(true)
    expect(ids.inlineP2PIds.has('p2p-1')).toBe(true)

    const ctxValue: ProjectInlineContextValue = {
      projectSlug: 'vela-core',
      projectName: 'Vela Core',
      projectNameBySlug: new Map([
        ['vela-core', 'Vela Core'],
        ['vela-website', 'Vela Website'],
      ]),
      defaultThreadEngine: 'codex',
      activeThreadId: 'th-1',
      threadsById: new Map([[thread.id, thread]]),
      effectiveStatusById: new Map([[thread.id, 'waiting_human']]),
      proposalsById: new Map([[proposal.id, proposal]]),
      p2pById: new Map([[p2pReq.id, p2pReq]]),
      onOpenThread: () => {},
      onStartProposalItem: async () => {},
      onDismissProposalItem: async () => {},
      onStartAllProposal: async () => {},
      onResolveP2P: async () => {},
    }

    const html = renderToStaticMarkup(
      createElement(
        ProjectInlineContext.Provider,
        { value: ctxValue },
        createElement(DisplaySegmentsView, {
          segments: projected.displaySegments,
        }),
      ),
    )

    expect(html).toContain('data-project-thread-pill="th-1"')
    expect(html).toContain('data-thread-status="waiting_human"')
    expect(html).toContain('data-thread-status-mark="blocked"')
    expect(html).toContain('data-status-mark="blocked"')
    expect(html).toContain('data-active="true"')
    expect(html).toContain('data-propose-threads-card="prop-1"')
    expect(html).toContain('Start 2 threads')
    expect(html).toContain('data-p2p-approval-card="p2p-1"')
    expect(html).toContain('Allow once')
    expect(html).toContain('Always allow')
    expect(html).toContain('Deny')

    // Standalone settled P2P card renders calm resolved state with no buttons
    const settledHtml = renderToStaticMarkup(
      createElement(P2PApprovalCard, {
        request: { ...p2pReq, status: 'always_allowed' },
        fromName: 'Vela Core',
        toName: 'Vela Website',
        onResolve: async () => {},
      }),
    )
    expect(settledHtml).toContain('data-p2p-status="always_allowed"')
    expect(settledHtml).not.toContain('data-p2p-decision')

    // Standalone proposal card auto-collapses into a compact single-line settled strip when all items are started
    const startedProposalHtml = renderToStaticMarkup(
      createElement(ProposeThreadsCard, {
        proposal: {
          ...proposal,
          status: 'resolved',
          items: proposal.items.map((it) => ({
            ...it,
            status: 'started',
            threadId: `th-${it.id}`,
          })),
        },
        defaultEngine: 'codex',
        onStartItem: async () => {},
        onDismissItem: async () => {},
        onStartAll: async () => {},
        onOpenThread: () => {},
      }),
    )
    expect(startedProposalHtml).toContain(
      'data-proposal-settled-compact="true"',
    )
    expect(startedProposalHtml).toContain('Started 2 threads')
    expect(startedProposalHtml).toContain('data-proposal-open="th-item-1"')
    expect(startedProposalHtml).toContain(
      'data-proposal-toggle-details="prop-1"',
    )
    expect(startedProposalHtml).not.toContain('data-proposal-prompt-body')
  })

  test('formatProposalItemSummary & ProposeThreadsCard compact raw prompts, clamp long summaries, and disclose prompts on demand', () => {
    // Strips fenced code, inline backticks, bold, and stops before `##` sections
    const rawPrompt =
      'Refresh `glows777/vela-website` (**velab.si**) copy to align with `desktop-v0.17.3`. ## Scope & Rules 1. Inspect `src/i18n/ui.ts` and never use retired branding.'
    const excerpt = stripMarkdownToPlainExcerpt(rawPrompt)
    expect(excerpt).toBe(
      'Refresh glows777/vela-website (velab.si) copy to align with desktop-v0.17.3.',
    )
    expect(excerpt).not.toContain('## Scope')
    expect(excerpt).not.toContain('`')

    // Prefers explicit human-facing description over raw worker prompt
    expect(
      formatProposalItemSummary({
        description: 'Refresh tri-lingual site copy and anatomy pin.',
        prompt: rawPrompt,
      }),
    ).toBe('Refresh tri-lingual site copy and anatomy pin.')

    // Gracefully falls back to cleaned prompt excerpt when description is absent
    expect(formatProposalItemSummary({ prompt: rawPrompt })).toBe(excerpt)

    const longSummary =
      'Zero-conflict next-wave tracks ready to run in parallel alongside active PRs (#1395/#1397/#1398) and the 3 active threads covering website refresh and overdue health checks.'
    const compactProposal: ProjectThreadProposal = {
      id: 'prop-compact',
      projectSlug: 'vela-core',
      summary: longSummary,
      status: 'pending',
      createdAt: 1,
      updatedAt: 1,
      items: [
        {
          id: 'c1',
          title: 'Website copy refresh',
          prompt: rawPrompt,
          engine: { engine: 'agy' },
          branchName: 'docs/refresh-projects-v3-copy',
          status: 'pending',
        },
        {
          id: 'c2',
          title: 'Weekly health check',
          description: 'Read-only metrics and journey audit for 2026-12-31.',
          prompt: 'Run the full runbook and report findings.',
          engine: { engine: 'claude' },
          status: 'failed',
          error: 'Worktree branch already exists',
        },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(ProposeThreadsCard, {
        proposal: compactProposal,
        defaultEngine: 'codex',
        onStartItem: async () => {},
        onDismissItem: async () => {},
        onStartAll: async () => {},
        onOpenThread: () => {},
      }),
    )

    // Summary clamps to 1 line with an explicit toggle button and never forces mono prose
    expect(html).toContain('data-proposal-summary="true"')
    expect(html).toContain('line-clamp-1')
    expect(html).toContain('data-proposal-summary-toggle="prop-compact"')
    // Item 1 shows cleaned 1-line excerpt, NOT the raw `## Scope & Rules` wall
    expect(html).toContain('data-proposal-item-summary="c1"')
    expect(html).toContain(excerpt)
    expect(html).not.toContain('## Scope &amp; Rules')
    // Item 2 prefers explicit description and offers Retry on failed status
    expect(html).toContain(
      'Read-only metrics and journey audit for 2026-12-31.',
    )
    expect(html).toContain('Retry')
    expect(html).toContain('Worktree branch already exists')
    // Prompt disclosure chips exist, while prompt drawers stay collapsed by default
    expect(html).toContain('data-proposal-prompt-toggle="c1"')
    expect(html).toContain('data-proposal-prompt-toggle="c2"')
    expect(html).not.toContain('data-proposal-prompt-body="c1"')
    // Footer exposes both Dismiss all and Start 1 thread
    expect(html).toContain('data-proposal-dismiss-all="prop-compact"')
    expect(html).toContain('Start 1 thread')
  })

  test('resolveProjectSidebarStatusMark unifies priority (blocked > working > thinking > idle) via shared statusMarkOf and suppresses stuck done marks', () => {
    const tThinking = makeTerminal('local/th-think', {
      status: { state: 'working', app: 'claude' },
    })
    const tWorking = makeTerminal('local/th-work', {
      status: { state: 'working', app: 'codex', msg: 'Running bun test' },
    })
    const tBlocked = makeTerminal('local/th-block', {
      status: { state: 'blocked', app: 'claude', kind: 'permission' },
    })
    const tUnreadDone = makeTerminal('local/th-done', {
      turn: 4,
      labels: { 'herdr.seen': '0' },
      status: { state: 'done', app: 'codex' },
    })
    const tSubagentIdle = makeTerminal('local/th-sub', {
      status: { state: 'idle', app: 'claude' },
    })

    const thThink = makeThread('th-think', {
      terminalAddress: 'local/th-think',
      status: 'working',
    })
    const thWork = makeThread('th-work', {
      terminalAddress: 'local/th-work',
      status: 'working',
    })
    const thBlock = makeThread('th-block', {
      terminalAddress: 'local/th-block',
      status: 'working',
    })
    const thDoneUnread = makeThread('th-done', {
      terminalAddress: 'local/th-done',
      status: 'ready_for_review',
    })
    const thCold = makeThread('th-cold', {
      terminalAddress: 'local/th-cold',
      status: 'working',
    })
    const thSub = makeThread('th-sub', {
      terminalAddress: 'local/th-sub',
      status: 'ready_for_review',
    })

    // Priority: blocked > working > thinking > null
    expect(
      resolveProjectSidebarStatusMark(
        [thThink, thWork, thBlock],
        [tThinking, tWorking, tBlocked],
      ),
    ).toBe('blocked')
    expect(
      resolveProjectSidebarStatusMark([thThink, thWork], [tThinking, tWorking]),
    ).toBe('working')
    expect(resolveProjectSidebarStatusMark([thThink], [tThinking])).toBe(
      'thinking',
    )
    // Cold-start thread without live terminal detail falls back to thinking (3x3 halftone matrix).
    expect(resolveProjectSidebarStatusMark([thCold], [])).toBe('thinking')
    // Pending P2P approval forces blocked even when all threads are idle.
    expect(resolveProjectSidebarStatusMark([], [], 1)).toBe('blocked')
    // Main terminal status participates when no child thread has higher priority.
    expect(
      resolveProjectSidebarStatusMark([], [tWorking], 0, 'local/th-work'),
    ).toBe('working')
    expect(
      resolveProjectSidebarStatusMark([], [tThinking], 0, 'local/th-think'),
    ).toBe('thinking')
    // Active background subagents surface working via shared statusMarkOf context.
    expect(
      resolveProjectSidebarStatusMark([thSub], [tSubagentIdle], 0, undefined, {
        activeSubagents: {
          'local/th-sub': {
            count: 1,
            updatedAt: 1_798_000_000_000,
            items: [],
          },
        },
      }),
    ).toBe('working')
    // Unread herdr.seen on idle/done Project terminals never produces a stuck checkmark.
    expect(resolveThreadStatusMark(thDoneUnread, tUnreadDone)).toBeNull()
    expect(
      resolveProjectSidebarStatusMark(
        [thDoneUnread],
        [tUnreadDone],
        0,
        'local/th-done',
      ),
    ).toBeNull()
    expect(mergeProjectStatusMark('thinking', 'working')).toBe('working')
    expect(mergeProjectStatusMark('working', 'blocked')).toBe('blocked')
  })

  test('OverviewThreadsTab renders compact Pack A StatusMark on active/waiting threads and stays quiet on settled rows', () => {
    const thWait = makeThread('ow-wait', {
      terminalAddress: 'local/ow-wait',
      status: 'waiting_human',
    })
    const thWork = makeThread('ow-work', {
      terminalAddress: 'local/ow-work',
      status: 'working',
    })
    const thThink = makeThread('ow-think', {
      terminalAddress: 'local/ow-think',
      status: 'working',
    })
    const thReady = makeThread('ow-ready', {
      terminalAddress: 'local/ow-ready',
      status: 'ready_for_review',
    })
    const termWork = makeTerminal('local/ow-work', {
      status: { state: 'working', app: 'codex', msg: 'Running tests' },
    })
    const termThink = makeTerminal('local/ow-think', {
      status: { state: 'working', app: 'claude' },
    })

    const html = renderToStaticMarkup(
      createElement(OverviewThreadsTab, {
        threads: [thWait, thWork, thThink, thReady],
        terminalsByAddress: new Map([
          [termWork.address, termWork],
          [termThink.address, termThink],
        ]),
        todosByThreadId: {},
        worktreeMetaById: new Map(),
        searchOpen: false,
        searchQuery: '',
        onSearchQueryChange: () => {},
        onOpenThread: () => {},
      }),
    )

    expect(html).toContain(
      'data-thread-row="ow-wait" data-thread-status-mark="blocked"',
    )
    expect(html).toContain(
      'data-thread-row="ow-work" data-thread-status-mark="working"',
    )
    expect(html).toContain(
      'data-thread-row="ow-think" data-thread-status-mark="thinking"',
    )
    expect(html).toContain(
      'data-thread-row="ow-ready" data-thread-status-mark="idle"',
    )
    expect(html).toContain('data-status-mark="blocked"')
    expect(html).toContain('data-status-mark="working"')
    expect(html).toContain('data-status-mark="thinking"')
  })

  test('SidebarProjects renders strictly 1 row per project with unified Pack A StatusMark (matching SidebarAgentRow) and accessible labels', async () => {
    const pWait = makeProject({ slug: 'p-wait', name: 'Alpha' })
    const pWork = makeProject({ slug: 'p-work', name: 'Beta' })
    const pThink = makeProject({ slug: 'p-think', name: 'Delta' })
    const pIdle = makeProject({ slug: 'p-idle', name: 'Gamma' })

    const bridge = {
      listProjects: async () => [pWait, pWork, pThink, pIdle],
      info: async ({ projectSlug }: { projectSlug: string }) => ({
        project:
          projectSlug === 'p-wait'
            ? pWait
            : projectSlug === 'p-work'
              ? pWork
              : projectSlug === 'p-think'
                ? pThink
                : pIdle,
        instructions: '',
        threads:
          projectSlug === 'p-wait'
            ? [
                makeThread('w1', {
                  projectSlug: 'p-wait',
                  terminalAddress: 'local/t-w1',
                  status: 'waiting_human',
                }),
              ]
            : projectSlug === 'p-work'
              ? [
                  makeThread('wk1', {
                    projectSlug: 'p-work',
                    terminalAddress: 'local/t-wk1',
                    status: 'working',
                  }),
                ]
              : projectSlug === 'p-think'
                ? [
                    makeThread('tk1', {
                      projectSlug: 'p-think',
                      terminalAddress: 'local/t-tk1',
                      status: 'working',
                    }),
                  ]
                : [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    startProjectsStore()
    await Bun.sleep(20)
    delete (globalThis as { window?: unknown }).window

    const liveWorkTerm = makeTerminal('local/t-wk1', {
      status: { state: 'working', app: 'codex', msg: 'Running tests' },
    })
    const liveThinkTerm = makeTerminal('local/t-tk1', {
      status: { state: 'working', app: 'claude' },
    })

    const html = renderToStaticMarkup(
      createElement(SidebarProjects, {
        current: 'project:p-wait',
        showJumpBadges: false,
        herdrTerminals: [liveWorkTerm, liveThinkTerm],
        onSelectProject: () => {},
        onNewProject: () => {},
      }),
    )

    const rowOf = (slug: string) => {
      const m = html.match(
        new RegExp(
          `<button[^>]*data-sidebar-project="${slug}"[^>]*>.*?</button>`,
        ),
      )
      expect(m).not.toBeNull()
      return m![0]
    }

    const waitRow = rowOf('p-wait')
    expect(waitRow).toContain('data-project-status-mark="blocked"')
    expect(waitRow).toContain('data-status-mark="blocked"')
    expect(waitRow).toContain('text-accent')
    expect(waitRow).toContain(
      'group-aria-[current=page]/nav-row:text-accent-ink',
    )
    expect(waitRow).toContain('1 waiting on you')

    const workRow = rowOf('p-work')
    expect(workRow).toContain('data-project-status-mark="working"')
    expect(workRow).toContain('data-status-mark="working"')
    expect(workRow).toContain('text-live-dot')
    expect(workRow).toContain('>Working<')

    const thinkRow = rowOf('p-think')
    expect(thinkRow).toContain('data-project-status-mark="thinking"')
    expect(thinkRow).toContain('data-status-mark="thinking"')
    expect(thinkRow).toContain('vela-thinking-mark')
    expect(thinkRow).toContain('>Thinking<')

    const idleRow = rowOf('p-idle')
    expect(idleRow).toContain('data-project-status-mark="idle"')
    expect(idleRow).not.toContain('data-status-mark=')

    // Legacy standalone dot and numeric waiting pill are retired
    expect(html).not.toContain('data-project-waiting-badge=')
    expect(html).not.toContain('data-project-working-dot=')
    // Child threads NEVER flattened into left sidebar
    expect(html).not.toContain('Thread w1')
    expect(html).not.toContain('Thread wk1')
    expect(html).not.toContain('Thread tk1')
  })
})
