import { afterEach, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import {
  createDesktopProjectsWiring,
  type DesktopProjectsWiring,
} from '../../src/main/projects/desktop-wiring.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from '../herdr-fake-core.ts'

const execFileAsync = promisify(execFile)
const activeWirings: DesktopProjectsWiring[] = []
const activeRuntimes: Array<{ dispose(): void }> = []
const activeCores: FakeHerdrCore[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function callMcpTool(
  mcpUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ httpStatus: number; isError: boolean }> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = (await res.json()) as {
    result?: { isError?: boolean }
    error?: { code: number; message: string }
  }
  return {
    httpStatus: res.status,
    isError: Boolean(json.result?.isError || json.error),
  }
}

function readTokenFromRunArgv(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const inlineMatch = /vpt_[A-Za-z0-9_-]+/.exec(arg)
    if (inlineMatch?.[0]) return inlineMatch[0]
    if (arg === '--mcp-config' && argv[i + 1] && existsSync(argv[i + 1]!)) {
      const raw = readFileSync(argv[i + 1]!, 'utf8')
      const match = /vpt_[A-Za-z0-9_-]+/.exec(raw)
      if (match?.[0]) return match[0]
    }
  }
  return null
}

afterEach(async () => {
  while (activeWirings.length > 0) {
    const wiring = activeWirings.pop()!
    await wiring.dispose().catch(() => {})
  }
  while (activeRuntimes.length > 0) {
    const runtime = activeRuntimes.pop()!
    try {
      runtime.dispose()
    } catch {
      // Best-effort cleanup.
    }
  }
  while (activeCores.length > 0) {
    const core = activeCores.pop()!
    await core.close().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Desktop routine executor (v3 MCP-only)', () => {
  test('awaits v3 MCP completion (no_reply_needed / post_message), ignores non-MCP done/idle transitions, fails on abnormal/early exit or agent error, and aborts on dispose', async () => {
    const rootDir = makeTempDir('vp-e3-rt-')
    const agentDir = join(rootDir, 'a')
    const repoDir = makeTempDir('vp-e3-rt-repo-')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
    await execFileAsync('git', ['config', 'user.email', 'test@vela.local'], {
      cwd: repoDir,
    })
    await execFileAsync('git', ['config', 'user.name', 'Test'], {
      cwd: repoDir,
    })
    await execFileAsync('git', ['commit', '--allow-empty', '-m', 'init'], {
      cwd: repoDir,
    })
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    activeRuntimes.push(herdrRuntime)
    herdrRuntime.client.start()
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      2_000,
      'herdr connected',
    )

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      routineTimeoutMs: 5_000,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    activeWirings.push(wiring)
    await wiring.start()
    const mcpUrl = wiring.runtime.getMcpServerUrl()!
    const conn = core.latestConnection()
    const emitEvent = (
      type: string,
      terminal: string,
      data?: Record<string, unknown>,
    ) =>
      conn.sendEvent({
        method: 'event',
        params: {
          seq: ++core.seq,
          type,
          terminal,
          ...(data ? { data } : {}),
        },
      })

    // 1. Worker-thread routine (`repos.length > 0`) ignores non-MCP done/idle transitions
    //    and concludes silently ONLY when agent calls `no_reply_needed` over MCP
    const repoProj = await wiring.runtime.createProject({
      name: 'Repo Routines',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    const silentRoutine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: repoProj.slug,
      routine: {
        name: 'Silent Lint',
        prompt: 'Check lint',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })) as { id: string }

    const seenWorkers = new Set<string>()
    const findNewWorker = () =>
      [...core.terminals.entries()].find(
        ([addr, rec]) =>
          !seenWorkers.has(addr) && rec.labels['vela.role'] === 'thread',
      )?.[0]

    let settled = false
    const silentPromise = (
      wiring.dispatchLocalRequest({
        method: 'routines',
        action: 'runNow',
        projectSlug: repoProj.slug,
        routineId: silentRoutine.id,
      }) as Promise<{ status: string; silent: boolean; output?: string }>
    ).finally(() => {
      settled = true
    })
    await waitFor(
      () => Boolean(findNewWorker()),
      2_000,
      'silent worker spawned',
    )
    const worker1 = findNewWorker()!
    seenWorkers.add(worker1)
    const worker1Rec = core.terminals.get(worker1)!
    const worker1Token = readTokenFromRunArgv(worker1Rec.argv)!
    expect(worker1Token).toBeTruthy()
    emitEvent('created', worker1, worker1Rec)
    await waitFor(
      () =>
        core.calls.some(
          (c) =>
            c.method === 'terminal.send' &&
            (c.params as { terminal?: string } | undefined)?.terminal ===
              worker1,
        ),
      2_000,
      'silent worker routine wake sent',
    )
    // Non-MCP `idle` and `done` status transitions must NOT resolve via legacy scraping
    emitEvent('status', worker1, {
      status: { state: 'working', app: 'claude' },
      status_ms: 100,
    })
    emitEvent('status', worker1, {
      status: { state: 'done', app: 'claude', msg: '(no output)' },
      status_ms: 200,
    })
    await Bun.sleep(25)
    expect(settled).toBe(false)

    // Concluding via v3 MCP `no_reply_needed` resolves cleanly as quiet `no_output`
    const quietClose = await callMcpTool(
      mcpUrl,
      worker1Token,
      'no_reply_needed',
      {
        reason: 'nothing_to_add',
      },
    )
    expect(quietClose.isError).toBe(false)
    const silentRes = await silentPromise
    expect(silentRes.status).toBe('no_output')
    expect(silentRes.silent).toBe(true)
    expect(silentRes.output).toBeUndefined()

    // 2. Worker-thread non-zero exit records `error` loudly
    const failPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: repoProj.slug,
      routineId: silentRoutine.id,
    }) as Promise<{ status: string; silent: boolean; error?: string }>
    await waitFor(() => Boolean(findNewWorker()), 2_000, 'fail worker spawned')
    const worker2 = findNewWorker()!
    seenWorkers.add(worker2)
    emitEvent('created', worker2, core.terminals.get(worker2)!)
    await waitFor(
      () =>
        core.calls.some(
          (c) =>
            c.method === 'terminal.send' &&
            (c.params as { terminal?: string } | undefined)?.terminal ===
              worker2,
        ),
      2_000,
      'fail worker routine wake sent',
    )
    emitEvent('finished', worker2, {
      exit_code: 1,
      signal: null,
      reason: 'crashed',
      finished_ms: 300,
    })
    const failRes = await failPromise
    expect(failRes.status).toBe('error')
    expect(failRes.silent).toBe(false)
    expect(failRes.error).toContain('exit code 1')

    // 2b. Clean exit (exit_code 0) WITHOUT calling MCP fails loudly instead of scraping transcripts
    const earlyExitPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: repoProj.slug,
      routineId: silentRoutine.id,
    }) as Promise<{ status: string; silent: boolean; error?: string }>
    await waitFor(
      () => Boolean(findNewWorker()),
      2_000,
      'early-exit worker spawned',
    )
    const worker3 = findNewWorker()!
    seenWorkers.add(worker3)
    emitEvent('created', worker3, core.terminals.get(worker3)!)
    await waitFor(
      () =>
        core.calls.some(
          (c) =>
            c.method === 'terminal.send' &&
            (c.params as { terminal?: string } | undefined)?.terminal ===
              worker3,
        ),
      2_000,
      'early-exit worker routine wake sent',
    )
    emitEvent('finished', worker3, {
      exit_code: 0,
      signal: null,
      reason: null,
      finished_ms: 350,
    })
    const earlyExitRes = await earlyExitPromise
    expect(earlyExitRes.status).toBe('error')
    expect(earlyExitRes.silent).toBe(false)
    expect(earlyExitRes.error).toContain('exited before concluding')

    // 3. Live Main dispatch (`repos.length === 0`) captures MCP `post_message`,
    //    concludes silently via `no_reply_needed`, fails on `error`, and aborts on `dispose()`
    const mainProj = await wiring.runtime.createProject({ name: 'Main Only' })
    const launchedMain = await wiring.runtime.launchMain(mainProj.slug)
    const mainAddr = launchedMain.terminal.address
    const mainToken = readTokenFromRunArgv(launchedMain.argv)!
    expect(mainToken).toBeTruthy()
    const mainRec = makeTerminalRecord(mainAddr, {
      argv: launchedMain.argv,
      cwd: launchedMain.terminal.cwd,
      labels: launchedMain.terminal.labels,
      state: 'live',
      turn: 1,
      status: { state: 'done', app: 'claude', msg: 'Stale pre-send status' },
      status_ms: 50,
    })
    core.terminals.set(mainAddr, mainRec)
    emitEvent('created', mainAddr, mainRec)
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === mainAddr),
      2_000,
      'live-main visible in snapshot',
    )

    const mainRoutine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: mainProj.slug,
      routine: {
        name: 'Daily Digest',
        prompt: 'Summarize',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 8 * * *' },
      },
    })) as { id: string }

    const liveMainSends = () =>
      core.calls.filter(
        (c) =>
          c.method === 'terminal.send' &&
          (c.params as { terminal?: string } | undefined)?.terminal ===
            mainAddr,
      ).length

    let mainOkSettled = false
    const mainOkPromise = (
      wiring.dispatchLocalRequest({
        method: 'routines',
        action: 'runNow',
        projectSlug: mainProj.slug,
        routineId: mainRoutine.id,
      }) as Promise<{ status: string; silent: boolean; output?: string }>
    ).finally(() => {
      mainOkSettled = true
    })
    await waitFor(
      () => liveMainSends() === 1,
      2_000,
      'first terminal.send on live-main',
    )
    emitEvent('status', mainAddr, {
      status: { state: 'working', app: 'claude' },
      status_ms: 350,
    })
    await Bun.sleep(20)
    expect(mainOkSettled).toBe(false)
    const posted = await callMcpTool(mcpUrl, mainToken, 'post_message', {
      target: 'channel',
      content: '2 PRs merged overnight',
      last_message: true,
    })
    expect(posted.isError).toBe(false)
    const mainOk = await mainOkPromise
    expect(mainOk.status).toBe('ok')
    expect(mainOk.silent).toBe(false)
    expect(mainOk.output).toBe('2 PRs merged overnight')

    // Subsequent live-main run concluding via `no_reply_needed` stays silent
    const mainSilentPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: mainProj.slug,
      routineId: mainRoutine.id,
    }) as Promise<{ status: string; silent: boolean; output?: string }>
    await waitFor(
      () => liveMainSends() === 2,
      2_000,
      'silent live-main terminal.send',
    )
    const silentMainClose = await callMcpTool(
      mcpUrl,
      mainToken,
      'no_reply_needed',
      { reason: 'nothing_to_add' },
    )
    expect(silentMainClose.isError).toBe(false)
    const mainSilent = await mainSilentPromise
    expect(mainSilent.status).toBe('no_output')
    expect(mainSilent.silent).toBe(true)
    expect(mainSilent.output).toBeUndefined()

    // Agent `error` status fails the routine loudly
    const mainErrPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: mainProj.slug,
      routineId: mainRoutine.id,
    }) as Promise<{ status: string; error?: string }>
    await waitFor(
      () => liveMainSends() === 3,
      2_000,
      'error terminal.send on live-main',
    )
    emitEvent('status', mainAddr, {
      status: { state: 'working', app: 'claude' },
      status_ms: 400,
    })
    emitEvent('status', mainAddr, {
      status: { state: 'error', app: 'claude', msg: 'Rate limit reached' },
      status_ms: 500,
    })
    const mainErr = await mainErrPromise
    expect(mainErr.status).toBe('error')
    expect(mainErr.error).toBe('Rate limit reached')

    // Wiring `dispose()` aborts an in-flight routine cleanly
    const inflightAbort = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: mainProj.slug,
      routineId: mainRoutine.id,
    }) as Promise<{ status: string; error?: string }>
    await waitFor(
      () => liveMainSends() === 4,
      2_000,
      'abort terminal.send on live-main',
    )
    await wiring.dispose()
    activeWirings.pop()
    const aborted = await inflightAbort
    expect(aborted.status).toBe('error')
    expect(aborted.error).toContain('disposed')
  })

  test('fails routine immediately when Unclosed Turn Guard exhausts nudges without MCP close', async () => {
    const rootDir = makeTempDir('vp-e3-rt-nudge-')
    const agentDir = join(rootDir, 'a')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    activeRuntimes.push(herdrRuntime)
    herdrRuntime.client.start()
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      2_000,
      'herdr connected',
    )

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      routineTimeoutMs: 5_000,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
        v3Options: { wakeScheduler: { maxUnclosedTurnNudges: 1 } },
      },
    })
    activeWirings.push(wiring)
    await wiring.start()

    const proj = await wiring.runtime.createProject({ name: 'Guard Main' })
    const launchedMain = await wiring.runtime.launchMain(proj.slug)
    const mainAddr = launchedMain.terminal.address
    const mainRec = makeTerminalRecord(mainAddr, {
      argv: launchedMain.argv,
      cwd: launchedMain.terminal.cwd,
      labels: launchedMain.terminal.labels,
      state: 'live',
      turn: 1,
    })
    core.terminals.set(mainAddr, mainRec)
    const conn = core.latestConnection()
    const emit = (type: string, data: Record<string, unknown>) =>
      conn.sendEvent({
        method: 'event',
        params: { seq: ++core.seq, type, terminal: mainAddr, data },
      })
    emit('created', mainRec)
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === mainAddr),
      2_000,
      'guard main visible',
    )

    const routine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: proj.slug,
      routine: {
        name: 'Unclosed Check',
        prompt: 'Check status',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })) as { id: string }

    const sendCount = () =>
      core.calls.filter(
        (c) =>
          c.method === 'terminal.send' &&
          (c.params as { terminal?: string } | undefined)?.terminal ===
            mainAddr,
      ).length

    const runPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routine.id,
    }) as Promise<{ status: string; silent: boolean; error?: string }>

    const mainState = () =>
      herdrRuntime.client
        .getSnapshot()
        .terminals.find((t) => t.address === mainAddr)?.status?.state

    await waitFor(() => sendCount() === 1, 2_000, 'initial routine wake sent')
    await Bun.sleep(20)
    // First idle triggers the 1 allowed Unclosed Turn Guard nudge
    emit('status', {
      status: { state: 'working', app: 'claude' },
      status_ms: 10,
    })
    await waitFor(() => mainState() === 'working', 2_000, 'first working seen')
    emit('status', { status: { state: 'done', app: 'claude' }, status_ms: 20 })
    await waitFor(() => sendCount() === 2, 2_000, 'unclosed turn nudge sent')
    await Bun.sleep(20)
    // Second idle exhausts nudges -> UnrecoverableTurnFailure rejects routine immediately
    emit('status', {
      status: { state: 'working', app: 'claude' },
      status_ms: 30,
    })
    await waitFor(() => mainState() === 'working', 2_000, 'second working seen')
    emit('status', { status: { state: 'done', app: 'claude' }, status_ms: 40 })

    const res = await runPromise
    expect(res.status).toBe('error')
    expect(res.silent).toBe(false)
    expect(res.error).toContain('post_message or no_reply_needed')
  })

  test('cancels in-flight Main routine on handoffMain/archiveProject and completes cleanly when MCP closes before fast terminal exit', async () => {
    const rootDir = makeTempDir('vp-e3-rt-edge-')
    const agentDir = join(rootDir, 'a')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    activeRuntimes.push(herdrRuntime)
    herdrRuntime.client.start()
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      2_000,
      'herdr connected',
    )

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      routineTimeoutMs: 5_000,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    activeWirings.push(wiring)
    await wiring.start()
    const mcpUrl = wiring.runtime.getMcpServerUrl()!
    const conn = core.latestConnection()
    const emit = (
      type: string,
      terminal: string,
      data: Record<string, unknown>,
    ) =>
      conn.sendEvent({
        method: 'event',
        params: { seq: ++core.seq, type, terminal, data },
      })

    const proj = await wiring.runtime.createProject({ name: 'Edge Routines' })
    const launchedMain = await wiring.runtime.launchMain(proj.slug)
    const mainAddr = launchedMain.terminal.address
    const mainToken = readTokenFromRunArgv(launchedMain.argv)!
    const mainRec = makeTerminalRecord(mainAddr, {
      argv: launchedMain.argv,
      cwd: launchedMain.terminal.cwd,
      labels: launchedMain.terminal.labels,
      state: 'live',
      turn: 1,
    })
    core.terminals.set(mainAddr, mainRec)
    emit('created', mainAddr, mainRec)
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === mainAddr),
      2_000,
      'edge main visible',
    )

    const routine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: proj.slug,
      routine: {
        name: 'Edge Check',
        prompt: 'Check edge cases',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })) as { id: string }

    const sendsFor = (addr: string) =>
      core.calls.filter(
        (c) =>
          c.method === 'terminal.send' &&
          (c.params as { terminal?: string } | undefined)?.terminal === addr,
      ).length

    // 1. Handoff Main mid-routine rejects the stranded routine immediately (no 15m hang)
    const handoffRacePromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routine.id,
    }) as Promise<{ status: string; error?: string }>
    await waitFor(
      () => sendsFor(mainAddr) === 1,
      2_000,
      'handoff-race routine sent',
    )
    const handedOff = await wiring.runtime.handoffMain(proj.slug, {
      engine: 'claude',
    })
    const handoffRaceRes = await handoffRacePromise
    expect(handoffRaceRes.status).toBe('error')
    expect(handoffRaceRes.error).toContain('session changed')

    // Bring new handed-off Main into snapshot
    const newMainAddr = handedOff.launched.terminal.address
    const newMainToken = readTokenFromRunArgv(handedOff.launched.argv)!
    const newMainRec = makeTerminalRecord(newMainAddr, {
      argv: handedOff.launched.argv,
      cwd: handedOff.launched.terminal.cwd,
      labels: handedOff.launched.terminal.labels,
      state: 'live',
      turn: 1,
    })
    core.terminals.set(newMainAddr, newMainRec)
    emit('created', newMainAddr, newMainRec)
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === newMainAddr),
      2_000,
      'new main visible',
    )

    // 2. Archive project mid-routine rejects immediately instead of hanging until timeout
    const archiveRacePromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routine.id,
    }) as Promise<{ status: string; error?: string }>
    await waitFor(
      () => sendsFor(newMainAddr) === 1,
      2_000,
      'archive-race routine sent',
    )
    await wiring.runtime.archiveProject(proj.slug)
    const archiveRaceRes = await archiveRacePromise
    expect(archiveRaceRes.status).toBe('error')
    expect(archiveRaceRes.error).toContain('archived or deleted')

    // 3. Fast MCP close + immediate clean exit during deliverWake still resolves as valid MCP outcome
    await wiring.runtime.unarchiveProject(proj.slug)
    const fastProj = await wiring.runtime.createProject({ name: 'Fast Close' })
    const fastMain = await wiring.runtime.launchMain(fastProj.slug)
    const fastAddr = fastMain.terminal.address
    const fastToken = readTokenFromRunArgv(fastMain.argv)!
    const fastRec = makeTerminalRecord(fastAddr, {
      argv: fastMain.argv,
      cwd: fastMain.terminal.cwd,
      labels: fastMain.terminal.labels,
      state: 'live',
      turn: 1,
    })
    core.terminals.set(fastAddr, fastRec)
    emit('created', fastAddr, fastRec)
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === fastAddr),
      2_000,
      'fast main visible',
    )
    const fastRoutine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: fastProj.slug,
      routine: {
        name: 'Fast MCP',
        prompt: 'Quick check',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })) as { id: string }

    // Intercept send to call MCP post_message + emit clean exit BEFORE send resolves
    const origSend = herdrRuntime.client.send.bind(herdrRuntime.client)
    herdrRuntime.client.send = async (addr, text, opts) => {
      const out = await origSend(addr, text, opts)
      if (addr === fastAddr) {
        await callMcpTool(mcpUrl, fastToken, 'post_message', {
          target: 'channel',
          content: 'Fast MCP succeeded',
          last_message: true,
        })
        emit('finished', fastAddr, {
          exit_code: 0,
          signal: null,
          reason: null,
          finished_ms: 999,
        })
        await waitFor(
          () =>
            herdrRuntime.client
              .getSnapshot()
              .terminals.find((t) => t.address === fastAddr)?.state ===
            'finished',
          2_000,
          'fast terminal exited in snapshot',
        )
      }
      return out
    }
    const fastRes = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: fastProj.slug,
      routineId: fastRoutine.id,
    })) as { status: string; output?: string }
    expect(fastRes.status).toBe('ok')
    expect(fastRes.output).toBe('Fast MCP succeeded')
    expect(newMainToken).toBeTruthy()
    expect(mainToken).toBeTruthy()
  })
})
