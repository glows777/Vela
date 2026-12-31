import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { VELA_DESKTOP_HOST_CONTEXT } from '../../src/main/herdr/host-context.ts'
import type { HerdrProjectTerminalReplacer } from '../../src/main/herdr/project-relaunch.ts'
import type { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { attachProjectSessionBundleToArgv } from '../../src/main/projects/launcher-argv.ts'
import {
  readProjectTurnState,
  writeProjectTurnState,
} from '../../src/main/projects/mcp-handlers.ts'
import type { ProjectRuntimeHerdrHost } from '../../src/main/projects/runtime.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import {
  materializeProjectSessionBundle,
  projectSessionIdFor,
  projectTurnStateLocation,
  snapshotProjectSessionBundleConfig,
} from '../../src/main/projects/session-bundle.ts'
import type { HerdrTerminal } from '../../src/shared/herdr.ts'
import { waitUntil as waitUntilCondition } from '../support/fixtures.ts'
import { createFakeProjectHerdrHost } from '../support/project-herdr-host.ts'
import {
  createFakeHerdrSleepService,
  createProjectsTestScope,
  initProjectGitRepo,
  trackWorktreeCleanup,
} from './projects-test-helpers.ts'

const scope = createProjectsTestScope({
  aggregateLabel:
    'v3-runtime-regressions teardown encountered multiple cleanup failures',
})
const { dirs, callbacks: cleanupCallbacks, makeTempDir } = scope

function initGitRepo(name: string): string {
  return initProjectGitRepo(dirs, `vela-p3-reg-repo-${name}-`)
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  return waitUntilCondition(predicate, label, timeoutMs, 25)
}

function createFakeHost(
  home: string,
  agentDir: string,
  opts?: {
    withSleepService?: boolean
    failSend?: (address: string, text: string) => Error | null
  },
) {
  const sent: Array<{ terminal: string; text: string }> = []
  const uploaded: Array<{ terminal: string; name: string; size: number }> = []
  let replacer: HerdrProjectTerminalReplacer | null = null

  const base = createFakeProjectHerdrHost(home, {
    socketPath: '/tmp/v3-reg-hc.sock',
    pidBase: 7400,
    initialStatus: { state: 'idle' },
  })
  const client: ProjectRuntimeHerdrHost['client'] = {
    ...base.client,
    async send(address: string, text: string) {
      const failErr = opts?.failSend?.(address, text)
      if (failErr) throw failErr
      sent.push({ terminal: address, text })
      const cur = base.terminals.get(address)
      if (cur) base.terminals.set(address, { ...cur, turn: cur.turn + 1 })
      return { ok: true } as never
    },
    async put(address: string, name: string, dataBase64: string) {
      const bytes = Buffer.from(dataBase64, 'base64')
      uploaded.push({ terminal: address, name, size: bytes.length })
      return {
        path: `/tmp/herdr-files/${address}/${name}`,
        name,
        size: bytes.length,
      }
    },
    async keys(address: string, keys: string[]) {
      const cur = base.terminals.get(address)
      if (cur && keys.some((k) => k === 'ctrl+c' || k === 'ctrl+d')) {
        base.terminals.set(address, {
          ...cur,
          state: 'finished',
          exit_code: 0,
          finished_ms: Date.now(),
        })
        base.emitSnapshot()
      }
      return { ok: true }
    },
  }

  let sleepService: HerdrSleepService | undefined
  if (opts?.withSleepService) {
    sleepService = createFakeHerdrSleepService({
      client,
      terminals: base.terminals,
      agentDir,
      home,
      setSleeping: base.setSleeping,
      emitSnapshot: base.emitSnapshot,
    })
  }

  const host: ProjectRuntimeHerdrHost = {
    ...base.host,
    client,
    ...(sleepService ? { sleepService } : {}),
    setProjectTerminalReplacer: (fn) => {
      replacer = fn
    },
  }

  return {
    host,
    sleepService,
    terminals: base.terminals,
    runInputsByAddr: base.runInputsByAddr,
    sent,
    uploaded,
    getReplacer: () => replacer,
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const cur = base.terminals.get(address)
      if (!cur) throw new Error(`Terminal not found: ${address}`)
      base.terminals.set(address, { ...cur, ...patch })
      base.emitSnapshot()
    },
    dispose() {
      sleepService?.dispose()
      base.dispose()
    },
  }
}

async function setupRegRuntime(
  prefix: string,
  opts?: {
    hostOpts?: Parameters<typeof createFakeHost>[2]
    runtimeOpts?: Partial<ConstructorParameters<typeof ProjectRuntime>[0]>
    start?: boolean
  },
) {
  const agentDir = makeTempDir(`vela-${prefix}-agent-`)
  const home = makeTempDir(`vela-${prefix}-home-`)
  const repo = initGitRepo(prefix)
  const harness = createFakeHost(home, agentDir, opts?.hostOpts)
  cleanupCallbacks.push(() => harness.dispose())
  const runtime = new ProjectRuntime({
    herdr: harness.host,
    paths: { agentDir, env: {} },
    launchOptions: { home, env: {} },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
    ...opts?.runtimeOpts,
  })
  cleanupCallbacks.push(() => runtime.dispose())
  if (opts?.start !== false) await runtime.start()
  return { agentDir, home, repo, harness, runtime }
}

describe('Projects v3 Slice 3 P1 adversarial regressions', () => {
  test('P1 #1: crashed Main/Thread, handoffMain, and killThread clear wakeScheduler.inFlight without deadlocking', async () => {
    const { repo, harness, runtime } = await setupRegRuntime('p1-1')

    const proj = await runtime.createProject({
      name: 'Deadlock Guard',
      slug: 'deadlock-guard',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })

    // 1. Human sends message -> auto-launches Main (self-launch must NOT clear its own inFlight wake!)
    await runtime.sendChannelMessage(proj.slug, 'First message before crash')
    await waitUntil(() => harness.sent.length === 1, 'First wake delivered')
    const main1Addr = harness.sent[0]!.terminal
    expect(
      runtime.wakeScheduler.getInFlightWake(proj.slug, { role: 'coordinator' }),
    ).not.toBeNull()

    // 2. Main crashes mid-turn (`state: 'finished', exit_code: 1`) -> clears inFlight!
    harness.updateTerminal(main1Addr, {
      state: 'finished',
      exit_code: 1,
      finished_ms: Date.now(),
    })
    await waitUntil(
      () =>
        runtime.wakeScheduler.getInFlightWake(proj.slug, {
          role: 'coordinator',
        }) === null,
      'Crashed Main clears stuck inFlight wake',
    )

    // 3. Subsequent human message auto-relaunches Main #2 cleanly instead of wedging!
    await runtime.sendChannelMessage(proj.slug, 'Second message after crash')
    await waitUntil(
      () =>
        harness.sent.length === 2 &&
        harness.sent[1]!.terminal !== main1Addr &&
        harness.sent[1]!.text.includes('Second message after crash'),
      'Auto-relaunched Main #2 receives second message',
    )
    const main2Addr = harness.sent[1]!.terminal

    // 4. Queue a pending human message while Main #2 is inFlight, then `handoffMain` -> drains onto Main #3!
    await runtime.sendChannelMessage(proj.slug, 'Queued during handoff')
    expect(harness.sent).toHaveLength(2)
    const handedOff = await runtime.handoffMain(proj.slug, {
      engine: 'codex',
      reason: 'Switch mid-turn',
    })
    const main3Addr = handedOff.launched.terminal.address
    expect(main3Addr).not.toBe(main2Addr)
    await waitUntil(
      () =>
        harness.sent.some(
          (s) =>
            s.terminal === main3Addr &&
            s.text.includes('Queued during handoff'),
        ),
      'handoffMain resets Coordinator slot and drains queued wake onto Main #3',
    )

    // Close Main #3's turn so Coordinator can receive Worker crash notification
    await runtime.wakeScheduler.resetSession(
      proj.slug,
      { role: 'coordinator' },
      { drainPending: false },
    )

    // 5. Worker Thread crashes mid-turn -> clears Thread inFlight AND notifies Coordinator!
    const worker = await runtime.spawnThread(proj.slug, {
      title: 'Crash Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    trackWorktreeCleanup(
      cleanupCallbacks,
      harness.host.worktreeService,
      worker.worktree.worktreePath,
    )
    await runtime.sendThreadMessage(proj.slug, worker.thread.id, 'Start task')
    await waitUntil(
      () => harness.sent.some((s) => s.terminal === worker.terminal.address),
      'Worker receives wake',
    )
    expect(
      runtime.wakeScheduler.getInFlightWake(proj.slug, {
        role: 'thread',
        threadId: worker.thread.id,
      }),
    ).not.toBeNull()

    harness.updateTerminal(worker.terminal.address, {
      state: 'finished',
      exit_code: 137,
      finished_ms: Date.now(),
    })
    await waitUntil(
      () =>
        runtime.wakeScheduler.getInFlightWake(proj.slug, {
          role: 'thread',
          threadId: worker.thread.id,
        }) === null &&
        harness.sent.some(
          (s) =>
            s.terminal === main3Addr &&
            s.text.includes('exited mid-turn without closing wake') &&
            s.text.includes('exit code 137'),
        ),
      'Crashed Worker clears inFlight and notifies Coordinator',
    )

    // 6. `killThread` clears Thread wakeScheduler slot cleanly
    const worker2 = await runtime.spawnThread(proj.slug, {
      title: 'Kill Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    trackWorktreeCleanup(
      cleanupCallbacks,
      harness.host.worktreeService,
      worker2.worktree.worktreePath,
    )
    await runtime.sendThreadMessage(proj.slug, worker2.thread.id, 'Do work')
    await waitUntil(
      () =>
        runtime.wakeScheduler.getInFlightWake(proj.slug, {
          role: 'thread',
          threadId: worker2.thread.id,
        }) !== null,
      'Worker #2 enters inFlight',
    )
    expect(await runtime.killThread(proj.slug, worker2.thread.id)).toBe(true)
    expect(
      runtime.wakeScheduler.getInFlightWake(proj.slug, {
        role: 'thread',
        threadId: worker2.thread.id,
      }),
    ).toBeNull()
  })

  test('P1 #2: failed hc send rolls back turn-state.json cleanly via locked mutation', async () => {
    let shouldFailSend = true
    const { agentDir, repo, harness, runtime } = await setupRegRuntime('p1-2', {
      hostOpts: {
        failSend: () =>
          shouldFailSend ? new Error('EPIPE terminal died') : null,
      },
      runtimeOpts: { onBackgroundError: () => {} },
    })

    const proj = await runtime.createProject({
      name: 'Rollback Turn State',
      slug: 'rollback-turn-state',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)
    const loc = projectTurnStateLocation(agentDir, proj.slug, main.threadId)

    await runtime.sendChannelMessage(proj.slug, 'Trigger EPIPE send failure')
    await waitUntil(
      () =>
        runtime.wakeScheduler.getInFlightWake(proj.slug, {
          role: 'coordinator',
        }) === null,
      'Failed wake settled and cleared inFlight',
    )
    const afterFailure = await readProjectTurnState(
      loc.filePath,
      loc.rootBoundary,
    )
    expect(afterFailure).not.toBeNull()
    expect(afterFailure!.closed).toBe(true)
    expect(afterFailure!.wakeId).toBeNull()

    // Subsequent send succeeds and opens turn-state.json cleanly
    shouldFailSend = false
    await runtime.sendChannelMessage(proj.slug, 'Healthy wake after recovery')
    await waitUntil(() => harness.sent.length === 1, 'Healthy wake delivered')
    const afterRecovery = await readProjectTurnState(
      loc.filePath,
      loc.rootBoundary,
    )
    expect(afterRecovery!.closed).toBe(false)
    expect(afterRecovery!.wakeId).toBeTruthy()
  })

  test('P1 #3: attachProjectSessionBundleToArgv inserts bundle flags BEFORE -- and Codex resume, and deduplicates on re-attach', async () => {
    const agentDir = makeTempDir('vela-p1-3-agent-')
    const claudeBundle = await materializeProjectSessionBundle({
      agentDir,
      sessionId: 'claude-dd',
      engine: 'claude',
      role: 'main',
      projectSlug: 'p1-3',
      threadId: 'main_1',
      mcpUrl: 'http://127.0.0.1:41234/mcp',
      token: 'vpt_claude_tok',
    })
    const withDoubleDash = attachProjectSessionBundleToArgv(
      ['claude', '--add-dir', '/repo', '--', 'hello world'],
      'claude',
      claudeBundle,
    )
    const ddIdx = withDoubleDash.indexOf('--')
    expect(ddIdx).toBeGreaterThan(2)
    expect(withDoubleDash.slice(ddIdx)).toEqual(['--', 'hello world'])
    expect(withDoubleDash.indexOf('--append-system-prompt-file')).toBeLessThan(
      ddIdx,
    )
    expect(withDoubleDash.indexOf('--settings')).toBeLessThan(ddIdx)
    expect(withDoubleDash.indexOf('--mcp-config')).toBeLessThan(ddIdx)

    // Re-attaching is idempotent (0 duplicate flags)
    const reattached = attachProjectSessionBundleToArgv(
      withDoubleDash,
      'claude',
      claudeBundle,
    )
    expect(reattached).toEqual(withDoubleDash)
    expect(reattached.filter((a) => a === '--mcp-config')).toHaveLength(1)
    expect(reattached.filter((a) => a === '--settings')).toHaveLength(1)

    // Codex inserts `-c` before `resume` even when `--` follows
    const codexBundle = await materializeProjectSessionBundle({
      agentDir,
      sessionId: 'codex-dd',
      engine: 'codex',
      role: 'main',
      projectSlug: 'p1-3',
      threadId: 'main_2',
      mcpUrl: 'http://127.0.0.1:41234/mcp',
      token: 'vpt_codex_tok',
    })
    const codexArgv = attachProjectSessionBundleToArgv(
      ['codex', '-s', 'workspace-write', 'resume', 'sess-1', '--', 'continue'],
      'codex',
      codexBundle,
    )
    const resumeIdx = codexArgv.indexOf('resume')
    expect(resumeIdx).toBeGreaterThan(3)
    expect(
      codexArgv.findIndex((a) => a.startsWith('mcp_servers.vela_project=')),
    ).toBeLessThan(resumeIdx)
    expect(codexArgv.slice(codexArgv.indexOf('--'))).toEqual(['--', 'continue'])
    expect(
      attachProjectSessionBundleToArgv(codexArgv, 'codex', codexBundle),
    ).toEqual(codexArgv)
  })

  test('P1 #4 & #5: sleeping non-default Codex Main wakes with Codex bundle + injectHostContext, Main replacement mounts libraryDir, and Worker rollback preserves turn-state & uses symlink-safe IO', async () => {
    const agentDir = makeTempDir('vela-p1-45-agent-')
    const home = makeTempDir('vela-p1-45-home-')
    const repo = initGitRepo('p1-45')
    const harness = createFakeHost(home, agentDir, { withSleepService: true })
    cleanupCallbacks.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      getDefaultInjectHostContext: () => true,
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

    // Default coordinator is `claude`, but Main is launched with `engineOverride: codex`!
    const proj = await runtime.createProject({
      name: 'Wake Engine Parity',
      slug: 'wake-engine-parity',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'claude' },
      },
    })
    const main = await runtime.launchMain(proj.slug, {
      engineOverride: { engine: 'codex' },
    })
    expect(main.env.VELA_PROJECT_TOKEN).toBeTruthy()
    expect(readFileSync(main.sessionBundle!.rolePromptFile, 'utf8')).toContain(
      VELA_DESKTOP_HOST_CONTEXT,
    )

    // Sleep the Codex Main via HerdrSleepService, preserve an active turn-state.json, then wake via ensureMainAwake!
    const mainTurnLoc = projectTurnStateLocation(
      agentDir,
      proj.slug,
      main.threadId,
    )
    await writeProjectTurnState(
      mainTurnLoc.filePath,
      mainTurnLoc.rootBoundary,
      {
        wakeId: 'wake_preserved',
        closed: false,
        terminated: false,
        reason: null,
        updatedAt: 123_456,
      },
    )
    await harness.host.client.label(main.terminal.address, {
      'vela.session': 'codex:id:77777777-7777-4777-8777-777777777777',
    })
    const sleptMain = await harness.sleepService!.sleepTerminal(
      main.terminal.address,
      { manual: true },
    )
    expect(sleptMain.slept).toBe(true)

    const wokenMainAddr = await runtime.sleepPolicy.ensureMainAwake(proj.slug)
    expect(wokenMainAddr).toBeTruthy()
    const wokenMainRun = harness.runInputsByAddr.get(wokenMainAddr!)!
    // MUST wake with Codex bundle & VELA_PROJECT_TOKEN (NOT default `claude`)!
    expect(wokenMainRun.env?.VELA_PROJECT_TOKEN).toBeTruthy()
    expect(
      wokenMainRun.argv?.some((a) =>
        a.startsWith('mcp_servers.vela_project={url='),
      ),
    ).toBe(true)
    expect(
      wokenMainRun.argv?.some(
        (a) =>
          a.startsWith('developer_instructions=') &&
          a.includes('Vela Desktop host context'),
      ),
    ).toBe(true)
    // Prompt cache & active turn state preserved across wake refresh!
    const afterWakeTurnState = await readProjectTurnState(
      mainTurnLoc.filePath,
      mainTurnLoc.rootBoundary,
    )
    expect(afterWakeTurnState?.wakeId).toBe('wake_preserved')
    expect(afterWakeTurnState?.closed).toBe(false)

    // P1 #5a: Main replacement mounts `layout.libraryDir` & keeps `injectHostContext` in role-prompt.md
    const replacer = harness.getReplacer()!
    const wokenMainTerm = harness.terminals.get(wokenMainAddr!)!
    const layout = runtime.store.layoutFor(proj.slug)
    let capturedMainReplaceInput: HerdrRunInput | null = null
    const replacedMain = await replacer({
      sourceTerminal: wokenMainTerm,
      engine: 'claude',
      sessionId: '88888888-8888-4888-8888-888888888888',
      baseRunInput: { argv: ['claude'], cwd: layout.workspaceDir },
      spawn: async (runInput) => {
        capturedMainReplaceInput = runInput
        return await harness.host.client.run(runInput)
      },
    })
    expect(replacedMain).not.toBeNull()
    expect(capturedMainReplaceInput!.cwd).toBe(layout.workspaceDir)
    expect(capturedMainReplaceInput!.argv).toContain(layout.libraryDir)
    const replacedRolePromptIdx = capturedMainReplaceInput!.argv!.indexOf(
      '--append-system-prompt-file',
    )
    expect(replacedRolePromptIdx).toBeGreaterThan(0)
    const replacedRolePromptPath =
      capturedMainReplaceInput!.argv![replacedRolePromptIdx + 1]!
    expect(readFileSync(replacedRolePromptPath, 'utf8')).toContain(
      VELA_DESKTOP_HOST_CONTEXT,
    )

    // P1 #5b: Worker replacement spawn failure preserves surviving worker's `turn-state.json` AND restores `claude-mcp.json`
    const worker = await runtime.spawnThread(proj.slug, {
      title: 'Rollback Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    trackWorktreeCleanup(
      cleanupCallbacks,
      harness.host.worktreeService,
      worker.worktree.worktreePath,
    )
    const origClaudeMcp = readFileSync(
      worker.sessionBundle!.claudeMcpConfigFile!,
      'utf8',
    )
    const workerTurnLoc = projectTurnStateLocation(
      agentDir,
      proj.slug,
      worker.thread.id,
    )
    await writeProjectTurnState(
      workerTurnLoc.filePath,
      workerTurnLoc.rootBoundary,
      {
        wakeId: 'wake_worker_live',
        closed: false,
        terminated: false,
        reason: null,
        updatedAt: 999_000,
      },
    )

    await expect(
      replacer({
        sourceTerminal: worker.terminal,
        engine: 'claude',
        sessionId: '99999999-9999-4999-8999-999999999999',
        baseRunInput: { argv: ['claude'], cwd: worker.worktree.worktreePath },
        spawn: async () => {
          throw new Error('simulated spawn failure')
        },
      }),
    ).rejects.toThrow('simulated spawn failure')

    expect(
      readFileSync(worker.sessionBundle!.claudeMcpConfigFile!, 'utf8'),
    ).toBe(origClaudeMcp)
    const preservedWorkerTurn = await readProjectTurnState(
      workerTurnLoc.filePath,
      workerTurnLoc.rootBoundary,
    )
    expect(preservedWorkerTurn?.wakeId).toBe('wake_worker_live')
    expect(preservedWorkerTurn?.closed).toBe(false)

    // P1 #5c: `snapshotProjectSessionBundleConfig` fails closed on symlinked `claude-mcp.json`
    const symlinkTarget = join(makeTempDir('vela-sym-outside-'), 'secret.json')
    const symBundle = await materializeProjectSessionBundle({
      agentDir,
      sessionId: 'sym-check',
      engine: 'claude',
      role: 'thread',
      projectSlug: proj.slug,
      threadId: 'thr_sym',
      mcpUrl: 'http://127.0.0.1:41234/mcp',
      token: 'vpt_sym_tok',
    })
    rmSync(symBundle.claudeMcpConfigFile!)
    symlinkSync(symlinkTarget, symBundle.claudeMcpConfigFile!)
    await expect(
      snapshotProjectSessionBundleConfig(agentDir, 'sym-check'),
    ).rejects.toThrow()
    expect(
      existsSync(
        join(
          agentDir,
          'projects-sessions',
          projectSessionIdFor(proj.slug, worker.thread.id),
        ),
      ),
    ).toBe(true)
  })

  test('P1 #6: ProjectV3Harness.start() closes loopback MCP server on eventWatcher.start() failure and concurrent dispose()', async () => {
    const agentDir = makeTempDir('vela-p1-6-agent-')
    const home = makeTempDir('vela-p1-6-home-')
    const harness = createFakeHost(home, agentDir)
    cleanupCallbacks.push(() => harness.dispose())

    // Case A: eventWatcher.start() throws -> mcpServer is closed & nulled (no bound port leak)
    const runtimeA = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtimeA.dispose())
    let capturedUrl: string | null = null
    runtimeA.eventWatcher.start = async () => {
      capturedUrl = runtimeA.getMcpServerUrl()
      throw new Error('simulated eventWatcher failure')
    }
    await expect(runtimeA.start()).rejects.toThrow(
      'simulated eventWatcher failure',
    )
    expect(capturedUrl).toBeTruthy()
    expect(runtimeA.getMcpServerUrl()).toBeNull()
    await expect(fetch(capturedUrl!, { method: 'POST' })).rejects.toThrow()

    // Case B: concurrent dispose() during start() closes bound MCP server cleanly
    const agentDirB = makeTempDir('vela-p1-6b-agent-')
    const runtimeB = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: agentDirB, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    const origStart = runtimeB.eventWatcher.start.bind(runtimeB.eventWatcher)
    let urlBeforeDispose: string | null = null
    let disposePromise: Promise<void> | null = null
    runtimeB.eventWatcher.start = async () => {
      urlBeforeDispose = runtimeB.getMcpServerUrl()
      disposePromise = runtimeB.dispose()
      await Bun.sleep(10)
      return await origStart()
    }
    await runtimeB.start().catch(() => {})
    await disposePromise
    expect(urlBeforeDispose).toBeTruthy()
    expect(runtimeB.getMcpServerUrl()).toBeNull()
    await expect(fetch(urlBeforeDispose!, { method: 'POST' })).rejects.toThrow()
  })

  test('Codex P1 #2: ProjectMcpServer rebinds persisted port across Desktop restarts so surviving agents keep working (with EADDRINUSE fallback)', async () => {
    const agentDir = makeTempDir('vela-codex-p1-2-agent-')
    const home = makeTempDir('vela-codex-p1-2-home-')
    const repo = initGitRepo('codex-p1-2')
    const harness = createFakeHost(home, agentDir)
    cleanupCallbacks.push(() => harness.dispose())

    const runtime1 = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    await runtime1.start()
    const proj = await runtime1.createProject({
      name: 'Restart MCP',
      slug: 'restart-mcp',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime1.launchMain(proj.slug)
    const firstUrl = runtime1.getMcpServerUrl()!
    const firstPort = new URL(firstUrl).port
    const claudeMcp = JSON.parse(
      readFileSync(main.sessionBundle!.claudeMcpConfigFile!, 'utf8'),
    ) as {
      mcpServers: {
        vela_project: { url: string; headers: { Authorization: string } }
      }
    }
    expect(claudeMcp.mcpServers.vela_project.url).toBe(firstUrl)
    await runtime1.dispose()

    // Restart Desktop runtime against same `agentDir`: MUST rebind the exact same port!
    const runtime2 = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime2.dispose())
    await runtime2.start()
    expect(runtime2.getMcpServerUrl()).toBe(firstUrl)

    // Surviving agent's original MCP URL + persisted token still serves `tools/list`!
    const res = await fetch(firstUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: claudeMcp.mcpServers.vela_project.headers.Authorization,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      result?: { tools?: Array<{ name: string }> }
    }
    expect(body.result?.tools?.some((t) => t.name === 'post_message')).toBe(
      true,
    )
    await runtime2.dispose()

    // If another process occupies the persisted port, startup falls back transparently to a free port
    const blocker = createServer()
    await new Promise<void>((resolveListen, rejectListen) => {
      blocker.once('error', rejectListen)
      blocker.listen(Number(firstPort), '127.0.0.1', () => resolveListen())
    })
    cleanupCallbacks.push(
      () =>
        new Promise<void>((resolveClose) =>
          blocker.close(() => resolveClose()),
        ),
    )

    const runtime3 = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime3.dispose())
    await runtime3.start()
    const fallbackUrl = runtime3.getMcpServerUrl()!
    expect(fallbackUrl).not.toBe(firstUrl)
    expect(Number(new URL(fallbackUrl).port)).toBeGreaterThan(0)
  })

  test('Codex P1 #3: remote SSH worker completion wakes Coordinator via reconciler while local workers stay pure MCP', async () => {
    const { repo, harness, runtime } = await setupRegRuntime('codex-p1-3')

    const proj = await runtime.createProject({
      name: 'Remote Completion',
      slug: 'remote-completion',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)

    // Register a remote SSH worker terminal (`machine: 'gpu-box'`) and a local worker terminal (`machine: null`)
    const remoteTerm = await harness.host.client.run({
      argv: ['claude'],
      cwd: '/srv/repo',
      on: 'gpu-box',
      keep: true,
      labels: {
        'vela.project': proj.slug,
        'vela.role': 'thread',
        'vela.thread': 'thr_remote_1',
        'vela.title': 'GPU Benchmark',
      },
    })
    const localTerm = await harness.host.client.run({
      argv: ['claude'],
      cwd: repo,
      keep: true,
      labels: {
        'vela.project': proj.slug,
        'vela.role': 'thread',
        'vela.thread': 'thr_local_1',
        'vela.title': 'Local Task',
      },
    })
    await runtime.store.mutateThreads(proj.slug, () => ({
      next: [
        {
          id: 'thr_remote_1',
          title: 'GPU Benchmark',
          terminalAddress: remoteTerm.address,
          machine: 'gpu-box',
          engine: 'claude',
          status: 'working',
          pinned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: 'thr_local_1',
          title: 'Local Task',
          terminalAddress: localTerm.address,
          machine: null,
          engine: 'claude',
          status: 'working',
          pinned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      result: undefined,
    }))

    // Local worker finishes cleanly -> MUST NOT emit legacy reconcile wake to Coordinator
    harness.updateTerminal(localTerm.address, {
      state: 'finished',
      exit_code: 0,
      reason: 'exited',
      finished_ms: Date.now(),
    })
    await runtime.reconcileNow()
    await Bun.sleep(30)
    expect(harness.sent).toHaveLength(0)

    // Remote SSH worker finishes cleanly -> MUST wake Coordinator!
    harness.updateTerminal(remoteTerm.address, {
      state: 'finished',
      exit_code: 0,
      reason: 'exited',
      finished_ms: Date.now(),
    })
    await runtime.reconcileNow()
    await waitUntil(
      () =>
        harness.sent.some(
          (s) =>
            s.terminal === main.terminal.address &&
            s.text.includes('Remote SSH thread "GPU Benchmark" on gpu-box') &&
            s.text.includes('completed its turn'),
        ),
      'Coordinator woken by remote SSH worker completion',
    )
    const remoteWakeText = harness.sent.at(-1)!.text
    expect(remoteWakeText).toContain('read_thread_messages')
    expect(remoteWakeText).not.toMatch(/read_thread(?!_messages)/)
  })

  test('listMessages hydrates turnStatus, mid-turn Coordinator crash emits error, and sendMessage uploads attachments for live & cold-start terminals', async () => {
    const { repo, harness, runtime } = await setupRegRuntime('p3-status', {
      start: false,
    })
    const turnEvents: Array<{ target: string; phase: string; error?: string }> =
      []
    const messageEvents: Array<{ id: string; paths: string[] }> = []
    const unsub = runtime.subscribe((ev) => {
      if (ev.type === 'project_turn_state_changed') {
        turnEvents.push({
          target: ev.target,
          phase: ev.status.phase,
          error: ev.status.error,
        })
      } else if (ev.type === 'project_message_appended') {
        messageEvents.push({
          id: ev.message.id,
          paths: (ev.message.attachedOutputs ?? []).map((o) => o.pathOrUrl),
        })
      }
    })
    cleanupCallbacks.push(unsub)
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Turn Status & Attachments',
      slug: 'turn-status-att',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })

    // 1. Cold-start attachment-only message (empty content) uploads on wake & records attachedOutputs
    const pngBase64 = Buffer.from('fake-png-bytes').toString('base64')
    const coldRes = await runtime.sendChannelMessage(proj.slug, '', {
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          isImage: true,
          size: 14,
          dataBase64: pngBase64,
        },
      ],
    })
    expect(coldRes.message.attachedOutputs).toEqual([
      { kind: 'file', label: 'shot.png', pathOrUrl: 'shot.png' },
    ])
    await waitUntil(() => harness.sent.length === 1, 'Cold-start wake sent')
    expect(harness.uploaded).toHaveLength(1)
    expect(harness.sent[0]!.text).toContain('/tmp/herdr-files/t1/shot.png')
    const pageWorking = await runtime.listMessages(proj.slug, 'channel')
    expect(pageWorking.turnStatus?.phase).toBe('working')
    expect(pageWorking.messages[0]!.attachedOutputs).toEqual([
      {
        kind: 'file',
        label: 'shot.png',
        pathOrUrl: '/tmp/herdr-files/t1/shot.png',
      },
    ])
    expect(
      messageEvents.some(
        (ev) =>
          ev.id === coldRes.message.id &&
          ev.paths.includes('/tmp/herdr-files/t1/shot.png'),
      ),
    ).toBe(true)

    // 2. Unexpected Coordinator exit mid-turn emits phase=error to clients
    harness.updateTerminal('t1', {
      state: 'finished',
      exit_code: 137,
      finished_ms: Date.now(),
    })
    await waitUntil(
      () =>
        turnEvents.some(
          (e) =>
            e.target === 'channel' &&
            e.phase === 'error' &&
            e.error?.includes('exit code 137'),
        ),
      'Coordinator mid-turn exit surfaces error turnStatus',
    )
    const pageAfterCrash = await runtime.listMessages(proj.slug, 'channel')
    expect(pageAfterCrash.turnStatus?.phase).toBe('error')

    // 3. Already-live Main uploads attachments immediately with real clickable path
    const main2 = await runtime.launchMain(proj.slug)
    const liveRes = await runtime.sendChannelMessage(proj.slug, 'Check spec', {
      attachments: [
        {
          name: 'spec.md',
          mimeType: 'text/markdown',
          isImage: false,
          size: 14,
          dataBase64: pngBase64,
        },
      ],
    })
    expect(liveRes.message.attachedOutputs).toEqual([
      {
        kind: 'file',
        label: 'spec.md',
        pathOrUrl: `/tmp/herdr-files/${main2.terminal.address}/spec.md`,
      },
    ])
  })
})
