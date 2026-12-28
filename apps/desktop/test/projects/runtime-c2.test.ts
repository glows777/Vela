import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VELA_PROJECT_MAIN_CONTEXT } from '../../src/main/herdr/host-context.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectConflictError } from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { reconcileProjects } from '../../src/main/projects/reconciler.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'
import type {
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

function initGitRepo(name = 'rt-c2-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# runtime c2 test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function createControllableHerdrHost(home: string) {
  let seq = 1
  let connection: HerdrSnapshot['connection'] = 'connected'
  let runGate: (() => Promise<void>) | null = null
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  const sentToMain: Array<{ terminal: string; text: string }> = []
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection,
    socketPath: '/tmp/isolated-rt-c2-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client: {
      getSnapshot: buildSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        if (runGate) await runGate()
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
          pid: 5100 + seq,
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
        emitSnapshot()
        return term
      },
      async get(terminal: string): Promise<HerdrTerminal> {
        const found = terminals.get(terminal)
        if (!found) throw new Error(`Terminal not found: ${terminal}`)
        return found
      },
      async label(
        terminal: string,
        labels: Record<string, string>,
      ): Promise<HerdrTerminal> {
        const existing = terminals.get(terminal)
        if (!existing) throw new Error(`Terminal not found: ${terminal}`)
        const updated = {
          ...existing,
          labels: { ...existing.labels, ...labels },
        }
        terminals.set(terminal, updated)
        emitSnapshot()
        return updated
      },
      async send(terminal: string, text: string) {
        sentToMain.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async rm(address: string) {
        terminals.delete(address)
      },
    },
    transcriptService: {
      async getTranscript(address: string) {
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
      onUpdate() {
        return () => {}
      },
    },
    approval: {
      async getApproval(address) {
        const t = terminals.get(address)
        if (t?.status?.state !== 'blocked') return null
        return {
          address,
          foregroundPid: t.pid,
          turn: t.turn,
          statusKind: 'permission',
          observedAtMs: Date.now(),
          promptKey: `pk:${t.status.msg ?? 'ask'}`,
          parsed: {
            kind: 'permission',
            mode: 'numbered',
            title: t.status.msg ?? 'Approve command?',
            screen: `${t.status.msg ?? 'Approve command?'}\n1. Allow\n2. Deny`,
            options: [
              { label: 'Allow', number: '1', keys: ['1', 'enter'] },
              { label: 'Deny', number: '2', keys: ['2', 'enter'] },
            ],
          },
        }
      },
      async resolveApproval() {
        return { ok: true, via: 'automatic_input' }
      },
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return {
    host,
    terminals,
    sentToMain,
    buildSnapshot,
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const existing = terminals.get(address)
      if (!existing) throw new Error(`Missing terminal ${address}`)
      terminals.set(address, { ...existing, ...patch })
      emitSnapshot()
    },
    setConnection(next: HerdrSnapshot['connection']) {
      connection = next
      emitSnapshot()
    },
    setRunGate(gate: (() => Promise<void>) | null) {
      runGate = gate
    },
    dispose() {
      worktreeService.dispose()
      snapshotListeners.clear()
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

describe('ProjectRuntime C2 orchestration end-to-end', () => {
  test('composes propose/startAll, batched Main wakes, Ask 409 + repeat-same-turn unblock, Handoff Main, silent routine, resolveThread vs reconcile safety, and Auto-Sleep wake', async () => {
    const agentDir = makeTempDir('vela-rt-c2-agent-')
    const fakeHome = makeTempDir('vela-rt-c2-home-')
    const repo = initGitRepo('rt-c2')
    const controllable = createControllableHerdrHost(fakeHome)
    cleanupCallbacks.push(() => controllable.dispose())

    const runtime = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'c2-e2e',
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 35,
      notificationOptions: { coalesceWindowMs: 25 },
      routinePollIntervalMs: 0,
      sleepPolicyOptions: { sweepIntervalMs: 0, doneIdleMs: 0 },
    })

    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'C2 Integrated',
      goal: 'End-to-end orchestration check',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    await runtime.store.writeInstructions(proj.slug, 'Never skip tests.')
    const main = await runtime.launchMain(proj.slug)

    // Propose & batch-start 2 threads in parallel
    const prop = await runtime.proposeThreads(proj.slug, [
      { title: 'Backend Slice', repoId: 'r1' },
      { title: 'Tests Slice', repoId: 'r1' },
    ])
    const batch = await runtime.startAllProposedThreads(proj.slug, prop.id, {
      runSetupScript: false,
    })
    for (const launched of batch.started) {
      cleanupCallbacks.push(async () => {
        await controllable.host.worktreeService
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

    const [tA, tB] = batch.started
    controllable.updateTerminal(tA!.terminal.address, {
      status: { state: 'blocked', msg: 'Run bun test?' },
    })
    controllable.updateTerminal(tB!.terminal.address, {
      state: 'finished',
      exit_code: 0,
      status: { state: 'done', msg: 'PR #1234 opened' },
    })

    const deadline = Date.now() + 2_000
    while (
      (controllable.sentToMain.length === 0 ||
        !events.some((e) => e.type === 'project_notification')) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(15)
    }

    expect(controllable.sentToMain).toHaveLength(1)
    expect(controllable.sentToMain[0]!.terminal).toBe(main.terminal.address)
    // tA (`waiting_human`) wakes Main immediately; default tB (`notifyMain: false`) records in pendingMainUpdates
    expect(controllable.sentToMain[0]!.text).toContain(
      `[[thread:${tA!.thread.id}]]`,
    )
    expect(controllable.sentToMain[0]!.text).not.toContain(
      `[[thread:${tB!.thread.id}]]`,
    )
    expect(
      runtime.listPendingMainUpdates(proj.slug).map((u) => u.threadId),
    ).toEqual([tB!.thread.id])
    // Human notification channel stays decoupled and coalesces BOTH waiting_human + silent completion!
    expect(
      events.some(
        (e) => e.type === 'project_notification' && e.notification.count === 2,
      ),
    ).toBe(true)

    // Ask 409 lock rejects stale fingerprint then succeeds on fresh fingerprint
    const approval = await runtime.getThreadApproval(proj.slug, tA!.thread.id)
    expect(approval).not.toBeNull()
    await expect(
      runtime.resolveThreadApproval(proj.slug, tA!.thread.id, {
        expectedVersion: approval!.version,
        promptFingerprint: 'sha256:stale-fingerprint',
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({ status: 409 })
    const approved = await runtime.resolveThreadApproval(
      proj.slug,
      tA!.thread.id,
      {
        expectedVersion: approval!.version,
        promptFingerprint: approval!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      },
    )
    expect(approved.ok).toBe(true)

    // Leaving blocked -> re-entering blocked with IDENTICAL prompt in same turn MUST succeed (no deadlock!)
    controllable.updateTerminal(tA!.terminal.address, {
      status: { state: 'working' },
    })
    controllable.updateTerminal(tA!.terminal.address, {
      status: { state: 'blocked', msg: 'Run bun test?' },
    })
    const secondApproval = await runtime.getThreadApproval(
      proj.slug,
      tA!.thread.id,
    )
    expect(secondApproval).not.toBeNull()
    expect(secondApproval!.version).toBeGreaterThan(approval!.version)
    const secondResolved = await runtime.resolveThreadApproval(
      proj.slug,
      tA!.thread.id,
      {
        expectedVersion: secondApproval!.version,
        promptFingerprint: secondApproval!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      },
    )
    expect(secondResolved.ok).toBe(true)

    // Handoff Main switches engine and archives previous Main read-only
    const handedOff = await runtime.handoffMain(proj.slug, {
      engine: 'codex',
      reason: 'Context compaction handoff',
    })
    expect(handedOff.launched.engine).toBe('codex')
    expect(handedOff.previousMain?.readOnly).toBe(true)
    expect(handedOff.bootstrapMessage).toContain('vela project info')
    expect(handedOff.bootstrapMessage).not.toContain('Never skip tests.')
    expect(handedOff.activeWorkMarkdown).toContain('## Active work')
    expect(handedOff.launched.terminal.argv.join(' ')).toContain(
      VELA_PROJECT_MAIN_CONTEXT,
    )

    // Routine `(no output)` stays completely silent
    await runtime.store.upsertRoutine(proj.slug, {
      id: 'rtn_quiet',
      name: 'Quiet Check',
      prompt: 'Check status',
      enabled: true,
      trigger: { kind: 'webhook', event: 'push', repo: 'glows777/Vela' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    runtime.setRoutineExecutor(async () => '(no output)')
    const sentBeforeRoutine = controllable.sentToMain.length
    const runs = await runtime.handleGitHubWebhook({
      event: 'push',
      repo: 'glows777/Vela',
    })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.silent).toBe(true)
    await runtime.flushPendingWakes(proj.slug)
    expect(controllable.sentToMain.length).toBe(sentBeforeRoutine)

    // Resolve thread vs concurrent reconcileProjects NEVER reverts 'done' -> 'ready_for_review'
    const sessId = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
    await controllable.host.client.label(tB!.terminal.address, {
      'vela.session': `claude:id:${sessId}`,
    })
    await Promise.all([
      runtime.resolveThread(proj.slug, tB!.thread.id),
      reconcileProjects(runtime.store, controllable.buildSnapshot()),
    ])
    const afterRace = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === tB!.thread.id,
    )!
    expect(afterRace.status).toBe('done')

    // 0-PTY reclaim + O(1) wake via persisted H2 vela.session
    const slept = await runtime.sleepThread(proj.slug, tB!.thread.id, {
      manual: true,
      reclaimZeroPty: true,
    })
    expect(slept.slept).toBe(true)
    expect(controllable.terminals.has(tB!.terminal.address)).toBe(false)

    const woken = await runtime.wakeThread(proj.slug, tB!.thread.id)
    expect(woken.woken).toBe(true)
    if (woken.woken) {
      expect(woken.mode).toBe('zero_pty_resume')
      expect(woken.terminal.argv[0]).toBe('claude')
      expect(woken.terminal.argv.slice(-2)).toEqual(['--resume', sessId])
    }

    await runtime.dispose()
  })

  test('retains wake events across transient hc disconnects until reconnect and rejects proposal dismissal while launching', async () => {
    const agentDir = makeTempDir('vela-rt-c2-disc-')
    const fakeHome = makeTempDir('vela-rt-c2-disc-home-')
    const repo = initGitRepo('rt-c2-disc')
    const controllable = createControllableHerdrHost(fakeHome)
    cleanupCallbacks.push(() => controllable.dispose())

    const runtime = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 120,
      notificationOptions: { coalesceWindowMs: 25 },
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Disconnect & Proposal Race',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)
    const worker = await runtime.spawnThread(proj.slug, {
      title: 'Ready Worker',
      notifyMain: true,
    })

    // 1. Worker finishes -> reconcile enqueues ready_for_review wake -> hc disconnects
    //    during batching window -> flush returns herdr_disconnected AND retains the wake!
    controllable.updateTerminal(worker.terminal.address, {
      state: 'finished',
      exit_code: 0,
      status: { state: 'idle' },
    })
    await runtime.reconcileNow()
    controllable.setConnection('disconnected')
    const offlineFlush = await runtime.flushPendingWakes(proj.slug)
    expect(offlineFlush).toHaveLength(1)
    expect(offlineFlush[0]!.delivered).toBe(false)
    expect(offlineFlush[0]!.reason).toBe('herdr_disconnected')
    expect(controllable.sentToMain).toHaveLength(0)

    // Reconnect -> retained wake dispatches automatically to Main without losing the event!
    controllable.setConnection('connected')
    const deadline = Date.now() + 2_000
    while (controllable.sentToMain.length === 0 && Date.now() < deadline) {
      await Bun.sleep(15)
    }
    expect(controllable.sentToMain).toHaveLength(1)
    expect(controllable.sentToMain[0]!.terminal).toBe(main.terminal.address)
    expect(controllable.sentToMain[0]!.text).toContain(
      `[[thread:${worker.thread.id}]]`,
    )

    // 2. Reject dismissing a proposal item (or whole proposal) while it is actively launching
    const proposal = await runtime.proposeThreads(proj.slug, [
      { title: 'Launching Item' },
      { title: 'Sibling Pending Item' },
    ])
    const [launchingItem, siblingItem] = proposal.items

    let releaseLaunch!: () => void
    let markLaunchEntered!: () => void
    const launchEntered = new Promise<void>((r) => {
      markLaunchEntered = r
    })
    const launchBlocker = new Promise<void>((r) => {
      releaseLaunch = r
    })
    controllable.setRunGate(async () => {
      markLaunchEntered()
      await launchBlocker
    })

    const startPromise = runtime.startProposedThread(
      proj.slug,
      proposal.id,
      launchingItem!.id,
    )
    await launchEntered

    // Single-item dismissal of launching row -> 409 proposal_item_already_launching
    let singleErr: unknown = null
    try {
      await runtime.dismissProposedThread(
        proj.slug,
        proposal.id,
        launchingItem!.id,
      )
    } catch (err) {
      singleErr = err
    }
    expect(singleErr).toBeInstanceOf(ProjectConflictError)
    expect((singleErr as ProjectConflictError).status).toBe(409)
    expect((singleErr as ProjectConflictError).reason).toBe(
      'proposal_item_already_launching',
    )

    // Whole-proposal dismissal while any item is launching -> 409 proposal_item_already_launching
    await expect(
      runtime.dismissProposedThread(proj.slug, proposal.id),
    ).rejects.toThrow(ProjectConflictError)

    // Dismissing an unrelated sibling row succeeds cleanly
    const dismissedSibling = await runtime.dismissProposedThread(
      proj.slug,
      proposal.id,
      siblingItem!.id,
    )
    expect(
      dismissedSibling.items.find((i) => i.id === siblingItem!.id)?.status,
    ).toBe('dismissed')

    // Let launch finish and confirm launching row transitions cleanly to 'started'
    controllable.setRunGate(null)
    releaseLaunch()
    const launchedRes = await startPromise
    expect(launchedRes.item.status).toBe('started')
    expect(launchedRes.item.threadId).toBe(launchedRes.launched.thread.id)

    await runtime.dispose()
  })
})
