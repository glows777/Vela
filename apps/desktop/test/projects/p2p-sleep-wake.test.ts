import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { markTerminalAgentStarted } from '../../src/main/herdr/startup-readiness.ts'
import { deliverManagedTerminalText as deliverProjectTerminalText } from '../../src/main/herdr/terminal-lifecycle/index.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectP2PError } from '../../src/main/projects/p2p-delivery.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import type {
  HerdrRunInput,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { defaultReadyScreenForEngine } from '../herdr-fake-core.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('HerdrSleepService wake token/env injection and dead-resume cold-launch fallback (Slice C3)', () => {
  test('wake refreshes v3 session bundle token, revokes slept token, omits legacy SOCK/API env, and falls back to cold launchMain if woken Main exits', async () => {
    const root = makeTempDir('vp-slpwk-')
    const home = join(root, 'h')
    let seq = 1
    let failResumedMainOnce = false
    let deadResumedAddr: string | null = null
    const terminals = new Map<string, HerdrTerminal>()
    const envsByAddr = new Map<string, Record<string, string>>()
    const removedAddrs: string[] = []
    let sleepingMap: Readonly<Record<string, HerdrSleepState>> = {}
    const worktreeService = new GitWorktreeService({ home })

    const buildSnapshot = (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/p2p-slpwk-hc.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [...terminals.values()],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      sleeping: sleepingMap,
    })

    const runTerm = async (input: HerdrRunInput): Promise<HerdrTerminal> => {
      const address = `t${seq++}`
      const argv = input.argv ?? []
      const isResumeArgv =
        argv.includes('--session') || argv.includes('--resume')
      const term: HerdrTerminal = {
        address,
        machine: input.on ?? null,
        engine: input.argv?.[0] ?? null,
        name: input.name ?? null,
        title: input.name ?? '',
        labels: {
          ...(input.labels ?? {}),
          ...(input.labels?.['vela.session']
            ? {}
            : { 'vela.session': `pi:id:sess-${address}` }),
        },
        argv: [...(input.argv ?? [])],
        cwd: input.cwd ?? '',
        state: 'live',
        created_ms: Date.now(),
        finished_ms: null,
        pid: 8800 + seq,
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
      envsByAddr.set(address, { ...(input.env ?? {}) })
      if (isResumeArgv && failResumedMainOnce) {
        failResumedMainOnce = false
        deadResumedAddr = address
      }
      return term
    }

    const client = {
      getSnapshot: buildSnapshot,
      run: runTerm,
      async get(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        return found
      },
      async label(address: string, labels: Record<string, string>) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        const updated = { ...found, labels: { ...found.labels, ...labels } }
        terminals.set(address, updated)
        return updated
      },
      async send(address: string) {
        const found = terminals.get(address)
        if (deadResumedAddr === address && found) {
          // Simulate `pi --session <missing>` exiting code=1 right as send arrives.
          terminals.set(address, {
            ...found,
            state: 'finished',
            exit_code: 1,
            finished_ms: Date.now(),
          })
          throw new Error(`${address} has finished`)
        }
        if (found?.state !== 'live') {
          throw new Error(`${address} has finished`)
        }
        return { turn: 1, started: true, status: 'working' }
      },
      async kill(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        const finished: HerdrTerminal = {
          ...found,
          state: 'finished',
          exit_code: 0,
          finished_ms: Date.now(),
        }
        terminals.set(address, finished)
        return finished
      },
      async rm(address: string) {
        removedAddrs.push(address)
        terminals.delete(address)
      },
      async keys(address: string) {
        const found = terminals.get(address)
        if (found) {
          terminals.set(address, {
            ...found,
            state: 'finished',
            exit_code: 0,
            finished_ms: Date.now(),
          })
        }
        return { ok: true }
      },
      async readScreen(address: string) {
        const term = terminals.get(address)
        return {
          text: defaultReadyScreenForEngine(term?.argv?.[0], ''),
          lines: 40,
          cols: 120,
        }
      },
      async attach() {
        return {
          automaticInput: true,
          write() {},
          resize() {},
          async close() {},
        }
      },
      setSleeping(next: Readonly<Record<string, HerdrSleepState>>) {
        sleepingMap = next
      },
      setPtyHeadroom() {},
    }

    const sleepService = new HerdrSleepService({
      client,
      launchTerminal: runTerm,
      stateDir: join(root, 'sleep'),
      homeDir: home,
      sweepIntervalMs: 0,
      pollMs: 5,
      quitGraceMs: 50,
      psRunner: async () => '',
    })
    cleanupFns.push(() => sleepService.dispose())

    const runtime = new ProjectRuntime({
      herdr: {
        worktreeService,
        client,
        sleepService,
        subscribeSnapshot: () => () => {},
      },
      paths: { agentDir: join(root, 'a') },
      remoteApiBaseUrl: 'http://127.0.0.1:49999',
      launchOptions: { home, env: {} },
      p2pOptions: { defaultAskTimeoutMs: 2_000, sendRetryDelaysMs: [10] },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const repoDir = join(root, 'repo')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), '# sleep test\n')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

    await runtime.createProject({ name: 'A', slug: 'proj-a' })
    await runtime.createProject({
      name: 'B',
      slug: 'proj-b',
      repos: [
        {
          id: 'repo-b',
          name: 'repo',
          path: repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
    })
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-b')
    await runtime.launchMain('proj-a')
    const mainB = await runtime.launchMain('proj-b')
    expect(mainB.env.VELA_PROJECT_V3).toBe('1')
    expect(mainB.env.VELA_PROJECT_TOKEN).toBeUndefined()
    const oldMainToken = readProjectSessionToken({
      env: mainB.env,
      argv: mainB.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: mainB.sessionBundle,
    })!
    expect(runtime.rpcAuth.verifyToken(oldMainToken)?.projectSlug).toBe(
      'proj-b',
    )

    // 1. Sleep Main B via real HerdrSleepService -> P2P notify auto-wakes with fresh bundle token!
    const sleptMain = await sleepService.sleepTerminal(mainB.terminal.address, {
      manual: true,
    })
    expect(sleptMain.slept).toBe(true)

    const receipt1 = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'Wake with fresh token!',
    })
    expect(receipt1.status).toBe('delivered')
    expect(receipt1.wokeTargetMain).toBe(true)
    expect(receipt1.launchedTargetMain).toBe(false)

    const wokenMainAddr = receipt1.targetMainTerminalAddress!
    const wokenMainEnv = envsByAddr.get(wokenMainAddr)!
    expect(wokenMainEnv.VELA_PROJECT_SOCK).toBeUndefined()
    expect(wokenMainEnv.VELA_PROJECT_API).toBeUndefined()
    expect(wokenMainEnv.VELA_PROJECT_V3).toBe('1')
    expect(wokenMainEnv.VELA_PROJECT_ROLE).toBe('main')
    expect(wokenMainEnv.VELA_PROJECT_SLUG).toBe('proj-b')
    expect(wokenMainEnv.VELA_PROJECT_TOKEN).toBeUndefined()
    const wokenMainToken = readProjectSessionToken({
      env: wokenMainEnv,
      agentDir: runtime.root.agentDir,
    })!
    expect(wokenMainToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(wokenMainToken).not.toBe(oldMainToken)
    expect(runtime.rpcAuth.verifyToken(oldMainToken)).toBeNull()
    expect(runtime.rpcAuth.verifyToken(wokenMainToken)).toMatchObject({
      projectSlug: 'proj-b',
      role: 'main',
    })

    // 2. Worker sleep -> wakeThread revokes old token and refreshes 0700 bundle token!
    const worker = await runtime.spawnThread('proj-b', {
      title: 'Sleepable worker',
    })
    const oldWorkerTok = readProjectSessionToken({
      env: worker.env,
      argv: worker.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: worker.sessionBundle,
    })!
    const sleptWorker = await runtime.sleepThread('proj-b', worker.thread.id, {
      manual: true,
    })
    expect(sleptWorker.slept).toBe(true)
    expect(runtime.rpcAuth.verifyToken(oldWorkerTok)).toBeNull()

    const wokenWorker = await runtime.wakeThread('proj-b', worker.thread.id)
    expect(wokenWorker.woken).toBe(true)
    if (wokenWorker.woken) {
      const wEnv = envsByAddr.get(wokenWorker.terminal.address)!
      expect(wEnv.VELA_PROJECT_SOCK).toBeUndefined()
      expect(wEnv.VELA_PROJECT_API).toBeUndefined()
      expect(wEnv.VELA_PROJECT_V3).toBe('1')
      const wTok = readProjectSessionToken({
        env: wEnv,
        agentDir: runtime.root.agentDir,
      })!
      expect(wTok).toMatch(/^vpt_[0-9a-f]{64}$/)
      expect(wTok).not.toBe(oldWorkerTok)
      expect(runtime.rpcAuth.verifyToken(wTok)).toMatchObject({
        projectSlug: 'proj-b',
        threadId: worker.thread.id,
        role: 'thread',
      })
    }

    // 3. Sleep Main B again, simulate woken `pi --session` exiting `code=1` (`tX has finished`):
    //    P2P delivery cleans up dead resumed terminal & falls back cleanly to cold `launchMain`!
    const sleptAgain = await sleepService.sleepTerminal(wokenMainAddr, {
      manual: true,
    })
    expect(sleptAgain.slept).toBe(true)
    failResumedMainOnce = true

    const receipt2 = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'Fallback to cold launchMain!',
    })
    expect(receipt2.status).toBe('delivered')
    expect(receipt2.wokeTargetMain).toBe(true)
    expect(receipt2.launchedTargetMain).toBe(true)
    expect(deadResumedAddr).not.toBeNull()
    expect(removedAddrs).toContain(deadResumedAddr!)
    const fallbackAddr = receipt2.targetMainTerminalAddress!
    expect(fallbackAddr).not.toBe(deadResumedAddr)
    const fallbackEnv = envsByAddr.get(fallbackAddr)!
    const fallbackTok = readProjectSessionToken({
      env: fallbackEnv,
      agentDir: runtime.root.agentDir,
    })!
    expect(fallbackTok).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(runtime.rpcAuth.verifyToken(fallbackTok)).toMatchObject({
      projectSlug: 'proj-b',
      role: 'main',
    })

    // 4. Direct HerdrSleepService.ensureAwakeForSend() / wakeTerminal() on sleeping Project Main & Worker
    //    delegates through ProjectSleepPolicy (preserving v3 bundle token, env, labels & store addresses).
    const sleptMainForDirect = await sleepService.sleepTerminal(fallbackAddr, {
      manual: true,
    })
    expect(sleptMainForDirect.slept).toBe(true)
    const directWokenMainAddr =
      await sleepService.ensureAwakeForSend(fallbackAddr)
    expect(directWokenMainAddr).not.toBe(fallbackAddr)
    const directMainEnv = envsByAddr.get(directWokenMainAddr)!
    expect(directMainEnv.VELA_PROJECT_SOCK).toBeUndefined()
    expect(directMainEnv.VELA_PROJECT_API).toBeUndefined()
    expect(directMainEnv.VELA_PROJECT_V3).toBe('1')
    expect(directMainEnv.VELA_PROJECT_ROLE).toBe('main')
    expect(directMainEnv.VELA_PROJECT_SLUG).toBe('proj-b')
    const directMainTok = readProjectSessionToken({
      env: directMainEnv,
      agentDir: runtime.root.agentDir,
    })!
    expect(directMainTok).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(directMainTok).not.toBe(fallbackTok)
    expect(runtime.rpcAuth.verifyToken(fallbackTok)).toBeNull()
    expect(runtime.rpcAuth.verifyToken(directMainTok)).toMatchObject({
      projectSlug: 'proj-b',
      role: 'main',
    })
    expect(terminals.get(directWokenMainAddr)?.labels['vela.project']).toBe(
      'proj-b',
    )
    expect(terminals.get(directWokenMainAddr)?.labels['vela.role']).toBe('main')
    expect((await runtime.getProject('proj-b'))?.mainTerminalAddress).toBe(
      directWokenMainAddr,
    )

    // Sleep active worker and wake directly via HerdrSleepService.ensureAwakeForSend()
    expect(wokenWorker.woken).toBe(true)
    const liveWorkerAddr = wokenWorker.woken ? wokenWorker.terminal.address : ''
    const prevWorkerToken = readProjectSessionToken({
      env: envsByAddr.get(liveWorkerAddr)!,
      agentDir: runtime.root.agentDir,
    })!
    const sleptWorkerForDirect = await runtime.sleepThread(
      'proj-b',
      worker.thread.id,
      { manual: true },
    )
    expect(sleptWorkerForDirect.slept).toBe(true)
    const directWokenWorkerAddr =
      await sleepService.ensureAwakeForSend(liveWorkerAddr)
    expect(directWokenWorkerAddr).not.toBe(liveWorkerAddr)
    const directWorkerEnv = envsByAddr.get(directWokenWorkerAddr)!
    expect(directWorkerEnv.VELA_PROJECT_SOCK).toBeUndefined()
    expect(directWorkerEnv.VELA_PROJECT_API).toBeUndefined()
    expect(directWorkerEnv.VELA_PROJECT_V3).toBe('1')
    expect(directWorkerEnv.VELA_PROJECT_ROLE).toBe('thread')
    expect(directWorkerEnv.VELA_PROJECT_SLUG).toBe('proj-b')
    expect(directWorkerEnv.VELA_THREAD_ID).toBe(worker.thread.id)
    const directWorkerTok = readProjectSessionToken({
      env: directWorkerEnv,
      agentDir: runtime.root.agentDir,
    })!
    expect(directWorkerTok).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(directWorkerTok).not.toBe(prevWorkerToken)
    expect(runtime.rpcAuth.verifyToken(directWorkerTok)).toMatchObject({
      projectSlug: 'proj-b',
      threadId: worker.thread.id,
      role: 'thread',
    })
    expect(terminals.get(directWokenWorkerAddr)?.labels['vela.project']).toBe(
      'proj-b',
    )
    expect(terminals.get(directWokenWorkerAddr)?.labels['vela.thread']).toBe(
      worker.thread.id,
    )
    const updatedThreads = await runtime.listThreads('proj-b')
    expect(
      updatedThreads.find((t) => t.id === worker.thread.id)?.terminalAddress,
    ).toBe(directWokenWorkerAddr)

    // 5. Non-project terminal still wakes normally via HerdrSleepService without project env
    const plainTerm = await runTerm({
      argv: ['pi'],
      cwd: repoDir,
      keep: true,
    })
    const sleptPlain = await sleepService.sleepTerminal(plainTerm.address, {
      manual: true,
    })
    expect(sleptPlain.slept).toBe(true)
    const wokenPlainAddr = await sleepService.ensureAwakeForSend(
      plainTerm.address,
    )
    expect(wokenPlainAddr).not.toBe(plainTerm.address)
    expect(envsByAddr.get(wokenPlainAddr)?.VELA_PROJECT_TOKEN).toBeUndefined()

    // 6. Archived project sleeping terminal fails closed instead of waking unauthenticated
    const sleptBeforeArchive = await sleepService.sleepTerminal(
      directWokenMainAddr,
      { manual: true },
    )
    expect(sleptBeforeArchive.slept).toBe(true)
    await runtime.archiveProject('proj-b')
    const archivedWake = await sleepService.wakeTerminal(directWokenMainAddr)
    expect(archivedWake).toEqual({ woken: false, reason: 'project_archived' })

    // 7. Non-sleeping dead/finished Project Main returns not_sleeping (never falsely reports woken: true)
    await runtime.unarchiveProject('proj-b')
    const mainTermA = terminals.get(
      (await runtime.getProject('proj-a'))!.mainTerminalAddress!,
    )!
    terminals.set(mainTermA.address, {
      ...mainTermA,
      state: 'finished',
      exit_code: 0,
    })
    const deadMainWake = await sleepService.wakeTerminal(mainTermA.address)
    expect(deadMainWake).toEqual({ woken: false, reason: 'not_sleeping' })
  })

  test('deliverProjectTerminalText propagates beforeAttempt ProjectP2PError unwrapped and waits for lagging snapshot terminals via client.get', async () => {
    // 1. beforeAttempt authorization error (403 p2p_disabled) propagates unwrapped on readScreen clients.
    const authErr = new ProjectP2PError('p2p_disabled', 'P2P disabled')
    let sendCalls = 0
    await expect(
      deliverProjectTerminalText({
        client: {
          getSnapshot: () => ({ terminals: [] }),
          readScreen: async () => ({
            text: defaultReadyScreenForEngine('claude'),
            complete: true,
            how: 'screen',
            why: null,
          }),
          send: async () => {
            sendCalls += 1
            return { turn: 1, started: true, status: 'working' }
          },
        },
        address: 't-p2p',
        text: 'hello peer',
        beforeAttempt: async () => {
          throw authErr
        },
      }),
    ).rejects.toBe(authErr)
    expect(sendCalls).toBe(0)

    // 2. Lagging HerdrClient.getSnapshot() (missing freshly spawned agy) still resolves via client.get
    //    and runs waitForStartupInputBox without consuming the marker prematurely.
    let agyReads = 0
    const laggingAgy: HerdrTerminal = {
      address: 't-lag-agy',
      machine: null,
      engine: 'agy',
      name: null,
      title: 'agy',
      labels: {},
      argv: ['agy'],
      cwd: '/repo',
      state: 'live',
      created_ms: Date.now(),
      finished_ms: null,
      pid: 991,
      parent: null,
      cols: 120,
      rows: 40,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 0,
      reported: false,
      status: null,
      status_ms: 0,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: '',
    }
    markTerminalAgentStarted(laggingAgy.address)
    const outcome = await deliverProjectTerminalText({
      client: {
        getSnapshot: () => ({ terminals: [] }),
        get: async () => laggingAgy,
        readScreen: async () => {
          agyReads += 1
          return {
            text:
              agyReads >= 3
                ? defaultReadyScreenForEngine('agy')
                : 'Starting language server...',
            complete: true,
            how: 'screen',
            why: null,
          }
        },
        send: async () => {
          sendCalls += 1
          return { turn: 1, started: true, status: 'working' }
        },
      },
      address: laggingAgy.address,
      text: 'wake lagging agy',
      hardenedOptions: {
        sleep: async () => {},
        pollMs: 10,
      },
    })
    expect(outcome.ok).toBe(true)
    expect(agyReads).toBeGreaterThanOrEqual(3)
    expect(sendCalls).toBe(1)

    // 3. R2-1 TOCTOU guard: P2P disabled during startup wait is rejected right before rawSend (0 sends).
    let revokedDuringWait = false
    let toctouReads = 0
    let toctouSends = 0
    const toctouTerm: HerdrTerminal = { ...laggingAgy, address: 't-toctou' }
    markTerminalAgentStarted(toctouTerm.address)
    await expect(
      deliverProjectTerminalText({
        client: {
          getSnapshot: () => ({ terminals: [toctouTerm] }),
          readScreen: async () => {
            toctouReads += 1
            if (toctouReads === 2) revokedDuringWait = true
            return {
              text:
                toctouReads >= 3
                  ? defaultReadyScreenForEngine('agy')
                  : 'Booting...',
              complete: true,
              how: 'screen',
              why: null,
            }
          },
          send: async () => {
            toctouSends += 1
            return { turn: 1, started: true, status: 'working' }
          },
        },
        address: toctouTerm.address,
        text: 'forbidden after revoke',
        beforeAttempt: async () => {
          if (revokedDuringWait) throw authErr
          return { ok: true, address: toctouTerm.address }
        },
        hardenedOptions: { sleep: async () => {}, pollMs: 10 },
      }),
    ).rejects.toBe(authErr)
    expect(toctouReads).toBeGreaterThanOrEqual(3)
    expect(toctouSends).toBe(0)
  })
})
