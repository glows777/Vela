import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { ProjectRoutineCard } from '../../src/renderer/projects/overview-routines.tsx'
import { ProjectPendingUpdatesBar } from '../../src/renderer/projects/project-pending-updates-bar.tsx'
import { resolveInitialRoutineTarget } from '../../src/renderer/projects/project-routine-dialog.tsx'
import {
  dismissPendingMainUpdatesV2,
  startAllProposedThreadsV2,
  startProposedThreadV2,
  syncPendingMainUpdatesV2,
} from '../../src/renderer/projects/projects-actions.ts'
import { toggleProjectRoutineEnabled } from '../../src/renderer/projects/projects-resources-actions.ts'
import {
  getProjectsStoreSnapshot,
  resetProjectsStoreForTest,
  startProjectsStore,
  stopProjectsStore,
} from '../../src/renderer/projects/projects-store.ts'
import { ProposeThreadsCard } from '../../src/renderer/projects/propose-threads-card.tsx'
import {
  formatProjectUpdatesTrailer,
  normalizeUserTurnDisplay,
} from '../../src/shared/display-projection/plain-preview.ts'
import type {
  ProjectPendingMainUpdate,
  ProjectRecord,
  ProjectRoutine,
  ProjectThreadProposal,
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
  const now = Date.UTC(2026, 11, 28, 10, 0, 0)
  return {
    schemaVersion: 1,
    id: 'proj-vela-core',
    slug: 'vela-core',
    name: 'Vela Core',
    goal: 'Ship selective Main wake UI',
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
    autoSleepIdleThreads: true,
    worktreeSetupScript: '.vela/worktree-setup.sh',
    pinned: false,
    archived: false,
    mainTerminalAddress: 'local/main-vela-core',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makePendingUpdate(
  seq: number,
  threadId: string,
  threadTitle: string,
): ProjectPendingMainUpdate {
  return {
    seq,
    projectSlug: 'vela-core',
    threadId,
    threadTitle,
    status: 'ready_for_review',
    kind: 'completed',
    summary: `Finished ${threadTitle}`,
    updatedAt: Date.UTC(2026, 11, 28, 10, seq, 0),
  }
}

describe('Slice 3 UI: ProposeThreadsCard notifyMain toggle & actions', () => {
  test('renders Report to Main when done checkbox initialized from proposal.notifyMain in en and zh-Hans', () => {
    const baseProposal: ProjectThreadProposal = {
      id: 'prop-wake-1',
      projectSlug: 'vela-core',
      summary: 'Parallel worker batch',
      status: 'pending',
      items: [
        {
          id: 'item-1',
          title: 'Fix OAuth callback',
          prompt: 'Verify redirect host',
          status: 'pending',
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    }

    const uncheckedHtml = renderToStaticMarkup(
      createElement(ProposeThreadsCard, {
        proposal: baseProposal,
        onStartItem: async () => {},
        onDismissItem: async () => {},
        onStartAll: async () => {},
        onOpenThread: () => {},
      }),
    )
    expect(uncheckedHtml).toContain('data-proposal-notify-main="prop-wake-1"')
    expect(uncheckedHtml).toContain('Report to Main when done')
    expect(uncheckedHtml).not.toMatch(
      /data-proposal-notify-main="prop-wake-1"[^>]*checked/,
    )

    const checkedHtml = renderToStaticMarkup(
      createElement(ProposeThreadsCard, {
        proposal: { ...baseProposal, notifyMain: true },
        onStartItem: async () => {},
        onDismissItem: async () => {},
        onStartAll: async () => {},
        onOpenThread: () => {},
      }),
    )
    expect(checkedHtml).toMatch(
      /data-proposal-notify-main="prop-wake-1"\s+checked=""/,
    )

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(ProposeThreadsCard, {
        proposal: baseProposal,
        onStartItem: async () => {},
        onDismissItem: async () => {},
        onStartAll: async () => {},
        onOpenThread: () => {},
      }),
    )
    expect(zhHtml).toContain('完成后向主对话汇报')
  })

  test('startProposedThreadV2 and startAllProposedThreadsV2 forward overrides.notifyMain to RPC bridge', async () => {
    const startItemCalls: unknown[] = []
    const startAllCalls: unknown[] = []
    const project = makeProject()

    const bridge = {
      listProjects: async () => [project],
      info: async () => ({
        project,
        instructions: '',
        activeWork: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
        pendingMainUpdates: [],
      }),
      startProposedThread: async (params: unknown) => {
        startItemCalls.push(params)
        return {}
      },
      startAllProposedThreads: async (params: unknown) => {
        startAllCalls.push(params)
        return { started: [], failed: [] }
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    await startProposedThreadV2('vela-core', 'prop-1', 'item-1', {
      notifyMain: true,
    })
    await startAllProposedThreadsV2('vela-core', 'prop-1', {
      notifyMain: false,
    })

    expect(startItemCalls).toEqual([
      {
        projectSlug: 'vela-core',
        proposalId: 'prop-1',
        itemId: 'item-1',
        overrides: { notifyMain: true },
      },
    ])
    expect(startAllCalls).toEqual([
      {
        projectSlug: 'vela-core',
        proposalId: 'prop-1',
        overrides: { notifyMain: false },
      },
    ])
  })
})

describe('Slice 3 UI: pendingMainUpdates store hydration, bar rendering, and watermark-safe sync/dismiss', () => {
  test('hydrates pendingMainUpdates from info, handles live events, and preserves concurrent seq > watermark on sync/dismiss', async () => {
    const project = makeProject()
    let listener: ((ev: ProjectsBridgeEvent) => void) | null = null
    const pendingRpcCalls: unknown[] = []
    let syncDeliver = true

    const bridge = {
      listProjects: async () => [project],
      info: async () => ({
        project,
        instructions: '',
        activeWork: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
        pendingMainUpdates: [makePendingUpdate(1, 'thr_1', 'Fix OAuth')],
      }),
      pendingMainUpdates: async (params: {
        action: string
        projectSlug: string
      }) => {
        pendingRpcCalls.push(params)
        if (params.action === 'sync') {
          if (syncDeliver) {
            // Simulate a concurrent update arriving while sync RPC is in flight!
            listener?.({
              type: 'pending_main_updates_changed',
              projectSlug: 'vela-core',
              updates: [
                makePendingUpdate(1, 'thr_1', 'Fix OAuth'),
                makePendingUpdate(2, 'thr_2', 'Update docs'),
              ],
            })
            return {
              projectSlug: 'vela-core',
              syncedCount: 1,
              delivered: true,
              mainTerminalAddress: 'local/main-vela-core',
            }
          }
          return {
            projectSlug: 'vela-core',
            syncedCount: 0,
            delivered: false,
            mainTerminalAddress: null,
            reason: 'main_unavailable',
          }
        }
        return { projectSlug: 'vela-core', dismissedCount: 1 }
      },
      onEvent: (cb: (ev: ProjectsBridgeEvent) => void) => {
        listener = cb
        return () => {
          listener = null
        }
      },
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    startProjectsStore()
    await Bun.sleep(20)

    expect(
      getProjectsStoreSnapshot().detailsBySlug['vela-core']?.pendingMainUpdates,
    ).toHaveLength(1)

    // Sync succeeds -> watermark 1 pruned, concurrent seq 2 preserved!
    const syncRes = await syncPendingMainUpdatesV2('vela-core')
    expect(syncRes.delivered).toBe(true)
    expect(
      getProjectsStoreSnapshot().pendingMainUpdatesBySlug['vela-core']?.map(
        (u) => u.seq,
      ),
    ).toEqual([2])

    // Sync fails -> seq 2 MUST NOT be pruned!
    syncDeliver = false
    const failedRes = await syncPendingMainUpdatesV2('vela-core')
    expect(failedRes.delivered).toBe(false)
    expect(failedRes.reason).toBe('main_unavailable')
    expect(
      getProjectsStoreSnapshot().pendingMainUpdatesBySlug['vela-core']?.map(
        (u) => u.seq,
      ),
    ).toEqual([2])

    // Dismiss clears remaining entries up to watermark
    await dismissPendingMainUpdatesV2('vela-core')
    expect(
      getProjectsStoreSnapshot().pendingMainUpdatesBySlug['vela-core'],
    ).toEqual([])
    expect(pendingRpcCalls).toEqual([
      { action: 'sync', projectSlug: 'vela-core' },
      { action: 'sync', projectSlug: 'vela-core' },
      { action: 'dismiss', projectSlug: 'vela-core' },
    ])

    stopProjectsStore()
  })

  test('ProjectPendingUpdatesBar renders quietly with count, Summarize in Main, and dismiss in en and zh-Hans', () => {
    expect(
      renderToStaticMarkup(
        createElement(ProjectPendingUpdatesBar, {
          projectSlug: 'vela-core',
          updates: [],
        }),
      ),
    ).toBe('')

    const oneHtml = renderToStaticMarkup(
      createElement(ProjectPendingUpdatesBar, {
        projectSlug: 'vela-core',
        updates: [makePendingUpdate(1, 'thr_a', 'Fix OAuth redirect')],
      }),
    )
    expect(oneHtml).toContain('data-pending-main-updates-bar="vela-core"')
    expect(oneHtml).toContain('1 thread update ready')
    expect(oneHtml).toContain('Fix OAuth redirect')
    expect(oneHtml).toContain('Summarize in Main')
    expect(oneHtml).toContain('data-pending-updates-dismiss="vela-core"')

    const twoHtml = renderToStaticMarkup(
      createElement(ProjectPendingUpdatesBar, {
        projectSlug: 'vela-core',
        updates: [
          makePendingUpdate(1, 'thr_a', 'Fix OAuth redirect'),
          makePendingUpdate(2, 'thr_b', 'Update docs'),
        ],
      }),
    )
    expect(twoHtml).toContain('2 thread updates ready')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(ProjectPendingUpdatesBar, {
        projectSlug: 'vela-core',
        updates: [
          makePendingUpdate(1, 'thr_a', 'Fix OAuth redirect'),
          makePendingUpdate(2, 'thr_b', 'Update docs'),
        ],
      }),
    )
    expect(zhHtml).toContain('2 条线程更新待同步')
    expect(zhHtml).toContain('汇总到主对话')
  })

  test('Main user turns never leak piggyback trailer text after normalizeUserTurnDisplay', () => {
    const trailer = formatProjectUpdatesTrailer([
      makePendingUpdate(1, 'thr_a', 'Fix OAuth redirect'),
    ])
    const wire = `Can you summarize what changed?\n\n${trailer}`
    const normalized = normalizeUserTurnDisplay(wire)
    expect(normalized.displayText).toBe('Can you summarize what changed?')
    expect(normalized.displayText).not.toContain('[Vela project updates')
    expect(normalized.plainSummary).not.toContain('vela project read')
  })
})

describe('Slice 3 UI: Routine Main | Thread targets & Notify Main preservation', () => {
  test('resolveInitialRoutineTarget respects explicit target when repos exist and forces main on 0-repo projects', () => {
    expect(resolveInitialRoutineTarget(undefined, true)).toBe('thread')
    expect(resolveInitialRoutineTarget(undefined, false)).toBe('main')
    expect(resolveInitialRoutineTarget('main', true)).toBe('main')
    expect(resolveInitialRoutineTarget('thread', true)).toBe('thread')
    expect(resolveInitialRoutineTarget('thread', false)).toBe('main')
  })

  test('ProjectRoutineCard shows quiet target metadata and toggleProjectRoutineEnabled preserves target & notifyMain', async () => {
    const threadRoutine: ProjectRoutine = {
      id: 'rt-thr',
      name: 'Nightly CI Check',
      prompt: 'Inspect CI',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * *' },
      target: 'thread',
      notifyMain: true,
      createdAt: 1,
      updatedAt: 1,
    }
    const threadHtml = renderToStaticMarkup(
      createElement(ProjectRoutineCard, {
        projectSlug: 'vela-core',
        routine: threadRoutine,
        hasRepos: true,
        running: false,
        onToggle: () => {},
        onRunNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    )
    expect(threadHtml).toContain('data-routine-target="thread"')
    expect(threadHtml).toContain('data-routine-notify-main="true"')
    expect(threadHtml).toContain('Notify Main')

    const mainHtml = renderToStaticMarkup(
      createElement(ProjectRoutineCard, {
        projectSlug: 'vela-core',
        routine: { ...threadRoutine, id: 'rt-main', target: 'main' },
        hasRepos: false,
        running: false,
        onToggle: () => {},
        onRunNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    )
    expect(mainHtml).toContain('data-routine-target="main"')
    expect(mainHtml).not.toContain('data-routine-notify-main="true"')

    const upsertCalls: unknown[] = []
    const bridge = {
      routines: async (params: unknown) => {
        upsertCalls.push(params)
        return { ...threadRoutine, enabled: false }
      },
    } as unknown as ProjectsBridge
    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    await toggleProjectRoutineEnabled('vela-core', threadRoutine, false)
    expect(upsertCalls).toEqual([
      {
        action: 'upsert',
        projectSlug: 'vela-core',
        routine: {
          id: 'rt-thr',
          name: 'Nightly CI Check',
          prompt: 'Inspect CI',
          enabled: false,
          trigger: { kind: 'cron', expression: '0 9 * * *' },
          target: 'thread',
          notifyMain: true,
        },
      },
    ])
  })
})
