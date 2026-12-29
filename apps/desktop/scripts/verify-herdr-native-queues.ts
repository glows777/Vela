/**
 * Real-binary live verification for Slice 4 (`G13 2A`):
 * Native `agy 1.6.4` and `claude 2.1.358` TUI waiting queue visibility in `HerdrQueueDock`,
 * `↑` take-back `"Edit"` into Desktop `<Composer />` ahead of existing draft (never sending `Esc`),
 * and `"Send now"` mid-turn steering (`alt+m` / `\x1b[13;5u`).
 *
 * Runs strictly inside an isolated `HC_SESSION` + private `HC_SOCKET` + scratch `XDG_STATE_HOME`
 * + scratch `VELA_DIR` + scratch Electron `--user-data-dir`, leaving the host's default `hc`
 * daemon and `~/.vela` state 100% untouched.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { selectEnvironment } from '../../../packages/vela/src/shared/environment.ts'
import { startDevSession } from './dev-session.ts'
import { verificationEnv } from './verification-env.ts'
import { withTimeout } from './verification-timeout.ts'
import { assertZeroVelaDaemon, waitForExit } from './verify-electron-harness.ts'

type EngineId = 'agy' | 'claude'

type HcTerminalInfo = {
  address: string
  state: string
  pid: number
  turn: number
  status?: {
    state?: string
    app?: string
  } | null
}

type EngineEvidence = {
  status: 'PASS' | 'FAIL' | 'BLOCKED'
  binary: string | null
  version?: string
  address?: string
  dockRect?: { x: number; y: number; width: number; height: number } | null
  restoredComposerValue?: string
  turnPreservedAcrossEdit?: boolean
  screenshots?: string[]
  reason?: string
}

async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  stepMs: number,
  probe: () =>
    | T
    | null
    | undefined
    | false
    | Promise<T | null | undefined | false>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (cause) {
      lastError = cause
    }
    await Bun.sleep(stepMs)
  }
  const detail = lastError ? ` (${String(lastError)})` : ''
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms${detail}`,
  )
}

function readHostDefaultSocketSnapshot(): string {
  const defaultStateHome =
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
  const defaultSock = join(defaultStateHome, 'herdr-core', 'default.sock')
  if (!existsSync(defaultSock)) return 'absent'
  const st = lstatSync(defaultSock)
  return `${st.dev}:${st.ino}`
}

async function verifyEngine(params: {
  engine: EngineId
  binary: string
  page: Page
  workDir: string
  evidenceDir: string
  hc: (...args: string[]) => string
  getTerminal: (address: string) => HcTerminalInfo
}): Promise<EngineEvidence> {
  const { engine, binary, page, workDir, evidenceDir, hc, getTerminal } = params
  const version = execFileSync(binary, ['--version'], {
    encoding: 'utf8',
    timeout: 10_000,
  }).trim()
  const screenshots: string[] = []
  const initialTask =
    'Run this exact bash tool command right now without asking questions: sleep 90 && echo LIVE_TURN_DONE'

  const argv =
    engine === 'agy'
      ? [
          'agy',
          '--no-server',
          '--dangerously-skip-permissions',
          '--effort',
          'low',
          '--settings',
          JSON.stringify({ trustedWorkspaces: [workDir] }),
          `--prompt-interactive=${initialTask}`,
        ]
      : [
          'claude',
          '--dangerously-skip-permissions',
          '--effort',
          'low',
          '--',
          initialTask,
        ]

  const agentName = engine === 'agy' ? 'agy-live-queue' : 'claude-live-queue'
  const launched = await page.evaluate(
    async ({ runArgv, cwd, name }) => {
      return window.vela.herdr.run({
        argv: runArgv,
        cwd,
        name,
        keep: false,
        bypassPermissions: true,
        injectHostContext: false,
      })
    },
    { runArgv: argv, cwd: workDir, name: agentName },
  )

  const address = launched.address
  assert(address, `Expected terminal address for ${engine}`)

  try {
    // Ensure the GUI chat view for this agent is selected in Sidebar.
    const sidebarBtn = page
      .getByLabel('Sidebar')
      .getByRole('button', { name: new RegExp(agentName) })
    await sidebarBtn.waitFor({ timeout: 20_000 })
    await sidebarBtn.click()

    const composer = page.locator('textarea[aria-label^="Message "]')
    await composer.waitFor({ timeout: 20_000 })

    // Wait for the real CLI to enter `working` on its 45s bash sleep turn.
    const workingInfo = await pollUntil(
      `${engine} (${address}) working status`,
      45_000,
      250,
      () => {
        const info = getTerminal(address)
        if (info.state !== 'live') {
          throw new Error(`${engine} exited early: ${JSON.stringify(info)}`)
        }
        return info.status?.state === 'working' ? info : null
      },
    )
    const activeTurn = workingInfo.turn

    if (engine === 'claude') {
      await pollUntil(
        'Claude JSONL transcript file binding',
        20_000,
        250,
        async () => {
          const tr = await page.evaluate(
            (addr) => window.vela.herdr.getTranscript(addr),
            address,
          )
          return tr.binding.kind === 'file' ? tr : null
        },
      )
    }

    // 1. Inject a waiting message directly into the CLI's own native TUI queue via `hc send --if working`.
    const sendWhenSettled = async (promptText: string) => {
      await pollUntil(
        `${engine} hc send settled (${promptText})`,
        20_000,
        500,
        () => {
          try {
            hc('send', '--if', 'working', address, promptText)
            return true
          } catch (cause) {
            const msg = String(cause)
            if (
              msg.includes('nothing was typed') &&
              msg.includes('still starting')
            ) {
              return null
            }
            throw cause
          }
        },
      )
    }

    const queuedPrompt = `Native TUI queued prompt for ${engine}`
    await sendWhenSettled(queuedPrompt)

    const dock = page.locator('[data-herdr-queue-dock="true"]')
    await dock.waitFor({ timeout: 15_000 })
    await dock.getByText('Queued · 1', { exact: true }).waitFor({
      timeout: 10_000,
    })
    const nativeRow = dock
      .locator('[data-queue-native="true"]')
      .filter({ hasText: queuedPrompt })
    await nativeRow.waitFor({ timeout: 10_000 })

    const dockRect = await dock.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      }
    })
    assert(
      dockRect.width > 200 && dockRect.height > 40,
      `Unexpected dock geometry for ${engine}: ${JSON.stringify(dockRect)}`,
    )

    const queuedShot = join(evidenceDir, `s4-${engine}-native-queued.png`)
    await page.screenshot({ path: queuedShot, animations: 'disabled' })
    screenshots.push(queuedShot)

    // 2. Type a live draft in Vela Composer, click "Edit" on the native row, and verify `↑` withdrawal
    //    restores the queued message AHEAD of the existing draft without interrupting the running turn!
    await composer.fill('Current draft in composer')
    const editBtn = nativeRow.locator('[data-queue-action="edit"]')
    await pollUntil(`${engine} Edit button enabled`, 8_000, 150, async () =>
      (await editBtn.isEnabled()) ? true : null,
    )
    await editBtn.click()

    const expectedRestored = `${queuedPrompt}\nCurrent draft in composer`
    await pollUntil(
      `${engine} Composer draft prepend after native Edit`,
      12_000,
      150,
      async () =>
        (await composer.inputValue()) === expectedRestored ? true : null,
    )
    await pollUntil(
      `${engine} Queue Dock hidden after native withdrawal`,
      10_000,
      150,
      async () => ((await dock.count()) === 0 ? true : null),
    )

    const postEditInfo = getTerminal(address)
    assert.equal(
      postEditInfo.status?.state,
      'working',
      `${engine} must remain working after native ↑ Edit (never interrupted by Esc)`,
    )
    assert.equal(
      postEditInfo.turn,
      activeTurn,
      `${engine} turn must remain unchanged across native ↑ Edit`,
    )

    const editShot = join(evidenceDir, `s4-${engine}-edit-restored.png`)
    await page.screenshot({ path: editShot, animations: 'disabled' })
    screenshots.push(editShot)

    // 3. Re-queue a second native TUI message and click "Send now" to steer it in!
    await composer.fill('')
    const steerPrompt = `Steer immediately into ${engine}`
    await sendWhenSettled(steerPrompt)

    await dock.waitFor({ timeout: 15_000 })
    const steerRow = dock
      .locator('[data-queue-native="true"]')
      .filter({ hasText: steerPrompt })
    await steerRow.waitFor({ timeout: 10_000 })
    const sendNowBtn = steerRow.locator('[data-queue-action="send-now"]')
    await pollUntil(`${engine} Send now enabled`, 8_000, 150, async () =>
      (await sendNowBtn.isEnabled()) ? true : null,
    )
    await sendNowBtn.click()

    await pollUntil(
      `${engine} native queue cleared after Send now`,
      12_000,
      200,
      async () => ((await dock.count()) === 0 ? true : null),
    )
    assert.equal(
      await page.locator('[data-optimistic="true"]').count(),
      0,
      `${engine} native Send now must not create duplicate optimistic bubbles`,
    )

    const steerShot = join(evidenceDir, `s4-${engine}-send-now-steered.png`)
    await page.screenshot({ path: steerShot, animations: 'disabled' })
    screenshots.push(steerShot)

    return {
      status: 'PASS',
      binary,
      version,
      address,
      dockRect,
      restoredComposerValue: expectedRestored,
      turnPreservedAcrossEdit: true,
      screenshots,
    }
  } finally {
    try {
      const info = getTerminal(address)
      if (info.state === 'live') {
        hc('kill', address)
        await waitForExit(info.pid, 5_000).catch(() => {})
      }
      hc('rm', address)
    } catch {
      // Final daemon teardown sweeps any remaining record.
    }
  }
}

async function main(): Promise<void> {
  const hcBinary = Bun.which('hc')
  const agyBinary = Bun.which('agy')
  const claudeBinary = Bun.which('claude')
  assert(hcBinary, 'hc binary is required for verify-herdr-native-queues')

  const hostDefaultBefore = readHostDefaultSocketSnapshot()
  const scratchRaw = await mkdtemp(join(tmpdir(), 'vela-s4-live-'))
  const scratch = realpathSync(scratchRaw)
  const evidenceDir = resolve(
    process.env.VELA_NATIVE_QUEUE_EVIDENCE || join(scratch, 'evidence'),
  )
  await mkdir(evidenceDir, { recursive: true })

  const requestedWorkDir =
    process.env.VELA_NATIVE_QUEUE_WORK_DIR || join(scratch, 'work')
  const createdExternalWorkDir = !existsSync(requestedWorkDir)
  await mkdir(requestedWorkDir, { recursive: true })
  const workDir = realpathSync(requestedWorkDir)

  const velaDevParent = join(homedir(), '.vela-dev')
  const existingDevDirs = existsSync(velaDevParent)
    ? new Set(
        execFileSync('ls', ['-1', velaDevParent], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean),
      )
    : new Set<string>()

  const sessionName = `verify-s4-queues-${process.pid}-${Date.now()}`
  const socketPath = join(scratch, 'hc.sock')
  const stateHome = join(scratch, 'state')
  const runtimeDir = join(scratch, 'runtime')
  const cacheHome = join(scratch, 'cache')
  const tmpSubdir = join(scratch, 'tmp')

  const baseEnv = verificationEnv(scratch)
  delete baseEnv.VELA_TEST_ROOT
  delete baseEnv.VELA_DIR

  const passthroughKeys = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
    'USER',
    'LOGNAME',
  ] as const
  const forwardedEnv: Record<string, string> = {}
  for (const key of passthroughKeys) {
    const val = process.env[key]
    if (val) forwardedEnv[key] = val
  }

  const hcEnv: Record<string, string> = {
    ...baseEnv,
    ...forwardedEnv,
    HOME: homedir(),
    HC_SESSION: sessionName,
    HC_SOCKET: socketPath,
    VELA_HERDR_SOCKET: socketPath,
    XDG_STATE_HOME: stateHome,
    XDG_RUNTIME_DIR: runtimeDir,
    XDG_CACHE_HOME: cacheHome,
    TMPDIR: tmpSubdir,
    VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1',
    LANG: 'en_US.UTF-8',
  }

  const devAgentDir = selectEnvironment(hcEnv).agentDir
  assert(
    devAgentDir.startsWith(`${velaDevParent}/`),
    `Expected isolated worktree Vela Dev folder, got ${devAgentDir}`,
  )
  const profileDir = join(devAgentDir, 'electron')
  for (const dir of [profileDir, stateHome, runtimeDir, cacheHome, tmpSubdir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  await Bun.write(
    join(profileDir, 'desktop-preferences.json'),
    JSON.stringify({ locale: 'en' }),
  )

  const invokeHc = (...args: string[]) =>
    execFileSync(hcBinary, args, {
      cwd: workDir,
      env: hcEnv,
      encoding: 'utf8',
      timeout: 15_000,
    })

  assert(!existsSync(socketPath), 'Expected fresh isolated HC_SOCKET')

  let corePid: number | undefined
  let ownedInode = ''
  let devClose: (() => Promise<void>) | undefined
  let electronApp: ElectronApplication | undefined
  const claudeProjectSlug = workDir.replace(/[^a-zA-Z0-9]/g, '-')
  const claudeProjectDir = join(
    homedir(),
    '.claude',
    'projects',
    claudeProjectSlug,
  )
  const claudeProjectExistedBefore = existsSync(claudeProjectDir)

  const results: Record<EngineId, EngineEvidence> = {
    agy: {
      status: agyBinary ? 'BLOCKED' : 'BLOCKED',
      binary: agyBinary,
    },
    claude: {
      status: claudeBinary ? 'BLOCKED' : 'BLOCKED',
      binary: claudeBinary,
    },
  }

  try {
    const started = JSON.parse(invokeHc('server', 'start')) as {
      pid: number
      version: string
    }
    assert(existsSync(socketPath), 'hc failed to create isolated HC_SOCKET')
    const sockStat = lstatSync(socketPath)
    assert(sockStat.isSocket(), 'HC_SOCKET is not a Unix domain socket')
    ownedInode = `${sockStat.dev}:${sockStat.ino}`
    corePid = started.pid

    const hc = (...args: string[]) => {
      const cur = lstatSync(socketPath)
      assert.equal(
        `${cur.dev}:${cur.ino}`,
        ownedInode,
        'Isolated HC_SOCKET inode changed unexpectedly',
      )
      return invokeHc(...args)
    }
    const getTerminal = (address: string): HcTerminalInfo =>
      JSON.parse(hc('get', address)) as HcTerminalInfo

    const initialList = JSON.parse(hc('ls', '--all')) as {
      terminals: unknown[]
    }
    assert.equal(
      initialList.terminals.length,
      0,
      'Isolated hc daemon must start with 0 terminals',
    )

    const desktopRoot = resolve(import.meta.dir, '..')
    const dev = await startDevSession(desktopRoot)
    devClose = dev.close

    electronApp = await _electron.launch({
      executablePath: dev.electronPath,
      cwd: desktopRoot,
      args: [desktopRoot, `--user-data-dir=${profileDir}`],
      env: hcEnv,
      timeout: 45_000,
    })

    const page = await electronApp.firstWindow()
    page.setDefaultTimeout(30_000)
    await page
      .getByRole('navigation', { name: 'Pages' })
      .waitFor({ timeout: 60_000 })

    const identity = await electronApp.evaluate(({ app }) => ({
      name: app.getName(),
      userData: app.getPath('userData'),
    }))
    assert.equal(identity.name, 'Vela Dev')
    assert.equal(realpathSync(identity.userData), realpathSync(profileDir))
    assertZeroVelaDaemon(devAgentDir)

    await pollUntil(
      'Electron Herdr connected to isolated HC_SOCKET',
      20_000,
      200,
      async () => {
        const snap = await page.evaluate(() => window.vela.herdr.getSnapshot())
        return snap.connection === 'connected' && snap.socketPath === socketPath
          ? snap
          : null
      },
    )

    const defaultViewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }))

    for (const [engine, bin] of [
      ['agy', agyBinary],
      ['claude', claudeBinary],
    ] as const) {
      if (!bin) {
        results[engine] = {
          status: 'BLOCKED',
          binary: null,
          reason: `${engine} binary not installed`,
        }
        continue
      }
      results[engine] = await verifyEngine({
        engine,
        binary: bin,
        page,
        workDir,
        evidenceDir,
        hc,
        getTerminal,
      })
    }

    const summary = {
      status: 'PASS',
      isolatedSession: sessionName,
      isolatedSocket: socketPath,
      corePid,
      defaultViewport,
      hostDefaultBefore,
      results,
    }
    await Bun.write(
      join(evidenceDir, 's4-native-queues-summary.json'),
      `${JSON.stringify(summary, null, 2)}\n`,
    )
    console.log(JSON.stringify(summary, null, 2))
  } finally {
    if (electronApp) {
      const proc = electronApp.process()
      try {
        await withTimeout(electronApp.close(), 10_000, 'Electron close')
        if (proc.pid) await waitForExit(proc.pid, 5_000).catch(() => {})
      } catch {
        proc.kill('SIGKILL')
      }
    }
    if (devClose) {
      await devClose().catch(() => {})
    }
    if (existsSync(socketPath)) {
      try {
        const listing = JSON.parse(invokeHc('ls', '--all')) as {
          terminals: Array<{ address: string; state: string; pid?: number }>
        }
        for (const t of listing.terminals) {
          if (t.state === 'live') {
            try {
              invokeHc('kill', t.address)
            } catch {}
          }
          try {
            invokeHc('rm', t.address)
          } catch {}
        }
      } catch {}
      try {
        invokeHc('server', 'stop')
      } catch {}
      if (corePid) await waitForExit(corePid, 5_000).catch(() => {})
    }
    if (devAgentDir) {
      assertZeroVelaDaemon(devAgentDir)
      const dirName = devAgentDir.split('/').at(-1) ?? ''
      if (dirName && !existingDevDirs.has(dirName)) {
        await rm(devAgentDir, { recursive: true, force: true }).catch(() => {})
      }
    }
    if (
      !claudeProjectExistedBefore &&
      (claudeProjectSlug.includes('vela-s4-live-') ||
        claudeProjectSlug.includes('vela-spike-c'))
    ) {
      await rm(claudeProjectDir, { recursive: true, force: true }).catch(
        () => {},
      )
    }
    if (
      createdExternalWorkDir &&
      (workDir.startsWith('/private/tmp/') || workDir.startsWith('/tmp/'))
    ) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
    assert.equal(
      readHostDefaultSocketSnapshot(),
      hostDefaultBefore,
      'Host default hc socket must remain completely untouched',
    )
  }
}

if (import.meta.main) {
  await main()
}
