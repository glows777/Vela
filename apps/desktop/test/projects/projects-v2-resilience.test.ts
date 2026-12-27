import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { ProjectWorkspacePage } from '../../src/renderer/projects/project-workspace-page.tsx'
import { wakeProjectThreadV2 } from '../../src/renderer/projects/projects-actions.ts'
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
import { shouldAutoWakeFullscreenThread } from '../../src/renderer/projects/thread-fullscreen-dialog.tsx'
import type { HerdrTerminal } from '../../src/shared/herdr.ts'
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

describe('Fullscreen thread auto-wake policy & wakeProjectThreadV2 error surfacing', () => {
  test('never auto-wakes done threads or already-present finished terminals; wakes only missing/sleeping active threads', () => {
    // Completed `done` threads NEVER auto-wake (whether terminal is missing, finished, or sleeping)
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't1', status: 'done' },
        terminal: undefined,
        sleeping: false,
      }),
    ).toBe(false)
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't1', status: 'done' },
        terminal: { state: 'finished' },
        sleeping: false,
      }),
    ).toBe(false)
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't1', status: 'done' },
        terminal: { state: 'finished' },
        sleeping: true,
      }),
    ).toBe(false)

    // Present finished terminal on non-done thread renders read-only without respawning
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't2', status: 'ready_for_review' },
        terminal: { state: 'finished' },
        sleeping: false,
      }),
    ).toBe(false)

    // Live non-sleeping terminal needs no wake
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't3', status: 'working' },
        terminal: { state: 'live' },
        sleeping: false,
      }),
    ).toBe(false)

    // Missing terminal (0-PTY reclaimed) or explicitly sleeping active thread wakes
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't4', status: 'working' },
        terminal: undefined,
        sleeping: false,
      }),
    ).toBe(true)
    expect(
      shouldAutoWakeFullscreenThread({
        thread: { id: 't5', status: 'waiting_human' },
        terminal: { state: 'finished' },
        sleeping: true,
      }),
    ).toBe(true)
  })

  test('wakeProjectThreadV2 throws actionable error on { woken: false, reason } without triggering loadProjectDetail loop', async () => {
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

    await expect(
      wakeProjectThreadV2('vela-core', 'th-missing'),
    ).rejects.toThrow(/no_session/)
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
          activeWork: '',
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
    expect(getProjectsStoreSnapshot().detailErrorsBySlug.alpha).toContain(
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
    expect(getProjectsStoreSnapshot().detailErrorsBySlug.alpha).toBeUndefined()
  })

  test('p2p_approval_resolved with bilateral grant updates p2pGrants on BOTH cached projects', async () => {
    const projA = makeProject('proj-a', 'Project A')
    const projB = makeProject('proj-b', 'Project B')
    const bridge = {
      listProjects: async () => [projA, projB],
      info: async ({ projectSlug }: { projectSlug: string }) => ({
        project: projectSlug === 'proj-a' ? projA : projB,
        instructions: '',
        activeWork: '',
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
    expect(snap.detailsBySlug['proj-a']?.p2pGrants).toEqual([grant])
    expect(snap.detailsBySlug['proj-b']?.p2pGrants).toEqual([grant])
  })

  test('fail-loud guards stay intact in thread-drilldown, sidebar-projects, and use-app-projects-v2', () => {
    const root = resolve(import.meta.dir, '../../src/renderer/projects')
    const drillSrc = readFileSync(resolve(root, 'thread-drilldown.tsx'), 'utf8')
    const sidebarSrc = readFileSync(
      resolve(root, 'sidebar-projects.tsx'),
      'utf8',
    )
    const hookSrc = readFileSync(
      resolve(root, 'use-app-projects-v2.tsx'),
      'utf8',
    )

    expect(drillSrc).not.toContain('.catch(() => {})')
    expect(drillSrc).toContain('data-thread-read-error=')
    expect(sidebarSrc).toContain('data-sidebar-projects-error="true"')
    expect(sidebarSrc).toContain('await updateProjectV2(')
    expect(hookSrc).toContain('!projectsCore.error')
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

    const crudSrc = readFileSync(
      resolve(
        import.meta.dir,
        '../../src/renderer/projects/project-crud-dialogs.tsx',
      ),
      'utf8',
    )
    expect(crudSrc).toContain('risky.length > 0 || failed.length > 0')
    expect(crudSrc).toContain('data-delete-worktree-error={thread.id}')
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
        activeWork: '',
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

  test('SendP2PMessageDialog and NewThreadDialog preserve drafts across live snapshot updates', () => {
    const dialogsSrc = readFileSync(
      resolve(
        import.meta.dir,
        '../../src/renderer/projects/project-workspace-dialogs.tsx',
      ),
      'utf8',
    )
    expect(dialogsSrc).toContain('[open, fromProject.slug, action.reset]')
    expect(dialogsSrc).toContain('[open, project.slug, action.reset]')
    expect(dialogsSrc).not.toContain('[open, otherProjects, action.reset]')
  })
})
