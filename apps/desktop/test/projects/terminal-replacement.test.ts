import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../../test/support/isolated-herdr.ts'
import type { HerdrIpcSender } from '../../src/main/herdr/attach-registry.ts'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import {
  createDesktopProjectsWiring,
  type DesktopProjectsWiring,
} from '../../src/main/projects/desktop-wiring.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { createSupersededTerminalDetacher } from '../../src/main/projects/rpc-auth-reconcile.ts'
import type { ProjectRuntimeEvent } from '../../src/main/projects/runtime.ts'
import type {
  HerdrReconnectDisconnectedResult,
  HerdrResumeTerminalResult,
  HerdrRewindResult,
  HerdrSetPermissionModeResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../src/shared/projects.ts'
import {
  FakeHerdrCore,
  type FakeTerminalRecord,
  makeTerminalRecord,
  waitFor,
} from '../herdr-fake-core.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(root: string, name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function makeSender(id = 1): HerdrIpcSender {
  return {
    id,
    isDestroyed: () => false,
    sendEvent: () => {},
  }
}

function encodeClaudeProjectDir(cwd: string): string {
  return physicalPath(cwd).replace(/[^a-zA-Z0-9]/g, '-')
}

function writeClaudeTranscript(params: {
  homeDir: string
  cwd: string
  sessionId: string
  turns: ReadonlyArray<{ userUuid: string; userText: string; reply: string }>
}): string {
  const dir = join(
    params.homeDir,
    '.claude',
    'projects',
    encodeClaudeProjectDir(params.cwd),
  )
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${params.sessionId}.jsonl`)
  const lines: string[] = []
  let t = 1_700_000_000_000
  for (const turn of params.turns) {
    t += 1_000
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid: turn.userUuid,
        sessionId: params.sessionId,
        cwd: params.cwd,
        timestamp: new Date(t).toISOString(),
        message: { role: 'user', content: turn.userText },
      }),
    )
    t += 1_000
    lines.push(
      JSON.stringify({
        type: 'assistant',
        uuid: `${turn.userUuid}-reply`,
        sessionId: params.sessionId,
        cwd: params.cwd,
        timestamp: new Date(t).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: turn.reply }],
        },
      }),
    )
  }
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

async function execProjectCli(
  argv: string[],
  agentDir: string,
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const token =
    env.__TEST_CAPTURED_TOKEN?.trim() || env.VELA_PROJECT_TOKEN?.trim()
  if (!token) {
    return { exitCode: 3, stdout: '', stderr: 'Missing VELA_PROJECT_TOKEN' }
  }
  const portFile = join(agentDir, 'projects-mcp.port')
  if (!existsSync(portFile)) {
    return { exitCode: 1, stdout: '', stderr: 'Missing projects-mcp.port' }
  }
  const port = readFileSync(portFile, 'utf8').trim()
  const toolCall =
    argv[0] === 'handoff'
      ? {
          name: 'create_thread',
          arguments: { title: 'Role probe', prompt: 'verify role boundary' },
        }
      : { name: 'get_project_info', arguments: {} }
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: toolCall,
    }),
  })
  if (res.status === 401) {
    return { exitCode: 3, stdout: '', stderr: 'Unauthorized' }
  }
  const json = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean }
    error?: { message?: string; data?: { statusCode?: number } }
  }
  if (json.error) {
    const exitCode = json.error.data?.statusCode === 403 ? 4 : 1
    return { exitCode, stdout: '', stderr: json.error.message ?? 'MCP error' }
  }
  return {
    exitCode: 0,
    stdout: json.result?.content?.[0]?.text ?? '{}',
    stderr: '',
  }
}

function createFakeReplacementFixture() {
  const scratch = makeTempDir('vpt-repl-')
  const homeDir = join(scratch, 'home')
  const agentDir = join(scratch, 'a')
  const userDataDir = join(scratch, 'ud')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(userDataDir, { recursive: true })
  const repoDir = initGitRepo(scratch, 'repo')

  let seq = 1
  const runEnvsByAddress = new Map<string, Record<string, string>>()
  let failNextRunMessage: string | null = null
  const failedRunEnvs: Record<string, string>[] = []
  let failLabelRemaining = 0
  let failLabelMessage = 'simulated label failure'
  let core!: FakeHerdrCore

  const syncSnapshot = () => {
    const seqNum = ++core.seq
    const terminals = [...core.terminals.values()]
    for (const conn of core.connections) {
      try {
        conn.sendEvent({
          method: 'missed',
          params: { seq: seqNum, terminals },
        })
      } catch {
        // Connection may not have subscribed yet.
      }
    }
  }

  const putTerminal = (rec: FakeTerminalRecord) => {
    core.terminals.set(rec.address, rec)
    syncSnapshot()
  }

  const deleteTerminal = (addr: string) => {
    if (!core.terminals.delete(addr)) return
    syncSnapshot()
  }

  core = new FakeHerdrCore({
    onRpc: (call) => {
      if (call.method === 'terminal.read') {
        const addr = String(call.params.terminal ?? '')
        const cur = core.terminals.get(addr)
        return {
          text: cur?.screen ?? '',
          complete: true,
          how: 'screen',
          why: null,
        }
      }
      if (call.method === 'terminal.label') {
        const addr = String(call.params.terminal ?? '')
        const cur = core.terminals.get(addr)
        if (!cur) throw new Error(`terminal not found: ${addr}`)
        if (failLabelRemaining > 0) {
          failLabelRemaining--
          throw new Error(failLabelMessage)
        }
        const nextLabels = { ...cur.labels }
        for (const [k, v] of Object.entries(
          (call.params.labels ?? {}) as Record<string, string>,
        )) {
          if (v === '') delete nextLabels[k]
          else nextLabels[k] = v
        }
        const updated: FakeTerminalRecord = { ...cur, labels: nextLabels }
        putTerminal(updated)
        return updated
      }
      if (call.method === 'terminal.run') {
        const p = call.params
        const address = `t${seq++}`
        const argv = Array.isArray(p.argv)
          ? p.argv.map((x) => String(x))
          : ['/bin/zsh']
        const cwd = typeof p.cwd === 'string' ? p.cwd : homeDir
        const labels: Record<string, string> = {}
        if (p.labels && typeof p.labels === 'object') {
          for (const [k, v] of Object.entries(
            p.labels as Record<string, unknown>,
          )) {
            if (typeof v === 'string' && v !== '') labels[k] = v
          }
        }
        const env: Record<string, string> = {}
        if (p.env && typeof p.env === 'object') {
          for (const [k, v] of Object.entries(
            p.env as Record<string, unknown>,
          )) {
            if (typeof v === 'string') env[k] = v
          }
        }
        const capturedToken = readProjectSessionToken({ env, argv, agentDir })
        if (capturedToken) {
          env.__TEST_CAPTURED_TOKEN = capturedToken
        }
        if (failNextRunMessage !== null) {
          const msg = failNextRunMessage
          failNextRunMessage = null
          failedRunEnvs.push(env)
          throw new Error(msg)
        }
        runEnvsByAddress.set(address, env)
        const rec = makeTerminalRecord(address, {
          argv,
          cwd,
          labels,
          keep: p.keep === true,
          state: 'live',
          turn: 1,
          reported: true,
          status: { state: 'done', app: argv[0] ?? 'claude' },
          foreground: {
            name: argv[0] ?? 'claude',
            argv,
            cwd,
            pid: 5000 + seq,
          },
          pid: 5000 + seq,
        })
        putTerminal(rec)
        return rec
      }
      if (call.method === 'terminal.kill') {
        const addr = String(call.params.terminal ?? '')
        const cur = core.terminals.get(addr)
        if (!cur) throw new Error(`terminal not found: ${addr}`)
        const updated: FakeTerminalRecord = {
          ...cur,
          state: 'finished',
          reason: 'killed',
          exit_code: 0,
          finished_ms: Date.now(),
        }
        putTerminal(updated)
        return updated
      }
      if (call.method === 'terminal.rm') {
        const addr = String(call.params.terminal ?? '')
        deleteTerminal(addr)
        return { removed: addr }
      }
      return undefined
    },
  })

  return {
    scratch,
    homeDir,
    agentDir,
    userDataDir,
    repoDir,
    core,
    putTerminal,
    deleteTerminal,
    runEnvsByAddress,
    failedRunEnvs,
    failNextRun: (message: string) => {
      failNextRunMessage = message
    },
    failNextLabels: (count: number, message: string) => {
      failLabelRemaining = count
      failLabelMessage = message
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

describe('Projects v2 unified Herdr terminal replacement bridge (#1325)', () => {
  test('Rewind (turn > 0 & turn 0), Disconnected relaunch, Finished Resume (with cleaned worktree), and Permission toggle preserve VELA_PROJECT_TOKEN, mounts, and store bindings across restarts', async () => {
    const fx = createFakeReplacementFixture()
    await fx.core.listen()
    const socketPath = fx.core.socketPath
    cleanupCallbacks.push(() => fx.core.close())

    const startStack = async () => {
      const herdrRuntime = createHerdrRuntime(
        { socketPath, home: fx.homeDir },
        {
          userDataDir: fx.userDataDir,
          velaAgentDir: fx.agentDir,
          transcriptOptions: { homeDir: fx.homeDir },
          sleepOptions: { sweepIntervalMs: 0 },
        },
      )
      await waitFor(
        () => herdrRuntime.client.getSnapshot().connection === 'connected',
      )
      const wiring: DesktopProjectsWiring = createDesktopProjectsWiring({
        herdrRuntime,
        agentDir: fx.agentDir,
      })
      await wiring.start()
      return { herdrRuntime, wiring }
    }

    let stack = await startStack()
    cleanupCallbacks.push(async () => {
      await stack.wiring.dispose()
      stack.herdrRuntime.dispose()
    })

    const runtimeEvents: ProjectRuntimeEvent[] = []
    stack.wiring.runtime.subscribe((ev) => runtimeEvents.push(ev))

    const project = await stack.wiring.runtime.createProject({
      name: 'Alpha Replacement',
      slug: 'alpha',
      repos: [
        {
          id: 'repo-1',
          path: fx.repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude', model: 'claude-sonnet-4-6' },
        defaultThread: { engine: 'claude', model: 'claude-sonnet-4-6' },
      },
    })

    const mainLaunched = await stack.wiring.runtime.launchMain(project.slug)
    const workerLaunched = await stack.wiring.runtime.launchWorkerThread(
      project.slug,
      { title: 'Fix audio noise gate', repoId: 'repo-1' },
    )
    const sender = makeSender(1)

    // Pre-replacement baseline: both Main and Worker tokens authenticate cleanly.
    const origMainEnv = fx.runEnvsByAddress.get(mainLaunched.terminal.address)!
    const origWorkerEnv = fx.runEnvsByAddress.get(
      workerLaunched.terminal.address,
    )!
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, origMainEnv))
        .exitCode,
    ).toBe(0)
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, origWorkerEnv))
        .exitCode,
    ).toBe(0)

    // -------------------------------------------------------------------------
    // 1. Rewind (`executeRewind` turn > 0 AND turn 0) on Main & Worker
    // -------------------------------------------------------------------------
    const mainSession1 = '11111111-1111-4111-8111-111111111111'
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: mainLaunched.terminal.cwd,
      sessionId: mainSession1,
      turns: [
        { userUuid: 'u1', userText: 'First turn', reply: 'First reply' },
        { userUuid: 'u2', userText: 'Second turn', reply: 'Second reply' },
      ],
    })
    await stack.herdrRuntime.client.label(mainLaunched.terminal.address, {
      'vela.session': `claude:id:${mainSession1}`,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === mainLaunched.terminal.address)
          ?.labels['vela.session'] === `claude:id:${mainSession1}`,
    )

    const mainPoints = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'listRewindPoints',
      terminal: mainLaunched.terminal.address,
    })) as { points: Array<{ id: string }> }
    expect(mainPoints.points.length).toBe(2)

    const mainRewind = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'executeRewind',
      input: {
        terminal: mainLaunched.terminal.address,
        messageId: mainPoints.points[1]!.id,
        mode: 'conversation',
      },
    })) as HerdrRewindResult
    expect(mainRewind.ok).toBe(true)
    if (!mainRewind.ok) throw new Error(mainRewind.message)
    const mainAfterRewind = mainRewind.terminal
    expect(mainAfterRewind.address).not.toBe(mainLaunched.terminal.address)
    expect(mainAfterRewind.argv).toContain('--add-dir')
    expect(mainAfterRewind.argv).toContain(fx.repoDir)
    expect(mainAfterRewind.labels[PROJECT_LABEL_KEY]).toBe('alpha')
    expect(mainAfterRewind.labels[PROJECT_ROLE_LABEL_KEY]).toBe('main')
    expect(
      (await stack.wiring.runtime.getProject('alpha'))?.mainTerminalAddress,
    ).toBe(mainAfterRewind.address)

    // Superseded Main token must be revoked (401 -> exit 3); new Main token must succeed (exit 0).
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, origMainEnv))
        .exitCode,
    ).toBe(3)
    const rewoundMainEnv = fx.runEnvsByAddress.get(mainAfterRewind.address)!
    expect(rewoundMainEnv.VELA_PROJECT_TOKEN).toBeUndefined()
    expect(rewoundMainEnv.__TEST_CAPTURED_TOKEN).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, rewoundMainEnv))
        .exitCode,
    ).toBe(0)

    // Rewind Main to turn 0 (fresh session, `sessionId === null`): must omit stale `vela.session`
    // while keeping `--add-dir` repo mount and minting a fresh valid token.
    const mainPoints2 = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'listRewindPoints',
      terminal: mainAfterRewind.address,
    })) as { points: Array<{ id: string }> }
    expect(mainPoints2.points.length).toBe(1)
    const mainTurn0Rewind = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'executeRewind',
      input: {
        terminal: mainAfterRewind.address,
        messageId: mainPoints2.points[0]!.id,
        mode: 'conversation',
      },
    })) as HerdrRewindResult
    expect(mainTurn0Rewind.ok).toBe(true)
    if (!mainTurn0Rewind.ok) throw new Error(mainTurn0Rewind.message)
    const mainTurn0 = mainTurn0Rewind.terminal
    expect(mainTurn0.labels['vela.session']).not.toBe(
      mainAfterRewind.labels['vela.session'],
    )
    expect(mainTurn0.argv).not.toContain('--resume')
    expect(mainTurn0.argv).toContain('--add-dir')
    expect(mainTurn0.argv).toContain(fx.repoDir)
    const turn0MainEnv = fx.runEnvsByAddress.get(mainTurn0.address)!
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, turn0MainEnv))
        .exitCode,
    ).toBe(0)

    // Rewind Worker thread (`turn > 0`)
    const workerSession1 = '22222222-2222-4222-8222-222222222222'
    const projectDir = stack.wiring.runtime.store.layoutFor('alpha').projectDir
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: workerLaunched.thread.worktreePath!,
      sessionId: workerSession1,
      turns: [
        { userUuid: 'w1', userText: 'Worker step 1', reply: 'Done step 1' },
        { userUuid: 'w2', userText: 'Worker step 2', reply: 'Done step 2' },
      ],
    })
    await stack.herdrRuntime.client.label(workerLaunched.terminal.address, {
      'vela.session': `claude:id:${workerSession1}`,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === workerLaunched.terminal.address)
          ?.labels['vela.session'] === `claude:id:${workerSession1}`,
    )
    const workerPoints = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'listRewindPoints',
      terminal: workerLaunched.terminal.address,
    })) as { points: Array<{ id: string }> }
    const workerRewind = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'executeRewind',
      input: {
        terminal: workerLaunched.terminal.address,
        messageId: workerPoints.points[1]!.id,
        mode: 'conversation',
      },
    })) as HerdrRewindResult
    expect(workerRewind.ok).toBe(true)
    if (!workerRewind.ok) throw new Error(workerRewind.message)
    const workerAfterRewind = workerRewind.terminal
    const libraryDir = stack.wiring.runtime.store.layoutFor('alpha').libraryDir
    expect(workerAfterRewind.cwd).toBe(workerLaunched.thread.worktreePath)
    expect(workerAfterRewind.argv).toContain('--add-dir')
    expect(workerAfterRewind.argv).toContain(libraryDir)
    expect(workerAfterRewind.argv).not.toContain(projectDir)
    const rewoundWorkerEnv = fx.runEnvsByAddress.get(workerAfterRewind.address)!
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, rewoundWorkerEnv))
        .exitCode,
    ).toBe(0)
    // Role isolation preserved: worker token still cannot call Main-only `handoff` (403 -> exit 4).
    expect(
      (await execProjectCli(['handoff'], fx.agentDir, rewoundWorkerEnv))
        .exitCode,
    ).toBe(4)

    // -------------------------------------------------------------------------
    // 2. Permission Tier Toggle (`setPermissionMode` restart_resume: bypass <-> ask)
    // -------------------------------------------------------------------------
    const mainSession2 = '33333333-3333-4333-8333-333333333333'
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: mainTurn0.cwd,
      sessionId: mainSession2,
      turns: [{ userUuid: 'm1', userText: 'Ping', reply: 'Pong' }],
    })
    await stack.herdrRuntime.client.label(mainTurn0.address, {
      'vela.session': `claude:id:${mainSession2}`,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === mainTurn0.address)?.labels[
          'vela.session'
        ] === `claude:id:${mainSession2}`,
    )

    runtimeEvents.length = 0
    const permToBypass = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'setPermissionMode',
      input: { terminal: mainTurn0.address, tier: 'bypass' },
    })) as HerdrSetPermissionModeResult<HerdrTerminal>
    expect(permToBypass.ok).toBe(true)
    if (!permToBypass.ok) throw new Error(permToBypass.message)
    expect(permToBypass.restarted).toBe(true)
    expect(permToBypass.terminal.argv).toContain(
      '--dangerously-skip-permissions',
    )
    expect(permToBypass.terminal.argv).toContain('--add-dir')

    // Now switch `bypass -> ask`: must strip `--dangerously-skip-permissions`!
    const permToAsk = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'setPermissionMode',
      input: { terminal: permToBypass.terminal.address, tier: 'ask' },
    })) as HerdrSetPermissionModeResult<HerdrTerminal>
    expect(permToAsk.ok).toBe(true)
    if (!permToAsk.ok) throw new Error(permToAsk.message)
    expect(permToAsk.terminal.argv).not.toContain(
      '--dangerously-skip-permissions',
    )
    expect(permToAsk.terminal.labels['vela.permission_mode']).toBe('ask')
    expect(permToAsk.terminal.argv).toContain('--add-dir')
    expect(permToAsk.terminal.argv).toContain(fx.repoDir)
    // Zero false `disappeared` wake events during kill+rm -> spawn!
    const disappearedWakes = runtimeEvents.filter(
      (ev) =>
        ev.type === 'wake_events' &&
        ev.events.some((w) => w.kind === 'disappeared'),
    )
    expect(disappearedWakes).toEqual([])
    const askMainEnv = fx.runEnvsByAddress.get(permToAsk.terminal.address)!
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, askMainEnv))
        .exitCode,
    ).toBe(0)

    // -------------------------------------------------------------------------
    // 3. Bare-shell Disconnected Relaunch Fallback (Worker thread)
    // -------------------------------------------------------------------------
    const currentWorker = fx.core.terminals.get(workerAfterRewind.address)!
    const workerRewoundSession = workerAfterRewind.labels[
      'vela.session'
    ]!.slice('claude:id:'.length)
    fx.putTerminal({
      ...currentWorker,
      pid: 8888,
      argv: ['pwsh'],
      foreground: {
        name: 'pwsh',
        argv: ['pwsh'],
        cwd: currentWorker.cwd,
        pid: 8888,
      },
      status: null,
      screen: `Session disconnected.\nResume this session with: claude --resume ${workerRewoundSession}\nPS /Users/test> `,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client.getSnapshot().disconnected?.[
          workerAfterRewind.address
        ]?.sessionId === workerRewoundSession,
    )

    const reconnected = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'reconnectDisconnected',
      terminal: workerAfterRewind.address,
    })) as HerdrReconnectDisconnectedResult
    expect(reconnected.reconnected).toBe(true)
    if (!reconnected.reconnected) throw new Error(reconnected.reason)
    expect(reconnected.mode).toBe('relaunch')
    const workerAfterReconnect = reconnected.terminal
    expect(workerAfterReconnect.address).not.toBe(workerAfterRewind.address)

    // Superseded live bare shell must have its `vela.project*` labels cleared so
    // `reconcileNow()` NEVER creates a duplicate phantom thread!
    const oldBareShell = fx.core.terminals.get(workerAfterRewind.address)!
    expect(oldBareShell.labels[PROJECT_LABEL_KEY]).toBeUndefined()
    expect(oldBareShell.labels[PROJECT_THREAD_LABEL_KEY]).toBeUndefined()
    await stack.wiring.runtime.reconcileNow()
    const threadsAfterReconnect =
      await stack.wiring.runtime.listThreads('alpha')
    expect(threadsAfterReconnect.length).toBe(1)
    expect(threadsAfterReconnect[0]!.id).toBe(workerLaunched.thread.id)
    expect(threadsAfterReconnect[0]!.terminalAddress).toBe(
      workerAfterReconnect.address,
    )
    const reconnectedWorkerEnv = fx.runEnvsByAddress.get(
      workerAfterReconnect.address,
    )!
    expect(
      (
        await execProjectCli(
          ['info', '--json'],
          fx.agentDir,
          reconnectedWorkerEnv,
        )
      ).exitCode,
    ).toBe(0)

    // -------------------------------------------------------------------------
    // 4. Finished Terminal `resumeTerminal` (with cleaned managed worktree!)
    // -------------------------------------------------------------------------
    fx.deleteTerminal(workerAfterRewind.address)
    fx.putTerminal({
      ...fx.core.terminals.get(workerAfterReconnect.address)!,
      state: 'finished',
      exit_code: 0,
      reason: 'exited',
      finished_ms: Date.now(),
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === workerAfterReconnect.address)
          ?.state === 'finished',
    )
    await stack.wiring.runtime.resolveThread('alpha', workerLaunched.thread.id)
    const cleanedRes = await stack.wiring.runtime.cleanupThreadWorktree(
      'alpha',
      workerLaunched.thread.id,
      { force: true },
    )
    expect(cleanedRes.cleaned).toBe(true)
    expect(existsSync(workerLaunched.thread.worktreePath!)).toBe(false)

    // Re-insert the finished `--keep` terminal record at the thread's recorded address
    // (since `resolveThread` + `cleanupThreadWorktree` reclaimed the sleeping 0-PTY entry).

    const threadBeforeResume = (
      await stack.wiring.runtime.listThreads('alpha')
    )[0]!
    fx.putTerminal(
      makeTerminalRecord(threadBeforeResume.terminalAddress, {
        argv: ['claude', '--add-dir', projectDir],
        cwd: workerLaunched.thread.worktreePath!,
        state: 'finished',
        exit_code: 0,
        reason: 'exited',
        finished_ms: Date.now(),
        keep: true,
        labels: {
          [PROJECT_LABEL_KEY]: 'alpha',
          [PROJECT_ID_LABEL_KEY]: project.id,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: workerLaunched.thread.id,
          'vela.session': `claude:id:${workerRewoundSession}`,
        },
      }),
    )
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find(
            (t) => t.address === threadBeforeResume.terminalAddress,
          )?.state === 'finished',
    )

    const resumedWorker = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'resumeTerminal',
      terminal: threadBeforeResume.terminalAddress,
    })) as HerdrResumeTerminalResult
    expect(resumedWorker.resumed).toBe(true)
    if (!resumedWorker.resumed) throw new Error(resumedWorker.reason)
    expect(existsSync(workerLaunched.thread.worktreePath!)).toBe(true)
    expect(resumedWorker.terminal.cwd).toBe(workerLaunched.thread.worktreePath)
    expect(
      fx.core.terminals.get(threadBeforeResume.terminalAddress),
    ).toBeUndefined()
    const resumedThreadRecord = (
      await stack.wiring.runtime.listThreads('alpha')
    )[0]!
    expect(resumedThreadRecord.terminalAddress).toBe(
      resumedWorker.terminal.address,
    )
    expect(resumedThreadRecord.worktreeCleanedAt).toBeUndefined()
    const resumedWorkerEnv = fx.runEnvsByAddress.get(
      resumedWorker.terminal.address,
    )!
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, resumedWorkerEnv))
        .exitCode,
    ).toBe(0)

    // -------------------------------------------------------------------------
    // 5. Desktop Controller Restart Survival for Replaced Main & Worker Tokens
    // -------------------------------------------------------------------------
    await stack.wiring.dispose()
    stack.herdrRuntime.dispose()
    stack = await startStack()

    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, askMainEnv))
        .exitCode,
    ).toBe(0)
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, resumedWorkerEnv))
        .exitCode,
    ).toBe(0)
  }, 30_000)

  test('fails closed on archived projects (without killing live terminal) and read-only main_archive, while passing non-project terminals through untouched', async () => {
    const fx = createFakeReplacementFixture()
    await fx.core.listen()
    const socketPath = fx.core.socketPath
    cleanupCallbacks.push(() => fx.core.close())

    const herdrRuntime = createHerdrRuntime(
      { socketPath, home: fx.homeDir },
      {
        userDataDir: fx.userDataDir,
        velaAgentDir: fx.agentDir,
        transcriptOptions: { homeDir: fx.homeDir },
        sleepOptions: { sweepIntervalMs: 0 },
      },
    )
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
    )
    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir: fx.agentDir,
    })
    await wiring.start()
    cleanupCallbacks.push(async () => {
      await wiring.dispose()
      herdrRuntime.dispose()
    })

    const sender = makeSender(2)
    await wiring.runtime.createProject({
      name: 'Beta Guards',
      slug: 'beta',
      repos: [],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'claude' },
      },
    })
    const main1 = await wiring.runtime.launchMain('beta')
    const main1Addr = main1.terminal.address
    const snapTerm = (addr: string) =>
      herdrRuntime.client
        .getSnapshot()
        .terminals.find((t) => t.address === addr)
    const main1Session = '44444444-4444-4444-8444-444444444444'
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: main1.terminal.cwd,
      sessionId: main1Session,
      turns: [{ userUuid: 'b1', userText: 'Hello', reply: 'Hi' }],
    })
    await herdrRuntime.client.label(main1Addr, {
      'vela.session': `claude:id:${main1Session}`,
    })

    // Handoff Main archives `main1` as read-only `main_archive`.
    const handedOff = await wiring.runtime.handoffMain('beta')
    const main2Addr = handedOff.launched.terminal.address
    const main2Session = '55555555-5555-4555-8555-555555555555'
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: handedOff.launched.terminal.cwd,
      sessionId: main2Session,
      turns: [{ userUuid: 'b2', userText: 'Active main', reply: 'Ready' }],
    })
    await herdrRuntime.client.label(main2Addr, {
      'vela.session': `claude:id:${main2Session}`,
    })
    await waitFor(
      () =>
        snapTerm(main1Addr)?.labels[PROJECT_ROLE_LABEL_KEY] === 'main_archive',
    )

    // 1. Read-only `main_archive` must fail closed without killing `main1` or changing `mainTerminalAddress`.
    const setBypass = (terminal: string) =>
      herdrRuntime.handleRequest(sender, {
        method: 'setPermissionMode',
        input: { terminal, tier: 'bypass' },
      }) as Promise<HerdrSetPermissionModeResult<HerdrTerminal>>
    const expectFail = (
      res: HerdrSetPermissionModeResult<HerdrTerminal>,
      needle: string,
    ) => {
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.message).toContain(needle)
    }
    expectFail(await setBypass(main1Addr), 'read-only')
    expect(fx.core.terminals.get(main1Addr)?.state).toBe('live')
    expect((await wiring.runtime.getProject('beta'))?.mainTerminalAddress).toBe(
      main2Addr,
    )

    // 2. Archiving stops owned live terminals (P1-5) and fails closed on resume & replacement.
    // Even if a live terminal remains externally, setPermissionMode fails closed before killing it.
    await wiring.runtime.archiveProject('beta')
    expect(fx.core.terminals.get(main2Addr)?.state).toBe('finished')
    await expect(
      herdrRuntime.handleRequest(sender, {
        method: 'resumeTerminal',
        terminal: main2Addr,
      }),
    ).rejects.toThrow(/archived/)
    const t2 = fx.core.terminals.get(main2Addr)!
    fx.putTerminal({ ...t2, state: 'live', exit_code: null, finished_ms: null })
    await waitFor(() => snapTerm(main2Addr)?.state === 'live')
    expectFail(await setBypass(main2Addr), 'archived')
    expect(fx.core.terminals.get(main2Addr)?.state).toBe('live')
    expect(wiring.runtime.rpcAuth.activeTokenCount).toBe(0)

    // 3. Standalone non-project terminal passes through untouched (`VELA_PROJECT_TOKEN` absent).
    const standaloneSid = '66666666-6666-4666-8666-666666666666'
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: fx.repoDir,
      sessionId: standaloneSid,
      turns: [{ userUuid: 's1', userText: 'Standalone', reply: 'OK' }],
    })
    fx.putTerminal(
      makeTerminalRecord('t_standalone', {
        argv: ['claude'],
        cwd: fx.repoDir,
        state: 'finished',
        exit_code: 0,
        finished_ms: Date.now(),
        labels: { 'vela.session': `claude:id:${standaloneSid}` },
      }),
    )
    await waitFor(() => Boolean(snapTerm('t_standalone')))
    const standaloneResumed = (await herdrRuntime.handleRequest(sender, {
      method: 'resumeTerminal',
      terminal: 't_standalone',
    })) as HerdrResumeTerminalResult
    expect(standaloneResumed.resumed).toBe(true)
    if (standaloneResumed.resumed) {
      const env = fx.runEnvsByAddress.get(standaloneResumed.terminal.address)
      expect(env?.VELA_PROJECT_TOKEN).toBeUndefined()
    }
  })

  test('adversarial edge cases: Worker spawn failure preserves surviving token across restart, Codex/Agy Ask<->Bypass strips -s/--sandbox, and superseded vela.project terminals fail closed without phantom tabs', async () => {
    const fx = createFakeReplacementFixture()
    await fx.core.listen()
    const socketPath = fx.core.socketPath
    cleanupCallbacks.push(() => fx.core.close())

    const startStack = async () => {
      const herdrRuntime = createHerdrRuntime(
        { socketPath, home: fx.homeDir },
        {
          userDataDir: fx.userDataDir,
          velaAgentDir: fx.agentDir,
          transcriptOptions: { homeDir: fx.homeDir },
          sleepOptions: { sweepIntervalMs: 0 },
        },
      )
      await waitFor(
        () => herdrRuntime.client.getSnapshot().connection === 'connected',
      )
      const wiring = createDesktopProjectsWiring({
        herdrRuntime,
        agentDir: fx.agentDir,
      })
      await wiring.start()
      return { herdrRuntime, wiring }
    }

    let stack = await startStack()
    cleanupCallbacks.push(async () => {
      await stack.wiring.dispose()
      stack.herdrRuntime.dispose()
    })

    const sender = makeSender(5)
    await stack.wiring.runtime.createProject({
      name: 'Gamma Adversarial',
      slug: 'gamma',
      repos: [
        {
          id: 'repo-1',
          path: fx.repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'codex' },
        defaultThread: { engine: 'claude' },
      },
    })

    // -------------------------------------------------------------------------
    // 1. Worker `spawn()` failure during `executeRewind` (even after a Desktop restart!)
    //    MUST leave the surviving live Worker's `VELA_PROJECT_TOKEN` valid (`exit 0`)
    //    while revoking the failed replacement token (`exit 3`).
    // -------------------------------------------------------------------------
    const worker1 = await stack.wiring.runtime.spawnThread('gamma', {
      title: 'Resilient Worker',
      repoId: 'repo-1',
    })
    const origWorkerEnv = fx.runEnvsByAddress.get(worker1.terminal.address)!
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, origWorkerEnv))
        .exitCode,
    ).toBe(0)

    // Restart Desktop controller so `origWorkerEnv`'s token is loaded from `.projects-rpc-tokens.json`.
    await stack.wiring.dispose()
    stack.herdrRuntime.dispose()
    stack = await startStack()

    const workerSid = '99999999-9999-4999-8999-999999999999'
    writeClaudeTranscript({
      homeDir: fx.homeDir,
      cwd: worker1.thread.worktreePath!,
      sessionId: workerSid,
      turns: [
        { userUuid: 'g1', userText: 'Turn 1', reply: 'R1' },
        { userUuid: 'g2', userText: 'Turn 2', reply: 'R2' },
      ],
    })
    await stack.herdrRuntime.client.label(worker1.terminal.address, {
      'vela.session': `claude:id:${workerSid}`,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === worker1.terminal.address)
          ?.labels['vela.session'] === `claude:id:${workerSid}`,
    )

    const pts = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'listRewindPoints',
      terminal: worker1.terminal.address,
    })) as { points: Array<{ id: string }> }

    fx.failNextRun('simulated transient hc spawn failure')
    const failedRewind = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'executeRewind',
      input: {
        terminal: worker1.terminal.address,
        messageId: pts.points[1]!.id,
        mode: 'conversation',
      },
    })) as HerdrRewindResult
    expect(failedRewind.ok).toBe(false)
    expect(fx.failedRunEnvs.length).toBe(1)

    // Aborted replacement token must be revoked (`exit 3`), while surviving `worker1` token STILL works (`exit 0`)!
    expect(
      (
        await execProjectCli(
          ['info', '--json'],
          fx.agentDir,
          fx.failedRunEnvs[0]!,
        )
      ).exitCode,
    ).toBe(3)
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, origWorkerEnv))
        .exitCode,
    ).toBe(0)

    // Now let `executeRewind` succeed: `origWorkerEnv` is revoked (`exit 3`) and new Worker token works (`exit 0`).
    const okRewind = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'executeRewind',
      input: {
        terminal: worker1.terminal.address,
        messageId: pts.points[1]!.id,
        mode: 'conversation',
      },
    })) as HerdrRewindResult
    expect(okRewind.ok).toBe(true)
    if (!okRewind.ok) throw new Error(okRewind.message)
    expect(
      (await execProjectCli(['info', '--json'], fx.agentDir, origWorkerEnv))
        .exitCode,
    ).toBe(3)
    expect(
      (
        await execProjectCli(
          ['info', '--json'],
          fx.agentDir,
          fx.runEnvsByAddress.get(okRewind.terminal.address)!,
        )
      ).exitCode,
    ).toBe(0)

    // -------------------------------------------------------------------------
    // 2. Codex `Ask -> Bypass -> Ask` strips `-s workspace-write` so
    //    `--dangerously-bypass-approvals-and-sandbox` is injected on `Bypass`
    //    and stripped on `Ask` (and `--add-dir` is omitted on `codex resume`).
    // -------------------------------------------------------------------------
    const codexMain = await stack.wiring.runtime.launchMain('gamma')
    expect(codexMain.terminal.argv).toContain('-s')
    expect(codexMain.terminal.argv).toContain('workspace-write')
    expect(codexMain.terminal.argv).toContain('--add-dir')

    const codexSid = '01960000-0000-7000-8000-000000000001'
    await stack.herdrRuntime.client.label(codexMain.terminal.address, {
      'vela.session': `codex:id:${codexSid}`,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === codexMain.terminal.address)
          ?.labels['vela.session'] === `codex:id:${codexSid}`,
    )

    const codexBypass = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'setPermissionMode',
      input: { terminal: codexMain.terminal.address, tier: 'bypass' },
    })) as HerdrSetPermissionModeResult<HerdrTerminal>
    expect(codexBypass.ok).toBe(true)
    if (!codexBypass.ok) throw new Error(codexBypass.message)
    expect(codexBypass.terminal.argv).toContain(
      '--dangerously-bypass-approvals-and-sandbox',
    )
    expect(codexBypass.terminal.argv).not.toContain('-s')
    expect(codexBypass.terminal.argv).not.toContain('--sandbox')
    expect(codexBypass.terminal.argv).not.toContain('--add-dir')

    const codexAsk = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'setPermissionMode',
      input: { terminal: codexBypass.terminal.address, tier: 'ask' },
    })) as HerdrSetPermissionModeResult<HerdrTerminal>
    expect(codexAsk.ok).toBe(true)
    if (!codexAsk.ok) throw new Error(codexAsk.message)
    expect(codexAsk.terminal.argv).not.toContain(
      '--dangerously-bypass-approvals-and-sandbox',
    )
    expect(codexAsk.terminal.labels['vela.permission_mode']).toBe('ask')

    // -------------------------------------------------------------------------
    // 3. Superseded `vela.project`-labeled terminal fails closed instead of
    //    falling through to standalone launch and creating a tokenless phantom tab.
    // -------------------------------------------------------------------------
    fx.putTerminal({
      ...fx.core.terminals.get(codexAsk.terminal.address)!,
      state: 'finished',
      exit_code: 0,
      reason: 'exited',
      finished_ms: Date.now(),
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === codexAsk.terminal.address)
          ?.state === 'finished',
    )
    // User launches a brand-new active Main (`codexMain2`), leaving `codexAsk.terminal` finished with `vela.project=gamma`.
    const codexMain2 = await stack.wiring.runtime.launchMain('gamma')
    expect(codexMain2.terminal.address).not.toBe(codexAsk.terminal.address)
    const terminalCountBefore = fx.core.terminals.size

    await expect(
      stack.herdrRuntime.handleRequest(sender, {
        method: 'resumeTerminal',
        terminal: codexAsk.terminal.address,
      }),
    ).rejects.toThrow(/superseded or detached/)
    // Zero phantom standalone terminals spawned!
    expect(fx.core.terminals.size).toBe(terminalCountBefore)

    // -------------------------------------------------------------------------
    // 4. Failed superseded-terminal label detachment during disconnected Worker
    //    relaunch reports `reconcile_error` loudly, masks pending detachment so
    //    `reconcileNow()` creates 0 phantom duplicate threads, and retries until
    //    `terminal.label` succeeds.
    // -------------------------------------------------------------------------
    const reportedErrors: string[] = []
    const unsubErrors = stack.wiring.runtime.subscribe((ev) => {
      if (ev.type === 'reconcile_error') {
        reportedErrors.push(ev.error.message)
      }
    })
    const activeWorkerAddr = okRewind.terminal.address
    const activeWorkerSid = okRewind.terminal.labels['vela.session']!.slice(
      'claude:id:'.length,
    )
    const activeWorkerRec = fx.core.terminals.get(activeWorkerAddr)!
    fx.putTerminal({
      ...activeWorkerRec,
      pid: 9900,
      argv: ['pwsh'],
      foreground: {
        name: 'pwsh',
        argv: ['pwsh'],
        cwd: activeWorkerRec.cwd,
        pid: 9900,
      },
      status: null,
      screen: `Session disconnected.\nResume this session with: claude --resume ${activeWorkerSid}\nPS /Users/test> `,
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client.getSnapshot().disconnected?.[activeWorkerAddr]
          ?.sessionId === activeWorkerSid,
    )

    // Fail `terminal.label` twice (once during `reconnectDisconnected`, once during first `reconcileNow()`).
    fx.failNextLabels(2, 'transient ssh label timeout')
    const relaunchedOnFlakyLabel = (await stack.herdrRuntime.handleRequest(
      sender,
      {
        method: 'reconnectDisconnected',
        terminal: activeWorkerAddr,
      },
    )) as HerdrReconnectDisconnectedResult
    expect(relaunchedOnFlakyLabel.reconnected).toBe(true)
    if (!relaunchedOnFlakyLabel.reconnected) {
      throw new Error(relaunchedOnFlakyLabel.reason)
    }
    expect(relaunchedOnFlakyLabel.mode).toBe('relaunch')
    expect(
      reportedErrors.some((msg) => msg.includes('transient ssh label timeout')),
    ).toBe(true)
    // Old bare shell still has its label in `hc` because the RPC failed...
    expect(
      fx.core.terminals.get(activeWorkerAddr)?.labels[PROJECT_LABEL_KEY],
    ).toBe('gamma')

    // First `reconcileNow()` hits the second transient failure, reports loudly again,
    // AND masks `activeWorkerAddr` so 0 phantom duplicate threads are created!
    reportedErrors.length = 0
    await stack.wiring.runtime.reconcileNow()
    expect(
      reportedErrors.some((msg) => msg.includes('transient ssh label timeout')),
    ).toBe(true)
    expect((await stack.wiring.runtime.listThreads('gamma')).length).toBe(1)

    // A disconnected snapshot during reconnect backoff MUST NOT drop `pendingDetach`!
    const disconnectedSnap = {
      ...stack.herdrRuntime.client.getSnapshot(),
      connection: 'disconnected' as const,
      terminals: [],
    }
    await stack.wiring.runtime.reconcileNow({ snapshot: disconnectedSnap })

    // Second connected `reconcileNow()` still remembers `activeWorkerAddr`, retries
    // `terminal.label` cleanly, clears labels in `hc`, emits 0 errors, and keeps thread count = 1!
    reportedErrors.length = 0
    await stack.wiring.runtime.reconcileNow()
    expect(reportedErrors).toEqual([])
    expect(
      fx.core.terminals.get(activeWorkerAddr)?.labels[PROJECT_LABEL_KEY],
    ).toBeUndefined()
    const gammaThreadsFinal = await stack.wiring.runtime.listThreads('gamma')
    expect(gammaThreadsFinal.length).toBe(1)
    expect(gammaThreadsFinal[0]!.terminalAddress).toBe(
      relaunchedOnFlakyLabel.terminal.address,
    )

    // -------------------------------------------------------------------------
    // 5. Pending superseded Main fails closed even if replacement Main finishes,
    //    AND a recycled `hc` address (`created_ms` / `identity` mismatch) after
    //    daemon restart is never stripped or removed by stale `pendingDetach`!
    // -------------------------------------------------------------------------
    const main3 = codexMain2.terminal
    const main3Sid = '01960000-0000-7000-8000-000000000099'
    await stack.herdrRuntime.client.label(main3.address, {
      'vela.session': `codex:id:${main3Sid}`,
    })
    fx.putTerminal({
      ...fx.core.terminals.get(main3.address)!,
      state: 'finished',
      exit_code: 0,
      reason: 'exited',
      finished_ms: Date.now(),
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === main3.address)?.state ===
        'finished',
    )
    // Fail label cleanup across both initial detach and the reconcile pass triggered
    // when `resumedMain4` finishes so `main3` genuinely stays stuck in `pendingDetach`.
    fx.failNextLabels(5, 'hc crashed mid-detach')
    const resumedMain4 = (await stack.herdrRuntime.handleRequest(sender, {
      method: 'resumeTerminal',
      terminal: main3.address,
    })) as HerdrResumeTerminalResult
    expect(resumedMain4.resumed).toBe(true)
    if (!resumedMain4.resumed) throw new Error(resumedMain4.reason)

    // Even if `resumedMain4` finishes while `main3` still retains `vela.project=gamma`
    // in `pendingDetach`, `resumeTerminal(main3)` MUST fail closed!
    fx.putTerminal({
      ...fx.core.terminals.get(resumedMain4.terminal.address)!,
      state: 'finished',
      exit_code: 0,
      reason: 'exited',
      finished_ms: Date.now(),
    })
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === resumedMain4.terminal.address)
          ?.state === 'finished',
    )
    expect(
      fx.core.terminals.get(main3.address)?.labels[PROJECT_LABEL_KEY],
    ).toBe('gamma')
    await expect(
      stack.herdrRuntime.handleRequest(sender, {
        method: 'resumeTerminal',
        terminal: main3.address,
      }),
    ).rejects.toThrow(/superseded or detached/)

    // Now allow label/rm RPCs to succeed and simulate a fresh `hc` daemon restart reusing
    // `main3.address` for a brand-new live terminal with a newer `created_ms` and distinct
    // `identity` — `reconcileNow()` MUST NOT strip or `rm` it!
    fx.failNextLabels(0, '')
    fx.putTerminal(
      makeTerminalRecord(main3.address, {
        argv: ['claude'],
        cwd: fx.repoDir,
        state: 'live',
        created_ms: main3.created_ms + 99_999,
        identity: 'fresh-restarted-hc-identity',
        labels: { 'herdr.title': 'Fresh standalone after hc restart' },
      }),
    )
    await waitFor(
      () =>
        stack.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === main3.address)?.identity ===
        'fresh-restarted-hc-identity',
    )
    reportedErrors.length = 0
    await stack.wiring.runtime.reconcileNow()
    expect(reportedErrors).toEqual([])
    const recycled = fx.core.terminals.get(main3.address)
    expect(recycled).toBeDefined()
    expect(recycled?.state).toBe('live')
    expect(recycled?.labels['herdr.title']).toBe(
      'Fresh standalone after hc restart',
    )
    unsubErrors()
  })

  test('remote superseded terminal stays masked during pre-machine.list hc reconnect window and retries once remote machine reports connected', async () => {
    const labelCalls: Array<{
      address: string
      labels: Record<string, string>
    }> = []
    let failFirstLabel = true
    const errors: string[] = []
    const detacher = createSupersededTerminalDetacher({
      herdr: {
        client: {
          label: async (address, labels) => {
            labelCalls.push({ address, labels })
            if (failFirstLabel) {
              failFirstLabel = false
              throw new Error('ssh transport dropped')
            }
          },
        },
      } as never,
      sleepPolicy: {
        forgetSleepingTerminal: () => {},
      } as never,
      reportBackgroundError: (cause) => {
        errors.push(cause instanceof Error ? cause.message : String(cause))
      },
    })

    const remoteOld = makeTerminalRecord('box/t1', {
      machine: 'box',
      state: 'live',
      created_ms: 1_700_000_000_000,
      identity: 'remote-box-t1',
      labels: {
        [PROJECT_LABEL_KEY]: 'gamma',
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: 'thr_remote',
      },
    })

    await detacher.detach(remoteOld, 'box/t2')
    expect(labelCalls.length).toBe(1)
    expect(errors.length).toBe(1)

    const baseSnap = {
      connection: 'connected' as const,
      socketPath: '/tmp/hc.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [] as HerdrTerminal[],
      machines: [] as HerdrSnapshot['machines'],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    } as HerdrSnapshot

    // 1. Remote machine offline (`terminals: []`) MUST NOT drop `pending`!
    await detacher.prepareReconcileSnapshot({
      ...baseSnap,
      machines: [
        {
          name: 'box',
          target: 'ssh://box',
          id: 'm1',
          host: 'box',
          version: '0.1.23',
          state: 'disconnected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        },
      ],
    })
    expect(detacher.isPendingSuperseded(remoteOld)).toBe(true)

    // 2. Reconnect pre-`machine.list` window (`machines: []`, `box/t1` already in `terminals`):
    //    MUST mask `vela.project*` labels off `box/t1` without issuing premature RPC!
    const preMachineList = await detacher.prepareReconcileSnapshot({
      ...baseSnap,
      terminals: [remoteOld],
      machines: [],
    })
    expect(
      preMachineList.terminals[0]!.labels[PROJECT_LABEL_KEY],
    ).toBeUndefined()
    expect(labelCalls.length).toBe(1)
    expect(detacher.isPendingSuperseded(remoteOld)).toBe(true)

    // 3. Once `machine.list` marks `box` connected: retries `label()` cleanly and clears `pending`!
    const postMachineList = await detacher.prepareReconcileSnapshot({
      ...baseSnap,
      terminals: [remoteOld],
      machines: [
        {
          name: 'box',
          target: 'ssh://box',
          id: 'm1',
          host: 'box',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        },
      ],
    })
    expect(
      postMachineList.terminals[0]!.labels[PROJECT_LABEL_KEY],
    ).toBeUndefined()
    expect(labelCalls.length).toBe(2)
    expect(detacher.isPendingSuperseded(remoteOld)).toBe(false)
  })

  test('live real isolated herdr-core (hc) + real Projects RPC socket probe: finished Main resume + Desktop controller restart preserves working VELA_PROJECT_TOKEN inside live PTY (leaks=0)', async () => {
    const scratch = makeTempDir('vpt-live-state-')
    const agentDir = join(scratch, 'a')
    const userDataDir = join(scratch, 'ud')
    const binDir = join(scratch, 'bin')
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    const childPath = `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`

    const isoHc = await startIsolatedHerdrCore({
      prefix: 'vpt-live-hc-',
      explicitSocket: true,
      extraEnv: { PATH: childPath },
      createdAt: import.meta.path,
    })
    if (!isoHc) return
    cleanupCallbacks.push(() => isoHc.stop())

    const repoDir = initGitRepo(scratch, 'repo')
    const probeOutFile = join(scratch, 'live-cli-probes.jsonl')

    const liveClaudeBin = join(binDir, 'claude')
    const liveSessionId = '77777777-7777-4777-8777-777777777777'
    writeClaudeTranscript({
      homeDir: isoHc.home,
      cwd: join(agentDir, 'projects', 'live-proj', 'workspace'),
      sessionId: liveSessionId,
      turns: [{ userUuid: 'l1', userText: 'Live probe', reply: 'OK' }],
    })
    writeFileSync(
      liveClaudeBin,
      `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const mode = args.includes('--resume') ? 'resumed' : 'initial'
const readSessionAuth = () => {
  let token = (process.env.VELA_PROJECT_TOKEN || '').trim()
  let url = ''
  const idx = args.indexOf('--mcp-config')
  if (idx >= 0 && args[idx + 1] && existsSync(args[idx + 1])) {
    try {
      const cfg = JSON.parse(readFileSync(args[idx + 1], 'utf8'))
      const srv = cfg?.mcpServers?.vela_project
      if (typeof srv?.url === 'string') url = srv.url.trim()
      const auth = srv?.headers?.Authorization || ''
      if (!token && auth.startsWith('Bearer ')) token = auth.slice(7).trim()
    } catch {}
  }
  if (!url) {
    const portFile = join(${JSON.stringify(agentDir)}, 'projects-mcp.port')
    if (existsSync(portFile)) {
      url = 'http://127.0.0.1:' + readFileSync(portFile, 'utf8').trim() + '/mcp'
    }
  }
  return { token, url }
}
const runProbe = async (tag) => {
  const { token, url } = readSessionAuth()
  if (!token || !url) {
    appendFileSync(${JSON.stringify(probeOutFile)}, JSON.stringify({
      tag, argv: args, status: 3, stdout: '', stderr: 'Missing VELA_PROJECT_TOKEN',
    }) + '\\n')
    return
  }
  let res
  try {
    const httpRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_project_info', arguments: {} },
      }),
    })
    const parsed = await httpRes.json()
    if (httpRes.status === 401) {
      res = { status: 3, stdout: '', stderr: parsed.error?.message || 'unauthorized' }
    } else if (parsed.error) {
      res = { status: 1, stdout: '', stderr: parsed.error.message || 'mcp error' }
    } else {
      res = { status: 0, stdout: parsed.result?.content?.[0]?.text || '{}', stderr: '' }
    }
  } catch (e) {
    res = { status: 1, stdout: '', stderr: String(e) }
  }
  appendFileSync(${JSON.stringify(probeOutFile)}, JSON.stringify({ tag, argv: args, ...res }) + '\\n')
}
await runProbe(mode + ':boot')
if (mode === 'initial') process.exit(0)
process.stdout.write('\\x1b]7501;state=idle:app=claude-code\\x1b\\\\ready> ')
process.stdin.setEncoding('utf8')
let inputBuf = ''
process.stdin.on('data', (chunk) => {
  inputBuf += chunk
  if (inputBuf.includes('PROBE_AFTER_RESTART')) {
    void runProbe('resumed:after_restart').then(() => process.exit(0))
  }
})
setInterval(() => {}, 5_000)
`,
      'utf8',
    )
    chmodSync(liveClaudeBin, 0o755)

    const childEnv = {
      ...isoHc.env,
      PATH: childPath,
    }

    const startLiveStack = async () => {
      const herdrRuntime = createHerdrRuntime(
        {
          socketPath: isoHc.socketPath,
          home: isoHc.home,
          env: childEnv,
        },
        {
          userDataDir,
          velaAgentDir: agentDir,
          transcriptOptions: { homeDir: isoHc.home },
          sleepOptions: { sweepIntervalMs: 0 },
        },
      )
      await waitFor(
        () => herdrRuntime.client.getSnapshot().connection === 'connected',
        8_000,
      )
      expect(herdrRuntime.client.getSnapshot().socketPath).toBe(
        isoHc.socketPath,
      )
      const wiring = createDesktopProjectsWiring({
        herdrRuntime,
        agentDir,
      })
      await wiring.start()
      return { herdrRuntime, wiring }
    }

    let live = await startLiveStack()
    cleanupCallbacks.push(async () => {
      await live.wiring.dispose()
      live.herdrRuntime.dispose()
      await isoHc.killAllTerminals()
    })

    await live.wiring.runtime.createProject({
      name: 'Live HC Project',
      slug: 'live-proj',
      repos: [
        {
          id: 'repo-1',
          path: repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'claude' },
      },
    })

    // Fail-before-fix baseline on real herdr-core: disabling the unified replacer
    // reproduces pre-#1325 behavior where `resumeTerminal` dropped `VELA_PROJECT_TOKEN`.
    const brokenWorker = await live.wiring.runtime.spawnThread('live-proj', {
      title: 'Pre-fix baseline worker',
      repoId: 'repo-1',
    })
    const brokenSessionId = '88888888-8888-4888-8888-888888888888'
    writeClaudeTranscript({
      homeDir: isoHc.home,
      cwd: brokenWorker.thread.worktreePath!,
      sessionId: brokenSessionId,
      turns: [{ userUuid: 'bw1', userText: 'Worker probe', reply: 'OK' }],
    })
    await waitFor(
      () =>
        live.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === brokenWorker.terminal.address)
          ?.state === 'finished',
      10_000,
    )
    await live.herdrRuntime.client.label(brokenWorker.terminal.address, {
      'vela.session': `claude:id:${brokenSessionId}`,
    })
    await waitFor(
      () =>
        live.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === brokenWorker.terminal.address)
          ?.labels['vela.session'] === `claude:id:${brokenSessionId}`,
      5_000,
    )

    const initialMain = await live.wiring.runtime.launchMain('live-proj')
    await waitFor(
      () =>
        live.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === initialMain.terminal.address)
          ?.state === 'finished',
      10_000,
    )
    await live.herdrRuntime.client.label(initialMain.terminal.address, {
      'vela.session': `claude:id:${liveSessionId}`,
    })
    await waitFor(
      () =>
        live.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === initialMain.terminal.address)
          ?.labels['vela.session'] === `claude:id:${liveSessionId}`,
      5_000,
    )

    const readProbes = (): Array<{
      tag: string
      argv: string[]
      status: number
      stdout: string
      stderr: string
    }> =>
      existsSync(probeOutFile)
        ? readFileSync(probeOutFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : []

    live.herdrRuntime.setProjectTerminalReplacer(null)
    const preFixResumed = (await live.herdrRuntime.handleRequest(
      makeSender(8),
      {
        method: 'resumeTerminal',
        terminal: brokenWorker.terminal.address,
      },
    )) as HerdrResumeTerminalResult
    expect(preFixResumed.resumed).toBe(true)
    if (!preFixResumed.resumed) throw new Error(preFixResumed.reason)
    await waitFor(
      () => readProbes().filter((p) => p.tag === 'resumed:boot').length === 1,
      10_000,
    )
    const preFixProbe = readProbes().find((p) => p.tag === 'resumed:boot')!
    expect(preFixProbe.status).not.toBe(0)
    expect(preFixProbe.stderr).toContain('VELA_PROJECT_TOKEN')

    // Re-enable unified #1325 replacer by restarting the controller stack, then
    // verify `resumeTerminal` + Desktop restart preserves working `VELA_PROJECT_TOKEN`.
    await live.wiring.dispose()
    live.herdrRuntime.dispose()
    live = await startLiveStack()

    const resumed = (await live.herdrRuntime.handleRequest(makeSender(9), {
      method: 'resumeTerminal',
      terminal: initialMain.terminal.address,
    })) as HerdrResumeTerminalResult
    expect(resumed.resumed).toBe(true)
    if (!resumed.resumed) throw new Error(resumed.reason)

    await waitFor(
      () => readProbes().filter((p) => p.tag === 'resumed:boot').length === 2,
      10_000,
    )

    await live.wiring.dispose()
    live.herdrRuntime.dispose()
    live = await startLiveStack()

    await waitFor(
      () =>
        live.herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === resumed.terminal.address)?.status
          ?.state === 'idle',
      8_000,
    )
    await live.herdrRuntime.client.send(
      resumed.terminal.address,
      'PROBE_AFTER_RESTART',
    )

    await waitFor(
      () => readProbes().some((p) => p.tag === 'resumed:after_restart'),
      10_000,
    )

    const probes = readProbes()
    const initialBoots = probes.filter((p) => p.tag === 'initial:boot')
    const resumedBoots = probes.filter((p) => p.tag === 'resumed:boot')
    const resumedBoot = resumedBoots[1]!
    const afterRestart = probes.find((p) => p.tag === 'resumed:after_restart')!

    expect(initialBoots.every((p) => p.status === 0)).toBe(true)
    expect(resumedBoot.status).toBe(0)
    expect(resumedBoot.argv).toContain('--add-dir')
    expect(resumedBoot.argv).toContain(repoDir)
    expect(afterRestart.status).toBe(0)
    expect(JSON.parse(afterRestart.stdout).slug).toBe('live-proj')
  }, 30_000)
})
