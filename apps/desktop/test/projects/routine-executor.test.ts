import { afterEach, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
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

describe('Desktop routine executor (Codex #2)', () => {
  test('awaits actual worker completion for (no output) silence, abnormal exits, and live Main turns + dispose abort', async () => {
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
    core.terminals.set(
      'live-main',
      makeTerminalRecord('live-main', {
        argv: ['claude'],
        cwd: rootDir,
        state: 'live',
        turn: 1,
        status: { state: 'done', app: 'claude', msg: 'Stale pre-send status' },
        status_ms: 50,
      }),
    )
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

    // Stub live-main transcript to prove stale pre-send assistant text is never replayed
    let mainMessages = [
      {
        id: 'm1',
        role: 'assistant' as const,
        text: 'Old pre-send reply',
        timestamp: 1,
      },
    ]
    const origGetTranscript = herdrRuntime.transcriptService.getTranscript.bind(
      herdrRuntime.transcriptService,
    )
    herdrRuntime.transcriptService.getTranscript = async (
      address,
      watch,
      fresh,
    ) => {
      if (address === 'live-main') {
        return {
          terminal: address,
          engine: 'claude',
          source: 'resolved',
          messages: [...mainMessages],
          hasMore: false,
          streaming: false,
          loading: false,
        }
      }
      return origGetTranscript(address, watch, fresh)
    }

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

    // 1. Worker-thread routine (`repos.length > 0`) awaits completion and honors `(no output)` silence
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
      () => [...core.terminals.keys()].some((addr) => addr !== 'live-main'),
      2_000,
      'silent worker spawned',
    )
    const worker1 = [...core.terminals.keys()].find(
      (addr) => addr !== 'live-main',
    )!
    emitEvent('created', worker1, core.terminals.get(worker1)!)
    // Startup TUI-ready `idle` ping (`turn: 0`, fresh `status_ms`) must NOT resolve early
    emitEvent('status', worker1, {
      status: { state: 'idle', app: 'claude' },
      status_ms: 90,
    })
    await Bun.sleep(20)
    expect(settled).toBe(false)
    emitEvent('status', worker1, {
      status: { state: 'working', app: 'claude' },
      status_ms: 100,
    })
    await Bun.sleep(20)
    expect(settled).toBe(false)
    emitEvent('status', worker1, {
      status: { state: 'done', app: 'claude', msg: '(no output)' },
      status_ms: 200,
    })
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
    await waitFor(() => core.terminals.size === 3, 2_000, 'fail worker spawned')
    const worker2 = [...core.terminals.keys()].find(
      (addr) => addr !== 'live-main' && addr !== worker1,
    )!
    emitEvent('created', worker2, core.terminals.get(worker2)!)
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

    // 3. Live Main dispatch (`repos.length === 0`) skips stale pre-send reply,
    //    captures fresh post-send assistant text, fails on `error`, and aborts on `dispose()`
    const mainProj = await wiring.runtime.createProject({ name: 'Main Only' })
    await wiring.runtime.updateProject(mainProj.slug, {
      mainTerminalAddress: 'live-main',
    })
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
            'live-main',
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
    // Pre-work `idle` heartbeat on reused Main must NOT resolve before `working`
    emitEvent('status', 'live-main', {
      status: { state: 'idle', app: 'claude' },
      status_ms: 340,
    })
    await Bun.sleep(20)
    expect(mainOkSettled).toBe(false)
    emitEvent('status', 'live-main', {
      status: { state: 'working', app: 'claude' },
      status_ms: 350,
    })
    mainMessages = [
      ...mainMessages,
      {
        id: 'm2',
        role: 'assistant' as const,
        text: '2 PRs merged overnight',
        timestamp: 2,
      },
    ]
    emitEvent('status', 'live-main', {
      status: { state: 'done', app: 'claude' },
      status_ms: 360,
    })
    const mainOk = await mainOkPromise
    expect(mainOk.status).toBe('ok')
    expect(mainOk.silent).toBe(false)
    expect(mainOk.output).toBe('2 PRs merged overnight')

    // Subsequent live-main run with no new assistant message stays silent instead of replaying `m2`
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
    emitEvent('status', 'live-main', {
      status: { state: 'working', app: 'claude' },
      status_ms: 370,
    })
    emitEvent('status', 'live-main', {
      status: { state: 'done', app: 'claude' },
      status_ms: 380,
    })
    const mainSilent = await mainSilentPromise
    expect(mainSilent.status).toBe('no_output')
    expect(mainSilent.silent).toBe(true)
    expect(mainSilent.output).toBeUndefined()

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
    emitEvent('status', 'live-main', {
      status: { state: 'working', app: 'claude' },
      status_ms: 400,
    })
    emitEvent('status', 'live-main', {
      status: { state: 'error', app: 'claude', msg: 'Rate limit reached' },
      status_ms: 500,
    })
    const mainErr = await mainErrPromise
    expect(mainErr.status).toBe('error')
    expect(mainErr.error).toBe('Rate limit reached')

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
})
