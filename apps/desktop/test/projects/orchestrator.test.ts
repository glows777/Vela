import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HcReplyError } from '../../src/main/herdr/transport.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectHandoffService } from '../../src/main/projects/handoff.ts'
import {
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { ProjectNotificationCoalescer } from '../../src/main/projects/notifications.ts'
import {
  type MainWakeDispatchResult,
  type ProjectApprovalAdapter,
  ProjectOrchestrator,
} from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'orch-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# orchestrator test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function makeApprovalSnapshot(
  address: string,
  title: string,
  command: string,
): HerdrApprovalSnapshot {
  return {
    address,
    foregroundPid: 4242,
    turn: 3,
    statusKind: 'permission',
    observedAtMs: Date.now(),
    promptKey: `key:${title}:${command}`,
    parsed: {
      kind: 'permission',
      mode: 'numbered',
      title,
      screen: `${title}\n${command}\n1. Allow\n2. Deny`,
      context: { title: 'Bash command', detail: [command], command, notes: [] },
      options: [
        { label: 'Allow', number: '1', keys: ['1', 'enter'], primary: true },
        { label: 'Deny', number: '2', keys: ['2', 'enter'] },
      ],
    },
  }
}

function createOrchestratorHarness(opts?: {
  wakeBatchWindowMs?: number
  wakeExcerptMaxChars?: number
  wakeSendRetryDelaysMs?: readonly number[]
  wakeRequeueDelayMs?: number
  wakeMaxRequeueAttempts?: number
  runDelayMs?: number
  onSend?: (terminal: string, text: string) => Promise<void> | void
}) {
  const agentDir = makeTempDir('vela-orch-agent-')
  const fakeHome = makeTempDir('vela-orch-home-')
  const repo = initGitRepo('orch-main')
  const store = new ProjectStore({ agentDir, env: {} })
  const memoryService = new ProjectMemoryService({ store })
  const libraryService = new ProjectLibraryService({ store })
  const worktreeService = new GitWorktreeService({ home: fakeHome })
  cleanupCallbacks.push(() => worktreeService.dispose())

  let seq = 1
  let activeRuns = 0
  let maxConcurrentRuns = 0
  const terminals = new Map<string, HerdrTerminal>()
  const sentMessages: Array<{ terminal: string; text: string }> = []
  const errors: Error[] = []
  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  const approvals = new Map<string, HerdrApprovalSnapshot | null>()

  const getSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/orch-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: ['automatic_input'],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })

  const herdrClient: ProjectHerdrClient = {
    getSnapshot,
    async run(input: HerdrRunInput): Promise<HerdrTerminal> {
      activeRuns++
      maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns)
      try {
        if (opts?.runDelayMs) await Bun.sleep(opts.runDelayMs)
        const address = `t${seq++}`
        const term: HerdrTerminal = {
          address,
          machine: input.on ?? null,
          engine: input.argv?.[0] ?? null,
          name: input.name ?? null,
          title: input.name ?? '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 6000 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep === true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'working' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(address, term)
        return term
      } finally {
        activeRuns--
      }
    },
    async get(address: string): Promise<HerdrTerminal> {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      return found
    },
    async label(
      address: string,
      labels: Record<string, string>,
    ): Promise<HerdrTerminal> {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      const updated = { ...found, labels: { ...found.labels, ...labels } }
      terminals.set(address, updated)
      return updated
    },
    async send(terminal: string, text: string) {
      if (opts?.onSend) await opts.onSend(terminal, text)
      sentMessages.push({ terminal, text })
      return { turn: 1, started: true, status: 'working' }
    },
    async kill(address: string) {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      const next = { ...found, state: 'finished', exit_code: 0 }
      terminals.set(address, next)
      return next
    },
    async rm(address: string) {
      terminals.delete(address)
    },
  }

  const approvalAdapter: ProjectApprovalAdapter = {
    async getApproval(address) {
      return approvals.get(address) ?? null
    },
    async resolveApproval() {
      return { ok: true, via: 'automatic_input' }
    },
  }

  const launcher = new ProjectLauncher({
    store,
    libraryService,
    worktreeService,
    herdrClient,
    launchOptions: { home: fakeHome, env: {} },
  })
  const handoff = new ProjectHandoffService({
    store,
    memoryService,
    launcher,
    herdrClient,
  })
  const notifications = new ProjectNotificationCoalescer({
    coalesceWindowMs: 25,
  })
  const dispatchedWakes: MainWakeDispatchResult[] = []

  const orchestrator = new ProjectOrchestrator({
    store,
    launcher,
    handoff,
    herdrClient,
    transcriptService: {
      async getTranscript(address) {
        return (
          transcripts.get(address) ?? {
            terminal: address,
            binding: { kind: 'unbound', engine: 'claude', reason: 'none' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }
        )
      },
    },
    approval: approvalAdapter,
    notifications,
    wakeBatchWindowMs: opts?.wakeBatchWindowMs ?? 40,
    wakeExcerptMaxChars: opts?.wakeExcerptMaxChars ?? 300,
    wakeSendRetryDelaysMs: opts?.wakeSendRetryDelaysMs,
    wakeRequeueDelayMs: opts?.wakeRequeueDelayMs,
    wakeMaxRequeueAttempts: opts?.wakeMaxRequeueAttempts,
    onEvent: (ev) => {
      if (ev.type === 'main_wake_dispatched') {
        dispatchedWakes.push(ev.result)
      }
    },
    onError: (err) => {
      errors.push(err)
    },
  })

  cleanupCallbacks.push(async () => {
    await orchestrator.dispose()
    notifications.dispose()
  })

  return {
    repo,
    store,
    launcher,
    orchestrator,
    worktreeService,
    terminals,
    sentMessages,
    errors,
    transcripts,
    approvals,
    getMaxConcurrentRuns: () => maxConcurrentRuns,
  }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ProjectOrchestrator dual-mode propose/spawn and coalesced all-state wakes', () => {
  test('supports proposeThreads, single-row start/dismiss, parallel startAll, and immediate spawnThread', async () => {
    const h = createOrchestratorHarness({ runDelayMs: 40 })
    const proj = await h.store.createProject({
      name: 'Dual Mode',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })

    const prop = await h.orchestrator.proposeThreads(
      proj.slug,
      [
        {
          id: 'item-a',
          title: 'Build API',
          prompt: 'Implement REST layer',
          repoId: 'r1',
          engine: { engine: 'codex' },
        },
        {
          id: 'item-b',
          title: 'Write Docs',
          prompt: 'Document endpoints',
          repoId: 'r1',
          engine: { engine: 'claude' },
        },
        { id: 'item-c', title: 'Skip Me', repoId: 'r1' },
      ],
      { summary: 'Initial parallel kickoff' },
    )
    expect(prop.status).toBe('pending')
    expect(prop.items).toHaveLength(3)
    expect(await h.store.readActiveWork(proj.slug)).toContain(
      'Pending thread proposals',
    )

    const afterDismiss = await h.orchestrator.dismissProposedThread(
      proj.slug,
      prop.id,
      'item-c',
    )
    expect(afterDismiss.status).toBe('pending')
    expect(afterDismiss.items.find((i) => i.id === 'item-c')?.status).toBe(
      'dismissed',
    )

    const batch = await h.orchestrator.startAllProposedThreads(
      proj.slug,
      prop.id,
      { runSetupScript: false },
    )
    for (const launched of batch.started) {
      cleanupCallbacks.push(async () => {
        await h.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: launched.worktree.worktreePath,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {})
      })
    }

    expect(batch.started).toHaveLength(2)
    expect(batch.failed).toHaveLength(0)
    expect(batch.proposal.status).toBe('resolved')
    expect(h.getMaxConcurrentRuns()).toBeGreaterThanOrEqual(2)

    await expect(
      h.orchestrator.startProposedThread(proj.slug, prop.id, 'item-a'),
    ).rejects.toMatchObject({ status: 409, statusCode: 409 })

    const prop2 = await h.orchestrator.proposeThreads(proj.slug, [
      { id: 'single-1', title: 'Single Row Task', repoId: 'r1' },
      { id: 'single-2', title: 'Dismiss Later', repoId: 'r1' },
    ])
    const singleStart = await h.orchestrator.startProposedThread(
      proj.slug,
      prop2.id,
      'single-1',
      { runSetupScript: false },
    )
    cleanupCallbacks.push(async () => {
      await h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: singleStart.launched.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    expect(singleStart.item.status).toBe('started')
    expect(singleStart.item.threadId).toBe(singleStart.launched.thread.id)

    const spawned = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Immediate Unambiguous Task',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: spawned.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    expect(spawned.thread.title).toBe('Immediate Unambiguous Task')

    const activeWork = await h.store.readActiveWork(proj.slug)
    expect(activeWork).toContain(`[[thread:${spawned.thread.id}]]`)
  })

  test('batches waiting_human, completed, and failed wake-ups into ONE Main message referencing [[thread:<id>]] with Head 1/3 + Tail 2/3 truncation', async () => {
    const h = createOrchestratorHarness({
      wakeBatchWindowMs: 60,
      wakeExcerptMaxChars: 240,
    })
    const proj = await h.store.createProject({
      name: 'Wake Coalesce',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await h.launcher.launchMain(proj.slug)
    const w1 = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Needs Approval',
      repoId: 'r1',
      runSetupScript: false,
    })
    const w2 = await h.orchestrator.spawnThread(proj.slug, {
      title: 'PR Ready',
      repoId: 'r1',
      runSetupScript: false,
    })
    const w3 = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Build Crashed',
      repoId: 'r1',
      runSetupScript: false,
    })
    for (const w of [w1, w2, w3]) {
      cleanupCallbacks.push(async () => {
        await h.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: w.worktree.worktreePath,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {})
      })
    }

    h.approvals.set(
      w1.terminal.address,
      makeApprovalSnapshot(
        w1.terminal.address,
        'Allow destructive migration?',
        'bun run db:migrate',
      ),
    )
    h.transcripts.set(w2.terminal.address, {
      terminal: w2.terminal.address,
      binding: { kind: 'unbound', engine: 'claude', reason: 'test' },
      messages: [
        {
          id: 'm1',
          sessionId: 's',
          role: 'assistant',
          text: 'EARLIER_TRANSCRIPT_NOISE_NEVER_COPY',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'm2',
          sessionId: 's',
          role: 'assistant',
          text: `START_BRIEF: finished slice. ${'filler '.repeat(120)}PR_LINK: https://github.com/glows777/Vela/pull/999`,
          createdAt: new Date().toISOString(),
        },
      ],
      hasEarlier: false,
      totalLines: 2,
    })

    h.orchestrator.enqueueReconcileWakeEvents([
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: w1.thread.id,
        threadTitle: w1.thread.title,
        terminalAddress: w1.terminal.address,
        machine: null,
        engine: 'claude',
        kind: 'waiting_human',
        previousStatus: 'working',
        nextStatus: 'waiting_human',
        statusMessage: 'Awaiting approval for migration',
        observedAt: Date.now(),
      },
    ])
    h.orchestrator.enqueueReconcileWakeEvents([
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: w2.thread.id,
        threadTitle: w2.thread.title,
        terminalAddress: w2.terminal.address,
        machine: null,
        engine: 'claude',
        kind: 'completed',
        previousStatus: 'working',
        nextStatus: 'ready_for_review',
        observedAt: Date.now(),
      },
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: w3.thread.id,
        threadTitle: w3.thread.title,
        terminalAddress: w3.terminal.address,
        machine: null,
        engine: 'claude',
        kind: 'error',
        previousStatus: 'working',
        nextStatus: 'waiting_human',
        exitCode: 1,
        statusMessage: 'TypeError: cannot read property foo at stack.ts:42',
        observedAt: Date.now(),
      },
    ])

    const deadline = Date.now() + 2_000
    while (h.sentMessages.length === 0 && Date.now() < deadline) {
      await Bun.sleep(15)
    }

    expect(h.sentMessages).toHaveLength(1)
    expect(h.sentMessages[0]!.terminal).toBe(main.terminal.address)
    const msg = h.sentMessages[0]!.text
    expect(msg).toContain('3 updates coalesced')
    expect(msg).toContain(`[[thread:${w1.thread.id}]]`)
    expect(msg).toContain('waiting for human input')
    expect(msg).toContain('Allow destructive migration?')
    expect(msg).toContain(`[[thread:${w2.thread.id}]]`)
    expect(msg).toContain('START_BRIEF: finished slice.')
    expect(msg).toContain('PR_LINK: https://github.com/glows777/Vela/pull/999')
    expect(msg).toContain('… [omitted ')
    expect(msg).not.toContain('EARLIER_TRANSCRIPT_NOISE_NEVER_COPY')
    expect(msg).toContain(`[[thread:${w3.thread.id}]]`)
    expect(msg).toContain('failed')
    expect(msg).toContain('exit 1')
    expect(msg).toContain('stack.ts:42')
  })

  test('wake-batcher returns main_not_live without throwing when Main is missing and skips send after dispose()', async () => {
    const h = createOrchestratorHarness({ wakeBatchWindowMs: 500 })
    const proj = await h.store.createProject({
      name: 'Missing Main Wake',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await h.launcher.launchMain(proj.slug)
    h.terminals.delete(main.terminal.address)

    h.orchestrator.enqueueWakeItems([
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: 'thr_1',
        threadTitle: 'Orphaned update',
        state: 'completed',
        kind: 'completed',
        outputExcerpt: 'Done',
        observedAt: Date.now(),
      },
    ])
    const flushed = await h.orchestrator.flushPendingWakes(proj.slug)
    expect(flushed).toHaveLength(1)
    expect(flushed[0]!.delivered).toBe(false)
    expect(flushed[0]!.reason).toBe('main_not_live')
    expect(h.sentMessages).toHaveLength(0)

    const liveMain = await h.launcher.launchMain(proj.slug)
    h.orchestrator.enqueueWakeItems([
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: 'thr_2',
        threadTitle: 'Racing dispose',
        terminalAddress: liveMain.terminal.address,
        state: 'completed',
        kind: 'completed',
        observedAt: Date.now(),
      },
    ])
    const flushP = h.orchestrator.flushPendingWakes(proj.slug)
    await h.orchestrator.dispose()
    await flushP
    expect(h.sentMessages).toHaveLength(0)
  })

  test('wake-batcher retries transient HcReplyError unavailable, re-queues on exhaustion without dropping wakes, isolates fatal errors, and cancels retry sleep on dispose()', async () => {
    let failCount = 2
    let sendAttempts = 0
    const h = createOrchestratorHarness({
      wakeBatchWindowMs: 500,
      wakeSendRetryDelaysMs: [10, 15, 20],
      wakeRequeueDelayMs: 5_000,
      wakeMaxRequeueAttempts: 2,
      onSend: () => {
        sendAttempts++
        if (failCount > 0) {
          failCount--
          throw new HcReplyError(
            'unavailable',
            't1 is still starting: its output has not settled',
            'nothing was typed; check hc read t1, then retry',
          )
        }
      },
    })
    const proj = await h.store.createProject({
      name: 'Transient Unavailable Wake',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await h.launcher.launchMain(proj.slug)

    // 1. Transient unavailable (2 rejections -> 3rd attempt delivers inside same flush)
    h.orchestrator.enqueueRoutineWake({
      projectSlug: proj.slug,
      projectId: proj.id,
      routineId: 'rtn_1',
      routineName: 'Post-handoff check',
      status: 'ok',
      output: 'PR #1249 ready',
      observedAt: Date.now(),
    })
    const recovered = await h.orchestrator.flushPendingWakes(proj.slug)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.delivered).toBe(true)
    expect(recovered[0]!.mainTerminalAddress).toBe(main.terminal.address)
    expect(sendAttempts).toBe(3)
    expect(h.sentMessages).toHaveLength(1)
    expect(h.sentMessages[0]!.text).toContain('Post-handoff check')
    expect(h.errors).toHaveLength(0)

    // 2. Exhausted unavailable: returns { delivered: false, reason: 'main_unavailable' },
    //    re-queues unsent items without dropping them, merges newer items, and delivers once settled!
    failCount = 10
    sendAttempts = 0
    h.orchestrator.enqueueWakeItems([
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: 'thr_keep',
        threadTitle: 'Unsent Worker',
        state: 'completed',
        kind: 'completed',
        outputExcerpt: 'preserved across requeue',
        observedAt: Date.now(),
      },
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: 'thr_update',
        threadTitle: 'Older Snapshot',
        state: 'waiting_human',
        kind: 'waiting_human',
        outputExcerpt: 'stale status',
        observedAt: Date.now(),
      },
    ])
    const exhausted = await h.orchestrator.flushPendingWakes(proj.slug)
    expect(exhausted).toHaveLength(1)
    expect(exhausted[0]!.delivered).toBe(false)
    expect(exhausted[0]!.reason).toBe('main_unavailable')
    expect(sendAttempts).toBe(4) // 1 initial + 3 retries
    expect(h.sentMessages).toHaveLength(1)

    // Newer update for thr_update arrives while Main finishes settling
    h.orchestrator.enqueueWakeItems([
      {
        projectSlug: proj.slug,
        projectId: proj.id,
        threadId: 'thr_update',
        threadTitle: 'Fresh Snapshot',
        state: 'completed',
        kind: 'completed',
        outputExcerpt: 'latest status wins',
        observedAt: Date.now(),
      },
    ])
    failCount = 0
    const redelivered = await h.orchestrator.flushPendingWakes(proj.slug)
    expect(redelivered).toHaveLength(1)
    expect(redelivered[0]!.delivered).toBe(true)
    expect(h.sentMessages).toHaveLength(2)
    expect(h.sentMessages[1]!.text).toContain('[[thread:thr_keep]]')
    expect(h.sentMessages[1]!.text).toContain('preserved across requeue')
    expect(h.sentMessages[1]!.text).toContain('[[thread:thr_update]]')
    expect(h.sentMessages[1]!.text).toContain('latest status wins')
    expect(h.sentMessages[1]!.text).not.toContain('stale status')

    // 3. Non-retryable fatal error: fails once (no double-typing), reports onError, never throws
    let fatalCalls = 0
    const hFatal = createOrchestratorHarness({
      wakeBatchWindowMs: 500,
      wakeSendRetryDelaysMs: [200, 200],
      onSend: () => {
        fatalCalls++
        throw new Error('RPC timeout after write')
      },
    })
    const pFatal = await hFatal.store.createProject({
      name: 'Fatal Send Wake',
      repos: [
        { id: 'r1', path: hFatal.repo, machine: null, defaultBranch: 'main' },
      ],
    })
    await hFatal.launcher.launchMain(pFatal.slug)
    hFatal.orchestrator.enqueueWakeItems([
      {
        projectSlug: pFatal.slug,
        projectId: pFatal.id,
        threadId: 'thr_fatal',
        threadTitle: 'Fatal Case',
        state: 'failed',
        kind: 'error',
        outputExcerpt: 'boom',
        observedAt: Date.now(),
      },
    ])
    const fatalRes = await hFatal.orchestrator.flushPendingWakes(pFatal.slug)
    expect(fatalRes).toHaveLength(1)
    expect(fatalRes[0]!.delivered).toBe(false)
    expect(fatalRes[0]!.reason).toBe('send_failed')
    expect(fatalCalls).toBe(1)
    expect(hFatal.errors).toHaveLength(1)

    // 4. dispose() cancels long retry sleep immediately (< 500ms) with 0 leaked timers
    const hDispose = createOrchestratorHarness({
      wakeBatchWindowMs: 500,
      wakeSendRetryDelaysMs: [10_000],
      onSend: () => {
        throw new HcReplyError(
          'unavailable',
          'still starting: its output has not settled',
        )
      },
    })
    const pDispose = await hDispose.store.createProject({
      name: 'Dispose Mid Retry',
      repos: [
        { id: 'r1', path: hDispose.repo, machine: null, defaultBranch: 'main' },
      ],
    })
    await hDispose.launcher.launchMain(pDispose.slug)
    hDispose.orchestrator.enqueueWakeItems([
      {
        projectSlug: pDispose.slug,
        projectId: pDispose.id,
        threadId: 'thr_disp',
        threadTitle: 'Mid Retry',
        state: 'completed',
        kind: 'completed',
        outputExcerpt: 'done',
        observedAt: Date.now(),
      },
    ])
    const startedAt = Date.now()
    const inFlightFlush = hDispose.orchestrator.flushPendingWakes(pDispose.slug)
    await Bun.sleep(20)
    await hDispose.orchestrator.dispose()
    const disposedRes = await inFlightFlush
    expect(Date.now() - startedAt).toBeLessThan(500)
    expect(disposedRes).toEqual([])
    expect(hDispose.sentMessages).toHaveLength(0)
  })
})
