import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { HerdrSleepingBar } from '../../src/renderer/herdr/herdr-finished-bar.tsx'
import { isBindableHerdrTerminal } from '../../src/renderer/herdr/herdr-transcript.tsx'
import { SidebarAgentRow } from '../../src/renderer/herdr/sidebar-agent-row.tsx'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { OverviewThreadsTab } from '../../src/renderer/projects/overview-threads.tsx'
import { NewProjectForm } from '../../src/renderer/projects/project-crud-dialogs.tsx'
import { ProjectWorkspacePage } from '../../src/renderer/projects/project-workspace-page.tsx'
import { wakeProjectThread } from '../../src/renderer/projects/projects-actions.ts'
import {
  applyProjectsBridgeEvent,
  computeProjectThreadCounts,
  getProjectsStoreSnapshot,
  loadProjectDetail,
  resetProjectsStoreForTest,
  startProjectsStore,
  totalProjectsWaitingCount,
} from '../../src/renderer/projects/projects-store.ts'
import { inspectProjectWorktreesForDelete } from '../../src/renderer/projects/projects-worktree-meta.ts'
import { ThreadDrilldown } from '../../src/renderer/projects/thread-drilldown.tsx'
import {
  shouldAutoWakeProjectThread,
  ThreadFullscreenDialog,
} from '../../src/renderer/projects/thread-fullscreen-dialog.tsx'
import { HerdrAutoSleepRow } from '../../src/renderer/settings/herdr-auto-sleep-row.tsx'
import { Dialog } from '../../src/renderer/ui/dialog.tsx'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import { buildHerdrSidebarTree } from '../../src/shared/herdr-projectors/sidebar-tree.ts'
import type {
  P2PGrant,
  ProjectRecord,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type { ProjectsBridge } from '../../src/shared/projects-bridge.ts'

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

function makeProject(slug: string, name: string): ProjectRecord {
  const now = Date.UTC(2026, 11, 27, 10, 0, 0)
  return {
    schemaVersion: 1,
    id: `proj-${slug}`,
    slug,
    name,
    goal: '',
    repos: [],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    useAccountMemory: true,
    p2pEnabled: true,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '',
    pinned: false,
    archived: false,
    mainTerminalAddress: null,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Project thread click-to-resume policy, Herdr auto-sleep UI & wakeProjectThread error surfacing', () => {
  test('auto-wakes closed/done/finished/sleeping/missing threads on open; leaves live non-sleeping threads as-is', () => {
    expect(shouldAutoWakeProjectThread({ thread: null })).toBe(false)

    // Closed / sleeping / missing `done` threads WITH intact worktree auto-resume when clicked
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't1', status: 'done' },
        terminal: undefined,
        sleeping: false,
      }),
    ).toBe(true)
    // Cleaned `done` threads (`worktreeCleanedAt` set) open history read-only WITHOUT auto-waking
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't1c', status: 'done', worktreeCleanedAt: 1_800_000_000 },
        terminal: undefined,
        sleeping: false,
      }),
    ).toBe(false)
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't1c', status: 'done', worktreeCleanedAt: 1_800_000_000 },
        terminal: { state: 'finished' },
        sleeping: true,
      }),
    ).toBe(false)
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't1', status: 'done' },
        terminal: { state: 'finished' },
        sleeping: false,
      }),
    ).toBe(true)
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't1', status: 'done' },
        terminal: { state: 'finished' },
        sleeping: true,
      }),
    ).toBe(true)

    // Finished terminal on ready_for_review thread also wakes cleanly on open
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't2', status: 'ready_for_review' },
        terminal: { state: 'finished' },
        sleeping: false,
      }),
    ).toBe(true)

    // Live non-sleeping terminal needs no wake
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't3', status: 'working' },
        terminal: { state: 'live' },
        sleeping: false,
      }),
    ).toBe(false)
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't3b', status: 'done' },
        terminal: { state: 'live' },
        sleeping: false,
      }),
    ).toBe(false)

    // Missing terminal (0-PTY reclaimed) or explicitly sleeping thread wakes
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't4', status: 'working' },
        terminal: undefined,
        sleeping: false,
      }),
    ).toBe(true)
    expect(
      shouldAutoWakeProjectThread({
        thread: { id: 't5', status: 'waiting_human' },
        terminal: { state: 'finished' },
        sleeping: true,
      }),
    ).toBe(true)
  })

  test('renders HerdrAutoSleepRow, sleeping sidebar indicator, sleeping chat bar, and keeps sleeping shell-in-place agents in Agents tree', () => {
    const settingsHtml = renderToStaticMarkup(
      createElement(HerdrAutoSleepRow, {
        value: 0,
        onChange: () => {},
      }),
    )
    expect(settingsHtml).toContain('data-settings-herdr-auto-sleep="true"')
    expect(settingsHtml).toContain('Auto-sleep idle agents')
    expect(settingsHtml).toContain('Off')

    const sleepingTerm: HerdrTerminal = {
      address: 't-sleep',
      machine: null,
      engine: 'zsh',
      name: null,
      title: 'Sleepy Agy',
      labels: {},
      argv: ['/bin/zsh', '-l'],
      cwd: '/workspace/app',
      state: 'live',
      created_ms: 1000,
      finished_ms: null,
      pid: 10,
      parent: null,
      cols: 80,
      rows: 24,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: false,
      status: null,
      status_ms: 1000,
      records: {},
      foreground: {
        pid: 10,
        name: 'zsh',
        argv: ['/bin/zsh', '-li'],
        cwd: '/workspace/app',
      },
      first_message: null,
      template: null,
      identity: '',
    }
    const snap: Omit<HerdrSnapshot, 'sidebarTree'> = {
      connection: 'connected',
      socketPath: '/tmp/hc.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [sleepingTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      sleeping: {
        't-sleep': {
          agent: 'agy',
          sessionId: '11111111-2222-3333-4444-555555555555',
          sleptAtMs: 2000,
          resting: false,
        },
      },
    }
    const tree = buildHerdrSidebarTree(snap)
    const spaceItems = tree.machines[0]?.spaces[0]?.items ?? []
    expect(spaceItems).toHaveLength(1)
    expect(spaceItems[0]?.kind).toBe('agent')
    expect(spaceItems[0]?.engineTag).toBe('agy')
    expect(
      isBindableHerdrTerminal(sleepingTerm, snap.sleeping?.['t-sleep']),
    ).toBe(true)
    expect(isBindableHerdrTerminal(sleepingTerm)).toBe(false)

    const rowHtml = renderToStaticMarkup(
      createElement(SidebarAgentRow, {
        item: {
          terminal: sleepingTerm,
          kind: 'agent',
          title: 'Sleepy Agy',
          engineTag: 'agy',
          tone: 'idle',
          statusMark: null,
          pinned: false,
          depth: 0,
          paneDepth: 0,
        },
        current: '',
        isMuted: false,
        isSleeping: true,
        hasDraft: false,
        showJumpBadges: false,
        onSelect: () => {},
        onContextMenu: () => {},
      }),
    )
    expect(rowHtml).toContain('data-sleeping="true"')
    expect(rowHtml).toContain('data-sleeping-indicator="true"')

    const barHtml = renderToStaticMarkup(
      createElement(HerdrSleepingBar, { terminal: sleepingTerm }),
    )
    expect(barHtml).toContain('data-herdr-sleeping-bar="t-sleep"')
    expect(barHtml).toContain('Wake')
  })

  test('wakeProjectThread throws actionable error on { woken: false, reason } without triggering loadProjectDetail loop', async () => {
    let infoCalls = 0
    let wakeCalls = 0
    const bridge = {
      wakeThread: async () => {
        wakeCalls += 1
        return { woken: false, reason: 'no_session' }
      },
      info: async () => {
        infoCalls += 1
        throw new Error('should not be called when woken === false')
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    await expect(wakeProjectThread('vela-core', 'th-missing')).rejects.toThrow(
      /no_session/,
    )
    expect(wakeCalls).toBe(1)
    expect(infoCalls).toBe(0)
  })
})

describe('Fail-loud error surfacing & bilateral P2P grant cache', () => {
  test('persists initial loadProjectDetail error, renders Retry in ProjectWorkspacePage fallback, and clears on retry success', async () => {
    let shouldFail = true
    const proj = makeProject('alpha', 'Alpha')

    const bridge = {
      listProjects: async () => [],
      info: async ({ projectSlug }: { projectSlug: string }) => {
        if (shouldFail) throw new Error(`disk read failed for ${projectSlug}`)
        return {
          project: proj,
          instructions: '',
          threads: [],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    const failed = await loadProjectDetail('alpha')
    expect(failed).toBeNull()
    expect(getProjectsStoreSnapshot().detailErrorsByKey.alpha).toContain(
      'disk read failed for alpha',
    )

    // ProjectWorkspacePage renders explicit error + Retry instead of spinning forever
    const html = renderToStaticMarkup(
      createElement(ProjectWorkspacePage, {
        slug: 'alpha',
        sidebarCollapsed: false,
        isMac: true,
      }),
    )
    expect(html).toContain('data-project-load-error="alpha"')
    expect(html).toContain('disk read failed for alpha')
    expect(html).toContain('data-project-retry-btn="alpha"')

    // Retrying clears the error once info succeeds
    shouldFail = false
    const loaded = await loadProjectDetail('alpha')
    expect(loaded?.project.slug).toBe('alpha')
    expect(getProjectsStoreSnapshot().detailErrorsByKey.alpha).toBeUndefined()
  })

  test('p2p_approval_resolved with bilateral grant updates p2pGrants on BOTH cached projects', async () => {
    const projA = makeProject('proj-a', 'Project A')
    const projB = makeProject('proj-b', 'Project B')
    const bridge = {
      listProjects: async () => [projA, projB],
      info: async ({ projectSlug }: { projectSlug: string }) => ({
        project: projectSlug === 'proj-a' ? projA : projB,
        instructions: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }
    startProjectsStore()
    await Bun.sleep(20)

    const grant: P2PGrant = {
      key: 'proj-a::proj-b',
      projects: ['proj-a', 'proj-b'],
      grantedAt: Date.UTC(2026, 11, 27, 10, 5, 0),
    }
    applyProjectsBridgeEvent({
      type: 'p2p_approval_resolved',
      request: {
        id: 'p2p-bi-1',
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        mode: 'ask',
        body: 'Sync schema?',
        status: 'always_allowed',
        createdAt: Date.UTC(2026, 11, 27, 10, 4, 0),
      },
      grant,
    })

    const snap = getProjectsStoreSnapshot()
    expect(snap.detailsByKey['proj-a']?.p2pGrants).toEqual([grant])
    expect(snap.detailsByKey['proj-b']?.p2pGrants).toEqual([grant])
  })

  test('projects store surfaces bridge failures loudly and ThreadDrilldown renders safely', async () => {
    const failingBridge = {
      listProjects: async () => {
        throw new Error('projects bridge offline')
      },
      info: async () => {
        throw new Error('detail fetch rejected')
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge
    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: failingBridge },
    }
    startProjectsStore()
    await Bun.sleep(20)
    expect(getProjectsStoreSnapshot().error).toContain(
      'projects bridge offline',
    )

    await expect(loadProjectDetail('alpha')).resolves.toBeNull()

    delete (globalThis as { window?: unknown }).window
    const html = renderToStaticMarkup(
      createElement(ThreadDrilldown, {
        projectSlug: 'alpha',
        thread: {
          id: 'th-err-1',
          title: 'Error Check',
          terminalAddress: 'local/t-err-1',
          machine: null,
          engine: 'codex',
          status: 'working',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
        todoSummary: null,
        fullscreenOpen: false,
        onBack: () => {},
        onCloseOverview: () => {},
        onOpenFullscreen: () => {},
      }),
    )
    expect(html).toContain('data-project-thread-drilldown="th-err-1"')
  })

  test('inspectProjectWorktreesForDelete surfaces SSH/bridge failures instead of falsely reporting clean', async () => {
    const thread: ProjectThreadRef = {
      id: 'th-ssh-1',
      title: 'Remote Worker',
      terminalAddress: 'devbox/proj-alpha-th-ssh-1',
      machine: 'devbox',
      engine: 'codex',
      status: 'working',
      pinned: false,
      branch: 'feat/remote',
      worktreePath: '/srv/wt/alpha/th-ssh-1',
      createdAt: 1,
      updatedAt: 1,
    }
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        herdr: {
          inspectWorktree: async () => {
            throw new Error('ssh host devbox unreachable')
          },
        },
      },
    }
    const failedResults = await inspectProjectWorktreesForDelete([thread])
    expect(failedResults).toHaveLength(1)
    expect(failedResults[0]?.inspection).toBeNull()
    expect(failedResults[0]?.error).toContain('ssh host devbox unreachable')

    ;(globalThis as { window?: unknown }).window = { vela: {} }
    const unavailableResults = await inspectProjectWorktreesForDelete([thread])
    expect(unavailableResults[0]?.error).toContain('unavailable')
  })

  test('blocked/errored Main Coordinators count toward project and global waiting badges', async () => {
    const proj = {
      ...makeProject('alpha', 'Alpha'),
      mainTerminalAddress: 'local/proj-alpha-main',
    }
    const mainTerm = {
      address: 'local/proj-alpha-main',
      state: 'live',
      status: { state: 'blocked', app: 'claude' },
      labels: { 'vela.project': 'alpha' },
    } as unknown as HerdrTerminal

    expect(
      computeProjectThreadCounts([], [mainTerm], 0, 'local/proj-alpha-main'),
    ).toEqual({ waiting: 1, working: 0, ready: 0, done: 0 })

    const workingMain = {
      ...mainTerm,
      status: { state: 'working', app: 'claude' },
    } as unknown as HerdrTerminal
    expect(
      computeProjectThreadCounts([], [workingMain], 0, 'local/proj-alpha-main'),
    ).toEqual({ waiting: 0, working: 1, ready: 0, done: 0 })

    const bridge = {
      listProjects: async () => [proj],
      info: async () => ({
        project: proj,
        instructions: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge
    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }
    startProjectsStore()
    await Bun.sleep(20)
    expect(
      totalProjectsWaitingCount(getProjectsStoreSnapshot(), [mainTerm]),
    ).toBe(1)
  })

  test('NewProjectForm renders clean local and remote host controls', () => {
    delete (globalThis as { window?: unknown }).window
    const localHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true, onOpenChange: () => {} },
        createElement(NewProjectForm, {
          open: true,
          onOpenChange: () => {},
          onCreated: () => {},
        }),
      ),
    )
    expect(localHtml).toContain('data-new-project-form="true"')
    expect(localHtml).toContain('data-new-project-host="local"')
    expect(localHtml).toContain('id="proj-name"')

    const remoteHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true, onOpenChange: () => {} },
        createElement(NewProjectForm, {
          open: true,
          targetHostId: 'host-studio',
          onOpenChange: () => {},
          onCreated: () => {},
        }),
      ),
    )
    expect(remoteHtml).toContain('data-new-project-host="host-studio"')
    expect(remoteHtml).toContain('data-new-project-host-pill="host-studio"')
  })

  test('Cleaned Done threads render Reopen + calm inline hint (en + zh-Hans), skip delete inspection, and expose Done manual cleanup', async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const cleanedThread: ProjectThreadRef = {
      id: 'thr-cleaned',
      title: 'Cleaned Task',
      terminalAddress: 'local/t-cleaned',
      machine: null,
      engine: 'codex',
      status: 'done',
      pinned: false,
      worktreePath: '/Users/dev/.vela/herdr-worktrees/demo-cleaned',
      branch: 'feat/cleaned',
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
      worktreeCleanedAt: now,
    }
    const uncleanedDoneThread: ProjectThreadRef = {
      ...cleanedThread,
      id: 'thr-uncleaned',
      title: 'Intact Done Task',
      terminalAddress: 'local/t-uncleaned',
      worktreePath: '/Users/dev/.vela/herdr-worktrees/demo-intact',
      worktreeCleanedAt: undefined,
    }

    // inspectProjectWorktreesForDelete skips already-cleaned threads and deduplicates shared paths
    let inspectCalls = 0
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        herdr: {
          inspectWorktree: async ({
            worktreePath,
          }: {
            worktreePath: string
          }) => {
            inspectCalls += 1
            return {
              machine: null,
              isGitRepo: true,
              isWorktree: true,
              repoRoot: '/repo',
              worktreePath,
              branchName: 'feat/shared',
              detached: false,
              defaultBranch: 'main',
              headSha: 'abc',
              dirty: false,
              dirtyCount: 0,
              stagedCount: 0,
              unstagedCount: 0,
              untrackedCount: 0,
              dirtyFiles: [],
              unpushedCount: 0,
              aheadOfDefaultCount: 0,
              landed: true,
              landedState: {
                landed: true,
                reason: 'ancestor',
                headSha: 'abc',
                baseRef: 'main',
                baseSha: 'abc',
                cached: false,
              },
              safeToRemove: true,
              warnings: [],
            }
          },
        },
      },
    }
    const skipRes = await inspectProjectWorktreesForDelete([cleanedThread])
    expect(skipRes).toEqual([])
    expect(inspectCalls).toBe(0)

    const dupThread: ProjectThreadRef = {
      ...uncleanedDoneThread,
      id: 'thr-dup-path',
      worktreePath: `${uncleanedDoneThread.worktreePath}/`,
    }
    const dedupRes = await inspectProjectWorktreesForDelete([
      uncleanedDoneThread,
      dupThread,
    ])
    expect(dedupRes).toHaveLength(1)
    expect(inspectCalls).toBe(1)

    // ThreadDrilldown: cleaned Done renders Reopen + calm hint (NO Resolve, NO Cleanup button)
    delete (globalThis as { window?: unknown }).window
    applyLocalePreference('en', undefined, false)
    const drillCleanedEn = renderToStaticMarkup(
      createElement(ThreadDrilldown, {
        projectSlug: 'demo',
        thread: cleanedThread,
        todoSummary: null,
        fullscreenOpen: false,
        onBack: () => {},
        onCloseOverview: () => {},
        onOpenFullscreen: () => {},
      }),
    )
    expect(drillCleanedEn).toContain('data-thread-reopen-btn="thr-cleaned"')
    expect(drillCleanedEn).toContain(
      'data-thread-worktree-cleaned-hint="thr-cleaned"',
    )
    expect(drillCleanedEn).toContain('data-thread-reopen-inline="thr-cleaned"')
    expect(drillCleanedEn).not.toContain('data-thread-resolve-btn=')
    expect(drillCleanedEn).not.toContain('data-thread-cleanup-worktree-btn=')

    // ThreadDrilldown: uncleaned Done renders BOTH Cleanup Worktree + Reopen buttons
    const drillIntact = renderToStaticMarkup(
      createElement(ThreadDrilldown, {
        projectSlug: 'demo',
        thread: uncleanedDoneThread,
        todoSummary: null,
        fullscreenOpen: false,
        onBack: () => {},
        onCloseOverview: () => {},
        onOpenFullscreen: () => {},
      }),
    )
    expect(drillIntact).toContain(
      'data-thread-cleanup-worktree-btn="thr-uncleaned"',
    )
    expect(drillIntact).toContain('data-thread-reopen-btn="thr-uncleaned"')
    expect(drillIntact).not.toContain('data-thread-worktree-cleaned-hint=')

    // ThreadFullscreenDialog: cleaned Done with no live terminal renders calm notice + Reopen CTA (zh-Hans)
    applyLocalePreference('zh-Hans', undefined, false)
    const fsZh = renderToStaticMarkup(
      createElement(ThreadFullscreenDialog, {
        projectSlug: 'demo',
        thread: cleanedThread,
        isMac: true,
        onClose: () => {},
      }),
    )
    expect(fsZh).toContain('data-fullscreen-worktree-cleaned="thr-cleaned"')
    expect(fsZh).toContain('data-fullscreen-reopen-cta="thr-cleaned"')
    expect(fsZh).toContain('重新打开')

    // OverviewThreadsTab omits cleanup button on working rows
    applyLocalePreference('en', undefined, false)
    const workingThread: ProjectThreadRef = {
      ...uncleanedDoneThread,
      id: 'thr-working',
      title: 'Working Task',
      status: 'working',
    }
    const overviewHtml = renderToStaticMarkup(
      createElement(OverviewThreadsTab, {
        threads: [workingThread, uncleanedDoneThread, cleanedThread],
        terminalsByAddress: new Map(),
        todosByThreadId: {},
        worktreeMetaById: new Map(),
        searchOpen: false,
        searchQuery: '',
        onSearchQueryChange: () => {},
        onOpenThread: () => {},
        onCleanupWorktree: () => {},
      }),
    )
    expect(overviewHtml).not.toContain('data-thread-row-cleanup="thr-working"')
  })
})
