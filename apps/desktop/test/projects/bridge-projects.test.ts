import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createBridgeServer } from '../../src/bridge/server.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import { FakeHerdrCore, waitFor } from '../herdr-fake-core.ts'
import {
  createCleanupStack,
  createTempDirTracker,
  initGitRepo,
} from '../support/fixtures.ts'
import { createFakeProjectHerdrHost } from '../support/project-herdr-host.ts'
import { openProjectsBridgeWs } from './bridge-projects-helper.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const dirs = createTempDirTracker()
const cleanups = createCleanupStack()

afterEach(async () => {
  await cleanups.flush()
  dirs.cleanup()
})

async function setupBridgeProjectsEnv(opts: {
  prefix: string
  serverName: string
  routineExecutor?: ConstructorParameters<
    typeof ProjectRuntime
  >[0]['routineExecutor']
}) {
  const root = dirs.makeTempDir(opts.prefix)
  const home = join(root, 'h')
  const repoDir = join(root, 'repo')
  initGitRepo(repoDir, { readmeContent: '# bridge projects test\n' })

  const core = new FakeHerdrCore()
  cleanups.track(() => core.close())
  await core.listen()

  const harness = createFakeProjectHerdrHost(home, {
    socketPath: '/tmp/bp-fake-hc.sock',
    withApproval: true,
    emitOnMutate: false,
  })
  cleanups.track(() => harness.dispose())
  const projectRuntime = new ProjectRuntime({
    herdr: harness.host,
    paths: { agentDir: join(root, 'a') },
    launchOptions: { home, env: {} },
    routineExecutor: opts.routineExecutor,
    p2pOptions: { defaultAskTimeoutMs: 3_000, sendRetryDelaysMs: [10] },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
  })
  cleanups.track(() => projectRuntime.dispose())
  await projectRuntime.start()

  const bridge = await createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    serverName: opts.serverName,
    projectRuntime,
    configOptions: { configPath: join(root, 'bridge.json') },
    herdrOptions: { socketPath: core.socketPath, home },
    userDataDir: home,
    heartbeatIntervalMs: 0,
  })
  cleanups.track(() => bridge.dispose())

  const wsCleanups: Array<() => Promise<void> | void> = []
  const ws = await openProjectsBridgeWs(bridge, wsCleanups)
  for (const fn of wsCleanups) cleanups.track(fn)
  return { root, home, repoDir, harness, projectRuntime, bridge, ws }
}

describe('Mobile Bridge WS Projects domain (Slice F2)', () => {
  test('drives end-to-end projects RPCs, live project delta events, and zero VELA_PROJECT_TOKEN leaks over WS', async () => {
    const { repoDir, harness, projectRuntime, ws } =
      await setupBridgeProjectsEnv({
        prefix: 'vp-f2-',
        serverName: 'F2 Bridge Projects',
        routineExecutor: async ({ routine }) => ({
          status: 'ok',
          output: `Ran ${routine.name}`,
        }),
      })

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
    const { repoDir, harness, ws } = await setupBridgeProjectsEnv({
      prefix: 'vp-f2-p2p-',
      serverName: 'F2 P2P + 409 Bridge',
    })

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
