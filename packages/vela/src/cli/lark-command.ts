import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { LarkHost, startConfigWatcher } from '../lark/host.ts'
import type { LarkTransport } from '../lark/transport.ts'
import { createRuntime } from '../runtime-sdk.ts'
import { assertPrivateFile, recordEnvironment } from '../shared/environment.ts'
import { errorMessage, type VelaLogger } from '../shared/logger.ts'
import { isPidAlive } from '../shared/process.ts'

export const LARK_PID_FILENAME = 'lark.pid'
const LARK_LOCK_GUARD_DIR = '.lark.pid.lock'
const LOCK_GUARD_TIMEOUT_MS = 5_000
const LOCK_GUARD_STALE_MS = 5_000

interface LarkPidRecord {
  pid: number
  token?: string
  startedAt: string
}

function readLarkPidRecord(lockPath: string): LarkPidRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid?: unknown
      token?: unknown
      startedAt?: unknown
    }
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        pid: parsed.pid,
        token: typeof parsed.token === 'string' ? parsed.token : undefined,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      }
    }
  } catch {}
  return undefined
}

const LOCK_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(4))

function withLarkLockGuard<T>(agentDir: string, fn: () => T): T {
  const guardDir = join(agentDir, LARK_LOCK_GUARD_DIR)
  const deadline = Date.now() + LOCK_GUARD_TIMEOUT_MS
  for (;;) {
    assertPrivateFile(guardDir)
    try {
      mkdirSync(guardDir, { mode: 0o700 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const stat = lstatSync(guardDir, { throwIfNoEntry: false })
      if (stat && Date.now() - stat.mtimeMs > LOCK_GUARD_STALE_MS) {
        const tombstone = join(
          agentDir,
          `.lark.pid.stale.${process.pid}.${randomUUID()}`,
        )
        try {
          renameSync(guardDir, tombstone)
          rmSync(tombstone, { recursive: true, force: true })
          continue
        } catch {}
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(
          `Could not acquire ${join(agentDir, LARK_PID_FILENAME)}: another vela lark process contended for the lock.`,
        )
      }
      Atomics.wait(
        LOCK_RETRY_SIGNAL,
        0,
        0,
        Math.min(remaining, 15 + Math.floor(Math.random() * 15)),
      )
    }
  }
  try {
    return fn()
  } finally {
    try {
      rmSync(guardDir, { recursive: true, force: true })
    } catch {}
  }
}

/** Acquires `<agentDir>/lark.pid` atomically, serializing stale-lock reclamation across processes. */
export function acquireLarkPidLock(agentDir: string): () => void {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const lockPath = join(agentDir, LARK_PID_FILENAME)
  const token = randomUUID()
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  })

  withLarkLockGuard(agentDir, () => {
    assertPrivateFile(lockPath)
    const existing = readLarkPidRecord(lockPath)
    if (existing && isPidAlive(existing.pid)) {
      throw new Error(
        `Another vela lark instance is already running for ${agentDir} (pid ${existing.pid}). Stop it before starting a new one.`,
      )
    }
    const stagingPath = join(agentDir, `.lark.pid.${process.pid}.${token}.tmp`)
    try {
      writeFileSync(stagingPath, payload, { flag: 'wx', mode: 0o600 })
      renameSync(stagingPath, lockPath)
    } catch (error) {
      try {
        rmSync(stagingPath, { force: true })
      } catch {}
      throw error
    }
  })

  let released = false
  return () => {
    if (released) return
    released = true
    try {
      withLarkLockGuard(agentDir, () => {
        const current = readLarkPidRecord(lockPath)
        if (current?.pid === process.pid && current.token === token) {
          rmSync(lockPath, { force: true })
        }
      })
    } catch {}
  }
}

export interface RunLarkCommandOptions {
  agentDir: string
  hostEnv: Record<string, string | undefined>
  logger: VelaLogger
  transport?: LarkTransport
  configPollMs?: number
  registerSignalHandlers?: boolean
  signal?: AbortSignal
  onReady?: (info: { pid: number; agentDir: string }) => void
}

function hasLarkEnv(env: Record<string, string | undefined>): boolean {
  return Boolean(
    env.LARK_APP_ID?.trim() ||
      env.LARK_APP_SECRET?.trim() ||
      env.LARK_OWNERS?.trim(),
  )
}

/** Runs the standalone foreground `vela lark` host with single-instance lock, hot config reload, and graceful shutdown. */
export async function runLarkCommand(
  options: RunLarkCommandOptions,
): Promise<number> {
  const { agentDir, hostEnv, logger } = options
  const releaseLock = acquireLarkPidLock(agentDir)
  let watcher: { checkNow: () => Promise<void>; stop: () => void } | undefined
  let larkHost: LarkHost | undefined
  let runtime: ReturnType<typeof createRuntime> | undefined
  let shutdownPromise: Promise<void> | undefined
  const signalListeners: Array<[NodeJS.Signals, () => void]> = []
  let abortListener: (() => void) | undefined

  const removeListeners = () => {
    for (const [sig, fn] of signalListeners.splice(0)) {
      process.off(sig, fn)
    }
    if (abortListener && options.signal) {
      options.signal.removeEventListener('abort', abortListener)
      abortListener = undefined
    }
  }

  const shutdown = () => {
    shutdownPromise ??= (async () => {
      watcher?.stop()
      await larkHost?.stop().catch(() => {})
      await runtime?.dispose().catch(() => {})
      releaseLock()
    })()
    return shutdownPromise
  }

  try {
    recordEnvironment()
    runtime = createRuntime({
      agentDir,
      hostEnv,
      logger,
      onLarkConfigReloaded: (cfg) => larkHost?.sync(cfg),
      onChannelEnabledChange: (name, enabled) =>
        name === 'lark' ? larkHost?.onEnabledChanged(enabled) : undefined,
      getKnownChannelInfo: () =>
        larkHost?.knownChannelInfo() ?? { names: [], errors: new Map() },
    })

    const initialConfig = runtime.getLarkConfig()
    if (
      initialConfig.lark === undefined &&
      initialConfig.larkError === undefined &&
      !hasLarkEnv(hostEnv) &&
      !options.transport
    ) {
      throw new Error(
        `Lark is not configured in ${join(agentDir, 'config.json')}. Run "vela setup lark" or set LARK_APP_ID and LARK_APP_SECRET.`,
      )
    }

    larkHost = new LarkHost(runtime, {
      agentDir,
      hostEnv,
      logger,
      transport: options.transport,
    })

    await runtime.ready()
    await larkHost.sync(initialConfig, true)
    await runtime.recover()

    watcher = startConfigWatcher(
      agentDir,
      () => runtime!.reloadConfig(),
      options.configPollMs ?? 1000,
      (error) => {
        logger.warn(`[lark] Config reload failed: ${errorMessage(error)}`)
      },
    )

    let resolveStopped!: () => void
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve
    })

    const requestStop = (signalCode?: number) => {
      if (shutdownPromise) {
        releaseLock()
        if (signalCode !== undefined) process.exit(signalCode)
        return
      }
      void shutdown().finally(() => resolveStopped())
    }

    if (options.registerSignalHandlers !== false) {
      for (const [sig, code] of [
        ['SIGINT', 130],
        ['SIGTERM', 143],
      ] as const) {
        const handler = () => requestStop(code)
        signalListeners.push([sig, handler])
        process.on(sig, handler)
      }
    }

    if (options.signal) {
      if (options.signal.aborted) {
        requestStop()
      } else {
        abortListener = () => requestStop()
        options.signal.addEventListener('abort', abortListener, { once: true })
      }
    }

    logger.info(
      `[lark] Vela Lark host running (pid ${process.pid}, agentDir ${agentDir})`,
    )
    options.onReady?.({ pid: process.pid, agentDir })

    await stopped
    return 0
  } finally {
    removeListeners()
    await shutdown()
  }
}
