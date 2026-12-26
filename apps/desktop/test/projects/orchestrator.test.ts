import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  computeApprovalFingerprint,
  type MainWakeDispatchResult,
  type ProjectApprovalAdapter,
  ProjectConflictError,
  ProjectOrchestrator,
} from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  extractThreadOutputExcerpt,
  truncateHeadTail,
} from '../../src/main/projects/truncation.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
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
  overrides: {
    turn?: number
    foregroundPid?: number | null
    title?: string
    command?: string
    promptKey?: string
  } = {},
): HerdrApprovalSnapshot {
  const title = overrides.title ?? 'Run shell command?'
  const command = overrides.command ?? 'bun test'
  return {
    address,
    foregroundPid:
      overrides.foregroundPid !== undefined ? overrides.foregroundPid : 4242,
    turn: overrides.turn ?? 3,
    statusKind: 'permission',
    observedAtMs: Date.now(),
    promptKey: overrides.promptKey ?? `key:${title}:${command}`,
    parsed: {
      kind: 'permission',
      mode: 'numbered',
      title,
      screen: `${title}\n${command}\n1. Allow\n2. Deny`,
      context: {
        title: 'Bash command',
        detail: [command],
        command,
        notes: [],
      },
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
  runDelayMs?: number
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
  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  const approvals = new Map<string, HerdrApprovalSnapshot | null>()
  const resolvedApprovals: HerdrResolveApprovalInput[] = []
  let resolveHook:
    | ((
        input: HerdrResolveApprovalInput,
      ) => Promise<HerdrResolveApprovalResult>)
    | null = null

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
        if (opts?.runDelayMs) {
          await Bun.sleep(opts.runDelayMs)
        }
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
    async resolveApproval(input) {
      resolvedApprovals.push(input)
      if (resolveHook) return await resolveHook(input)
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
    onEvent: (ev) => {
      if (ev.type === 'main_wake_dispatched') {
        dispatchedWakes.push(ev.result)
      }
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
    handoff,
    orchestrator,
    notifications,
    worktreeService,
    terminals,
    sentMessages,
    transcripts,
    approvals,
    resolvedApprovals,
    dispatchedWakes,
    getMaxConcurrentRuns: () => maxConcurrentRuns,
    setResolveHook: (
      fn:
        | ((
            input: HerdrResolveApprovalInput,
          ) => Promise<HerdrResolveApprovalResult>)
        | null,
    ) => {
      resolveHook = fn
    },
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

describe('Head 1/3 + Tail 2/3 tail-preserving truncation', () => {
  test('preserves opening 1/3 and final 2/3 conclusions/PR URLs with exact omitted-char marker', () => {
    const short = truncateHeadTail('short output', 200)
    expect(short.truncated).toBe(false)
    expect(short.omittedChars).toBe(0)
    expect(short.text).toBe('short output')

    const headPart = 'HEADER_CONTEXT: investigating auth token race condition. '
    const middleNoise = 'verbose debug log line 0123456789\n'.repeat(120)
    const tailPart =
      'FINAL CONCLUSION: fixed lock ordering bug.\nPR: https://github.com/glows777/Vela/pull/4242\nERROR_STACK: zero failures.'
    const full = `${headPart}${middleNoise}${tailPart}`

    const res = truncateHeadTail(full, 360)
    expect(res.truncated).toBe(true)
    expect(res.text.length).toBeLessThanOrEqual(360)
    expect(res.text).toContain('HEADER_CONTEXT: investigating auth')
    expect(res.text).toContain('FINAL CONCLUSION: fixed lock ordering bug.')
    expect(res.text).toContain('https://github.com/glows777/Vela/pull/4242')
    expect(res.text).toContain(`… [omitted ${res.omittedChars} chars] …`)
    expect(res.omittedChars).toBe(
      res.originalLength - res.headChars - res.tailChars,
    )
    // Tail keeps ~2/3 and head keeps ~1/3
    expect(res.tailChars).toBeGreaterThanOrEqual(res.headChars * 1.9)
    expect(res.headChars).toBeGreaterThan(80)

    // Never splits UTF-16 surrogate pairs
    const emojiStr = `${'🚀'.repeat(40)}${'x'.repeat(500)}${'🎯'.repeat(60)}`
    const emojiTrunc = truncateHeadTail(emojiStr, 150)
    expect(emojiTrunc.text.length).toBeLessThanOrEqual(150)
    expect(emojiTrunc.text.includes('\uFFFD')).toBe(false)
  })

  test('extractThreadOutputExcerpt reads only latest assistant message (never entire transcript)', () => {
    const msgs: Pick<Message, 'role' | 'text'>[] = [
      { role: 'user', text: 'Run audit' },
      { role: 'assistant', text: 'OLD_TURN_SECRET_SHOULD_NOT_BE_COPIED' },
      { role: 'user', text: 'Now fix it' },
      {
        role: 'assistant',
        text: `${'step '.repeat(200)}DONE_PR_URL: https://github.com/glows777/Vela/pull/777`,
      },
    ]
    const excerpt = extractThreadOutputExcerpt({
      messages: msgs,
      maxChars: 240,
    })
    expect(excerpt).not.toBeNull()
    expect(excerpt!.text).not.toContain('OLD_TURN_SECRET_SHOULD_NOT_BE_COPIED')
    expect(excerpt!.text).toContain(
      'DONE_PR_URL: https://github.com/glows777/Vela/pull/777',
    )
  })
})

describe('ProjectOrchestrator dual-mode propose/spawn, coalesced all-state wakes, and Ask 409', () => {
  test('supports proposeThreads, single-row start/dismiss, parallel startAll, and immediate spawnThread', async () => {
    const h = createOrchestratorHarness({ runDelayMs: 40 })
    const proj = await h.store.createProject({
      name: 'Dual Mode',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })

    // 1. Propose 3 threads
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
        {
          id: 'item-c',
          title: 'Skip Me',
          repoId: 'r1',
        },
      ],
      { summary: 'Initial parallel kickoff' },
    )
    expect(prop.status).toBe('pending')
    expect(prop.items).toHaveLength(3)
    expect(await h.store.readActiveWork(proj.slug)).toContain(
      'Pending thread proposals',
    )

    // 2. Dismiss single row
    const afterDismiss = await h.orchestrator.dismissProposedThread(
      proj.slug,
      prop.id,
      'item-c',
    )
    expect(afterDismiss.status).toBe('pending')
    expect(afterDismiss.items.find((i) => i.id === 'item-c')?.status).toBe(
      'dismissed',
    )

    // 3. Batch-start remaining 2 pending items IN PARALLEL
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

    // Re-starting an already started item rejects with 409 ProjectConflictError
    await expect(
      h.orchestrator.startProposedThread(proj.slug, prop.id, 'item-a'),
    ).rejects.toMatchObject({ status: 409, statusCode: 409 })

    // 4. Single-row start on a fresh proposal + immediate spawnThread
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
      makeApprovalSnapshot(w1.terminal.address, {
        title: 'Allow destructive migration?',
        command: 'bun run db:migrate',
      }),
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

    // Fire 3 concurrent transitions across all 3 wake states within the 60ms batch window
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

    // Wait for batch window to fire ONCE
    const deadline = Date.now() + 2_000
    while (h.sentMessages.length === 0 && Date.now() < deadline) {
      await Bun.sleep(15)
    }

    // All 3 concurrent events MUST coalesce into ONE single Main message!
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

  test('enforces Ask 409 optimistic lock against stale fingerprints, stale versions, expired prompts, and concurrent double-approvals', async () => {
    const h = createOrchestratorHarness()
    const proj = await h.store.createProject({
      name: 'Ask Lock',
      repos: [{ id: 'r1', path: h.repo, machine: null, defaultBranch: 'main' }],
    })
    const worker = await h.orchestrator.spawnThread(proj.slug, {
      title: 'Dangerous Shell Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await h.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    const safePrompt = makeApprovalSnapshot(worker.terminal.address, {
      title: 'Run safe unit tests?',
      command: 'bun test apps/desktop/test/projects/',
    })
    const dangerPrompt = makeApprovalSnapshot(worker.terminal.address, {
      title: 'Delete production directory?',
      command: 'rm -rf /important/prod',
    })
    expect(computeApprovalFingerprint(safePrompt)).not.toBe(
      computeApprovalFingerprint(dangerPrompt),
    )

    h.approvals.set(worker.terminal.address, safePrompt)
    const seen = await h.orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    expect(seen).not.toBeNull()
    expect(seen!.version).toBe(1)

    // Missing both expectedVersion and promptFingerprint MUST fail loudly
    await expect(
      h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toThrow(/Optimistic lock required/i)

    // Prompt changes to a dangerous command before caller clicks Approve -> MUST throw 409 with ZERO keystrokes!
    h.approvals.set(worker.terminal.address, dangerPrompt)
    let caught: unknown = null
    try {
      await h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: seen!.version,
        promptFingerprint: seen!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(ProjectConflictError)
    const conflict = caught as ProjectConflictError
    expect(conflict.status).toBe(409)
    expect(conflict.statusCode).toBe(409)
    expect(conflict.reason).toBe('prompt_fingerprint_mismatch')
    expect(h.resolvedApprovals).toHaveLength(0)

    // Caller re-reads latest prompt (version bumped to 2)
    const fresh = await h.orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    expect(fresh!.version).toBe(2)

    // Stale version (1) with matching fingerprint still fails with 409!
    await expect(
      h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: 1,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'version_mismatch' })
    expect(h.resolvedApprovals).toHaveLength(0)

    // Concurrent double-resolve race: EXACTLY 1 succeeds, 1 throws 409, ZERO duplicate keystrokes!
    h.setResolveHook(async () => {
      await Bun.sleep(25)
      return { ok: true, via: 'automatic_input' }
    })
    const [r1, r2] = await Promise.allSettled([
      h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: fresh!.version,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
      h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: fresh!.version,
        promptFingerprint: fresh!.promptFingerprint,
        action: { kind: 'select', optionIndex: 1 },
      }),
    ])
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled')
    const rejected = [r1, r2].filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    )
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]!.reason).toBeInstanceOf(ProjectConflictError)
    expect((rejected[0]!.reason as ProjectConflictError).status).toBe(409)
    expect(h.resolvedApprovals).toHaveLength(1)

    // Expired/vanished approval throws 409 approval_expired
    h.setResolveHook(null)
    h.approvals.set(worker.terminal.address, null)
    await expect(
      h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: 2,
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'approval_expired' })

    // Live TOCTOU staleness returned by approval-service maps to 409 ProjectConflictError
    const thirdPrompt = makeApprovalSnapshot(worker.terminal.address, {
      title: 'Confirm push?',
      command: 'git push',
      turn: 4,
    })
    h.approvals.set(worker.terminal.address, thirdPrompt)
    const third = await h.orchestrator.getThreadApproval(
      proj.slug,
      worker.thread.id,
    )
    h.setResolveHook(async () => ({
      ok: false,
      stale: true,
      reason: 'prompt_changed',
    }))
    await expect(
      h.orchestrator.resolveThreadApproval(proj.slug, worker.thread.id, {
        expectedVersion: third!.version,
        promptFingerprint: third!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'prompt_changed' })
  })
})
