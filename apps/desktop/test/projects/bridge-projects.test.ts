import { afterEach, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createBridgeServer } from '../../src/bridge/server.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  defaultReadyScreenForEngine,
  FakeHerdrCore,
  waitFor,
} from '../herdr-fake-core.ts'
import { openProjectsBridgeWs } from './bridge-projects-helper.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

const execFileAsync = promisify(execFile)

async function initGitRepo(repoDir: string): Promise<void> {
  mkdirSync(repoDir, { recursive: true })
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repoDir,
  })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], {
    cwd: repoDir,
  })
  writeFileSync(join(repoDir, 'README.md'), '# bridge projects test\n')
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })
}

function createFakeProjectHerdrHost(home: string) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const runEnvs: Array<{ address: string; env: Record<string, string> }> = []
  const sentMessages: Array<{ terminal: string; text: string }> = []
  let activeApproval: HerdrApprovalSnapshot | null = null
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/bp-fake-hc.sock',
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

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    approval: {
      async getApproval(address: string) {
        if (activeApproval && activeApproval.address === address) {
          return activeApproval
        }
        return null
      },
      async resolveApproval(input) {
        if (!activeApproval || activeApproval.address !== input.terminal) {
          return { ok: false, stale: true, reason: 'no_pending_approval' }
        }
        return { ok: true, via: 'keys' }
      },
    },
    client: {
      getSnapshot: buildSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        const address = `t${seq++}`
        const term: HerdrTerminal = {
          address,
          machine: input.on ?? null,
          engine: input.argv?.[0] ?? 'claude',
          name: input.name ?? null,
          title: input.name ?? '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 9200 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep === true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'done' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(address, term)
        runEnvs.push({ address, env: { ...(input.env ?? {}) } })
        return term
      },
      async get(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        return found
      },
      async label(address: string, labels: Record<string, string>) {
        const existing = terminals.get(address)
        if (!existing) throw new Error(`Terminal not found: ${address}`)
        const updated = {
          ...existing,
          labels: { ...existing.labels, ...labels },
        }
        terminals.set(address, updated)
        return updated
      },
      async send(terminal: string, text: string) {
        sentMessages.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async readScreen(terminal: string) {
        const term = terminals.get(terminal)
        return {
          text: defaultReadyScreenForEngine(
            term?.argv?.[0] ?? term?.engine,
            `screen:${terminal}`,
          ),
          cols: 120,
          rows: 40,
          cursor: [0, 0],
        }
      },
      async rm(address: string) {
        terminals.delete(address)
      },
    },
    subscribeSnapshot: () => () => {},
  }

  return {
    host,
    terminals,
    runEnvs,
    sentMessages,
    setApproval(snap: HerdrApprovalSnapshot | null) {
      activeApproval = snap
    },
    dispose() {
      worktreeService.dispose()
    },
  }
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Mobile Bridge WS Projects domain (Slice F2)', () => {
  test('drives end-to-end projects RPCs, live project delta events, and zero VELA_PROJECT_TOKEN leaks over WS', async () => {
    const root = makeShortTempDir('vp-f2-')
    const home = join(root, 'h')
    const repoDir = join(root, 'repo')
    await initGitRepo(repoDir)

    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    const harness = createFakeProjectHerdrHost(home)
    cleanupFns.push(() => harness.dispose())
    const projectRuntime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      routineExecutor: async ({ routine }) => ({
        status: 'ok',
        output: `Ran ${routine.name}`,
      }),
      p2pOptions: { defaultAskTimeoutMs: 3_000, sendRetryDelaysMs: [10] },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => projectRuntime.dispose())
    await projectRuntime.start()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'F2 Bridge Projects',
      projectRuntime,
      configOptions: { configPath: join(root, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home },
      userDataDir: home,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge.dispose())

    const ws = await openProjectsBridgeWs(bridge, cleanupFns)

    // 1. Project CRUD + instructions + memory + library (inline) over Bridge WS
    const created = await ws.request('projects', {
      method: 'createProject',
      name: 'Apollo Mobile',
      slug: 'apollo',
      goal: 'Ship iOS 26 Projects',
      repos: [
        {
          id: 'main-repo',
          path: repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
    })
    expect(created.ok).toBe(true)

    const listed = await ws.request('projects', { method: 'listProjects' })
    expect(listed.ok).toBe(true)
    expect((listed.data as Array<{ slug: string }>).map((p) => p.slug)).toEqual(
      ['apollo'],
    )

    const wroteInstr = await ws.request('projects', {
      method: 'instructions',
      action: 'write',
      projectSlug: 'apollo',
      content: 'Always run tests before merging.',
    })
    expect(wroteInstr.ok).toBe(true)

    const readInstr = await ws.request('projects', {
      method: 'instructions',
      action: 'read',
      projectSlug: 'apollo',
    })
    expect(readInstr.ok).toBe(true)
    expect((readInstr.data as { content: string }).content).toBe(
      'Always run tests before merging.',
    )

    const savedMem = await ws.request('projects', {
      method: 'memory',
      action: 'save',
      projectSlug: 'apollo',
      name: 'Release checklist',
      description: 'Pre-flight steps',
      type: 'project',
      content: 'Verify protocol:check and swift test.',
    })
    expect(savedMem.ok).toBe(true)

    const listMem = await ws.request('projects', {
      method: 'memory',
      action: 'list',
      projectSlug: 'apollo',
    })
    expect(listMem.ok).toBe(true)
    expect((listMem.data as unknown[]).length).toBeGreaterThanOrEqual(2)

    const createdFolder = await ws.request('projects', {
      method: 'library',
      action: 'createFolder',
      projectSlug: 'apollo',
      relativePath: 'Specs',
    })
    expect(createdFolder.ok).toBe(true)

    const uploadedInline = await ws.request('projects', {
      method: 'library',
      action: 'upload',
      projectSlug: 'apollo',
      relativePath: 'Specs/overview.md',
      content: '# Apollo Spec\n',
    })
    expect(uploadedInline.ok).toBe(true)

    const treeRes = await ws.request('projects', {
      method: 'library',
      action: 'listTree',
      projectSlug: 'apollo',
    })
    expect(treeRes.ok).toBe(true)
    expect((treeRes.data as { totalFiles: number }).totalFiles).toBe(1)

    const readLibRes = await ws.request('projects', {
      method: 'library',
      action: 'readFile',
      projectSlug: 'apollo',
      targetPath: 'Specs/overview.md',
    })
    expect(readLibRes.ok).toBe(true)
    expect((readLibRes.data as { content: string }).content).toBe(
      '# Apollo Spec\n',
    )

    // 2. Launch Main, propose, startProposedThread, dismissProposedThread, spawn, steer, read, resolve, adopt, handoff
    const launchedMain = await ws.request('projects', {
      method: 'launchMain',
      projectSlug: 'apollo',
    })
    expect(launchedMain.ok).toBe(true)
    const launchedMainEnv = harness.runEnvs.at(-1)!.env
    expect(launchedMainEnv.VELA_PROJECT_V3).toBe('1')
    expect(launchedMainEnv.VELA_PROJECT_TOKEN).toBeUndefined()
    expect(
      readProjectSessionToken({
        env: launchedMainEnv,
        agentDir: projectRuntime.root.agentDir,
      }),
    ).toMatch(/^vpt_[0-9a-f]{64}$/)

    // `projects.propose` is an internal Coordinator MCP action, not a Bridge RPC.
    const removedPropose = await ws.request('projects', {
      method: 'propose',
      projectSlug: 'apollo',
      summary: 'Initial slices',
      proposals: [{ title: 'Wire Swift DTOs' }, { title: 'Skip draft task' }],
    })
    expect(removedPropose.ok).toBe(false)
    if (!removedPropose.ok) {
      expect(removedPropose.error.code).toBe('invalid_request')
    }

    const proposal = await projectRuntime.proposeThreads(
      'apollo',
      [{ title: 'Wire Swift DTOs' }, { title: 'Skip draft task' }],
      { summary: 'Initial slices' },
    )

    const startedProp = await ws.request('projects', {
      method: 'startProposedThread',
      projectSlug: 'apollo',
      proposalId: proposal.id,
      itemId: proposal.items[0]!.id,
    })
    expect(startedProp.ok).toBe(true)
    const threadId = (
      startedProp.data as { launched: { thread: { id: string } } }
    ).launched.thread.id

    const dismissedProp = await ws.request('projects', {
      method: 'dismissProposedThread',
      projectSlug: 'apollo',
      proposalId: proposal.id,
      itemId: proposal.items[1]!.id,
    })
    expect(dismissedProp.ok).toBe(true)

    const steered = await ws.request('projects', {
      method: 'steer',
      projectSlug: 'apollo',
      threadId,
      text: 'Focus on ProjectsProtocolTests.swift',
    })
    expect(steered.ok).toBe(true)

    const readThread = await ws.request('projects', {
      method: 'read',
      projectSlug: 'apollo',
      threadId,
      includeScreen: true,
    })
    expect(readThread.ok).toBe(true)

    // Adopt a standalone Herdr terminal via Bridge WS
    const standalone = await harness.host.client.run({
      argv: ['codex'],
      cwd: repoDir,
      name: 'Standalone work',
      keep: true,
    })
    const adopted = await ws.request('projects', {
      method: 'adoptTerminal',
      projectSlug: 'apollo',
      terminalAddress: standalone.address,
      title: 'Adopted Codex',
    })
    expect(adopted.ok).toBe(true)

    const resolved = await ws.request('projects', {
      method: 'resolve',
      projectSlug: 'apollo',
      threadId,
    })
    expect(resolved.ok).toBe(true)

    // Routines upsert, list, runNow over Bridge WS
    const routineUpsert = await ws.request('projects', {
      method: 'routines',
      action: 'upsert',
      projectSlug: 'apollo',
      routine: {
        name: 'Nightly Check',
        prompt: 'Verify health',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })
    expect(routineUpsert.ok).toBe(true)
    const routineId = (routineUpsert.data as { id: string }).id

    const routineRun = await ws.request('projects', {
      method: 'routines',
      action: 'runNow',
      projectSlug: 'apollo',
      routineId,
    })
    expect(routineRun.ok).toBe(true)

    // Handoff Main over Bridge WS (redacted!)
    const handedOff = await ws.request('projects', {
      method: 'handoff',
      projectSlug: 'apollo',
      engine: 'codex',
      reason: 'Switch coordinator engine',
    })
    expect(handedOff.ok).toBe(true)

    // Archive & unarchive over Bridge WS
    const archived = await ws.request('projects', {
      method: 'archiveProject',
      projectSlug: 'apollo',
    })
    expect(archived.ok).toBe(true)
    const unarchived = await ws.request('projects', {
      method: 'unarchiveProject',
      projectSlug: 'apollo',
    })
    expect(unarchived.ok).toBe(true)

    // Wait for live project delta events over WS
    await waitFor(
      () => ws.projectEvents.some((e) => e.type === 'main_handed_off'),
      2000,
      'live project events streamed over WS',
    )
    const eventTypes = new Set(ws.projectEvents.map((e) => e.type))
    expect(eventTypes.has('project_created')).toBe(true)
    expect(eventTypes.has('main_launched')).toBe(true)
    expect(eventTypes.has('proposal_created')).toBe(true)
    expect(eventTypes.has('proposal_updated')).toBe(true)
    expect(eventTypes.has('thread_launched')).toBe(true)
    expect(eventTypes.has('thread_adopted')).toBe(true)
    expect(eventTypes.has('thread_resolved')).toBe(true)
    expect(eventTypes.has('routine_run')).toBe(true)
    expect(eventTypes.has('main_handed_off')).toBe(true)

    // ZERO VELA_PROJECT_TOKEN or vpt_ leaks across EVERY raw WS frame (responses AND live events)!
    for (const raw of ws.rawFrames) {
      expect(raw).not.toContain('VELA_PROJECT_TOKEN')
      expect(raw).not.toContain('vpt_')
    }

    await ws.close()
  })

  test('enforces Ask 409 fingerprint lock and 3-button P2P approval workflow over Bridge WS', async () => {
    const root = makeShortTempDir('vp-f2-p2p-')
    const home = join(root, 'h')
    const repoDir = join(root, 'repo')
    await initGitRepo(repoDir)

    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    const harness = createFakeProjectHerdrHost(home)
    cleanupFns.push(() => harness.dispose())
    const projectRuntime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      p2pOptions: { defaultAskTimeoutMs: 3_000, sendRetryDelaysMs: [10] },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => projectRuntime.dispose())
    await projectRuntime.start()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'F2 P2P + 409 Bridge',
      projectRuntime,
      configOptions: { configPath: join(root, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home },
      userDataDir: home,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge.dispose())

    const ws = await openProjectsBridgeWs(bridge, cleanupFns)

    await ws.request('projects', {
      method: 'createProject',
      name: 'Alpha',
      slug: 'alpha',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    await ws.request('projects', {
      method: 'createProject',
      name: 'Beta',
      slug: 'beta',
    })
    await ws.request('projects', { method: 'launchMain', projectSlug: 'alpha' })
    await ws.request('projects', { method: 'launchMain', projectSlug: 'beta' })

    const spawned = await ws.request('projects', {
      method: 'spawn',
      projectSlug: 'alpha',
      title: 'Approval worker',
    })
    expect(spawned.ok).toBe(true)
    const worker = (
      spawned.data as { thread: { id: string; terminalAddress: string } }
    ).thread

    // Stage a live approval snapshot on the worker terminal
    harness.setApproval({
      address: worker.terminalAddress,
      engine: 'claude',
      foregroundPid: 9501,
      turn: 2,
      statusKind: 'permission',
      promptKey: 'pk-1',
      parsed: {
        kind: 'permission',
        mode: 'select',
        title: 'Run bun test?',
        header: 'Bash',
        context: { command: 'bun test' },
        options: [
          { label: 'Allow', number: 1, keys: ['1', 'Enter'] },
          { label: 'Deny', number: 2, keys: ['2', 'Enter'] },
        ],
      },
    })

    const approvalRes = await ws.request('projects', {
      method: 'getApproval',
      projectSlug: 'alpha',
      threadId: worker.id,
    })
    expect(approvalRes.ok).toBe(true)
    const approval = approvalRes.data as {
      version: number
      promptFingerprint: string
    }

    // Stale fingerprint MUST fail with 409 approval_conflict over Bridge WS!
    const staleResolve = await ws.request('projects', {
      method: 'resolveApproval',
      projectSlug: 'alpha',
      threadId: worker.id,
      expectedVersion: approval.version,
      promptFingerprint: 'deadbeef_wrong_fingerprint',
      action: { kind: 'select', optionIndex: 0 },
    })
    expect(staleResolve.ok).toBe(false)
    if (!staleResolve.ok) {
      expect(staleResolve.error.status).toBe(409)
      expect(staleResolve.error.conflictCode).toBe('approval_conflict')
    }

    // Matching version + fingerprint succeeds and emits approval_resolved live event!
    const okResolve = await ws.request('projects', {
      method: 'resolveApproval',
      projectSlug: 'alpha',
      threadId: worker.id,
      expectedVersion: approval.version,
      promptFingerprint: approval.promptFingerprint,
      action: { kind: 'select', optionIndex: 0 },
    })
    expect(okResolve.ok).toBe(true)

    // Cross-project P2P notify -> pending 3-button approval -> always_allow -> grant -> revokeGrant
    const p2pNotify = await ws.request('projects', {
      method: 'message',
      action: 'notify',
      fromProjectSlug: 'alpha',
      toProjectSlug: 'beta',
      body: 'Ready to integrate F2.',
    })
    expect(p2pNotify.ok).toBe(true)
    const approvalId = (
      p2pNotify.data as {
        status: string
        approvalRequest: { id: string }
      }
    ).approvalRequest.id

    const pendingList = await ws.request('projects', {
      method: 'message',
      action: 'listPendingApprovals',
      projectSlug: 'alpha',
    })
    expect(pendingList.ok).toBe(true)
    expect(
      (pendingList.data as Array<{ id: string }>).map((a) => a.id),
    ).toEqual([approvalId])

    const resolvedP2P = await ws.request('projects', {
      method: 'message',
      action: 'resolveApproval',
      approvalId,
      decision: 'always_allow',
    })
    expect(resolvedP2P.ok).toBe(true)
    expect((resolvedP2P.data as { grant?: { key: string } }).grant?.key).toBe(
      'alpha:beta',
    )

    const grantsList = await ws.request('projects', {
      method: 'message',
      action: 'listGrants',
      projectSlug: 'alpha',
    })
    expect(grantsList.ok).toBe(true)
    expect((grantsList.data as Array<{ key: string }>).length).toBe(1)

    const revoked = await ws.request('projects', {
      method: 'message',
      action: 'revokeGrant',
      projectSlugA: 'alpha',
      projectSlugB: 'beta',
    })
    expect(revoked.ok).toBe(true)
    expect((revoked.data as { revoked: boolean }).revoked).toBe(true)

    // Disable master P2P switch over Bridge WS -> emits p2p_grants_revoked live event
    const p2pOff = await ws.request('projects', {
      method: 'updateProject',
      projectSlug: 'alpha',
      patch: { p2pEnabled: false },
    })
    expect(p2pOff.ok).toBe(true)

    await waitFor(
      () => ws.projectEvents.some((e) => e.type === 'p2p_grants_revoked'),
      2000,
      'p2p events streamed over WS',
    )
    const types = new Set(ws.projectEvents.map((e) => e.type))
    expect(types.has('approval_resolved')).toBe(true)
    expect(types.has('p2p_approval_requested')).toBe(true)
    expect(types.has('p2p_approval_resolved')).toBe(true)
    expect(types.has('p2p_message_delivered')).toBe(true)
    expect(types.has('p2p_grants_revoked')).toBe(true)

    await ws.close()
  })
})
