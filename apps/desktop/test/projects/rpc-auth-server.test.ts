import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { registerProjectsDomain } from '../../src/main/projects/router-domain.ts'
import { authorizeProjectRpcRequest } from '../../src/main/projects/rpc-auth-acl.ts'
import {
  sendProjectsSocketRequest,
  startProjectsRpcSocketServer,
} from '../../src/main/projects/rpc-server.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  // Keep paths short so `<dir>/projects.sock` stays well below macOS 104-byte sun_path limit.
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# test repo\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function createRpcTestHerdrHost(home: string) {
  let seq = 1
  let failNextSend: Error | null = null
  let failNextKill: Error | null = null
  const terminals = new Map<string, HerdrTerminal>()
  const sent: Array<{ terminal: string; text: string }> = []
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/rpc-test-hc.sock',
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
          pid: 8100 + seq,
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
        emitSnapshot()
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
        emitSnapshot()
        return updated
      },
      async send(terminal: string, text: string) {
        if (failNextSend) {
          const err = failNextSend
          failNextSend = null
          throw err
        }
        sent.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async readScreen(terminal: string) {
        return {
          terminal,
          cols: 120,
          rows: 40,
          text: `screen:${terminal}`,
        }
      },
      async kill(address: string) {
        if (failNextKill) {
          const err = failNextKill
          failNextKill = null
          throw err
        }
        const existing = terminals.get(address)
        if (!existing) throw new Error(`Terminal not found: ${address}`)
        const finished: HerdrTerminal = {
          ...existing,
          state: 'finished',
          exit_code: 0,
        }
        terminals.set(address, finished)
        emitSnapshot()
        return finished
      },
      async rm(address: string) {
        terminals.delete(address)
        emitSnapshot()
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
    sent,
    emitSnapshot,
    setFailNextSend: (err: Error | null) => {
      failNextSend = err
    },
    setFailNextKill: (err: Error | null) => {
      failNextKill = err
    },
  }
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects Control Plane RPC Auth, Unix Socket (0600), and Bridge HTTP /v1/projects/rpc (Slice C3)', () => {
  test('launcher mints real 256-bit scoped tokens into env, verifies constant-time, and revokes on handoff/kill/archive/delete/dispose', async () => {
    let nowMs = 1_700_000_000_000
    const root = makeShortTempDir('vp-tok-')
    const repoDir = initGitRepo(makeShortTempDir('vp-repo-'))
    const home = join(root, 'h')
    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      remoteApiBaseUrl: 'https://host.tailnet:4747/v1/projects/rpc',
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      now: () => nowMs,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const projA = await runtime.createProject({
      name: 'Alpha',
      slug: 'alpha',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })

    // 1. launchMain injects VELA_PROJECT_SOCK + VELA_PROJECT_API + verifiable 256-bit VELA_PROJECT_TOKEN
    const mainLaunch = await runtime.launchMain('alpha')
    expect(mainLaunch.env.VELA_PROJECT_SOCK).toBe(runtime.root.projectsSockFile)
    expect(mainLaunch.env.VELA_PROJECT_API).toBe(
      'https://host.tailnet:4747/v1/projects/rpc',
    )
    const mainToken = mainLaunch.env.VELA_PROJECT_TOKEN!
    expect(mainToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(runtime.rpcAuth.verifyToken(mainToken)).toMatchObject({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: mainLaunch.threadId,
      role: 'main',
    })

    // 2. spawnThread injects valid 'thread' role token
    const workerLaunch = await runtime.spawnThread('alpha', {
      title: 'Implement auth',
      repoId: 'r1',
      runSetupScript: false,
    })
    const workerToken = workerLaunch.env.VELA_PROJECT_TOKEN!
    expect(workerToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(workerToken).not.toBe(mainToken)
    expect(runtime.rpcAuth.verifyToken(workerToken)).toMatchObject({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: workerLaunch.thread.id,
      role: 'thread',
    })

    // 3. Forged / expired tokens fail verification
    expect(runtime.rpcAuth.verifyToken(`vpt_${'0'.repeat(64)}`)).toBeNull()
    expect(runtime.rpcAuth.verifyToken('not-a-token')).toBeNull()
    const shortLived = runtime.rpcAuth.mintToken({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: 'thr_exp',
      role: 'thread',
      ttlMs: 1_000,
    })
    expect(runtime.rpcAuth.verifyToken(shortLived.token)).not.toBeNull()
    nowMs += 1_500
    expect(runtime.rpcAuth.verifyToken(shortLived.token)).toBeNull()

    // 4. killThread propagates non-not_found errors and revokes thread token on success
    harness.setFailNextKill(new Error('hc daemon permission denied'))
    await expect(
      runtime.killThread('alpha', workerLaunch.thread.id),
    ).rejects.toThrow('hc daemon permission denied')
    expect(runtime.rpcAuth.verifyToken(workerToken)).not.toBeNull()

    await runtime.killThread('alpha', workerLaunch.thread.id)
    expect(runtime.rpcAuth.verifyToken(workerToken)).toBeNull()
    expect(runtime.rpcAuth.verifyToken(mainToken)).not.toBeNull()

    // 4b. Rolled-back handoffMain MUST revoke the aborted new Main's minted token (401)
    const tokensBeforeFailedHandoff = runtime.rpcAuth.activeTokenCount
    harness.setFailNextSend(new Error('send rejected during handoff'))
    await expect(
      runtime.handoffMain('alpha', {
        deliveryMode: 'send',
        reason: 'Will roll back',
      }),
    ).rejects.toThrow('send rejected during handoff')
    expect(runtime.rpcAuth.activeTokenCount).toBe(tokensBeforeFailedHandoff)
    expect(runtime.rpcAuth.verifyToken(mainToken)).not.toBeNull()

    // 4c. launchMain replacement revokes prior Main token; zero-PTY sleep & finished reconcile revoke worker tokens
    const replacementMain = await runtime.launchMain('alpha')
    expect(runtime.rpcAuth.verifyToken(mainToken)).toBeNull()
    const replacementMainToken = replacementMain.env.VELA_PROJECT_TOKEN!
    expect(runtime.rpcAuth.verifyToken(replacementMainToken)).not.toBeNull()

    const sleepWorker = await runtime.spawnThread('alpha', {
      title: 'Zero-PTY Sleep Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    const sleepWorkerToken = sleepWorker.env.VELA_PROJECT_TOKEN!
    const sleepTerm = harness.terminals.get(sleepWorker.terminal.address)!
    harness.terminals.set(sleepTerm.address, {
      ...sleepTerm,
      labels: { ...sleepTerm.labels, 'vela.session': 'claude:id:sess-sleep-1' },
    })
    const sleepRes = await runtime.sleepThread('alpha', sleepWorker.thread.id, {
      manual: true,
      reclaimZeroPty: true,
    })
    expect(sleepRes.slept).toBe(true)
    expect(runtime.rpcAuth.verifyToken(sleepWorkerToken)).toBeNull()

    const finishWorker = await runtime.spawnThread('alpha', {
      title: 'Finished Reconcile Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    const finishWorkerToken = finishWorker.env.VELA_PROJECT_TOKEN!
    const finishTerm = harness.terminals.get(finishWorker.terminal.address)!
    harness.terminals.set(finishTerm.address, {
      ...finishTerm,
      state: 'finished',
      exit_code: 0,
    })
    await runtime.reconcileNow()
    expect(runtime.rpcAuth.verifyToken(finishWorkerToken)).toBeNull()

    // 5. handoffMain revokes previous Main token (even if previous terminal was already removed) and mints fresh token
    harness.terminals.delete(replacementMain.terminal.address)
    const handedOff = await runtime.handoffMain('alpha', {
      reason: 'Context rotation',
    })
    expect(runtime.rpcAuth.verifyToken(replacementMainToken)).toBeNull()
    const newMainToken = handedOff.launched.env.VELA_PROJECT_TOKEN!
    expect(runtime.rpcAuth.verifyToken(newMainToken)).not.toBeNull()

    // 6. archiveProject revokes all project tokens
    await runtime.archiveProject('alpha')
    expect(runtime.rpcAuth.verifyToken(newMainToken)).toBeNull()

    // 7. deleteProject & dispose revoke tokens cleanly
    const projB = await runtime.createProject({ name: 'Beta', slug: 'beta' })
    const bTok = runtime.rpcAuth.mintToken({
      projectId: projB.id,
      projectSlug: 'beta',
      threadId: 'main_b',
      role: 'main',
    })
    await runtime.deleteProject('beta')
    expect(runtime.rpcAuth.verifyToken(bTok.token)).toBeNull()

    const projC = await runtime.createProject({ name: 'Gamma', slug: 'gamma' })
    const cTok = runtime.rpcAuth.mintToken({
      projectId: projC.id,
      projectSlug: 'gamma',
      threadId: 'main_c',
      role: 'main',
    })
    await runtime.dispose()
    expect(runtime.rpcAuth.verifyToken(cTok.token)).toBeNull()
    expect(runtime.rpcAuth.activeTokenCount).toBe(0)
  })

  test('Unix Domain Socket projects.sock (0600) + strict ACL + controller context + clean unlink on shutdown', async () => {
    const root = makeShortTempDir('vp-sk-')
    const repoDir = initGitRepo(makeShortTempDir('vp-sr-'))
    const home = join(root, 'h')
    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    const router = createHostServiceRouter()
    registerProjectsDomain(router, runtime)
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const sockServer = await startProjectsRpcSocketServer({ runtime, router })
    cleanupFns.push(() => sockServer.close())

    // Verify strict 0600 permissions on socket & controller token file
    expect(existsSync(sockServer.socketPath)).toBe(true)
    expect(existsSync(sockServer.controllerTokenPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(sockServer.socketPath).mode & 0o777).toBe(0o600)
      expect(statSync(sockServer.controllerTokenPath).mode & 0o777).toBe(0o600)
    }

    // 1. Unauthenticated & forged socket requests fail closed (401 unauthorized)
    const noAuth = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      request: { method: 'listProjects' },
    })
    expect(noAuth.ok).toBe(false)
    if (!noAuth.ok) {
      expect(noAuth.status).toBe(401)
      expect(noAuth.error.code).toBe('unauthorized')
    }

    const forged = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: `vpt_${'f'.repeat(64)}`,
      request: { method: 'info', projectSlug: 'proj-a' },
    })
    expect(forged.ok).toBe(false)
    if (!forged.ok) {
      expect(forged.status).toBe(401)
      expect(forged.error.code).toBe('unauthorized')
    }

    // 2. Local controller token can create/manage projects & instructions
    const createA = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'createProject',
        name: 'Project A',
        slug: 'proj-a',
        useAccountMemory: false,
        repos: [
          { id: 'repo-a', path: repoDir, machine: null, defaultBranch: 'main' },
        ],
      },
    })
    expect(createA.ok).toBe(true)

    const createB = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'createProject',
        name: 'Project B',
        slug: 'proj-b',
      },
    })
    expect(createB.ok).toBe(true)

    const writeInstr = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'instructions',
        action: 'write',
        projectSlug: 'proj-a',
        content: 'Always run tests before merging.',
      },
    })
    expect(writeInstr.ok).toBe(true)

    const mainA = await runtime.launchMain('proj-a')
    const mainAToken = mainA.env.VELA_PROJECT_TOKEN!
    const threadA = await runtime.spawnThread('proj-a', {
      title: 'Worker One',
      repoId: 'repo-a',
      runSetupScript: false,
    })
    const threadAToken = threadA.env.VELA_PROJECT_TOKEN!

    // Populate memory (project + account) and library (top-level, Artifacts child, nested grandchild, linked folder)
    await runtime.memoryService.save(
      { layer: 'project', slug: 'proj-a' },
      {
        name: 'Release rule',
        description: 'Require explicit sign-off before tagging',
        type: 'project',
        content: 'Never cut tags automatically.',
      },
    )
    await runtime.memoryService.save(
      { layer: 'account' },
      {
        name: 'Account secret note',
        description: 'Hidden when useAccountMemory is false',
        type: 'user',
        content: 'Account-level preference.',
      },
    )
    await runtime.libraryService.writeFile('proj-a', {
      relativePath: 'spec.md',
      content: '# Spec\n',
    })
    await runtime.libraryService.writeFile('proj-a', {
      relativePath: 'deep/sub/hidden-at-depth-1.md',
      content: '# Deep\n',
    })
    await runtime.libraryService.registerArtifact('proj-a', {
      relativePath: 'summary.md',
      content: '# Summary\n',
      sourceThreadId: threadA.thread.id,
      description: 'Worker summary',
    })
    const linkedHostDir = makeShortTempDir('vela-info-linked-')
    writeFileSync(join(linkedHostDir, 'secret-inside-link.txt'), 'not walked')
    const linkedFolder = await runtime.libraryService.linkLocalFolder(
      'proj-a',
      {
        hostPath: linkedHostDir,
        name: 'External Docs',
      },
    )

    // 3. Project A Main token: allowed within proj-a, blocked on proj-b & privileged ops
    // Default `info` (Desktop/iOS fast path) omits optional memory/library overview fields.
    const infoFast = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: { method: 'info' },
    })
    expect(infoFast.ok).toBe(true)
    if (infoFast.ok) {
      const payload = infoFast.data as Record<string, unknown>
      expect(payload.memoryFiles).toBeUndefined()
      expect(payload.libraryTree).toBeUndefined()
    }

    // `includeOverview: true` (CLI one-call overview) returns memoryFiles + shallow libraryTree.
    const infoA = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: { method: 'info', includeOverview: true },
    })
    expect(infoA.ok).toBe(true)
    if (infoA.ok) {
      const payload = infoA.data as {
        memoryFiles: Array<{ layer: string; filename: string; kind: string }>
        libraryTree: {
          totalFiles: number
          linkedFolderCount: number
          nodes: Array<{
            path: string
            kind: string
            children?: Array<{
              path: string
              children?: Array<{ path: string }>
            }>
          }>
        }
      }
      // Project memory included; account memory strictly excluded while useAccountMemory=false.
      expect(
        payload.memoryFiles.some(
          (f) => f.layer === 'project' && f.kind === 'topic',
        ),
      ).toBe(true)
      expect(payload.memoryFiles.some((f) => f.layer === 'account')).toBe(false)
      // Shallow libraryTree (maxDepth: 1, includeLinkedContents: false): top-level + Artifacts child + linked root, no deep grandchild or linked children.
      expect(payload.libraryTree.linkedFolderCount).toBe(1)
      expect(payload.libraryTree.nodes.some((n) => n.path === 'spec.md')).toBe(
        true,
      )
      const artifactsNode = payload.libraryTree.nodes.find(
        (n) => n.path === 'Artifacts',
      )
      expect(
        artifactsNode?.children?.some((c) => c.path === 'Artifacts/summary.md'),
      ).toBe(true)
      const deepNode = payload.libraryTree.nodes.find((n) => n.path === 'deep')
      const deepSub = deepNode?.children?.find((c) => c.path === 'deep/sub')
      expect(deepSub?.children ?? []).toEqual([])
      const linkedNode = payload.libraryTree.nodes.find(
        (n) => n.kind === 'linked_folder',
      )
      expect(linkedNode?.children ?? []).toEqual([])
    }

    // Thread token calling `info` with `includeOverview: true` also enforces useAccountMemory=false.
    const threadInfoA = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: threadAToken,
      request: { method: 'info', includeOverview: true },
    })
    expect(threadInfoA.ok).toBe(true)
    if (threadInfoA.ok) {
      const payload = threadInfoA.data as {
        memoryFiles: Array<{ layer: string; kind: string }>
      }
      expect(payload.memoryFiles.some((f) => f.layer === 'account')).toBe(false)
    }

    // Symlink/corrupt entry in library/ or memory/ MUST NOT take down projects.info core fields;
    // errors isolate cleanly into libraryOverviewError / memoryOverviewError.
    const layoutA = runtime.store.layoutFor('proj-a')
    const rogueTarget = join(linkedHostDir, 'secret-inside-link.txt')
    const rogueLibLink = join(layoutA.libraryDir, 'bad-link.md')
    const rogueMemLink = join(layoutA.memoryDir, 'bad-mem.md')
    symlinkSync(rogueTarget, rogueLibLink)
    symlinkSync(rogueTarget, rogueMemLink)
    try {
      const degradedInfo = await sendProjectsSocketRequest({
        socketPath: sockServer.socketPath,
        token: mainAToken,
        request: { method: 'info', includeOverview: true },
      })
      expect(degradedInfo.ok).toBe(true)
      if (degradedInfo.ok) {
        const payload = degradedInfo.data as {
          project: { slug: string }
          instructions: string
          memoryFiles?: unknown
          memoryOverviewError?: string
          libraryTree?: unknown
          libraryOverviewError?: string
        }
        expect(payload.project.slug).toBe('proj-a')
        expect(payload.instructions).toContain('Always run tests')
        expect(payload.memoryFiles).toBeUndefined()
        expect(payload.memoryOverviewError).toBeTruthy()
        expect(payload.libraryTree).toBeUndefined()
        expect(payload.libraryOverviewError).toBeTruthy()
      }
    } finally {
      rmSync(rogueLibLink, { force: true })
      rmSync(rogueMemLink, { force: true })
    }

    // Enabling useAccountMemory exposes account memory summaries through projects.info as well.
    await runtime.updateProject('proj-a', { useAccountMemory: true })
    const infoAWithAccount = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: { method: 'info', includeOverview: true },
    })
    expect(infoAWithAccount.ok).toBe(true)
    if (infoAWithAccount.ok) {
      const payload = infoAWithAccount.data as {
        memoryFiles: Array<{ layer: string; kind: string }>
      }
      expect(
        payload.memoryFiles.some(
          (f) => f.layer === 'account' && f.kind === 'topic',
        ),
      ).toBe(true)
    }
    await runtime.updateProject('proj-a', { useAccountMemory: false })
    await runtime.libraryService.unlinkLocalFolder('proj-a', linkedFolder.id)

    const crossReadB = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: { method: 'info', projectSlug: 'proj-b' },
    })
    expect(crossReadB.ok).toBe(false)
    if (!crossReadB.ok) {
      expect(crossReadB.status).toBe(403)
      expect(crossReadB.error.code).toBe('unauthorized')
    }

    // Account memory blocked when useAccountMemory=false (even with includeAccount: true!)
    const accountMemLeak = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'memory',
        action: 'list',
        includeAccount: true,
      },
    })
    expect(accountMemLeak.ok).toBe(false)
    if (!accountMemLeak.ok) {
      expect(accountMemLeak.status).toBe(403)
      expect(accountMemLeak.error.code).toBe('unauthorized')
    }

    // Arbitrary host file read via library.upload(sourcePath) or linkFolder MUST fail closed (403)
    const linkEscape = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'library',
        action: 'linkFolder',
        hostPath: '/tmp',
      },
    })
    expect(linkEscape.ok).toBe(false)
    if (!linkEscape.ok) expect(linkEscape.status).toBe(403)

    const uploadHostPath = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'library',
        action: 'upload',
        sourcePath: '/etc/hosts',
      },
    })
    expect(uploadHostPath.ok).toBe(false)
    if (!uploadHostPath.ok) expect(uploadHostPath.status).toBe(403)

    // Regression (Blocker #1): scoped 'main' token MUST NOT bypassPermissions on spawn,
    // pass force: true on steer, or unlink @linked folders via library.removeEntry!
    const bypassSpawn = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'spawn',
        title: 'Bypass attempt',
        repoId: 'repo-a',
        bypassPermissions: true,
      },
    })
    expect(bypassSpawn.ok).toBe(false)
    if (!bypassSpawn.ok) {
      expect(bypassSpawn.status).toBe(403)
      expect(bypassSpawn.error.code).toBe('unauthorized')
    }

    const forceSteer = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'steer',
        threadId: threadA.thread.id,
        text: '1',
        force: true,
      },
    })
    expect(forceSteer.ok).toBe(false)
    if (!forceSteer.ok) {
      expect(forceSteer.status).toBe(403)
      expect(forceSteer.error.code).toBe('unauthorized')
    }

    // Steering a blocked thread without force fails fast (never retries/approves blocked prompt)
    const workerTerm = harness.terminals.get(threadA.terminal.address)!
    harness.terminals.set(workerTerm.address, {
      ...workerTerm,
      status: { state: 'blocked', msg: 'Approve rm -rf?' },
    })
    const blockedSteer = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'steer',
        threadId: threadA.thread.id,
        text: 'y',
      },
    })
    expect(blockedSteer.ok).toBe(false)
    if (!blockedSteer.ok) {
      expect(blockedSteer.error.message).toMatch(/blocked/i)
    }

    const linkedDir = makeShortTempDir('vp-lnk-')
    const linked = await runtime.libraryService.linkLocalFolder('proj-a', {
      hostPath: linkedDir,
    })
    const unlinkViaRemove = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'library',
        action: 'removeEntry',
        targetPath: `@linked/${linked.id}`,
      },
    })
    expect(unlinkViaRemove.ok).toBe(false)
    if (!unlinkViaRemove.ok) {
      expect(unlinkViaRemove.status).toBe(403)
      expect(unlinkViaRemove.error.code).toBe('unauthorized')
    }
    expect(
      await runtime.libraryService.listLinkedFolders('proj-a'),
    ).toHaveLength(1)

    // 4. Thread role token: allowed read/memory save/artifact inline, blocked from Main-only ops
    const threadMemSave = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: threadAToken,
      request: {
        method: 'memory',
        action: 'save',
        name: 'Auth Note',
        type: 'project',
        content: 'Token verification uses timingSafeEqual.',
      },
    })
    expect(threadMemSave.ok).toBe(true)
    if (threadMemSave.ok) {
      expect(
        (threadMemSave.data as { sourceThreadId?: string }).sourceThreadId,
      ).toBe(threadA.thread.id)
    }

    const threadReadInstr = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: threadAToken,
      request: { method: 'instructions', action: 'read' },
    })
    expect(threadReadInstr.ok).toBe(true)

    for (const forbiddenReq of [
      { method: 'handoff' },
      { method: 'deleteProject', projectSlug: 'proj-a' },
      {
        method: 'propose',
        proposals: [{ title: 'Unauthorized worker proposal' }],
      },
      { method: 'spawn', title: 'Unauthorized worker spawn', repoId: 'repo-a' },
      { method: 'steer', threadId: threadA.thread.id, text: 'hi' },
      { method: 'resolve', threadId: threadA.thread.id },
      {
        method: 'message',
        action: 'notify',
        toProjectSlug: 'proj-b',
        body: 'worker P2P blocked',
      },
      { method: 'instructions', action: 'write', content: 'overwrite!' },
      {
        method: 'updateProject',
        projectSlug: 'proj-a',
        patch: { p2pEnabled: false },
      },
    ]) {
      const res = await sendProjectsSocketRequest({
        socketPath: sockServer.socketPath,
        token: threadAToken,
        request: forbiddenReq,
      })
      expect(res.ok, `thread role must be denied ${forbiddenReq.method}`).toBe(
        false,
      )
      if (!res.ok) {
        expect(res.status).toBe(403)
        expect(res.error.code).toBe('unauthorized')
      }
    }

    // 5. Clean shutdown unlinks projects.sock and controller token file
    await sockServer.close()
    expect(existsSync(sockServer.socketPath)).toBe(false)
    expect(existsSync(sockServer.controllerTokenPath)).toBe(false)
  })

  test('preserves multibyte UTF-8 characters split across Unix socket chunks in both server and client readers', async () => {
    const root = makeShortTempDir('vp-utf8-')
    const home = join(root, 'h')
    const runtime = new ProjectRuntime({
      herdr: createRpcTestHerdrHost(home).host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()
    await runtime.createProject({ name: 'UTF8', slug: 'proj-u8' })

    const router = createHostServiceRouter()
    const sockServer = await startProjectsRpcSocketServer({ runtime, router })
    cleanupFns.push(() => sockServer.close())

    // 2-byte Latin-1, 3-byte CJK, and 4-byte emoji via Unicode escapes
    const multibytePayload =
      'Cafe\u0301 \u00e9\u00f1\u00fc \u4e2d\u6587\u6d4b\u8bd5\u6570\u636e \u{1f680}\u{1f389}\u{1f9ea}'

    // 1. Client -> Server: stream the NDJSON frame 1 byte per chunk to split every multibyte sequence
    const rawReqBytes = Buffer.from(
      `${JSON.stringify({
        id: 'utf8-req',
        token: sockServer.controllerToken,
        request: {
          method: 'instructions',
          action: 'write',
          projectSlug: 'proj-u8',
          content: multibytePayload,
        },
      })}\n`,
      'utf8',
    )
    const serverReply = await new Promise<string>(
      (resolveReply, rejectReply) => {
        const conn = createConnection(sockServer.socketPath)
        const chunks: Buffer[] = []
        conn.on('connect', () => {
          void (async () => {
            for (let i = 0; i < rawReqBytes.length; i++) {
              conn.write(rawReqBytes.subarray(i, i + 1))
              if (i % 8 === 0) await new Promise((r) => setTimeout(r, 1))
            }
          })()
        })
        conn.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          const combined = Buffer.concat(chunks)
          const nl = combined.indexOf(0x0a)
          if (nl >= 0) {
            conn.destroy()
            resolveReply(combined.subarray(0, nl).toString('utf8'))
          }
        })
        conn.on('error', rejectReply)
      },
    )
    expect(JSON.parse(serverReply)).toMatchObject({
      id: 'utf8-req',
      ok: true,
      data: { projectSlug: 'proj-u8', saved: true },
    })
    expect(await runtime.store.readInstructions('proj-u8')).toBe(
      multibytePayload,
    )

    // 2. Server -> Client (`sendProjectsSocketRequest`): stream response 1 byte per chunk
    const splitSockPath = join(root, 'split.sock')
    const rawRespBytes = Buffer.from(
      `${JSON.stringify({
        id: 'utf8-resp',
        ok: true,
        data: { text: multibytePayload },
      })}\n`,
      'utf8',
    )
    const splitServer = createServer((conn) => {
      conn.once('data', () => {
        void (async () => {
          for (let i = 0; i < rawRespBytes.length; i++) {
            if (conn.destroyed) break
            conn.write(rawRespBytes.subarray(i, i + 1))
            if (i % 8 === 0) await new Promise((r) => setTimeout(r, 1))
          }
        })()
      })
    })
    await new Promise<void>((r) => splitServer.listen(splitSockPath, r))
    cleanupFns.push(
      () => new Promise<void>((r) => splitServer.close(() => r())),
    )

    const clientRes = await sendProjectsSocketRequest({
      socketPath: splitSockPath,
      id: 'utf8-resp',
      token: 'unused',
      request: { method: 'info' },
    })
    expect(clientRes.ok).toBe(true)
    if (clientRes.ok) {
      expect((clientRes.data as { text: string }).text).toBe(multibytePayload)
      expect((clientRes.data as { text: string }).text).not.toContain('\uFFFD')
    }
  })

  test('projects.report enforces fail-closed ACL (role, projectSlug, threadId, archived), rate-limit + double-wake suppression, and real vela CLI subprocess over live projects.sock', async () => {
    const cliMain = resolve(
      import.meta.dir,
      '../../../../packages/vela/src/cli/main.ts',
    )
    const nowMs = 1_750_000_000_000
    const root = makeShortTempDir('vp-rep-')
    const repoDir = initGitRepo(makeShortTempDir('vp-rpr-'))
    const home = join(root, 'h')
    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      wakeBatchWindowMs: 10,
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      now: () => nowMs,
    })
    const router = createHostServiceRouter()
    registerProjectsDomain(router, runtime)
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const sockServer = await startProjectsRpcSocketServer({ runtime, router })
    cleanupFns.push(() => sockServer.close())

    await runtime.createProject({
      name: 'Alpha',
      slug: 'proj-a',
      repos: [
        { id: 'repo-a', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    await runtime.createProject({ name: 'Beta', slug: 'proj-b' })

    const mainA = await runtime.launchMain('proj-a')
    const mainAToken = mainA.env.VELA_PROJECT_TOKEN!
    const threadA1 = await runtime.spawnThread('proj-a', {
      title: 'Auth worker',
      repoId: 'repo-a',
      notifyMain: true,
      runSetupScript: false,
    })
    const threadA1Token = threadA1.env.VELA_PROJECT_TOKEN!
    const threadA2 = await runtime.spawnThread('proj-a', {
      title: 'Sibling worker',
      repoId: 'repo-a',
      runSetupScript: false,
    })
    const threadA2Token = threadA2.env.VELA_PROJECT_TOKEN!

    const runRealCli = async (
      args: string[],
      env: Record<string, string>,
      stdinText?: string,
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      const proc = Bun.spawn(
        [process.execPath, '--no-env-file', cliMain, ...args],
        {
          env: {
            PATH: process.env.PATH ?? '',
            HOME: home,
            ...env,
          },
          stdin:
            stdinText !== undefined
              ? new Response(stdinText)
              : ('ignore' as const),
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { exitCode, stdout, stderr }
    }

    // 1. Direct ACL unit guardrails: role='main', wrong projectSlug, wrong projectId, spoofed/non-string threadId all throw 403
    const threadClaims = runtime.rpcAuth.verifyToken(threadA1Token)!
    const mainClaims = runtime.rpcAuth.verifyToken(mainAToken)!
    await expect(
      authorizeProjectRpcRequest(mainClaims, 'report', {
        method: 'report',
        summary: 'Main cannot self-report',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })
    await expect(
      authorizeProjectRpcRequest(threadClaims, 'report', {
        method: 'report',
        projectSlug: 'proj-b',
        summary: 'Cross-project denied',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })
    await expect(
      authorizeProjectRpcRequest(threadClaims, 'report', {
        method: 'report',
        projectId: 'proj_other',
        summary: 'Cross-projectId denied',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })
    await expect(
      authorizeProjectRpcRequest(threadClaims, 'report', {
        method: 'report',
        threadId: threadA2.thread.id,
        summary: 'Spoofed threadId denied',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })
    await expect(
      authorizeProjectRpcRequest(threadClaims, 'report', {
        method: 'report',
        threadId: 123,
        summary: 'Non-string threadId denied',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })

    // 2. Socket RPC fail-closed ACL checks:
    //    - main role calling report -> 403
    //    - thread token with wrong projectSlug -> 403
    //    - thread token with spoofed sibling threadId -> 403
    //    - invalid empty / >2000-char summary -> 400
    for (const bad of [
      {
        label: 'main role calling report',
        token: mainAToken,
        request: { method: 'report', summary: 'Main call blocked' },
        expectedStatus: 403,
      },
      {
        label: 'cross-project report',
        token: threadA1Token,
        request: {
          method: 'report',
          projectSlug: 'proj-b',
          summary: 'Cross-project blocked',
        },
        expectedStatus: 403,
      },
      {
        label: 'spoofed sibling threadId report',
        token: threadA1Token,
        request: {
          method: 'report',
          threadId: threadA2.thread.id,
          summary: 'Impersonation blocked',
        },
        expectedStatus: 403,
      },
      {
        label: 'empty whitespace summary',
        token: threadA1Token,
        request: { method: 'report', summary: '   \n\t  ' },
        expectedStatus: 400,
      },
      {
        label: 'oversized >2000-char summary',
        token: threadA1Token,
        request: { method: 'report', summary: 'x'.repeat(2_001) },
        expectedStatus: 400,
      },
    ]) {
      const res = await sendProjectsSocketRequest({
        socketPath: sockServer.socketPath,
        token: bad.token,
        request: bad.request,
      })
      expect(res.ok, bad.label).toBe(false)
      if (!res.ok) {
        expect(res.status, bad.label).toBe(bad.expectedStatus)
      }
    }
    await runtime.flushPendingWakes('proj-a')
    expect(harness.sent).toHaveLength(0)

    // 3. Real `vela` CLI binary over live `projects.sock`:
    //    - `spawn --notify-main`, `propose --notify-main`, `steer --no-notify-main` & `--notify-main`
    const mainCliEnv = {
      VELA_PROJECT_SOCK: sockServer.socketPath,
      VELA_PROJECT_TOKEN: mainAToken,
      VELA_PROJECT_SLUG: 'proj-a',
      VELA_THREAD_ID: mainA.threadId,
      VELA_PROJECT_ROLE: 'main',
    }
    const cliSpawn = await runRealCli(
      [
        'project',
        'spawn',
        '--title',
        'CLI Armed Thread',
        '--repo',
        'repo-a',
        '--notify-main',
        '--no-setup-script',
        '--json',
      ],
      mainCliEnv,
    )
    expect(cliSpawn.exitCode, cliSpawn.stderr).toBe(0)
    const spawnedThread = (
      JSON.parse(cliSpawn.stdout) as {
        thread: { id: string; origin?: string; notifyMainOnComplete?: boolean }
      }
    ).thread
    expect(spawnedThread.origin).toBe('main_spawn')
    expect(spawnedThread.notifyMainOnComplete).toBe(true)

    const cliPropose = await runRealCli(
      [
        'project',
        'propose',
        '--item',
        'Batch A',
        '--item',
        'Batch B',
        '--notify-main',
        '--json',
      ],
      mainCliEnv,
    )
    expect(cliPropose.exitCode, cliPropose.stderr).toBe(0)
    expect(
      (JSON.parse(cliPropose.stdout) as { notifyMain?: boolean }).notifyMain,
    ).toBe(true)

    const cliSteerDisarm = await runRealCli(
      [
        'project',
        'steer',
        spawnedThread.id,
        'Stay quiet while iterating',
        '--no-notify-main',
        '--json',
      ],
      mainCliEnv,
    )
    expect(cliSteerDisarm.exitCode, cliSteerDisarm.stderr).toBe(0)
    expect(
      (await runtime.listThreads('proj-a')).find(
        (t) => t.id === spawnedThread.id,
      )?.notifyMainOnComplete,
    ).toBe(false)

    const cliSteerRearm = await runRealCli(
      [
        'project',
        'steer',
        spawnedThread.id,
        'Wake Main when finished',
        '--notify-main',
        '--json',
      ],
      mainCliEnv,
    )
    expect(cliSteerRearm.exitCode, cliSteerRearm.stderr).toBe(0)
    expect(
      (await runtime.listThreads('proj-a')).find(
        (t) => t.id === spawnedThread.id,
      )?.notifyMainOnComplete,
    ).toBe(true)

    // 4. Real `vela project report` subprocess over live `projects.sock`:
    //    Set threadA1 working on turn 1 so report clears notifyMainOnComplete, wakes Main once,
    //    rate-limits duplicate same-turn reports, AND suppresses subsequent reconciler completion double-wake.
    const tA1 = harness.terminals.get(threadA1.terminal.address)!
    harness.terminals.set(tA1.address, {
      ...tA1,
      turn: 1,
      status: { state: 'working' },
    })
    await runtime.reconcileNow()
    const sentBeforeReport = harness.sent.length

    const threadCliEnv = {
      VELA_PROJECT_SOCK: sockServer.socketPath,
      VELA_PROJECT_TOKEN: threadA1Token,
      VELA_PROJECT_SLUG: 'proj-a',
      VELA_THREAD_ID: threadA1.thread.id,
      VELA_PROJECT_ROLE: 'thread',
    }
    const cliReportOk = await runRealCli(
      [
        'project',
        'report',
        'Discovered shared OAuth token schema mismatch affecting sibling threads.',
        '--json',
      ],
      threadCliEnv,
    )
    expect(cliReportOk.exitCode, cliReportOk.stderr).toBe(0)
    expect(JSON.parse(cliReportOk.stdout)).toEqual({ accepted: true })
    await runtime.flushPendingWakes('proj-a')
    expect(harness.sent.length).toBe(sentBeforeReport + 1)
    expect(harness.sent.at(-1)!.terminal).toBe(mainA.terminal.address)
    expect(harness.sent.at(-1)!.text).toContain(
      'Discovered shared OAuth token schema mismatch affecting sibling threads.',
    )

    // Duplicate report in same working turn returns rate_limited without waking Main again
    const cliReportDup = await runRealCli(
      ['project', 'report', 'Duplicate escalation in same turn'],
      threadCliEnv,
    )
    expect(cliReportDup.exitCode, cliReportDup.stderr).toBe(0)
    expect(cliReportDup.stdout).toContain('rate_limited')
    await runtime.flushPendingWakes('proj-a')
    expect(harness.sent.length).toBe(sentBeforeReport + 1)

    // Reconciler transition to done on the same turn MUST NOT double-wake Main!
    harness.terminals.set(tA1.address, {
      ...harness.terminals.get(tA1.address)!,
      turn: 1,
      status: { state: 'done', msg: 'Finished turn 1' },
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes('proj-a')
    expect(harness.sent.length).toBe(sentBeforeReport + 1)

    // Next turn (turn 2) allows a fresh --stdin report cleanly
    harness.terminals.set(tA1.address, {
      ...harness.terminals.get(tA1.address)!,
      turn: 2,
      status: { state: 'working' },
    })
    await runtime.reconcileNow()
    const cliReportStdin = await runRealCli(
      ['project', 'report', '--stdin', '--json'],
      threadCliEnv,
      'Turn 2 handoff summary delivered via stdin.\n',
    )
    expect(cliReportStdin.exitCode, cliReportStdin.stderr).toBe(0)
    expect(JSON.parse(cliReportStdin.stdout)).toEqual({ accepted: true })
    await runtime.flushPendingWakes('proj-a')
    expect(harness.sent.length).toBe(sentBeforeReport + 2)
    expect(harness.sent.at(-1)!.text).toContain(
      'Turn 2 handoff summary delivered via stdin.',
    )

    // 5. Real CLI negative ACL & input checks:
    //    - Spoofed --thread / VELA_THREAD_ID -> exit 4 (403 Forbidden)
    //    - Cross-project --project proj-b -> exit 4 (403 Forbidden)
    //    - role=main calling report -> exit 4 (403 Forbidden)
    //    - Empty or >2000-char summary -> exit 2 (usage error)
    const cliSpoofFlag = await runRealCli(
      ['project', 'report', '--thread', threadA2.thread.id, 'Spoof via flag'],
      threadCliEnv,
    )
    expect(cliSpoofFlag.exitCode).toBe(4)
    expect(cliSpoofFlag.stderr).toContain('[403 Forbidden]')

    const cliSpoofEnv = await runRealCli(
      ['project', 'report', 'Spoof via env'],
      {
        ...threadCliEnv,
        VELA_THREAD_ID: threadA2.thread.id,
      },
    )
    expect(cliSpoofEnv.exitCode).toBe(4)
    expect(cliSpoofEnv.stderr).toContain('[403 Forbidden]')

    const cliCrossProj = await runRealCli(
      ['project', 'report', '--project', 'proj-b', 'Cross project attempt'],
      threadCliEnv,
    )
    expect(cliCrossProj.exitCode).toBe(4)
    expect(cliCrossProj.stderr).toContain('[403 Forbidden]')

    const cliMainReport = await runRealCli(
      ['project', 'report', 'Main attempting report'],
      mainCliEnv,
    )
    expect(cliMainReport.exitCode).toBe(4)
    expect(cliMainReport.stderr).toContain('[403 Forbidden]')

    const cliEmpty = await runRealCli(
      ['project', 'report', '   '],
      threadCliEnv,
    )
    expect(cliEmpty.exitCode).toBe(2)

    const cliTooLong = await runRealCli(
      ['project', 'report', '--stdin'],
      threadCliEnv,
      'y'.repeat(2_001),
    )
    expect(cliTooLong.exitCode).toBe(2)

    // 6. Archived project rejection (both direct store archive for scoped token AND local controller token)
    await runtime.store.archiveProject('proj-a')
    const archivedThreadRes = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: threadA2Token,
      request: { method: 'report', summary: 'Archived project report' },
    })
    expect(archivedThreadRes.ok).toBe(false)
    if (!archivedThreadRes.ok) {
      expect(archivedThreadRes.status).toBe(401)
    }
    expect(runtime.rpcAuth.verifyToken(threadA2Token)).toBeNull()

    const archivedControllerRes = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'report',
        projectSlug: 'proj-a',
        threadId: threadA1.thread.id,
        summary: 'Controller report on archived project',
      },
    })
    expect(archivedControllerRes.ok).toBe(false)
    if (!archivedControllerRes.ok) {
      expect(archivedControllerRes.status).toBe(400)
      expect(archivedControllerRes.error.message).toMatch(/archived/i)
    }
  }, 20_000)
})
