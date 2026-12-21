import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { defaultAgentDir } from '../driver/config/paths.ts'
import type { LarkTransport } from '../lark/transport.ts'
import { createRuntime, type LocalVelaRuntime } from '../runtime-sdk.ts'
import type { DocsPaths } from '../shared/docs-paths.ts'
import { entryEnvironment, recordEnvironment } from '../shared/environment.ts'
import {
  errorMessage,
  silentLogger,
  type VelaLogger,
} from '../shared/logger.ts'
import type { ModelInput } from '../shared/provider-types.ts'
import { registerBuiltinExtensionHostModules } from './extension-host.ts'
import { prepareRegistration } from './installation-registry.ts'
import { DaemonLarkHost } from './lark-host.ts'
import {
  acquireOwnerLock,
  DaemonAlreadyRunningError,
  readOwnerRecord,
} from './owner-lock.ts'
import {
  assertSocketOrMissing,
  daemonOwnerLockPath,
  ensurePrivateSocketDir,
  removeStaleSocketFile,
  resolveDaemonPaths,
} from './paths.ts'
import { activeDaemonOwner, probeReachableDaemon } from './probe.ts'
import {
  createNdjsonParser,
  DAEMON_PROTOCOL_VERSION,
  type DaemonHello,
  getAppVersion,
  safeWriteWire,
  serializeError,
} from './protocol.ts'
import {
  type ConnectedClient,
  createDaemonHandlers,
  stopDaemonJobs,
} from './server-handlers.ts'
import {
  abortClientOps,
  closeIpcServer,
  DAEMON_SHUTDOWN_DEADLINE_MS,
  stopQuietly,
  withShutdownDeadline,
} from './server-teardown.ts'
import { resolveSettingsOwnerHooks } from './settings-discovery.ts'
import { updateGate } from './update-gate.ts'
import {
  DaemonWebhooksHost,
  startDaemonConfigWatcher,
} from './webhooks-host.ts'

declare const __VELA_APP_VERSION__: string | undefined

export { DaemonAlreadyRunningError }

export interface StartDaemonServerOptions {
  /** @internal Supply a disposable sandbox registry for daemon integration tests. */
  environments?: import('../runtime/environments.ts').EnvironmentRegistry
  /** @internal Override the shutdown and failed-startup cleanup deadline in ms. */
  shutdownDeadlineMs?: number
  agentDir?: string
  socketPath?: string
  hostEnv?: Record<string, string | undefined>
  logger?: VelaLogger
  appVersion?: string
  protocolVersion?: number
  registerSignalHandlers?: boolean
  enableWebhooks?: boolean
  enableLark?: boolean
  defaultModel?: ModelInput
  docs?: DocsPaths | false
  larkTransport?: LarkTransport
  onCreateLarkTransport?: (info: {
    appId?: string
    appSecret?: string
  }) => LarkTransport | undefined
  onCreateLarkDiscoveryTransport?: () => Promise<LarkTransport | undefined>
  onVerifyLarkCredentials?: (appId: string, appSecret: string) => Promise<void>
  onClosed?: (reason: string) => void
}

export interface DaemonServerHandle {
  readonly agentDir: string
  readonly socketPath: string
  readonly pidPath: string
  readonly startedAt: string
  readonly hello: DaemonHello
  readonly runtime: LocalVelaRuntime
  close(reason?: string): Promise<void>
}

const safeWrite = safeWriteWire
const MAX_PRECANCEL_ENTRIES = 256

function addBounded(set: Set<number>, value: number): void {
  if (set.size >= MAX_PRECANCEL_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

function readConfigStatSig(agentDir: string): string {
  try {
    const st = statSync(join(agentDir, 'config.json'))
    return `${st.ino}:${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

/**
 * Starts the single-writer local daemon holding `createRuntime()` and listening
 * on `<agentDir>/vela-ipc.sock` (or fallback socket / Windows named pipe).
 */
export async function startDaemonServer(
  options: StartDaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  registerBuiltinExtensionHostModules({ startDaemonServer })
  // vela-boundary: allow
  const endpointEnv = options.hostEnv ?? process.env
  const hostEnv = options.hostEnv ?? {}
  const logger = options.logger ?? silentLogger
  const rawAgentDir = options.agentDir ?? defaultAgentDir(endpointEnv)
  const paths = resolveDaemonPaths(rawAgentDir, options.socketPath, endpointEnv)

  mkdirSync(paths.agentDir, { recursive: true, mode: 0o700 })
  assertSocketOrMissing(paths.socketPath)
  if (activeDaemonOwner(paths))
    throw new DaemonAlreadyRunningError(paths.socketPath)
  const isolated = entryEnvironment && entryEnvironment.name !== 'Vela'
  const instanceId = randomUUID()
  const ownerLockPath = daemonOwnerLockPath(paths.agentDir)
  const releaseOwner = acquireOwnerLock(
    ownerLockPath,
    instanceId,
    paths.socketPath,
  )

  let register: ReturnType<typeof prepareRegistration>
  let runtime: LocalVelaRuntime
  let webhooksHost: DaemonWebhooksHost | undefined
  let larkHost: DaemonLarkHost | undefined
  let initialConfigSig = 'missing'
  try {
    register = prepareRegistration(paths, endpointEnv, instanceId)
    ensurePrivateSocketDir(paths.socketPath)
    const inode = () =>
      process.platform === 'win32'
        ? undefined
        : lstatSync(paths.socketPath, { throwIfNoEntry: false })?.ino
    const before = inode()
    const existing = await probeReachableDaemon(
      paths,
      Boolean(options.socketPath ?? endpointEnv.VELA_DAEMON_SOCKET),
    )
    if (existing) throw new DaemonAlreadyRunningError(existing.socketPath)
    if (before !== undefined && inode() === before) {
      removeStaleSocketFile(paths.socketPath)
    }

    recordEnvironment()
    if (!isolated && options.enableWebhooks !== false) {
      webhooksHost = new DaemonWebhooksHost(
        (event, defaultTarget) =>
          runtime.ingestWebhookEvent(event, defaultTarget),
        logger,
      )
    }

    initialConfigSig = readConfigStatSig(paths.agentDir)
    runtime = createRuntime({
      environments: options.environments,
      agentDir: paths.agentDir,
      hostEnv,
      ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
      ...(options.docs !== undefined ? { docs: options.docs } : {}),
      logger,
      onConfigReloaded: webhooksHost
        ? (cfg) => webhooksHost!.sync(cfg, true)
        : undefined,
      onLarkConfigReloaded:
        options.enableLark !== false
          ? (cfg) => larkHost?.sync(cfg, false)
          : undefined,
      onChannelEnabledChange:
        options.enableLark !== false
          ? (name, enabled) =>
              name === 'lark' ? larkHost?.onEnabledChanged(enabled) : undefined
          : undefined,
      getKnownChannelInfo: () => larkHost?.knownChannelInfo() ?? {},
      isLarkLoaded: () =>
        Boolean(larkHost?.isConfigured() && !larkHost.configError()),
      getLarkConfigError: () => larkHost?.configError(),
      onPauseLarkForDiscovery: () =>
        larkHost?.pauseForDiscovery() ?? Promise.resolve(),
      onResumeLarkFromDiscovery: () =>
        larkHost?.resumeFromDiscovery() ?? Promise.resolve(),
      onCreateLarkDiscoveryTransport: options.onCreateLarkDiscoveryTransport,
      onVerifyLarkCredentials: options.onVerifyLarkCredentials,
    })
    if (options.enableLark !== false) {
      larkHost = new DaemonLarkHost(runtime, {
        agentDir: paths.agentDir,
        hostEnv,
        logger,
        transport: options.larkTransport,
        createTransport: options.onCreateLarkTransport,
      })
    }
  } catch (error) {
    await larkHost?.stop().catch(() => {})
    await webhooksHost?.stop().catch(() => {})
    releaseOwner()
    throw error
  }

  const startedAt = new Date().toISOString()
  const startedAtMs = Date.now()
  const protocolVersion = options.protocolVersion ?? DAEMON_PROTOCOL_VERSION
  const appVersion = options.appVersion ?? getAppVersion()
  const hello: DaemonHello = {
    environment: entryEnvironment?.name,
    build:
      entryEnvironment?.build ??
      (typeof __VELA_APP_VERSION__ === 'string'
        ? `Desktop ${__VELA_APP_VERSION__}`
        : undefined),
    protocolVersion,
    appVersion,
    pid: process.pid,
    instanceId,
    agentDir: paths.agentDir,
    startedAt,
    socketPath: paths.socketPath,
  }

  const clients = new Set<ConnectedClient>()
  const sessionOverrideOwners = new Map<string, ConnectedClient>()
  const sessionConfigureQueues = new Map<string, Promise<void>>()
  const serializeSessionConfigure = <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = sessionConfigureQueues.get(sessionId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(fn)
    const tail = run.then(
      () => {},
      () => {},
    )
    sessionConfigureQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (sessionConfigureQueues.get(sessionId) === tail) {
        sessionConfigureQueues.delete(sessionId)
      }
    })
    return run
  }
  const shutdownDeadlineMs =
    options.shutdownDeadlineMs ?? DAEMON_SHUTDOWN_DEADLINE_MS
  let nextPromptId = 1
  let isClosing = false
  let closing: Promise<void> | undefined
  let didBindSocket = false
  let boundSocketIno: number | undefined
  let ownershipReleased = false
  const finalizeOwnership = () => {
    if (ownershipReleased) return
    ownershipReleased = true
    const pidInfo = readOwnerRecord(paths.pidPath)
    const currentSocketIno = (() => {
      try {
        return lstatSync(paths.socketPath).ino
      } catch {
        return undefined
      }
    })()
    const ownerUnchanged =
      didBindSocket &&
      (!pidInfo?.instanceId || pidInfo.instanceId === instanceId)
    if (
      ownerUnchanged &&
      boundSocketIno !== undefined &&
      currentSocketIno === boundSocketIno
    ) {
      removeStaleSocketFile(paths.socketPath)
    }
    if (
      ownerUnchanged &&
      (currentSocketIno === undefined || currentSocketIno === boundSocketIno)
    ) {
      rmSync(paths.pidPath, { force: true })
    }
    releaseOwner()
  }
  let signalHandlersAttached = false
  let configWatcher: ReturnType<typeof startDaemonConfigWatcher> | undefined

  const onSigHup = () => {
    if (isClosing) return
    void gate.reload().catch((err) => {
      logger.warn(
        `[daemon] SIGHUP config reload failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }
  const forceExitOnSecondSignal = (sig: 'SIGINT' | 'SIGTERM'): never => {
    logger.warn(`[daemon] Received second ${sig} during shutdown; forcing exit`)
    try {
      finalizeOwnership()
    } catch {}
    // vela-boundary: allow
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  const handleSignalClose = (sig: 'SIGINT' | 'SIGTERM') => {
    void close(sig).catch((error) => {
      logger.warn(
        `[daemon] ${sig} shutdown timed out or failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      options.onClosed?.('shutdown_timeout')
    })
  }
  const onSigInt = () => {
    if (isClosing) forceExitOnSecondSignal('SIGINT')
    handleSignalClose('SIGINT')
  }
  const onSigTerm = () => {
    if (isClosing) forceExitOnSecondSignal('SIGTERM')
    handleSignalClose('SIGTERM')
  }

  const close = (reason = 'dispose'): Promise<void> => {
    if (closing) return closing
    isClosing = true
    closing = (async () => {
      configWatcher?.stop()
      unsubEvents()
      unsubDeltas()
      unsubLiveState()
      unsubChannels()
      await closeIpcServer(server, clients, sessionOverrideOwners)
      const stopServices = (async () => {
        try {
          await larkHost?.stop().catch(() => {})
          await webhooksHost?.stop().catch(() => {})
          if (reason !== 'update') await stopDaemonJobs(runtime)
          await runtime.dispose()
        } finally {
          if (signalHandlersAttached) {
            signalHandlersAttached = false
            process.off('SIGHUP', onSigHup)
            process.off('SIGINT', onSigInt)
            process.off('SIGTERM', onSigTerm)
          }
          finalizeOwnership()
        }
      })()
      if (reason === 'update') {
        await stopServices
        options.onClosed?.(reason)
        return
      }
      await withShutdownDeadline(stopServices, shutdownDeadlineMs, () => {
        logger.warn(
          `[daemon] Shutdown exceeded ${shutdownDeadlineMs}ms deadline while runtime disposal continues`,
        )
        return new Error(
          `Timed out waiting for Vela daemon shutdown after ${shutdownDeadlineMs}ms`,
        )
      })
      options.onClosed?.(reason)
    })()
    return closing
  }

  const unsubEvents = runtime.events.subscribe((event) => {
    for (const c of clients) {
      if (c.subEvents) safeWrite(c.socket, { type: 'event', event })
    }
  })
  const unsubDeltas = runtime.events.subscribeDeltas((delta) => {
    for (const c of clients) {
      if (c.subDeltas) safeWrite(c.socket, { type: 'delta', delta })
    }
  })
  const unsubLiveState = runtime.sessions.subscribeLiveState((patchEvent) => {
    for (const c of clients) {
      if (c.subLiveTurns) safeWrite(c.socket, patchEvent)
    }
  })
  const unsubChannels = runtime.channels.subscribe((event) => {
    for (const c of clients) {
      if (c.subChannels) safeWrite(c.socket, { type: 'channel_event', event })
    }
  })

  const gate = updateGate({
    runtime,
    hello,
    logger,
    larkHost,
    webhooksHost,
    changing: () => isClosing || sessionConfigureQueues.size > 0,
    close: () => close('update'),
  })
  const handlers = gate.wrap(
    createDaemonHandlers({
      runtime,
      hello,
      startedAtMs,
      webhooksHost,
      getConfigWatcher: () => configWatcher,
      requestClose: (reason) => void close(reason),
      nextPromptId: () => nextPromptId++,
      sessionOverrideOwners,
      serializeSessionConfigure,
    }),
  )

  const server = createServer((socket) => {
    if (isClosing) {
      socket.destroy()
      return
    }
    const client: ConnectedClient = {
      socket,
      disconnected: false,
      subEvents: false,
      subDeltas: false,
      subLiveTurns: false,
      subChannels: false,
      configuredSessions: new Set(),
      activeLogins: new Map(),
      activeLogouts: new Map(),
      activeDiscoveries: new Map(),
      preCancelledLogins: new Set(),
      preCancelledLogouts: new Set(),
      preCancelledDiscoveries: new Set(),
      isDisconnected: () =>
        isClosing || client.disconnected || socket.destroyed,
    }
    clients.add(client)

    const parse = createNdjsonParser(
      (msg) => {
        if (client.isDisconnected() || !clients.has(client)) return
        if (msg.type === 'auth_prompt_reply') {
          const active = client.activeLogins.get(msg.loginId)
          const pending = active?.prompts.get(msg.promptId)
          if (!pending) return
          if (msg.error) pending.reject(new Error(msg.error))
          else pending.resolve(msg.value ?? '')
          return
        }
        if (msg.type === 'auth_cancel') {
          const active = client.activeLogins.get(msg.loginId)
          if (active) {
            active.controller.abort(new DOMException('Cancelled', 'AbortError'))
          } else {
            addBounded(client.preCancelledLogins, msg.loginId)
          }
          return
        }
        if (msg.type === 'logout_cancel') {
          const ctrl = client.activeLogouts.get(msg.logoutId)
          if (ctrl) {
            ctrl.abort(new DOMException('Logout cancelled', 'AbortError'))
          } else {
            addBounded(client.preCancelledLogouts, msg.logoutId)
          }
          return
        }
        if (msg.type === 'discovery_cancel') {
          const ctrl = client.activeDiscoveries.get(msg.setupId)
          if (ctrl) {
            ctrl.abort(new DOMException('Cancelled', 'AbortError'))
          } else {
            addBounded(client.preCancelledDiscoveries, msg.setupId)
          }
          return
        }
        if (msg.type !== 'req') return
        const handler = handlers[msg.method]
        if (!handler) {
          safeWrite(socket, {
            type: 'res',
            id: msg.id,
            ok: false,
            error: { message: `Unknown daemon RPC method: ${msg.method}` },
          })
          return
        }
        Promise.resolve()
          .then(() => {
            if (client.isDisconnected() || !clients.has(client)) {
              throw new DOMException('Client disconnected', 'AbortError')
            }
            return handler(msg.params, client)
          })
          .then(
            (result) => {
              safeWrite(socket, { type: 'res', id: msg.id, ok: true, result })
            },
            (error) => {
              safeWrite(socket, {
                type: 'res',
                id: msg.id,
                ok: false,
                error: serializeError(error),
              })
            },
          )
      },
      (error, rawLine) => {
        if (rawLine) {
          try {
            const partial = JSON.parse(rawLine) as { id?: unknown }
            if (typeof partial.id === 'number') {
              safeWrite(socket, {
                type: 'res',
                id: partial.id,
                ok: false,
                error: serializeError(error),
              })
              return
            }
          } catch {}
        }
        logger.warn(
          `[daemon] Closing IPC client after frame error: ${error instanceof Error ? error.message : String(error)}`,
        )
        socket.destroy()
        return false
      },
    )

    socket.on('data', parse)
    socket.on('error', () => {})
    socket.on('close', () => {
      client.disconnected = true
      clients.delete(client)
      if (!isClosing) {
        for (const sid of [...client.configuredSessions]) {
          void serializeSessionConfigure(sid, async () => {
            if (sessionOverrideOwners.get(sid) === client) {
              try {
                await runtime.sessions.configure(sid, {})
                if (sessionOverrideOwners.get(sid) === client) {
                  sessionOverrideOwners.delete(sid)
                }
              } catch (error) {
                logger.warn(
                  `[daemon] Failed clearing session override on disconnect for ${sid}: ${errorMessage(error)}`,
                )
              }
            }
          })
        }
      }
      client.configuredSessions.clear()
      abortClientOps(client, 'Client disconnected', true)
      if (!isClosing) {
        void resolveSettingsOwnerHooks(runtime).then((hooks) =>
          hooks?.clearOwner(client),
        )
      }
    })
  })

  const cleanupFailedStartup = (): Promise<void> => {
    if (closing) return closing
    isClosing = true
    closing = (async () => {
      const teardown = (async () => {
        try {
          unsubEvents()
          unsubDeltas()
          unsubLiveState()
          unsubChannels()
          await stopQuietly(() =>
            closeIpcServer(server, clients, sessionOverrideOwners),
          )
          await Promise.all([
            stopQuietly(() => larkHost?.stop()),
            stopQuietly(() => webhooksHost?.stop()),
          ])
          await stopQuietly(() => runtime.dispose())
        } finally {
          // Match close(): keep ownership until runtime.dispose() finishes so a surviving
          // in-process caller cannot open a second RW DB; dead-PID locks reclaim after exit.
          try {
            finalizeOwnership()
          } catch (cleanupError) {
            logger.warn(
              `[daemon] Failed releasing daemon ownership after startup failure: ${errorMessage(cleanupError)}`,
            )
          }
        }
      })()
      await withShutdownDeadline(teardown, shutdownDeadlineMs, () => {
        logger.warn(
          `[daemon] Failed-startup cleanup exceeded ${shutdownDeadlineMs}ms deadline while teardown continues`,
        )
        return undefined
      })
    })()
    return closing
  }

  const tmpPidPath = `${paths.pidPath}.${process.pid}.tmp`
  try {
    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => reject(err)
      server.once('error', onErr)
      let prevUmask: number | undefined
      let umaskUnsupported = false
      if (process.platform !== 'win32') {
        try {
          prevUmask = process.umask(0o177)
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException).code ===
            'ERR_WORKER_UNSUPPORTED_OPERATION'
          ) {
            umaskUnsupported = true
          } else {
            throw error
          }
        }
      }
      if (umaskUnsupported) {
        const parentDir = dirname(paths.socketPath)
        const parentStat = lstatSync(parentDir)
        const uid = process.getuid?.()
        if (
          parentStat.isSymbolicLink() ||
          !parentStat.isDirectory() ||
          (uid !== undefined && parentStat.uid !== uid) ||
          (parentStat.mode & 0o077) !== 0
        ) {
          throw new Error(
            `Refusing daemon socket in non-private directory without process.umask: ${parentDir}`,
          )
        }
      }
      try {
        server.listen(paths.socketPath, () => {
          didBindSocket = true
          try {
            boundSocketIno = lstatSync(paths.socketPath).ino
          } catch {}
          server.off('error', onErr)
          resolve()
        })
      } finally {
        if (prevUmask !== undefined) process.umask(prevUmask)
      }
    })
    if (process.platform !== 'win32') {
      chmodSync(paths.socketPath, 0o600)
    }
    writeFileSync(tmpPidPath, `${JSON.stringify(hello, null, 2)}\n`, {
      mode: 0o600,
    })
    renameSync(tmpPidPath, paths.pidPath)
  } catch (error) {
    rmSync(tmpPidPath, { force: true })
    await cleanupFailedStartup().catch(() => {})
    throw error
  }

  // Start Lark synchronization after the IPC socket is already accepting CLI clients,
  // while gating crash recovery & default-target webhooks until Lark readiness settles (up to 5s).
  let larkInitTimer: ReturnType<typeof setTimeout> | undefined
  const larkInitPromise = larkHost
    ? larkHost.sync(runtime.getLarkConfig(), false).catch((error) => {
        logger.warn(
          `[daemon] Initial Lark sync failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    : Promise.resolve()
  try {
    if (larkHost) {
      await Promise.race([
        larkInitPromise,
        new Promise<void>((resolve) => {
          larkInitTimer = setTimeout(resolve, 5_000)
          larkInitTimer.unref()
        }),
      ])
    }
    if (!isClosing) {
      await runtime.recover()
      if (webhooksHost && !isClosing) {
        await webhooksHost.sync(runtime.getWebhookConfig(), false)
      }
      if (!isClosing) register(hello)
    }
  } catch (error) {
    clearTimeout(larkInitTimer)
    await cleanupFailedStartup().catch(() => {})
    throw error
  } finally {
    clearTimeout(larkInitTimer)
  }

  if (!isClosing) {
    configWatcher = startDaemonConfigWatcher(
      paths.agentDir,
      gate.reload,
      undefined,
      (err) => {
        logger.warn(
          `[daemon] Automatic config reload failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      },
      initialConfigSig,
    )

    if (options.registerSignalHandlers !== false) {
      signalHandlersAttached = true
      process.on('SIGHUP', onSigHup)
      process.on('SIGINT', onSigInt)
      process.on('SIGTERM', onSigTerm)
    }
  }

  void larkInitPromise.then(gate.markStarted)
  return {
    agentDir: paths.agentDir,
    socketPath: paths.socketPath,
    pidPath: paths.pidPath,
    startedAt,
    hello,
    runtime,
    close,
  }
}
