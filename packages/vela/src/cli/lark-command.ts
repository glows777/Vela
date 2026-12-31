import {
  lstatSync,
  mkdirSync,
  readFileSync,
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

interface LarkPidRecord {
  pid: number
  startedAt: string
}

function readLarkPidRecord(lockPath: string): LarkPidRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid?: unknown
      startedAt?: unknown
    }
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      }
    }
  } catch {}
  return undefined
}

const LOCK_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(4))

/** Acquires `<agentDir>/lark.pid` atomically, rejecting duplicate live `vela lark` instances and reclaiming stale locks. */
export function acquireLarkPidLock(agentDir: string): () => void {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const lockPath = join(agentDir, LARK_PID_FILENAME)
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
  })

  for (let attempt = 0; attempt < 5; attempt++) {
    assertPrivateFile(lockPath)
    try {
      writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 })
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          const current = readLarkPidRecord(lockPath)
          if (current?.pid === process.pid) {
            rmSync(lockPath, { force: true })
          }
        } catch {}
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = readLarkPidRecord(lockPath)
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(
          `Another vela lark instance is already running for ${agentDir} (pid ${existing.pid}). Stop it before starting a new one.`,
        )
      }
      // Another starter may have created the lock file via O_EXCL milliseconds ago and
      // not yet flushed its PID payload; pause briefly before treating it as stale.
      const stat = lstatSync(lockPath, { throwIfNoEntry: false })
      if (!existing && stat && Date.now() - stat.mtimeMs < 1_000) {
        Atomics.wait(LOCK_RETRY_SIGNAL, 0, 0, 25)
        continue
      }
      rmSync(lockPath, { force: true })
    }
  }

  throw new Error(
    `Could not acquire ${lockPath}: another vela lark process contended for the lock.`,
  )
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
