import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VELA_DESKTOP_HOST_CONTEXT } from '../../src/main/herdr/host-context.ts'
import type { HerdrProjectTerminalReplacer } from '../../src/main/herdr/project-relaunch.ts'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { attachProjectSessionBundleToArgv } from '../../src/main/projects/launcher-argv.ts'
import {
  readProjectTurnState,
  writeProjectTurnState,
} from '../../src/main/projects/mcp-handlers.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import type { ProjectRuntimeHerdrHost } from '../../src/main/projects/runtime-helpers.ts'
import {
  materializeProjectSessionBundle,
  projectSessionIdFor,
  projectTurnStateLocation,
  snapshotProjectSessionBundleConfig,
} from '../../src/main/projects/session-bundle.ts'
import type {
  HerdrRunInput,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const tempDirs: string[] = []
const cleanupCallbacks: Array<() => void | Promise<void>> = []

afterEach(async () => {
  const errors: unknown[] = []
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    try {
      await fn()
    } catch (error) {
      errors.push(error)
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      'v3-runtime-regressions teardown encountered multiple cleanup failures',
    )
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(name: string): string {
  const dir = makeTempDir(`vela-p3-reg-repo-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@vela.dev'], {
    cwd: dir,
    stdio: 'ignore',
  })
  execFileSync('git', ['config', 'user.name', 'Vela Test'], {
    cwd: dir,
    stdio: 'ignore',
  })
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], {
    cwd: dir,
    stdio: 'ignore',
  })
  return dir
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(15)
  }
  if (!predicate()) {
    throw new Error(`Timed out waiting for: ${label}`)
  }
}

function createFakeHost(
  home: string,
  agentDir: string,
  opts?: {
    withSleepService?: boolean
    failSend?: (address: string, text: string) => Error | null
  },
) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const runInputsByAddr = new Map<string, HerdrRunInput>()
  const sent: Array<{ terminal: string; text: string }> = []
  const uploaded: Array<{ terminal: string; name: string; size: number }> = []
  let sleepingMap: Record<string, HerdrSleepState> = {}
  let replacer: HerdrProjectTerminalReplacer | null = null
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/v3-reg-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...(Object.keys(sleepingMap).length > 0 ? { sleeping: sleepingMap } : {}),
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const client: ProjectRuntimeHerdrHost['client'] = {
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
        pid: 7400 + seq,
        parent: null,
        cols: 120,
        rows: 40,
        keep: input.keep === true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 0,
        reported: false,
        status: { state: 'idle' },
        status_ms: Date.now(),
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: '',
      }
      terminals.set(address, term)
      runInputsByAddr.set(address, input)
      emitSnapshot()
      return term
    },
    async get(address: string) {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      return found
    },
    async label(address: string, labels: Record<string, string>) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Terminal not found: ${address}`)
      const updated = { ...cur, labels: { ...cur.labels, ...labels } }
      terminals.set(address, updated)
      emitSnapshot()
      return updated
    },
    async send(address: string, text: string) {
      const failErr = opts?.failSend?.(address, text)
      if (failErr) throw failErr
      sent.push({ terminal: address, text })
      const cur = terminals.get(address)
      if (cur) {
        terminals.set(address, { ...cur, turn: cur.turn + 1 })
      }
      return { ok: true }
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
    async kill(address: string) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Terminal not found: ${address}`)
      const finished: HerdrTerminal = {
        ...cur,
        state: 'finished',
        exit_code: 0,
        finished_ms: Date.now(),
      }
      terminals.set(address, finished)
      emitSnapshot()
      return finished
    },
    async rm(address: string) {
      terminals.delete(address)
      emitSnapshot()
    },
    async keys(address: string, keys: string[]) {
      const cur = terminals.get(address)
      if (cur && keys.some((k) => k === 'ctrl+c' || k === 'ctrl+d')) {
        terminals.set(address, {
          ...cur,
          state: 'finished',
          exit_code: 0,
          finished_ms: Date.now(),
        })
        emitSnapshot()
      }
      return { ok: true }
    },
  }

  let sleepService: HerdrSleepService | undefined
  if (opts?.withSleepService) {
    sleepService = new HerdrSleepService({
      client: {
        getSnapshot: buildSnapshot,
        get: client.get,
        kill: async (addr: string) => {
          await client.kill!(addr)
        },
        rm: async (addr: string) => {
          await client.rm!(addr)
        },
        run: (input: HerdrRunInput) => client.run(input),
        label: (addr: string, labels: Record<string, string>) =>
          client.label(addr, labels),
        keys: async (addr: string) => {
          const cur = terminals.get(addr)
          if (cur) {
            terminals.set(addr, {
              ...cur,
              state: 'finished',
              exit_code: 0,
              finished_ms: Date.now(),
            })
            emitSnapshot()
          }
          return { ok: true }
        },
        readScreen: async () => ({ text: '', lines: 40, cols: 120 }),
        attach: async () => ({
          automaticInput: true,
          write() {},
          resize() {},
          async close() {},
        }),
        setSleeping(next: Readonly<Record<string, HerdrSleepState>>) {
          sleepingMap = { ...next }
          emitSnapshot()
        },
        setPtyHeadroom() {},
      } as never,
      stateDir: join(agentDir, 'sleep-state'),
      homeDir: home,
      launchTerminal: (input) => client.run(input),
      sweepIntervalMs: 0,
      pollMs: 5,
      quitGraceMs: 50,
      psRunner: async () => '',
    })
  }

  const host: ProjectRuntimeHerdrHost = {
    client,
    worktreeService,
    ...(sleepService ? { sleepService } : {}),
    setProjectTerminalReplacer: (fn) => {
      replacer = fn
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => {
        snapshotListeners.delete(listener)
      }
    },
  }

  return {
    host,
    sleepService,
    terminals,
    runInputsByAddr,
    sent,
    uploaded,
    getReplacer: () => replacer,
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const cur = terminals.get(address)
      if (!cur) throw new Error(`Terminal not found: ${address}`)
      terminals.set(address, { ...cur, ...patch })
      emitSnapshot()
    },
    dispose() {
      sleepService?.dispose()
    },
  }
}

describe('Projects v3 Slice 3 P1 adversarial regressions', () => {
  test('P1 #1: crashed Main/Thread, handoffMain, and killThread clear wakeScheduler.inFlight without deadlocking', async () => {
    const agentDir = makeTempDir('vela-p1-1-agent-')
    const home = makeTempDir('vela-p1-1-home-')
    const repo = initGitRepo('p1-1')
    const harness = createFakeHost(home, agentDir)
    cleanupCallbacks.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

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
    cleanupCallbacks.push(async () => {
      await harness.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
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
    cleanupCallbacks.push(async () => {
      await harness.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker2.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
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
    const agentDir = makeTempDir('vela-p1-2-agent-')
    const home = makeTempDir('vela-p1-2-home-')
    const repo = initGitRepo('p1-2')
    let shouldFailSend = true
    const harness = createFakeHost(home, agentDir, {
      failSend: () =>
        shouldFailSend ? new Error('EPIPE terminal died') : null,
    })
    cleanupCallbacks.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      onBackgroundError: () => {},
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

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
    cleanupCallbacks.push(async () => {
      await harness.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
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
    const agentDir = makeTempDir('vela-codex-p1-3-agent-')
    const home = makeTempDir('vela-codex-p1-3-home-')
    const repo = initGitRepo('codex-p1-3')
    const harness = createFakeHost(home, agentDir)
    cleanupCallbacks.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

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
    const agentDir = makeTempDir('vela-p3-status-agent-')
    const home = makeTempDir('vela-p3-status-home-')
    const repo = initGitRepo('p3-status')
    const harness = createFakeHost(home, agentDir)
    cleanupCallbacks.push(() => harness.dispose())

    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir, env: {} },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupCallbacks.push(() => runtime.dispose())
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
