import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { registerProjectsDomain } from '../../src/main/projects/router-domain.ts'
import { authorizeProjectMcpToolCall } from '../../src/main/projects/rpc-auth-acl.ts'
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
import { defaultReadyScreenForEngine } from '../herdr-fake-core.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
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
        const term = terminals.get(terminal)
        return {
          terminal,
          cols: 120,
          rows: 40,
          text: defaultReadyScreenForEngine(
            term?.argv?.[0] ?? term?.engine,
            `screen:${terminal}`,
          ),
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

async function callMcpTool(
  url: string,
  token: string | null,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = (await res.json()) as {
    result?: {
      content?: Array<{ text?: string }>
      isError?: boolean
    }
    error?: {
      code: number
      message: string
      data?: { statusCode?: number; code?: string }
    }
  }
  const text = json.result?.content?.[0]?.text
  const payload =
    typeof text === 'string'
      ? (JSON.parse(text) as Record<string, unknown>)
      : undefined
  return { status: res.status, json, payload }
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects v3 Scoped Token Lifecycle, Loopback MCP ACL, and Retired CLI Guard', () => {
  test('launcher mints real 256-bit scoped tokens into 0700 bundles (zero SOCK/API/token env leak), verifies constant-time, and revokes on handoff/kill/archive/delete/dispose', async () => {
    let nowMs = 1_700_000_000_000
    const root = makeShortTempDir('vp-tok-')
    const repoDir = initGitRepo(makeShortTempDir('vp-repo-'))
    const home = join(root, 'h')
    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      remoteApiBaseUrl: 'https://host.tailnet:4747',
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      now: () => nowMs,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    // Legacy v2 Unix socket & controller token file are never created
    expect(existsSync(join(runtime.root.agentDir, 'projects.sock'))).toBe(false)
    expect(
      existsSync(join(runtime.root.agentDir, '.projects-controller.token')),
    ).toBe(false)

    const projA = await runtime.createProject({
      name: 'Alpha',
      slug: 'alpha',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })

    // 1. launchMain injects VELA_PROJECT_V3=1, omits legacy SOCK/API/TOKEN for Claude, and mints 256-bit token into 0700 bundle
    const mainLaunch = await runtime.launchMain('alpha')
    expect(mainLaunch.env.VELA_PROJECT_SOCK).toBeUndefined()
    expect(mainLaunch.env.VELA_PROJECT_API).toBeUndefined()
    expect(mainLaunch.env.VELA_PROJECT_V3).toBe('1')
    expect(mainLaunch.env.VELA_PROJECT_TOKEN).toBeUndefined()
    const mainToken = readProjectSessionToken({
      env: mainLaunch.env,
      argv: mainLaunch.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: mainLaunch.sessionBundle,
    })!
    expect(mainToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(runtime.rpcAuth.verifyToken(mainToken)).toMatchObject({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: mainLaunch.threadId,
      role: 'main',
    })

    // 2. spawnThread injects valid 'thread' role token (in env for Codex, in 0700 bundle for Claude)
    const workerLaunch = await runtime.spawnThread('alpha', {
      title: 'Implement auth',
      repoId: 'r1',
      runSetupScript: false,
    })
    const workerToken = readProjectSessionToken({
      env: workerLaunch.env,
      argv: workerLaunch.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: workerLaunch.sessionBundle,
    })!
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
    const replacementMainToken = readProjectSessionToken({
      env: replacementMain.env,
      argv: replacementMain.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: replacementMain.sessionBundle,
    })!
    expect(runtime.rpcAuth.verifyToken(replacementMainToken)).not.toBeNull()

    const sleepWorker = await runtime.spawnThread('alpha', {
      title: 'Zero-PTY Sleep Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    const sleepWorkerToken = readProjectSessionToken({
      env: sleepWorker.env,
      argv: sleepWorker.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: sleepWorker.sessionBundle,
    })!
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
    const finishWorkerToken = readProjectSessionToken({
      env: finishWorker.env,
      argv: finishWorker.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: finishWorker.sessionBundle,
    })!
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
    const newMainToken = readProjectSessionToken({
      env: handedOff.launched.env,
      argv: handedOff.launched.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: handedOff.launched.sessionBundle,
    })!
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

  test('loopback MCP server enforces fail-closed Bearer auth, role & project ACLs, account memory gating, retired CLI exit 2, and archived project revocation', async () => {
    const cliMain = resolve(
      import.meta.dir,
      '../../../../packages/vela/src/cli/main.ts',
    )
    const root = makeShortTempDir('vp-mcp-acl-')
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

    const mcpUrl = runtime.getMcpServerUrl()!
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    // 1. Missing & forged Bearer tokens fail closed (401)
    expect((await callMcpTool(mcpUrl, null, 'get_project_info')).status).toBe(
      401,
    )
    expect(
      (await callMcpTool(mcpUrl, `vpt_${'f'.repeat(64)}`, 'get_project_info'))
        .status,
    ).toBe(401)

    await runtime.createProject({
      name: 'Project A',
      slug: 'proj-a',
      useAccountMemory: false,
      repos: [
        { id: 'repo-a', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    await runtime.createProject({ name: 'Project B', slug: 'proj-b' })
    await runtime.store.writeInstructions(
      'proj-a',
      'Always run tests before merging.',
    )

    const mainA = await runtime.launchMain('proj-a')
    const mainAToken = readProjectSessionToken({
      env: mainA.env,
      argv: mainA.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: mainA.sessionBundle,
    })!
    const threadA = await runtime.spawnThread('proj-a', {
      title: 'Worker One',
      repoId: 'repo-a',
      runSetupScript: false,
    })
    const threadAToken = readProjectSessionToken({
      env: threadA.env,
      argv: threadA.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: threadA.sessionBundle,
    })!

    await runtime.memoryService.save(
      { layer: 'account' },
      {
        name: 'Account secret note',
        description: 'Hidden when useAccountMemory is false',
        type: 'user',
        content: 'Account-level preference.',
      },
    )

    // 2. Main token: own project works; cross-project, account memory (disabled), bypass_permissions, repo_path, source_path, and read-only memory writes fail closed (403)
    const infoA = await callMcpTool(mcpUrl, mainAToken, 'get_project_info')
    expect(infoA.status).toBe(200)
    expect(infoA.payload).toMatchObject({ ok: true, slug: 'proj-a' })

    const crossProj = await callMcpTool(
      mcpUrl,
      mainAToken,
      'get_project_info',
      {
        project_slug: 'proj-b',
      },
    )
    expect(crossProj.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    const accountDenied = await callMcpTool(mcpUrl, mainAToken, 'memory_list', {
      path_prefix: '/account/',
    })
    expect(accountDenied.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    await runtime.updateProject('proj-a', { useAccountMemory: true })
    const accountAllowed = await callMcpTool(
      mcpUrl,
      mainAToken,
      'memory_list',
      {
        path_prefix: '/account/',
      },
    )
    expect(accountAllowed.status).toBe(200)
    expect(accountAllowed.json.result?.isError).toBe(false)
    await runtime.updateProject('proj-a', { useAccountMemory: false })

    for (const [tool, args] of [
      [
        'create_thread',
        { title: 'Bypass', prompt: 'x', bypass_permissions: true },
      ],
      ['create_thread', { title: 'Escape', prompt: 'x', repo_path: '/tmp' }],
      [
        'register_artifact',
        { relative_path: 'hosts.txt', source_path: '/etc/hosts' },
      ],
      [
        'memory_write',
        { path: '/channel_private/managed/instructions.md', content: 'pwn' },
      ],
      ['memory_write', { path: '/account/pwn.md', content: 'pwn' }],
    ] as const) {
      const denied = await callMcpTool(mcpUrl, mainAToken, tool, args)
      expect(
        denied.json.error?.data,
        `${tool} must fail closed 403`,
      ).toMatchObject({
        statusCode: 403,
        code: 'unauthorized',
      })
    }

    // 3. Thread token: own thread + memory_write allowed; Coordinator-only tools, cross-thread post, and retired methods denied (403)
    const threadClaims = runtime.rpcAuth.verifyToken(threadAToken)!
    const mainClaims = runtime.rpcAuth.verifyToken(mainAToken)!

    const threadMem = await callMcpTool(mcpUrl, threadAToken, 'memory_write', {
      path: '/channel_private/auth-note.md',
      content:
        '---\nname: Auth Note\ndescription: timingSafeEqual\ntype: project\n---\nToken verification uses timingSafeEqual.\n',
      if_version: 'new',
    })
    expect(threadMem.status).toBe(200)
    expect(threadMem.json.result?.isError).toBe(false)

    for (const [tool, args] of [
      ['create_thread', { title: 'No', prompt: 'x' }],
      ['propose_threads', { proposals: [{ title: 'No' }] }],
      ['resolve_thread', { thread_id: threadA.thread.id }],
      ['message_notify', { to_project_slug: 'proj-b', body: 'no' }],
      ['message_ask', { to_project_slug: 'proj-b', body: 'no' }],
      ['message_reply', { correlation_id: 'c1', body: 'no' }],
      ['post_message', { target: 'channel', content: 'no' }],
      ['no_reply_needed', { reason: 'holding_updates' }],
      ['report', { summary: 'Removed v2 method' }],
      ['deleteProject', { projectSlug: 'proj-a' }],
    ] as const) {
      await expect(
        authorizeProjectMcpToolCall(threadClaims, tool, args),
      ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })
      const liveDenied = await callMcpTool(mcpUrl, threadAToken, tool, args)
      expect(liveDenied.json.error?.data).toMatchObject({
        statusCode: 403,
        code: 'unauthorized',
      })
    }

    await expect(
      authorizeProjectMcpToolCall(mainClaims, 'report', {
        summary: 'Removed method',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'unauthorized' })

    // 4. Real `vela project` CLI invocation still fails closed with RetiredCommandError (exit code 2)
    const proc = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        cliMain,
        'project',
        'report',
        'Retired CLI',
      ],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode).toBe(2)
    expect(stderr).toContain('`vela project` was retired')

    // 5. Archived project rejects scoped MCP token (401 + revokes) and HostServiceRouter sendMessage
    await runtime.store.archiveProject('proj-a')
    const archivedThreadRes = await callMcpTool(
      mcpUrl,
      threadAToken,
      'get_project_info',
    )
    expect(archivedThreadRes.status).toBe(401)
    expect(runtime.rpcAuth.verifyToken(threadAToken)).toBeNull()

    await expect(
      router.dispatch(
        'projects',
        {
          method: 'sendMessage',
          projectSlug: 'proj-a',
          target: 'channel',
          content: 'Cannot message archived project',
        },
        { caller: 'local-electron-only' },
      ),
    ).rejects.toThrow(/archived/i)
  }, 20_000)
})
