import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import {
  type ProjectApprovalAdapter,
  ProjectOrchestrator,
  type ProjectOrchestratorEvent,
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

function createOrchestratorHarness(opts?: {
  onRunEnter?: (activeRuns: number) => Promise<void> | void
  onSend?: (terminal: string, text: string) => Promise<void> | void
  onProposedThreadStarted?: ConstructorParameters<
    typeof ProjectOrchestrator
  >[0]['onProposedThreadStarted']
  onEvent?: (event: ProjectOrchestratorEvent) => void
}) {
  const agentDir = makeTempDir('vela-orch-agent-')
  const fakeHome = makeTempDir('vela-orch-home-')
  const repo = initGitRepo('orch-main')
  const store = new ProjectStore({ agentDir, env: {} })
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
        if (opts?.onRunEnter) await opts.onRunEnter(activeRuns)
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

  const orchestrator = new ProjectOrchestrator({
    store,
    launcher,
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
    onProposedThreadStarted: opts?.onProposedThreadStarted,
    onEvent: opts?.onEvent,
    onError: (err) => {
      errors.push(err)
    },
  })

  cleanupCallbacks.push(async () => {
    await orchestrator.dispose()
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
    let barrierActive = true
    let releaseBarrier!: () => void
    const bothEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const h = createOrchestratorHarness({
      onRunEnter: async (activeRuns) => {
        if (!barrierActive) return
        if (activeRuns >= 2) {
          barrierActive = false
          releaseBarrier()
          return
        }
        await Promise.race([bothEntered, Bun.sleep(2_000)])
      },
    })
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
    expect(await h.store.listProposals(proj.slug)).toHaveLength(1)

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
    expect(
      (await h.store.listThreads(proj.slug)).some(
        (t) => t.id === spawned.thread.id,
      ),
    ).toBe(true)
  })

  test('preserves quoteMessageId across proposeThreads -> startProposedThread and notifies onProposedThreadStarted', async () => {
    const startedRelays: Array<{
      proposalId: string
      itemId: string
      threadId: string
      prompt?: string
      quoteMessageId?: string
    }> = []
    const h = createOrchestratorHarness({
      onProposedThreadStarted: (info) => {
        startedRelays.push({
          proposalId: info.proposal.id,
          itemId: info.item.id,
          threadId: info.launched.thread.id,
          prompt: info.item.prompt,
          quoteMessageId:
            info.item.quoteMessageId ?? info.proposal.quoteMessageId,
        })
      },
    })
    const proj = await h.store.createProject({
      name: 'Quoted Proposals',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const prop = await h.orchestrator.proposeThreads(
      proj.slug,
      [
        {
          id: 'quoted-a',
          title: 'Audit Auth',
          prompt: 'Verify OAuth callback',
          repoId: 'r1',
          quoteMessageId: 'msg_item_specific',
        },
        {
          id: 'quoted-b',
          title: 'Audit Billing',
          prompt: 'Verify invoices',
          repoId: 'r1',
        },
      ],
      { quoteMessageId: 'msg_proposal_default' },
    )
    expect(prop.quoteMessageId).toBe('msg_proposal_default')
    expect(prop.items[0]?.quoteMessageId).toBe('msg_item_specific')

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
    expect(batch.failed).toEqual([])
    expect(batch.started).toHaveLength(2)
    expect(batch.started[0]!.thread.rootMessageId).toBe('msg_item_specific')
    expect(batch.started[1]!.thread.rootMessageId).toBe('msg_proposal_default')
    expect(startedRelays).toHaveLength(2)
    expect(startedRelays.map((r) => r.quoteMessageId).sort()).toEqual([
      'msg_item_specific',
      'msg_proposal_default',
    ])
  })

  test('dismissProposedThread and startProposedThread handle failed proposal items cleanly (single, bulk, and retry)', async () => {
    const h = createOrchestratorHarness()
    const proj = await h.store.createProject({
      name: 'Failed Proposal Recovery',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const prop = await h.orchestrator.proposeThreads(proj.slug, [
      { id: 'fail-retry', title: 'Retryable Task', repoId: 'r1' },
      { id: 'fail-dismiss', title: 'Dismissible Failed Task', repoId: 'r1' },
      { id: 'fail-bulk', title: 'Bulk Dismissed Failed Task', repoId: 'r1' },
    ])

    // Fail all three launches by passing a non-existent baseRef override
    for (const item of prop.items) {
      await expect(
        h.orchestrator.startProposedThread(proj.slug, prop.id, item.id, {
          baseRef: 'refs/heads/does-not-exist-for-failure-test',
          runSetupScript: false,
        }),
      ).rejects.toThrow()
    }

    const afterFailures = (await h.orchestrator.listProposals(proj.slug)).find(
      (p) => p.id === prop.id,
    )!
    expect(afterFailures.items.every((i) => i.status === 'failed')).toBe(true)
    expect(afterFailures.items.every((i) => Boolean(i.error))).toBe(true)

    // Single-item dismissal removes a failed item and clears its error
    const afterSingleDismiss = await h.orchestrator.dismissProposedThread(
      proj.slug,
      prop.id,
      'fail-dismiss',
    )
    const dismissedItem = afterSingleDismiss.items.find(
      (i) => i.id === 'fail-dismiss',
    )!
    expect(dismissedItem.status).toBe('dismissed')
    expect(dismissedItem.error).toBeUndefined()
    expect(dismissedItem.dismissedAt).toBeDefined()

    // Retrying a failed item succeeds and clears its error
    const retried = await h.orchestrator.startProposedThread(
      proj.slug,
      prop.id,
      'fail-retry',
      { runSetupScript: false },
    )
    cleanupCallbacks.push(async () => {
      await h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: retried.launched.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    expect(retried.item.status).toBe('started')
    expect(retried.item.error).toBeUndefined()
    expect(retried.item.threadId).toBe(retried.launched.thread.id)

    // Bulk dismissal (itemId omitted) dismisses remaining failed items without touching started ones
    const afterBulkDismiss = await h.orchestrator.dismissProposedThread(
      proj.slug,
      prop.id,
    )
    expect(
      afterBulkDismiss.items.find((i) => i.id === 'fail-retry')?.status,
    ).toBe('started')
    const bulkItem = afterBulkDismiss.items.find((i) => i.id === 'fail-bulk')!
    expect(bulkItem.status).toBe('dismissed')
    expect(bulkItem.error).toBeUndefined()
    expect(afterBulkDismiss.status).toBe('resolved')

    // All-failed batch transitions to `dismissed` after bulk dismissal
    const allFailProp = await h.orchestrator.proposeThreads(proj.slug, [
      { id: 'only-fail', title: 'Only Failed', repoId: 'r1' },
    ])
    await expect(
      h.orchestrator.startProposedThread(
        proj.slug,
        allFailProp.id,
        'only-fail',
        {
          baseRef: 'refs/heads/does-not-exist-for-failure-test',
          runSetupScript: false,
        },
      ),
    ).rejects.toThrow()
    const dismissedBatch = await h.orchestrator.dismissProposedThread(
      proj.slug,
      allFailProp.id,
    )
    expect(dismissedBatch.status).toBe('dismissed')
    expect(dismissedBatch.items[0]?.status).toBe('dismissed')
    expect(dismissedBatch.items[0]?.error).toBeUndefined()
  })

  test('emits thread_launched strictly before proposal_updated and before onProposedThreadStarted resolves', async () => {
    const timeline: string[] = []
    let releaseBatchRelay!: () => void
    let markBatchRelayEntered!: () => void
    const batchRelayEntered = new Promise<void>((resolve) => {
      markBatchRelayEntered = resolve
    })
    const batchRelayGate = new Promise<void>((resolve) => {
      releaseBatchRelay = resolve
    })
    let holdRelay = true
    const h = createOrchestratorHarness({
      onEvent: (event) => {
        if (event.type === 'thread_launched') {
          timeline.push(`thread_launched:${event.result.thread.title}`)
        } else if (event.type === 'proposal_updated') {
          timeline.push(`proposal_updated:${event.proposal.status}`)
        }
      },
      onProposedThreadStarted: async (info) => {
        timeline.push(`relay_start:${info.launched.thread.title}`)
        if (holdRelay) {
          markBatchRelayEntered()
          await batchRelayGate
        }
        timeline.push(`relay_done:${info.launched.thread.title}`)
      },
    })
    const proj = await h.store.createProject({
      name: 'Causal Order',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const prop = await h.orchestrator.proposeThreads(proj.slug, [
      { id: 'c1', title: 'Open Me', repoId: 'r1' },
      { id: 'c2', title: 'Immediate Alpha', repoId: 'r1' },
    ])

    const batchPromise = h.orchestrator.startAllProposedThreads(
      proj.slug,
      prop.id,
      { runSetupScript: false },
    )
    await batchRelayEntered

    // Before onProposedThreadStarted finishes awaiting relay delivery, both
    // thread_launched events MUST already have fired BEFORE proposal_updated!
    expect(timeline.slice(0, 4)).toEqual([
      'thread_launched:Open Me',
      'thread_launched:Immediate Alpha',
      'proposal_updated:resolved',
      'relay_start:Open Me',
    ])

    holdRelay = false
    releaseBatchRelay()
    const batch = await batchPromise
    for (const launched of batch.started) {
      cleanupCallbacks.push(() =>
        h.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: launched.worktree.worktreePath,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {}),
      )
    }

    // Single startProposedThread and immediate spawnThread follow the same causal contract.
    timeline.length = 0
    const prop2 = await h.orchestrator.proposeThreads(proj.slug, [
      { id: 's1', title: 'Single Launch', repoId: 'r1' },
    ])
    const single = await h.orchestrator.startProposedThread(
      proj.slug,
      prop2.id,
      's1',
      { runSetupScript: false },
    )
    cleanupCallbacks.push(() =>
      h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: single.launched.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {}),
    )
    expect(timeline).toEqual([
      'thread_launched:Single Launch',
      'proposal_updated:resolved',
      'relay_start:Single Launch',
      'relay_done:Single Launch',
    ])

    timeline.length = 0
    const direct = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Direct Spawn',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(() =>
      h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: direct.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {}),
    )
    expect(timeline).toEqual(['thread_launched:Direct Spawn'])
  })
})
