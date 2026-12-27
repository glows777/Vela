import {
  type ExecFileSyncOptionsWithStringEncoding,
  execFileSync,
} from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isPidAlive } from '../../packages/vela/src/daemon/probe.ts'
import { type HerdrRunRecord, stopHerdrAtSocket } from './recover-herdr.ts'

export interface StartIsolatedHerdrOptions {
  /** Short temp directory prefix (kept short so macOS Unix sockets stay <104B). */
  prefix?: string
  /**
   * When true (default), sets `HC_SOCKET=<root>/hc.sock`.
   * When false, clears `HC_SOCKET` and `XDG_RUNTIME_DIR` so `hc` binds the
   * default `XDG_STATE_HOME/herdr-core/default/default.sock` layout.
   */
  explicitSocket?: boolean
  /** Base environment to layer isolated `HOME` / `XDG_*` / `HC_*` onto. */
  baseEnv?: Record<string, string | undefined>
  /** Extra environment overrides applied after isolation defaults. */
  extraEnv?: Record<string, string | undefined>
  /** Dynamic extra environment computed once `root` and `home` exist. */
  envForRoot?: (ctx: {
    root: string
    home: string
    stateDir: string
    socketPath: string
  }) => Record<string, string | undefined>
  /** Caller file path recorded in the supervisor ledger for leak diagnostics. */
  createdAt?: string
}

export interface IsolatedHerdrCore {
  readonly hcBin: string
  readonly root: string
  readonly home: string
  readonly stateDir: string
  readonly socketPath: string
  readonly pid: number
  readonly env: Record<string, string | undefined>
  hc(
    args: readonly string[],
    opts?: Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding'>,
  ): string
  killAllTerminals(): Promise<void>
  stop(): Promise<void>
}

function writeLedgerAtomic(path: string, record: HerdrRunRecord): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path)
}

/**
 * Starts a real `herdr-core` daemon strictly isolated inside the managed test
 * root (`VELA_TEST_ROOT/tmp`), registers it in the supervisor's `hc-runs/`
 * ledger before spawning so abrupt interrupts/timeouts still reclaim it, and
 * provides deterministic `stop()` teardown verifying terminal + daemon exit.
 */
export async function startIsolatedHerdrCore(
  options: StartIsolatedHerdrOptions = {},
): Promise<IsolatedHerdrCore | null> {
  const hcBin = Bun.which('hc')
  if (!hcBin) return null

  const testRoot = process.env.VELA_TEST_ROOT
  const runId = process.env.VELA_TEST_RUN_ID
  const parentTmp = testRoot
    ? join(testRoot, 'tmp')
    : process.platform === 'win32'
      ? tmpdir()
      : '/tmp'
  mkdirSync(parentTmp, { recursive: true })

  const prefix = options.prefix ?? 'hc-'
  const root = realpathSync(mkdtempSync(join(parentTmp, prefix)))
  const home = join(root, 'h')
  const stateDir = join(root, 'st')
  const cfgDir = join(root, 'cfg')
  const dataDir = join(root, 'd')
  const runDir = join(root, 'r')
  const cacheDir = join(root, 'c')
  const tmpDir = join(root, 't')
  for (const dir of [
    home,
    stateDir,
    cfgDir,
    dataDir,
    runDir,
    cacheDir,
    tmpDir,
  ]) {
    mkdirSync(dir, { recursive: true })
  }

  const explicitSocket = options.explicitSocket ?? true
  const socketPath = explicitSocket
    ? join(root, 'hc.sock')
    : join(stateDir, 'herdr-core', 'default', 'default.sock')

  const dynamicEnv = options.envForRoot?.({
    root,
    home,
    stateDir,
    socketPath,
  })
  const env: Record<string, string | undefined> = {
    ...(options.baseEnv ?? process.env),
    HOME: home,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    XDG_CONFIG_HOME: cfgDir,
    XDG_STATE_HOME: stateDir,
    XDG_DATA_HOME: dataDir,
    XDG_CACHE_HOME: cacheDir,
    ...(explicitSocket
      ? { XDG_RUNTIME_DIR: runDir, HC_SOCKET: socketPath }
      : {}),
    ...(options.extraEnv ?? {}),
    ...(dynamicEnv ?? {}),
  }
  if (!explicitSocket) {
    delete env.XDG_RUNTIME_DIR
    delete env.HC_SOCKET
  }
  delete env.HC_SESSION
  delete env.HC_TERMINAL_ID
  delete env.HC_TERMINAL_SOCKET
  delete env.VELA_HERDR_SOCKET

  let ledgerPath: string | undefined
  const record: HerdrRunRecord = {
    runId: runId ?? 'unmanaged',
    createdAt: options.createdAt ?? 'isolated-herdr',
    rootDir: root,
    rootInode: lstatSync(root).ino,
    socketPath,
    stateDir,
  }
  if (testRoot && runId) {
    const ledgerDir = join(testRoot, 'hc-runs')
    mkdirSync(ledgerDir, { recursive: true, mode: 0o700 })
    ledgerPath = join(ledgerDir, `${randomUUID()}.json`)
    // Write before spawning so a SIGINT/SIGKILL mid-startup is still reclaimable.
    writeLedgerAtomic(ledgerPath, record)
  }

  const hc = (
    args: readonly string[],
    opts?: Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding'>,
  ): string =>
    execFileSync(hcBin, [...args], {
      cwd: home,
      env,
      encoding: 'utf8',
      timeout: 10_000,
      ...opts,
    })

  let pid: number
  try {
    const out = hc(['server', 'start', '--json'])
    const parsed = JSON.parse(out) as { pid?: unknown }
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 1
    ) {
      throw new Error(`Unexpected hc server start output: ${out.trim()}`)
    }
    pid = parsed.pid
    record.pid = pid
    // Verify the core actually bound our isolated socket (never the host socket).
    const lockPath = join(stateDir, 'herdr-core', 'default', 'core.lock')
    if (existsSync(lockPath)) {
      const lockedSock = readFileSync(lockPath, 'utf8').trim()
      const canonical = (p: string) =>
        join(realpathSync(dirname(p)), basename(p))
      if (lockedSock && canonical(lockedSock) !== canonical(socketPath)) {
        throw new Error(
          `Isolated hc bound unexpected socket ${lockedSock} (expected ${socketPath})`,
        )
      }
    }
    if (!existsSync(socketPath)) {
      throw new Error(`Isolated hc did not bind expected socket ${socketPath}`)
    }
    if (ledgerPath) writeLedgerAtomic(ledgerPath, record)
  } catch (error) {
    await stopHerdrAtSocket(socketPath).catch(() => {})
    const socketGone = !existsSync(socketPath)
    if (socketGone) {
      if (ledgerPath) rmSync(ledgerPath, { force: true })
      rmSync(root, { recursive: true, force: true })
    }
    throw error
  }

  let stopped = false
  return {
    hcBin,
    root,
    home,
    stateDir,
    socketPath,
    pid,
    env,
    hc,
    async killAllTerminals(): Promise<void> {
      if (stopped || !existsSync(socketPath)) return
      const raw = hc(['ls', '--all', '--json'])
      const listed = JSON.parse(raw) as {
        terminals?: Array<{
          address: string
          state?: string
          pid?: number | null
        }>
      }
      const pids: number[] = []
      for (const term of listed.terminals ?? []) {
        if (term.state === 'live') {
          if (typeof term.pid === 'number' && term.pid > 1) pids.push(term.pid)
          try {
            hc(['kill', term.address])
          } catch {}
        }
      }
      const deadline = Date.now() + 3000
      for (const termPid of pids) {
        while (isPidAlive(termPid) && Date.now() < deadline) {
          await Bun.sleep(25)
        }
      }
      for (const term of listed.terminals ?? []) {
        try {
          hc(['rm', term.address])
        } catch {}
      }
    },
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      let stopError: unknown
      try {
        await stopHerdrAtSocket(socketPath, pid)
        if (isPidAlive(pid)) {
          throw new Error(
            `Isolated herdr-core pid ${pid} still alive after stop at ${socketPath}`,
          )
        }
        if (existsSync(socketPath)) {
          throw new Error(
            `Isolated herdr-core socket still present after stop: ${socketPath}`,
          )
        }
      } catch (error) {
        stopError = error
      }
      if (!stopError) {
        if (ledgerPath) rmSync(ledgerPath, { force: true })
        rmSync(root, { recursive: true, force: true })
      } else {
        throw stopError
      }
    },
  }
}
