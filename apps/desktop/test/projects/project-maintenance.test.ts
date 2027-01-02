import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { registerProjectsDomain } from '../../src/main/projects/router-domain.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import type { RemoteHostBridgeClient } from '../../src/main/remote-hosts/bridge-client.ts'
import { createHostAwareProjectsRouter } from '../../src/main/remote-hosts/projects-router.ts'
import type { RemoteHostRegistry } from '../../src/main/remote-hosts/registry.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import type {
  ProjectCleanupLandedWorktreesResult,
  ProjectFlushMemoryCompactResult,
  ProjectInspectCleanableLandedWorktreesResult,
} from '../../src/shared/projects-bridge.ts'
import {
  createProjectsTestScope,
  initProjectGitRepo,
  trackWorktreeCleanup,
} from './projects-test-helpers.ts'

const { dirs, callbacks: cleanups } = createProjectsTestScope()

function createMockHerdrHost() {
  const terminals = new Map<string, HerdrTerminal>()
  const listeners = new Set<(snap: HerdrSnapshot) => void>()
  const sentDeliveries: Array<{ address: string; text: string }> = []
  let seq = 0

  const snapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/herdr-maint-test.sock',
    version: '1.0.0',
    terminals: [...terminals.values()],
    docs: { '': { spaces: [] } },
    machines: [],
    templates: [],
    herdrAppAvailable: false,
  })

  const notify = () => {
    const next = snapshot()
    for (const cb of [...listeners]) cb(next)
  }

  const client: ProjectRuntimeHerdrHost['client'] = {
    getSnapshot: snapshot,
    run: async (input: HerdrRunInput) => {
      const address = `local/maint-${++seq}`
      terminals.set(address, {
        address,
        name: input.name ?? address,
        title: input.title ?? address,
        machine: input.machine ?? null,
        cwd: input.cwd ?? '/tmp',
        argv: [input.cmd, ...(input.args ?? [])],
        state: 'live',
        labels: { ...input.labels },
        turn: 1,
        status: { state: 'idle', msg: 'Idle' },
      })
      notify()
      return { address, pid: 31_000 + seq }
    },
    send: async (address, text) => {
      sentDeliveries.push({ address, text })
      const cur = terminals.get(address)
      if (cur?.state !== 'live') throw new Error(`Terminal ${address} offline`)
      const turn = cur.turn + 1
      terminals.set(address, { ...cur, turn, status: { state: 'working' } })
      notify()
      return { turn, status: 'working' }
    },
    label: async (address, labels) => {
      const cur = terminals.get(address)
      if (!cur) return
      terminals.set(address, { ...cur, labels: { ...cur.labels, ...labels } })
      notify()
    },
    get: async (address) => terminals.get(address) ?? null,
    kill: async (address) => {
      const cur = terminals.get(address)
      if (!cur) return
      terminals.set(address, { ...cur, state: 'finished', exit_code: 0 })
      notify()
    },
    rm: async (address) => {
      terminals.delete(address)
      notify()
    },
  }

  const herdr: ProjectRuntimeHerdrHost = {
    client,
    worktreeService: new GitWorktreeService(),
    subscribeSnapshot: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }

  return {
    herdr,
    terminals,
    sentDeliveries,
    setTerminalState(
      address: string,
      patch: Partial<Pick<HerdrTerminal, 'state' | 'status' | 'turn'>>,
    ) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Missing terminal ${address}`)
      terminals.set(address, { ...cur, ...patch })
      notify()
    },
  }
}

async function setupRuntimeWithRouter() {
  const agentDir = dirs.makeTempDir('vela-maint-agent-', { realpath: true })
  const repoDir = initProjectGitRepo(dirs, 'vela-maint-repo-', {
    realpath: true,
  })
  const mock = createMockHerdrHost()
  const events: ProjectRuntimeEvent[] = []
  const runtime = new ProjectRuntime({
    herdr: mock.herdr,
    paths: { agentDir },
    v3Options: { mcpServer: { enabled: false } },
    worktreeGcOptions: { sweepIntervalMs: 0 },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
  })
  runtime.subscribe((event) => events.push(event))
  await runtime.start()
  cleanups.push(() => runtime.dispose())

  const router = createHostServiceRouter()
  registerProjectsDomain(router, runtime)

  const project = await runtime.createProject({
    name: 'Maintenance Demo',
    slug: 'maint-demo',
    repos: [
      {
        id: 'repo_main',
        path: repoDir,
        machine: null,
        defaultBranch: 'main',
      },
    ],
  })

  return { agentDir, repoDir, mock, runtime, router, project, events }
}

describe('Projects v3 Maintenance RPCs & Active Work Projection', () => {
  test('inspectCleanableLandedWorktrees and cleanupLandedWorktrees clean landed worktrees, skip dirty ones, and emit live events', async () => {
    const { repoDir, mock, runtime, router, project, events } =
      await setupRuntimeWithRouter()

    const worktreeRoot = dirs.makeTempDir('vela-maint-wt-', { realpath: true })
    const makeThreadWithWorktree = async (
      idx: number,
      opts: { dirty?: boolean },
    ) => {
      const created = await mock.herdr.worktreeService.createWorktree({
        machine: null,
        repoPath: repoDir,
        branchName: `feat/landed-${idx}`,
        baseRef: 'main',
        worktreeBaseDir: worktreeRoot,
      })
      trackWorktreeCleanup(
        cleanups,
        mock.herdr.worktreeService,
        created.worktreePath,
      )
      if (opts.dirty) {
        await writeFile(
          join(created.worktreePath, 'uncommitted.txt'),
          'dirty work in progress\n',
        )
      } else {
        // Already landed onto main (0 commits ahead of main, clean working tree)
        await writeFile(
          join(created.worktreePath, `note-${idx}.txt`),
          `payload-${idx}`.repeat(200),
        )
        execFileSync('git', ['add', `note-${idx}.txt`], {
          cwd: created.worktreePath,
        })
        execFileSync('git', ['commit', '-m', `feat: note ${idx}`], {
          cwd: created.worktreePath,
        })
        execFileSync('git', ['merge', '--ff-only', `feat/landed-${idx}`], {
          cwd: repoDir,
        })
      }
      const termAddr = `local/wt-done-${idx}`
      const now = Date.now()
      await runtime.store.upsertThread(project.slug, {
        id: `thr_wt_${idx}`,
        title: `Thread ${idx}`,
        terminalAddress: termAddr,
        machine: null,
        engine: 'codex',
        repoId: 'repo_main',
        worktreePath: created.worktreePath,
        cwd: created.worktreePath,
        branch: `feat/landed-${idx}`,
        baseRef: 'main',
        origin: 'manual',
        status: 'done',
        pinned: false,
        createdAt: now,
        updatedAt: now,
      })
      return created.worktreePath
    }

    const wt1 = await makeThreadWithWorktree(1, {})
    const wt2 = await makeThreadWithWorktree(2, {})
    const wt3 = await makeThreadWithWorktree(3, {})
    const wtDirty = await makeThreadWithWorktree(4, { dirty: true })

    // Inspect via bridge caller to verify LOCAL_AND_BRIDGE exposure
    const inspected = (await router.dispatch(
      'projects',
      { method: 'inspectCleanableLandedWorktrees', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as ProjectInspectCleanableLandedWorktreesResult

    expect(inspected.projectSlug).toBe(project.slug)
    expect(inspected.count).toBe(3)
    expect(inspected.estimatedBytes).toBeGreaterThan(0)
    expect(inspected.items.map((item) => item.threadId).sort()).toEqual([
      'thr_wt_1',
      'thr_wt_2',
      'thr_wt_3',
    ])

    events.length = 0
    const cleaned = (await router.dispatch(
      'projects',
      { method: 'cleanupLandedWorktrees', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as ProjectCleanupLandedWorktreesResult

    expect(cleaned.projectSlug).toBe(project.slug)
    expect(cleaned.cleanedCount).toBe(3)
    expect(cleaned.skippedCount).toBe(1)
    expect(cleaned.errorCount).toBe(0)
    expect(cleaned.reclaimedBytes).toBeGreaterThan(0)
    expect(cleaned.skipped[0]).toEqual({
      projectSlug: project.slug,
      threadId: 'thr_wt_4',
      reason: 'dirty',
    })
    expect(existsSync(wt1)).toBe(false)
    expect(existsSync(wt2)).toBe(false)
    expect(existsSync(wt3)).toBe(false)
    expect(existsSync(wtDirty)).toBe(true)

    // Live `thread_worktree_cleaned` events emitted for every cleaned thread
    const cleanedEvents = events.filter(
      (
        ev,
      ): ev is Extract<
        ProjectRuntimeEvent,
        { type: 'thread_worktree_cleaned' }
      > => ev.type === 'thread_worktree_cleaned',
    )
    expect(cleanedEvents.map((ev) => ev.thread.id).sort()).toEqual([
      'thr_wt_1',
      'thr_wt_2',
      'thr_wt_3',
    ])
    for (const ev of cleanedEvents) {
      expect(ev.thread.worktreeCleanedAt).toBeDefined()
    }

    // Re-inspect reports 0 cleanable landed worktrees
    const after = (await router.dispatch(
      'projects',
      { method: 'inspectCleanableLandedWorktrees', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectInspectCleanableLandedWorktreesResult
    expect(after.count).toBe(0)
    expect(after.items).toEqual([])
  })

  test('flushMemoryAndCompact compacts duplicates via runMemoryDream and handles all Coordinator states cleanly', async () => {
    const { mock, runtime, router, project } = await setupRuntimeWithRouter()

    // Seed duplicate-name notes to verify deterministic runMemoryDream compaction
    await runtime.memoryService.save(
      { layer: 'project', slug: project.slug },
      {
        filename: 'project_dup_a.md',
        name: 'Release Checklist',
        description: 'Short desc',
        type: 'project',
        content: 'Step 1: run typecheck.',
      },
    )
    await runtime.memoryService.save(
      { layer: 'project', slug: project.slug },
      {
        filename: 'project_dup_b.md',
        name: 'Release Checklist',
        description: 'Longer canonical checklist description',
        type: 'project',
        content: 'Step 2: verify Electron surfaces.',
      },
    )

    // 1. Coordinator offline (not launched yet) -> skipped_offline, does NOT auto-launch Main
    const offlineRes = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as ProjectFlushMemoryCompactResult

    expect(offlineRes.projectSlug).toBe(project.slug)
    expect(offlineRes.coordinatorAction).toBe('skipped_offline')
    expect(offlineRes.dreamReport.scannedCount).toBe(2)
    expect(offlineRes.dreamReport.mergedGroupCount).toBe(1)
    expect(offlineRes.dreamReport.deletedFiles.length).toBe(1)
    expect(offlineRes.dreamReport.indexLines).toBeLessThanOrEqual(200)
    expect(mock.terminals.size).toBe(0)
    expect(mock.sentDeliveries.length).toBe(0)

    // Launch Main Coordinator (idle)
    const main = await runtime.launchMain(project.slug)
    const mainAddr = main.terminal.address

    // 2. requestCoordinatorFlush: false -> skipped
    const skippedRes = (await router.dispatch(
      'projects',
      {
        method: 'flushMemoryAndCompact',
        projectSlug: project.slug,
        requestCoordinatorFlush: false,
      },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(skippedRes.coordinatorAction).toBe('skipped')
    expect(mock.sentDeliveries.length).toBe(0)

    // 3. Coordinator live & idle -> notified with concise per-turn flush prompt
    const notifiedRes = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(notifiedRes.coordinatorAction).toBe('notified')
    expect(mock.sentDeliveries.length).toBe(1)
    expect(mock.sentDeliveries[0]!.address).toBe(mainAddr)
    expect(mock.sentDeliveries[0]!.text).toContain('memory_flush_compact')
    expect(mock.sentDeliveries[0]!.text).toContain('MEMORY.md')

    // Close the in-flight wake turn so we can test working with inFlight === null
    await runtime.wakeScheduler.recordToolTurnClose(
      project.slug,
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )

    // 4. Coordinator working with inFlight === null -> queued with deferDrain: true
    mock.setTerminalState(mainAddr, {
      status: { state: 'working', msg: 'Busy running' },
    })
    const queuedRes = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(queuedRes.coordinatorAction).toBe('queued')
    expect(mock.sentDeliveries.length).toBe(1) // NOT delivered while working!

    // Clear queued wake before testing blocked & paused states
    await runtime.wakeScheduler.resetSession(
      project.slug,
      { role: 'coordinator' },
      { clearPending: true },
    )

    // 5. Coordinator blocked -> skipped_blocked
    mock.setTerminalState(mainAddr, {
      status: { state: 'blocked', msg: 'Needs approval' },
    })
    const blockedRes = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(blockedRes.coordinatorAction).toBe('skipped_blocked')
    expect(mock.sentDeliveries.length).toBe(1)

    // 6. Coordinator queue paused -> skipped_paused
    mock.setTerminalState(mainAddr, {
      status: { state: 'idle', msg: 'Ready' },
    })
    runtime.wakeScheduler.restoreQueuedHumanMessage(
      project.slug,
      { role: 'coordinator' },
      {
        reason: 'user_message',
        timestamp: Date.now(),
        queuedHumanId: 'pq_paused_1',
        rawContent: 'Paused item',
        content: 'Paused item',
      },
      { reason: 'interrupted' },
    )
    const pausedRes = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(pausedRes.coordinatorAction).toBe('skipped_paused')
    expect(mock.sentDeliveries.length).toBe(1)
  })

  test('queued memory_flush_compact drops cleanly if Main exits mid-turn or Stop Turn cancels it', async () => {
    const { mock, runtime, router, project } = await setupRuntimeWithRouter()
    const main = await runtime.launchMain(project.slug)
    const mainAddr = main.terminal.address

    // Put Main in working state without an in-flight wake so flush queues with deferDrain: true
    mock.setTerminalState(mainAddr, {
      status: { state: 'working', msg: 'Working' },
    })
    const queuedForExit = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(queuedForExit.coordinatorAction).toBe('queued')
    expect(mock.sentDeliveries.length).toBe(0)

    // Main exits mid-turn and resetSession drains pending: beforeDeliver must drop the stale flush
    // instead of auto-launching a fresh offline Main terminal.
    const terminalsBeforeExit = mock.terminals.size
    await mock.herdr.client.kill(mainAddr)
    await runtime.wakeScheduler.resetSession(
      project.slug,
      { role: 'coordinator' },
      { drainPending: true },
    )
    expect(mock.terminals.size).toBe(terminalsBeforeExit)
    expect(mock.sentDeliveries.length).toBe(0)

    // Relaunch Main, queue another memory_flush_compact while working, then Stop Turn:
    // stopSlotPending must strip memory_flush_compact so returning to idle does not re-wake Main.
    const relaunched = await runtime.launchMain(project.slug)
    const relaunchedAddr = relaunched.terminal.address
    mock.setTerminalState(relaunchedAddr, {
      status: { state: 'working', msg: 'Working again' },
    })
    const queuedForStop = (await router.dispatch(
      'projects',
      { method: 'flushMemoryAndCompact', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as ProjectFlushMemoryCompactResult
    expect(queuedForStop.coordinatorAction).toBe('queued')

    runtime.wakeScheduler.stopInFlightTurn(project.slug, {
      role: 'coordinator',
    })
    mock.setTerminalState(relaunchedAddr, {
      status: { state: 'idle', msg: 'Stopped' },
    })
    await runtime.wakeScheduler.drainPendingIfIdle(project.slug, {
      role: 'coordinator',
    })
    expect(mock.sentDeliveries.length).toBe(0)
  })

  test('ProjectInfoResult activeWork projection is strictly read-only, omits when absent, matches active-work, and bounds preview to <= 600 chars', async () => {
    const { runtime, router, project } = await setupRuntimeWithRouter()
    const memLoc = runtime.memoryService.resolveLayerLocation({
      layer: 'project',
      slug: project.slug,
    })

    // 1. Absent -> omitted & never creates active-work or any new files in memory dir
    const filesBefore = existsSync(memLoc.memoryDir)
      ? readdirSync(memLoc.memoryDir).sort()
      : []
    const absentInfo = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'local-electron-only' },
    )) as { activeWork?: unknown }
    expect(absentInfo.activeWork).toBeUndefined()
    expect(existsSync(join(memLoc.memoryDir, 'active-work.md'))).toBe(false)
    const filesAfter = existsSync(memLoc.memoryDir)
      ? readdirSync(memLoc.memoryDir).sort()
      : []
    expect(filesAfter).toEqual(filesBefore)

    // 2. Entry with normalized name `Active Work` (and > 600 chars content)
    const longLines = Array.from(
      { length: 24 },
      (_, idx) =>
        `Line ${idx + 1}: Active engineering milestone tracking details for wave B3b.`,
    )
    await runtime.memoryService.save(
      { layer: 'project', slug: project.slug },
      {
        name: 'Active Work',
        description: 'Current sprint tracker',
        type: 'project',
        content: longLines.join('\n'),
      },
    )

    const presentInfo = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as {
      activeWork?: {
        filename: string
        name: string
        description: string
        preview: string
        updatedAt: number
        totalLines: number
      }
    }
    expect(presentInfo.activeWork).toBeDefined()
    expect(presentInfo.activeWork!.name).toBe('Active Work')
    expect(presentInfo.activeWork!.description).toBe('Current sprint tracker')
    expect(presentInfo.activeWork!.totalLines).toBe(24)
    expect(presentInfo.activeWork!.preview.length).toBeLessThanOrEqual(600)
    expect(presentInfo.activeWork!.preview.endsWith('…')).toBe(true)

    // 3. Exact `active-work.md` takes precedence over other normalized matches
    await runtime.memoryService.save(
      { layer: 'project', slug: project.slug },
      {
        filename: 'active-work.md',
        name: 'active-work',
        description: 'Canonical active work file',
        type: 'project',
        content: '- Shipping Wave B3b\n- Verifying iOS 26',
      },
    )
    const exactInfo = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as {
      activeWork?: {
        filename: string
        preview: string
        totalLines: number
      }
    }
    expect(exactInfo.activeWork?.filename).toBe('active-work.md')
    expect(exactInfo.activeWork?.totalLines).toBe(2)
    expect(exactInfo.activeWork?.preview).toBe(
      '- Shipping Wave B3b\n- Verifying iOS 26',
    )

    // 3b. Emoji surrogate pair crossing UTF-16 boundary 598/599 must NOT leave a lone high surrogate
    // (which would crash Foundation JSONDecoder on iOS with dataCorrupted Code 3840).
    const emojiCrossBoundary = `${'a'.repeat(598)}🚀 trailing text beyond 600 chars`
    await runtime.memoryService.save(
      { layer: 'project', slug: project.slug },
      {
        filename: 'active-work.md',
        name: 'active-work',
        description: 'Emoji boundary test',
        type: 'project',
        content: emojiCrossBoundary,
      },
    )
    const emojiInfo = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as {
      activeWork?: {
        preview: string
        updatedAt: number
      }
    }
    const emojiPreview = emojiInfo.activeWork?.preview ?? ''
    expect(emojiPreview.length).toBeLessThanOrEqual(600)
    expect(emojiPreview.endsWith('…')).toBe(true)
    expect(Number.isInteger(emojiInfo.activeWork?.updatedAt)).toBe(true)
    // Verify zero lone high or low UTF-16 surrogates in the projected preview
    for (let i = 0; i < emojiPreview.length; i++) {
      const code = emojiPreview.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = emojiPreview.charCodeAt(i + 1)
        expect(next).toBeGreaterThanOrEqual(0xdc00)
        expect(next).toBeLessThanOrEqual(0xdfff)
        i++
      } else {
        expect(code < 0xdc00 || code > 0xdfff).toBe(true)
      }
    }

    // 3c. Hand-edited BOM + CRLF frontmatter-only active-work.md strips frontmatter cleanly
    await writeFile(
      join(memLoc.memoryDir, 'active-work.md'),
      '\uFEFF---\r\nname: Active Work\r\ndescription: Empty body\r\n---\r\n',
      'utf8',
    )
    const emptyBodyInfo = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as {
      activeWork?: { preview: string; totalLines: number; updatedAt: number }
    }
    expect(emptyBodyInfo.activeWork?.preview).toBe('')
    expect(emptyBodyInfo.activeWork?.totalLines).toBe(0)
    expect(Number.isInteger(emptyBodyInfo.activeWork?.updatedAt)).toBe(true)

    // 4. Unreadable/symlink failure inside memory dir surfaces actionable `activeWorkError` loudly instead of hiding
    const outsideFile = join(dirs.makeTempDir('vela-maint-outside-'), 'leak.md')
    await writeFile(outsideFile, 'outside')
    await symlink(outsideFile, join(memLoc.memoryDir, 'rogue-link.md'))
    const errInfo = (await router.dispatch(
      'projects',
      { method: 'info', projectSlug: project.slug },
      { caller: 'bridge' },
    )) as { activeWork?: unknown; activeWorkError?: string }
    expect(errInfo.activeWork).toBeUndefined()
    expect(errInfo.activeWorkError).toContain('symbolic link')
  })

  test('host-aware projects router routes all 3 maintenance RPCs by-project-key to remote hosts', async () => {
    const remoteCalls: Array<{
      scope: string
      payload: Record<string, unknown>
    }> = []
    const remoteClient = {
      on: () => () => {},
      isConnected: () => true,
      getStatus: () => ({ state: 'connected' }),
      request: async (scope: string, payload: Record<string, unknown>) => {
        remoteCalls.push({ scope, payload })
        if (payload.method === 'inspectCleanableLandedWorktrees') {
          return {
            projectSlug: payload.projectSlug,
            count: 3,
            estimatedBytes: 4096,
            items: [],
          }
        }
        if (payload.method === 'cleanupLandedWorktrees') {
          return {
            projectSlug: payload.projectSlug,
            cleanedCount: 3,
            skippedCount: 0,
            errorCount: 0,
            reclaimedBytes: 4096,
            cleaned: [],
            skipped: [],
            errors: [],
          }
        }
        return {
          projectSlug: payload.projectSlug,
          dreamReport: {
            scannedCount: 4,
            mergedGroupCount: 1,
            deletedFiles: [],
            updatedFiles: [],
            repairedIndex: true,
            indexLines: 12,
            remainingLintCount: 0,
            durationMs: 5,
          },
          coordinatorAction: 'notified',
        }
      },
    } as unknown as RemoteHostBridgeClient

    const hostSummary = {
      id: 'mac-studio',
      name: 'Mac Studio',
      baseUrl: 'https://mac-studio.ts.net',
      status: { state: 'connected' as const },
    }
    const registry = {
      listSummaries: () => [hostSummary],
      getSummary: (id: string) =>
        id === 'mac-studio' ? hostSummary : undefined,
      getClient: (id: string) =>
        id === 'mac-studio' ? remoteClient : undefined,
      subscribe: () => () => {},
    } as unknown as RemoteHostRegistry

    const hostRouter = createHostAwareProjectsRouter({
      registry,
      dispatchLocalRequest: async () => {
        throw new Error('Should not dispatch locally for remote host')
      },
    })
    cleanups.push(() => hostRouter.dispose())

    await hostRouter.dispatchRequest({
      method: 'inspectCleanableLandedWorktrees',
      projectSlug: '@mac-studio/demo',
    })
    await hostRouter.dispatchRequest({
      method: 'cleanupLandedWorktrees',
      projectSlug: 'demo',
      hostId: 'mac-studio',
    })
    await hostRouter.dispatchRequest({
      method: 'flushMemoryAndCompact',
      projectSlug: '@mac-studio/demo',
      requestCoordinatorFlush: true,
    })

    expect(remoteCalls).toEqual([
      {
        scope: 'projects',
        payload: {
          method: 'inspectCleanableLandedWorktrees',
          projectSlug: 'demo',
        },
      },
      {
        scope: 'projects',
        payload: {
          method: 'cleanupLandedWorktrees',
          projectSlug: 'demo',
        },
      },
      {
        scope: 'projects',
        payload: {
          method: 'flushMemoryAndCompact',
          projectSlug: 'demo',
          requestCoordinatorFlush: true,
        },
      },
    ])
  })
})
