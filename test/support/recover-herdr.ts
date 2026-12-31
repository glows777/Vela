import { spawnSync } from 'node:child_process'
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { isPidAlive } from '../../packages/vela/src/shared/process.ts'

function assertSocketOwnership(socketPath: string): void {
  const info = lstatSync(socketPath, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isSocket()) {
    throw Error(`Refusing non-socket path at ${socketPath}`)
  }
  if (process.getuid && info.uid !== process.getuid()) {
    throw Error(`Refusing unowned socket at ${socketPath}`)
  }
}

export interface HerdrRunRecord {
  runId: string
  createdAt: string
  rootDir: string
  rootInode: number
  socketPath: string
  stateDir: string
  pid?: number
}

interface HerdrStatusSnapshot {
  pid: number
  live: number
  finished: number
  holderPids: number[]
}

interface HerdrTerminalSummary {
  address: string
  state: string
  pid?: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePositivePid(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 1
    ? value
    : undefined
}

function parseStatus(raw: unknown): HerdrStatusSnapshot {
  if (!isRecord(raw)) throw Error('Invalid herdr-core server.status payload')
  const pid = parsePositivePid(raw.pid)
  if (!pid) throw Error(`Invalid herdr-core PID in status: ${String(raw.pid)}`)
  const holderPids = new Set<number>()
  if (isRecord(raw.holder)) {
    const p = parsePositivePid(raw.holder.pid)
    if (p) holderPids.add(p)
  }
  if (Array.isArray(raw.holders)) {
    for (const entry of raw.holders) {
      if (isRecord(entry)) {
        const p = parsePositivePid(entry.pid)
        if (p) holderPids.add(p)
      }
    }
  }
  return {
    pid,
    live: typeof raw.live === 'number' ? raw.live : 0,
    finished: typeof raw.finished === 'number' ? raw.finished : 0,
    holderPids: [...holderPids],
  }
}

class PlainHerdrRpc {
  private readonly socket: Socket
  private nextId = 1
  private buffer = ''
  private closedError: Error | undefined
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  private constructor(socket: Socket) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.once('error', (error) => this.failAll(error))
    socket.once('close', () =>
      this.failAll(new Error('herdr-core socket closed')),
    )
  }

  static async connect(
    socketPath: string,
    timeoutMs = 1500,
  ): Promise<PlainHerdrRpc> {
    assertSocketOwnership(socketPath)
    const socket = createConnection(socketPath)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy()
        reject(Error(`Timed out connecting to herdr-core at ${socketPath}`))
      }, timeoutMs)
      socket.once('error', (error) => {
        clearTimeout(timer)
        socket.destroy()
        reject(error)
      })
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    const rpc = new PlainHerdrRpc(socket)
    try {
      await rpc.call('hello', { generation: 1 }, timeoutMs)
      return rpc
    } catch (error) {
      rpc.close()
      throw error
    }
  }

  call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 2000,
  ): Promise<unknown> {
    if (this.closedError) return Promise.reject(this.closedError)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          Error(`herdr-core RPC "${method}" timed out after ${timeoutMs}ms`),
        )
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
        (error) => {
          if (!error) return
          const entry = this.pending.get(id)
          if (!entry) return
          clearTimeout(entry.timer)
          this.pending.delete(id)
          entry.reject(error)
        },
      )
    })
  }

  close(): void {
    this.socket.destroy()
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line) {
        try {
          const msg = JSON.parse(line) as Record<string, unknown>
          const id = typeof msg.id === 'number' ? msg.id : undefined
          if (id !== undefined) {
            const entry = this.pending.get(id)
            if (entry) {
              clearTimeout(entry.timer)
              this.pending.delete(id)
              if (msg.error !== undefined) {
                const errMsg = isRecord(msg.error)
                  ? String(msg.error.message ?? JSON.stringify(msg.error))
                  : String(msg.error)
                entry.reject(new Error(errMsg))
              } else {
                entry.resolve(msg.result)
              }
            }
          }
        } catch (error) {
          this.failAll(
            error instanceof Error ? error : new Error(String(error)),
          )
          return
        }
      }
      newline = this.buffer.indexOf('\n')
    }
  }

  private failAll(error: Error): void {
    if (this.closedError) return
    this.closedError = error
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }
}

async function waitForPidExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (isPidAlive(pid) && Date.now() < deadline) {
    await Bun.sleep(25)
  }
  return !isPidAlive(pid)
}

async function forceStopVerifiedPid(pid: number): Promise<void> {
  if (!isPidAlive(pid)) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    throw error
  }
  if (await waitForPidExit(pid, 1500)) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    throw error
  }
  await waitForPidExit(pid, 1000)
}

/**
 * Connects directly over the Unix socket to check whether a `herdr-core`
 * daemon is listening. Unlike `hc server status`, this can never auto-start
 * a new daemon when the socket is absent or dead.
 */
async function probeHerdrStatus(
  socketPath: string,
  timeoutMs = 1500,
): Promise<HerdrStatusSnapshot | undefined> {
  const info = lstatSync(socketPath, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isSocket())
    throw Error(`Refusing to probe non-socket path at ${socketPath}`)
  let rpc: PlainHerdrRpc
  try {
    rpc = await PlainHerdrRpc.connect(socketPath, timeoutMs)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return undefined
    throw error
  }
  try {
    return parseStatus(await rpc.call('server.status', {}, timeoutMs))
  } finally {
    rpc.close()
  }
}

async function killAndRemoveTerminals(rpc: PlainHerdrRpc): Promise<number[]> {
  const listed = await rpc
    .call('terminal.list', { all: true }, 2000)
    .catch(() => null)
  const terminals: HerdrTerminalSummary[] =
    isRecord(listed) && Array.isArray(listed.terminals)
      ? listed.terminals
          .filter(isRecord)
          .map((t) => ({
            address: String(t.address ?? ''),
            state: String(t.state ?? ''),
            pid: parsePositivePid(t.pid) ?? null,
          }))
          .filter((t) => t.address.length > 0)
      : []

  const terminalPids: number[] = []
  for (const term of terminals) {
    if (term.state === 'live') {
      if (term.pid) terminalPids.push(term.pid)
      await rpc
        .call('terminal.kill', { terminal: term.address }, 2000)
        .catch(() => {})
    }
  }
  const remainingTerminalPids: number[] = []
  for (const pid of terminalPids) {
    if (!(await waitForPidExit(pid, 3000))) {
      remainingTerminalPids.push(pid)
    }
  }
  for (const term of terminals) {
    await rpc
      .call('terminal.rm', { terminal: term.address }, 2000)
      .catch(() => {})
  }
  return remainingTerminalPids
}

/**
 * Kills and removes all terminals (including `--keep` terminals) on a live
 * `herdr-core` socket over direct JSON-RPC without invoking the `hc` CLI.
 */
export async function killHerdrTerminalsAtSocket(
  socketPath: string,
  expectedPid?: number,
): Promise<void> {
  const info = lstatSync(socketPath, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isSocket())
    throw Error(`Refusing to kill terminals on non-socket path ${socketPath}`)

  let rpc: PlainHerdrRpc
  try {
    rpc = await PlainHerdrRpc.connect(socketPath, 1500)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return
    throw error
  }
  try {
    if (expectedPid !== undefined) {
      const status = parseStatus(await rpc.call('server.status', {}, 1500))
      if (status.pid !== expectedPid) {
        throw Error(
          `Changed herdr-core identity at ${socketPath}: expected pid ${expectedPid}, got ${status.pid}`,
        )
      }
    }
    await killAndRemoveTerminals(rpc)
  } finally {
    rpc.close()
  }
}

/**
 * Cleanly terminates every terminal (including `--keep` terminals) and stops
 * the `herdr-core` daemon bound to `socketPath` over one verified connection.
 * Never invokes the `hc` CLI so it cannot accidentally bootstrap a daemon.
 */
export async function stopHerdrAtSocket(
  socketPath: string,
  expectedPid?: number,
): Promise<HerdrStatusSnapshot | undefined> {
  const info = lstatSync(socketPath, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isSocket())
    throw Error(`Refusing to stop non-socket path at ${socketPath}`)

  let rpc: PlainHerdrRpc
  try {
    rpc = await PlainHerdrRpc.connect(socketPath, 1500)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return undefined
    throw error
  }

  let status: HerdrStatusSnapshot
  let remainingTerminalPids: number[] = []
  try {
    status = parseStatus(await rpc.call('server.status', {}, 1500))
    if (expectedPid !== undefined && status.pid !== expectedPid) {
      throw Error(
        `Changed herdr-core identity at ${socketPath}: expected pid ${expectedPid}, got ${status.pid}`,
      )
    }
    remainingTerminalPids = await killAndRemoveTerminals(rpc)
    await rpc.call('server.stop', {}, 2000).catch(() => {})
  } finally {
    rpc.close()
  }

  // Track continuously-live PIDs only; never re-poll or signal a PID after
  // observing its exit (prevents signaling a later recycled PID).
  let coreAlive = true
  const remainingHolders = new Set(status.holderPids)
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (coreAlive && !isPidAlive(status.pid)) coreAlive = false
    for (const holderPid of [...remainingHolders]) {
      if (!isPidAlive(holderPid)) remainingHolders.delete(holderPid)
    }
    if (
      !coreAlive &&
      remainingHolders.size === 0 &&
      !lstatSync(socketPath, { throwIfNoEntry: false })
    ) {
      break
    }
    await Bun.sleep(25)
  }

  // Only escalate to signals on PIDs verified via the live handshake that never exited.
  if (coreAlive) {
    await forceStopVerifiedPid(status.pid)
    if (isPidAlive(status.pid)) {
      throw Error(`herdr-core pid ${status.pid} still alive at ${socketPath}`)
    }
  }
  for (const holderPid of remainingHolders) {
    await forceStopVerifiedPid(holderPid)
    if (isPidAlive(holderPid)) {
      throw Error(
        `herdr-core holder pid ${holderPid} still alive at ${socketPath}`,
      )
    }
  }
  for (const termPid of remainingTerminalPids) {
    await forceStopVerifiedPid(termPid)
    if (isPidAlive(termPid)) {
      throw Error(
        `herdr-core terminal pid ${termPid} still alive at ${socketPath}`,
      )
    }
  }
  return status
}

const statSafe = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function isInsideRoot(root: string, candidate: string): boolean {
  const normalized = resolve(candidate)
  return normalized === root || normalized.startsWith(`${root}${sep}`)
}

function resolveSocketInsideRoot(root: string, rawSocket: string): string {
  const trimmed = rawSocket.trim()
  if (!trimmed) throw Error(`Empty herdr-core socket path under ${root}`)
  const parent = dirname(trimmed)
  const parentInfo = statSafe(parent)
  const resolved = parentInfo
    ? join(realpathSync(parent), basename(trimmed))
    : resolve(trimmed)
  if (!isInsideRoot(root, resolved)) {
    throw Error(
      `Herdr core socket points outside test root ${root}: ${trimmed}`,
    )
  }
  return resolved
}

export async function settleHerdrStartup(
  socketPath: string,
  stateDir: string,
): Promise<void> {
  const startLock = join(stateDir, 'herdr-core', 'default', 'start.lock')
  const deadline = Date.now() + 1500
  while (
    !statSafe(socketPath) &&
    statSafe(startLock) &&
    Date.now() < deadline
  ) {
    await Bun.sleep(25)
  }
}

/**
 * Reclaims any `herdr-core` daemon tracked in `<root>/hc-runs/*.json` or
 * discovered via `herdr-core` `core.lock` files under `<root>`, reporting every
 * live or abandoned run as a leak so CI fails loudly instead of printing `leaks=0`.
 */
export async function releaseHerdr(
  root: string,
  runId: string,
  report: (line: string) => void,
): Promise<number> {
  let leaks = 0
  const handledSockets = new Set<string>()
  const ledgerDir = join(root, 'hc-runs')
  const ledgerInfo = statSafe(ledgerDir)

  if (ledgerInfo) {
    if (!ledgerInfo.isDirectory() || realpathSync(ledgerDir) !== ledgerDir) {
      throw Error(`Invalid herdr ledger directory at ${ledgerDir}`)
    }
    for (const name of readdirSync(ledgerDir)) {
      if (name.endsWith('.tmp')) continue
      const file = join(ledgerDir, name)
      const fileInfo = statSafe(file)
      if (!fileInfo?.isFile() || realpathSync(file) !== file) {
        throw Error(`Invalid herdr ledger file at ${file}`)
      }
      const record = JSON.parse(readFileSync(file, 'utf8')) as HerdrRunRecord
      if (
        record.runId !== runId ||
        !isInsideRoot(root, record.rootDir) ||
        !isInsideRoot(root, record.stateDir)
      ) {
        throw Error(`Unverified herdr ledger ownership at ${file}`)
      }
      const rootDirInfo = statSafe(record.rootDir)
      if (
        rootDirInfo &&
        (!rootDirInfo.isDirectory() ||
          rootDirInfo.ino !== record.rootInode ||
          realpathSync(record.rootDir) !== record.rootDir)
      ) {
        throw Error(`Changed herdr root directory at ${record.rootDir}`)
      }
      const stateDirInfo = statSafe(record.stateDir)
      if (
        stateDirInfo &&
        (!stateDirInfo.isDirectory() ||
          realpathSync(record.stateDir) !== record.stateDir)
      ) {
        throw Error(`Changed herdr state directory at ${record.stateDir}`)
      }
      const socketPath = resolveSocketInsideRoot(root, record.socketPath)
      if (record.pid === undefined) {
        await settleHerdrStartup(socketPath, record.stateDir)
      }
      const status = await stopHerdrAtSocket(socketPath, record.pid)
      handledSockets.add(socketPath)
      if (
        !status &&
        record.pid !== undefined &&
        Number.isSafeInteger(record.pid) &&
        record.pid > 1 &&
        isPidAlive(record.pid)
      ) {
        // Give an exiting daemon that just unlinked its socket a brief window,
        // then fail closed — never force-signal a PID without root-scoped proof.
        if (!(await waitForPidExit(record.pid, 1500))) {
          throw Error(
            `Cannot verify live herdr-core pid ${record.pid} for missing socket ${socketPath}`,
          )
        }
      }
      if (statSafe(socketPath)) {
        assertSocketOwnership(socketPath)
        rmSync(socketPath, { force: true })
      }
      console.error(
        `[vela-test] leaked herdr-core pid=${status?.pid ?? record.pid ?? 'unknown'} at ${socketPath} (${record.createdAt})`,
      )
      report(
        JSON.stringify({
          leak: true,
          kind: 'herdr-core',
          record,
          reclaimed: true,
        }),
      )
      rmSync(file, { force: true })
      leaks++
    }
  }

  const casesPrefix = `${join(root, 'cases')}${sep}`
  for (const lockPath of new Bun.Glob('**/herdr-core/**/core.lock').scanSync({
    cwd: root,
    absolute: true,
    dot: true,
    onlyFiles: false,
    followSymlinks: false,
  })) {
    if (lockPath.startsWith(casesPrefix)) continue
    const lockInfo = statSafe(lockPath)
    if (!lockInfo?.isFile() || realpathSync(lockPath) !== lockPath) {
      throw Error(`Invalid herdr-core lock at ${lockPath}`)
    }
    const rawSocket = readFileSync(lockPath, 'utf8').trim()
    if (!rawSocket) continue
    const socketPath = resolveSocketInsideRoot(root, rawSocket)
    if (handledSockets.has(socketPath)) continue
    const sockInfo = statSafe(socketPath)
    if (!sockInfo) continue
    if (!sockInfo.isSocket()) {
      throw Error(`Non-socket path referenced by ${lockPath}: ${socketPath}`)
    }
    const status = await probeHerdrStatus(socketPath)
    if (!status) continue
    console.error(
      `[vela-test] leaked untracked herdr-core pid=${status.pid} at ${socketPath}`,
    )
    await stopHerdrAtSocket(socketPath, status.pid)
    handledSockets.add(socketPath)
    report(
      JSON.stringify({
        leak: true,
        kind: 'herdr-core',
        socketPath,
        pid: status.pid,
        reclaimed: true,
      }),
    )
    leaks++
  }

  return leaks
}

function isMatchingOwnedProcess(
  pid: number,
  currentUid: number | undefined,
  prefixes: readonly string[],
): boolean {
  const check = spawnSync('ps', ['-p', String(pid), '-o', 'uid=,command='], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  })
  if (check.error || check.status !== 0) return false
  const parsed = /^\s*(\d+)\s+(.*)$/.exec(check.stdout.trim())
  if (!parsed) return false
  const uid = Number(parsed[1])
  const command = parsed[2]!.trim()
  if (currentUid !== undefined && uid !== currentUid) return false
  return prefixes.some((prefix) => command.includes(prefix))
}

/**
 * POSIX backstop catching any detached process whose command line still points
 * inside this run's unique private `root` (for example, a test that spawned a
 * detached Vela daemon and deleted its scratch directory without stopping it).
 */
export async function releaseDetachedRootProcesses(
  root: string,
  report: (line: string) => void,
): Promise<number> {
  if (process.platform === 'win32') return 0
  const listing = spawnSync('ps', ['-Aww', '-o', 'pid=,ppid=,uid=,command='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (listing.error || listing.status !== 0) {
    const detail =
      listing.error?.message ||
      listing.stderr?.trim() ||
      `exit ${String(listing.status)}`
    throw Error(
      `Failed to inspect detached test processes for ${root}: ${detail}`,
    )
  }

  const currentUid = process.getuid?.()
  const prefixes = [`${root}/`]
  if (root.startsWith('/private/tmp/')) {
    prefixes.push(`${root.slice('/private'.length)}/`)
  }

  const rows: Array<{
    pid: number
    ppid: number
    uid: number
    command: string
  }> = []
  const parentByPid = new Map<number, number>()
  for (const line of listing.stdout.split('\n')) {
    const parsed = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!parsed) continue
    const pid = Number(parsed[1])
    const ppid = Number(parsed[2])
    const uid = Number(parsed[3])
    const command = parsed[4]!.trim()
    if (!Number.isSafeInteger(pid) || pid <= 1) continue
    parentByPid.set(pid, ppid)
    rows.push({ pid, ppid, uid, command })
  }

  const selfAndAncestors = new Set<number>([process.pid, process.ppid])
  let cursor = process.ppid
  while (cursor > 1) {
    const next = parentByPid.get(cursor)
    if (!next || selfAndAncestors.has(next)) break
    selfAndAncestors.add(next)
    cursor = next
  }

  const matches = rows.filter(
    ({ pid, uid, command }) =>
      !selfAndAncestors.has(pid) &&
      (currentUid === undefined || uid === currentUid) &&
      prefixes.some((prefix) => command.includes(prefix)),
  )

  let reclaimed = 0
  for (const { pid, command } of matches) {
    if (!isMatchingOwnedProcess(pid, currentUid, prefixes)) continue
    console.error(`[vela-test] leaked detached process pid=${pid}: ${command}`)
    await forceStopVerifiedPid(pid)
    if (isPidAlive(pid) && isMatchingOwnedProcess(pid, currentUid, prefixes)) {
      throw Error(
        `Detached test process pid ${pid} still alive for ${root}: ${command}`,
      )
    }
    report(
      JSON.stringify({
        leak: true,
        kind: 'detached-process',
        pid,
        command,
        reclaimed: true,
      }),
    )
    reclaimed++
  }

  return reclaimed
}
