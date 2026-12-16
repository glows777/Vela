import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultAgentDir } from '../driver/config/paths.ts'
import { entryEnvironment } from '../shared/environment.ts'
import {
  checkConstraints,
  installationCommand,
  type Replacement,
  selectInstallation,
  servicePaths,
} from './installation-launch.ts'
import { registeredService } from './installation-registry.ts'
import { readOwnerRecord } from './owner-lock.ts'
import { daemonOwnerLockPath, ensurePrivateSocketDir } from './paths.ts'
import {
  activeDaemonOwner,
  assertDaemonStopped,
  isPidAlive,
  probeDaemonHello,
  probeReachableDaemon,
  readPidRecord,
  readStartupLog,
  rpcOnce,
  STARTUP_FAILURE,
  sleep,
  verifyDaemonVersion,
} from './probe.ts'
import {
  DAEMON_PROTOCOL_VERSION,
  type DaemonHello,
  type DaemonStatus,
} from './protocol.ts'

const STALE_LOCK_MS = 60_000
const DEFAULT_START_TIMEOUT_MS = 15_000

const TRANSIENT_CALLER_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_API_BASE_URL',
  'OPENAI_API_MODEL_NAME',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'VELA_MODEL',
  'VELA_OFFLINE',
  'VELA_RECORD',
  'VELA_UPDATE_TOKEN',
  'VELA_INSTALLATION_PROOF',
] as const

function stripTransientDaemonEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env }
  for (const key of TRANSIENT_CALLER_ENV_KEYS) {
    delete out[key]
  }
  return out
}

export interface DaemonCommandOverride {
  command: string
  args?: string[]
  env?: Record<string, string | undefined>
}

export interface DaemonLifecycleOptions {
  agentDir?: string
  socketPath?: string
  hostEnv?: Record<string, string | undefined>
  daemonCommand?: DaemonCommandOverride
  appVersion?: string
  protocolVersion?: number
  timeoutMs?: number
}

function extractPreloadArgs(execArgv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!
    if (arg.startsWith('--preload=') || arg.startsWith('-r=')) {
      out.push(arg)
    } else if (arg === '--preload' || arg === '-r') {
      const next = execArgv[i + 1]
      if (next !== undefined) {
        out.push(arg, next)
        i += 1
      }
    }
  }
  return out
}

/**
 * Resolves the child command `[bin, ...args]` to launch `vela daemon run`.
 * Supports source (`cli/main.ts`), built `dist/cli/main.js`, and single-file test bundles.
 */
function resolveDaemonSpawnCommand(agentDir: string): {
  command: string
  args: string[]
} {
  const preloads = extractPreloadArgs(process.execArgv)
  const here = dirname(fileURLToPath(import.meta.url))
  const siblingExt = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  const candidate = join(here, '..', 'cli', `main${siblingExt}`)
  if (existsSync(candidate)) {
    return {
      command: process.execPath,
      args: [...preloads, candidate, '--agent-dir', agentDir, 'daemon', 'run'],
    }
  }
  const argvEntry = process.argv[1]
  if (argvEntry && existsSync(argvEntry)) {
    return {
      command: process.execPath,
      args: [...preloads, argvEntry, '--agent-dir', agentDir, 'daemon', 'run'],
    }
  }
  throw new Error('Unable to locate Vela CLI entry to start daemon')
}

function readLaunchLock(
  lockPath: string,
): { pid?: number; instanceId?: string } | undefined {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim()
    if (!raw) return undefined
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { pid?: unknown; instanceId?: unknown }
      return {
        ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
        ...(typeof parsed.instanceId === 'string'
          ? { instanceId: parsed.instanceId }
          : {}),
      }
    }
    const holderPid = Number.parseInt(raw, 10)
    return Number.isInteger(holderPid) ? { pid: holderPid } : undefined
  } catch {
    return undefined
  }
}

async function acquireLock(
  lockPath: string,
  timeoutMs: number,
): Promise<() => void> {
  const deadline = Date.now() + timeoutMs
  const lockId = randomUUID()
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  for (;;) {
    const tmpPath = `${lockPath}.${process.pid}.${lockId}.tmp`
    try {
      const fd = openSync(
        tmpPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      )
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, instanceId: lockId }))
      } finally {
        closeSync(fd)
      }
      linkSync(tmpPath, lockPath)
      return () => {
        const current = readLaunchLock(lockPath)
        if (!current?.instanceId || current.instanceId === lockId) {
          rmSync(lockPath, { force: true })
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      let stale = false
      try {
        const st = statSync(lockPath)
        const holder = readLaunchLock(lockPath)
        if (
          holder?.pid === undefined ||
          !Number.isInteger(holder.pid) ||
          !isPidAlive(holder.pid)
        ) {
          stale = true
        } else if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          stale = true
        }
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') continue
      }
      if (stale) {
        rmSync(lockPath, { force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for daemon launch lock: ${lockPath}`)
      }
      await sleep(50)
    } finally {
      rmSync(tmpPath, { force: true })
    }
  }
}

type DaemonExitOutcome = 'exited' | 'replaced' | 'timeout'

async function waitForDaemonExit(
  socketPath: string,
  pidPath: string,
  expected: DaemonHello,
  timeoutMs: number,
  ownerPath: string,
): Promise<DaemonExitOutcome> {
  const { pid, instanceId: expectedInstanceId } = expected
  const sameProcess = pid === process.pid
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const currentHello = await probeDaemonHello(socketPath, 200)
    if (
      currentHello &&
      expectedInstanceId &&
      currentHello.instanceId &&
      currentHello.instanceId !== expectedInstanceId
    ) {
      // A newer daemon instance has already replaced the target.
      return 'replaced'
    }
    const currentPidRecord = readPidRecord(pidPath)
    if (
      currentPidRecord?.instanceId &&
      expectedInstanceId &&
      currentPidRecord.instanceId !== expectedInstanceId
    ) {
      return 'replaced'
    }
    const pidMatchesExpected =
      pid !== undefined &&
      isPidAlive(pid) &&
      (!expectedInstanceId ||
        !currentPidRecord?.instanceId ||
        currentPidRecord.instanceId === expectedInstanceId)
    const alive = sameProcess
      ? currentHello !== undefined
      : Boolean(currentHello) || pidMatchesExpected
    if (!alive) return 'exited'
    await sleep(50)
  }
  const currentPidRecord = readPidRecord(pidPath)
  const currentOwnerRecord = readOwnerRecord(ownerPath)
  const ownerVerified =
    currentOwnerRecord?.pid === pid &&
    (!expectedInstanceId ||
      currentOwnerRecord?.instanceId === expectedInstanceId)
  const safeToSignal =
    !sameProcess &&
    pid !== undefined &&
    isPidAlive(pid) &&
    ownerVerified &&
    (!expectedInstanceId ||
      !currentPidRecord?.instanceId ||
      currentPidRecord.instanceId === expectedInstanceId)
  if (safeToSignal) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
    const killDeadline = Date.now() + 2000
    while (Date.now() < killDeadline && isPidAlive(pid)) {
      await sleep(50)
    }
    return !isPidAlive(pid) ? 'exited' : 'timeout'
  }
  return (await probeDaemonHello(socketPath, 200)) === undefined
    ? 'exited'
    : 'timeout'
}

// An already connected client must never undo a newer client's refresh on reconnect.
let connectedDev = false
function staleDevBuild(hello: DaemonHello) {
  const entry = entryEnvironment
  if (entry?.name !== 'Vela Dev') return false
  // The same core can be started from source, dist or Vite. Compare the
  // additional bundle digest only when both peers have that artifact.
  const [local, artifact] = entry.build!.split('/')
  const [running, bundle] = (hello.build ?? '').split('/')
  return local !== running || Boolean(artifact && bundle && artifact !== bundle)
}

export function verifyDevBuild(hello: DaemonHello) {
  if (staleDevBuild(hello))
    throw Error(
      'Vela Dev service build changed to ' +
        hello.build +
        '. Reopen this client to use the current build.',
    )
  if (entryEnvironment?.name === 'Vela Dev') connectedDev = true
}

/** Reuse a compatible owner. Only an absent daemon permits a cold start. */
export async function ensureDaemonRunning(
  options: DaemonLifecycleOptions = {},
): Promise<DaemonHello> {
  return launchDaemon(options)
}

export async function launchDaemon(
  options: DaemonLifecycleOptions,
  replacement?: Replacement,
): Promise<DaemonHello> {
  // vela-boundary: allow
  const rawHostEnv = options.hostEnv ?? process.env
  const hostEnv = stripTransientDaemonEnv(rawHostEnv)
  const agentDir = options.agentDir ?? defaultAgentDir(rawHostEnv)
  const hasExplicitSocket = Boolean(
    options.socketPath ?? rawHostEnv.VELA_DAEMON_SOCKET,
  )
  const paths = servicePaths(agentDir, options.socketPath, rawHostEnv)
  const timeoutMs = options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS
  const discover = async (remainingMs = timeoutMs) => {
    const hello = await probeReachableDaemon(
      paths,
      hasExplicitSocket,
      remainingMs,
    )
    if (hello) verifyDaemonVersion(hello, options)
    return hello
  }
  const existing = await discover()
  if (existing && !staleDevBuild(existing)) return existing
  if (existing && connectedDev) verifyDevBuild(existing)

  const release = await acquireLock(paths.lockPath, timeoutMs)
  let logFd: number | undefined
  try {
    const ownerDeadline = Date.now() + timeoutMs
    for (;;) {
      const hello = await discover()
      if (hello) {
        if (!staleDevBuild(hello)) return hello
        if (connectedDev) verifyDevBuild(hello)
        const { busy, stopping } = await rpcOnce<{
          busy?: string
          stopping?: boolean
        }>(
          hello.socketPath,
          'dev.refresh',
          { instance: hello.instanceId },
          timeoutMs,
        )
        if (!stopping)
          throw Error(
            'Vela Dev build ' +
              entryEnvironment?.build +
              ' pending. Service ' +
              hello.build +
              ' has ' +
              (busy ?? 'active work') +
              '. Retry after it finishes.',
          )
        while (activeDaemonOwner(paths)?.instanceId === hello.instanceId) {
          if (Date.now() >= ownerDeadline)
            throw Error(
              'Vela Dev is still shutting down. Retry after it exits.',
            )
          await sleep(50)
        }
        continue
      }
      const owner = activeDaemonOwner(paths)
      if (!owner) break
      const record = readPidRecord(paths.pidPath)
      if (
        record?.instanceId === owner.instanceId ||
        Date.now() >= ownerDeadline
      ) {
        // A foreground server can finish binding between discovery and the owner read.
        const ready = await discover()
        if (ready) {
          verifyDevBuild(ready)
          return ready
        }
        throw new Error(
          `Vela daemon owner (pid ${owner.pid}) is active, but socket ${paths.socketPath} is unavailable. Check VELA_DAEMON_SOCKET and ${paths.logPath}.`,
        )
      }
      await sleep(50)
    }

    const installation = selectInstallation(paths, replacement)
    if (installation)
      checkConstraints(
        installation,
        options.appVersion,
        options.protocolVersion,
        replacement?.protocolVersion ?? DAEMON_PROTOCOL_VERSION,
      )
    // Only the server holding daemon.owner can reclaim a stale socket.
    mkdirSync(paths.agentDir, { recursive: true, mode: 0o700 })
    ensurePrivateSocketDir(paths.socketPath)
    logFd = openSync(paths.logPath, 'a+', 0o600)
    const logStart = fstatSync(logFd).size
    const childEnv: NodeJS.ProcessEnv = {
      ...hostEnv,
      ...(!installation ? options.daemonCommand?.env : {}),
    }
    // A managed launch still needs Desktop's explicit offline test model. Never
    // forward an arbitrary command environment into a registered installation.
    const fixture = options.daemonCommand?.env?.VELA_MODEL
    if (
      installation?.kind === 'desktop' &&
      installation.executable === options.daemonCommand?.command &&
      (fixture === 'mock' || fixture?.startsWith('faux:'))
    ) {
      childEnv.VELA_MODEL = fixture
    }
    delete childEnv.VELA_UPDATE_TOKEN
    childEnv.VELA_INSTALLATION_PROOF = 'transient'
    if (options.socketPath) childEnv.VELA_DAEMON_SOCKET = options.socketPath
    const { command, args } = installation
      ? installationCommand(paths, installation, childEnv, replacement)
      : options.daemonCommand
        ? {
            command: options.daemonCommand.command,
            args: [
              ...(options.daemonCommand.args ?? []),
              '--agent-dir',
              paths.agentDir,
            ],
          }
        : resolveDaemonSpawnCommand(paths.agentDir)
    let childExited:
      | { code: number | null; signal: NodeJS.Signals | null }
      | undefined
    let spawnError: Error | undefined
    const child = spawn(command, args, {
      detached: true,
      ...(installation ? { cwd: installation.root } : {}),
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
    })
    child.on('error', (error) => {
      spawnError = error
    })
    child.on('exit', (code, signal) => {
      childExited = { code, signal }
    })
    child.unref()

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (spawnError) break
      const hello = await discover(deadline - Date.now())
      if (hello) {
        verifyDevBuild(hello)
        if (!installation || hello.pid !== child.pid) return hello
        const record = registeredService(paths.agentDir, Boolean(replacement))
        if (
          record &&
          record.instanceId === hello.instanceId &&
          record.owner.fingerprint === installation.fingerprint &&
          record.protocolVersion === hello.protocolVersion &&
          hello.appVersion === installation.version &&
          hello.socketPath === paths.socketPath
        ) {
          return hello
        }
      }
      if (childExited || spawnError) break
      await sleep(50)
    }
    if (spawnError) {
      throw new Error(
        `Failed to spawn Vela daemon (${command}): ${spawnError.message}`,
      )
    }
    const output = readStartupLog(logFd, logStart)
    if (childExited) {
      const lines = output.split('\n')
      const fatal = lines.findLastIndex((line) =>
        line.startsWith(STARTUP_FAILURE),
      )
      if (fatal !== -1) throw new Error(lines.slice(fatal).join('\n'))
    }
    const reason = childExited
      ? `exited with code ${childExited.code ?? childExited.signal}`
      : `did not become ready within ${timeoutMs}ms`
    throw new Error(
      `Vela daemon ${reason} (socket: ${paths.socketPath})${output ? `\n${output}` : ''}`,
    )
  } finally {
    if (logFd !== undefined) closeSync(logFd)
    release()
  }
}

export async function startDaemon(
  options: DaemonLifecycleOptions = {},
): Promise<DaemonHello> {
  return ensureDaemonRunning(options)
}

export async function stopDaemon(
  options: DaemonLifecycleOptions = {},
): Promise<boolean> {
  // vela-boundary: allow
  const hostEnv = options.hostEnv ?? process.env
  const agentDir = options.agentDir ?? defaultAgentDir(hostEnv)
  const hasExplicitSocket = Boolean(
    options.socketPath ?? hostEnv.VELA_DAEMON_SOCKET,
  )
  const paths = servicePaths(agentDir, options.socketPath, hostEnv)
  const ownerPath = daemonOwnerLockPath(paths.agentDir)
  const hello = await probeReachableDaemon(
    paths,
    hasExplicitSocket,
    options.timeoutMs ?? 5000,
  )
  if (!hello) {
    const ownerRecord = activeDaemonOwner(paths)
    if (ownerRecord) {
      throw new Error(
        `Cannot verify Vela daemon owner (pid ${ownerRecord.pid}) at ${paths.socketPath}. Check VELA_DAEMON_SOCKET before stopping the service.`,
      )
    }
    if (existsSync(paths.pidPath)) rmSync(paths.pidPath, { force: true })
    return false
  }
  const { socketPath: targetSocketPath, pid, instanceId } = hello
  try {
    await rpcOnce(targetSocketPath, 'daemon.stop', undefined, 5000)
  } catch {
    // The daemon may have exited before acknowledging the request.
  }
  const outcome = await waitForDaemonExit(
    targetSocketPath,
    paths.pidPath,
    hello,
    options.timeoutMs ?? 30_000,
    ownerPath,
  )
  if (outcome === 'timeout') {
    throw new Error(
      `Failed to stop Vela daemon (pid ${pid ?? 'unknown'}, socket: ${targetSocketPath})`,
    )
  }
  const latestOwner = readOwnerRecord(ownerPath)
  const latestOwnerAlive =
    latestOwner?.pid !== undefined && isPidAlive(latestOwner.pid)
  const replacedByNewOwner =
    latestOwnerAlive &&
    (!instanceId ||
      !latestOwner.instanceId ||
      latestOwner.instanceId !== instanceId)
  const latestPid = readPidRecord(paths.pidPath)
  // The server owns socket cleanup. A new listener may already be bound here.
  if (
    existsSync(paths.pidPath) &&
    !replacedByNewOwner &&
    (!instanceId ||
      !latestPid?.instanceId ||
      latestPid.instanceId === instanceId)
  ) {
    rmSync(paths.pidPath, { force: true })
  }
  return true
}

export async function getDaemonStatus(
  options: DaemonLifecycleOptions = {},
): Promise<DaemonStatus> {
  // vela-boundary: allow
  const hostEnv = options.hostEnv ?? process.env
  const agentDir = options.agentDir ?? defaultAgentDir(hostEnv)
  const hasExplicitSocket = Boolean(
    options.socketPath ?? hostEnv.VELA_DAEMON_SOCKET,
  )
  const paths = servicePaths(agentDir, options.socketPath, hostEnv)
  const hello = await probeReachableDaemon(
    paths,
    hasExplicitSocket,
    options.timeoutMs ?? 5000,
  )
  if (!hello) {
    assertDaemonStopped(paths)
    return {
      running: false,
      logPath: paths.logPath,
      agentDir: paths.agentDir,
      socketPath: paths.socketPath,
    }
  }
  const targetSocketPath = hello.socketPath
  try {
    return await rpcOnce<DaemonStatus>(
      targetSocketPath,
      'daemon.status',
      undefined,
      options.timeoutMs ?? 5000,
    )
  } catch {
    return {
      running: true,
      logPath: paths.logPath,
      agentDir: paths.agentDir,
      socketPath: targetSocketPath,
      pid: hello.pid,
      protocolVersion: hello.protocolVersion,
      appVersion: hello.appVersion,
      environment: hello.environment,
      build: hello.build,
      startedAt: hello.startedAt,
      uptimeMs: Math.max(0, Date.now() - Date.parse(hello.startedAt)),
    }
  }
}
