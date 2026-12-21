import { createConnection, type Socket } from 'node:net'
import { defaultAgentDir } from '../driver/config/paths.ts'
import type { AuthInteraction, LoginOptions } from '../providers/auth/types.ts'
import type {
  ChannelRuntimeEventListener,
  LiveTurnPatchListener,
  RuntimeEventListener,
  StreamDeltaListener,
} from '../runtime/index.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'
import { cliRecoveryReaders, daemonInstances } from './cli-recovery.ts'
import { cliSessionReaders } from './cli-sessions.ts'
import { desktopMainSessionClients } from './desktop-main-session.ts'
import { servicePaths } from './installation-launch.ts'
import {
  type DaemonCommandOverride,
  ensureDaemonRunning,
  verifyDevBuild,
} from './launcher.ts'
import { assertSocketOwnership } from './paths.ts'
import {
  probeReachableDaemon,
  verifyDaemonIdentity,
  verifyDaemonVersion,
} from './probe.ts'
import {
  createNdjsonParser,
  type DaemonHello,
  type DaemonWireMessage,
  deserializeError,
  encodeWireLine,
} from './protocol.ts'

export interface ConnectRuntimeOptions {
  /** Root agent directory (`~/.vela`). Defaults to `VELA_DIR` / `~/.vela`. */
  agentDir?: string
  /** Explicit UNIX socket path or Windows named pipe override. */
  socketPath?: string
  /** Auto-start the daemon if not already running (default `true`). */
  autoStart?: boolean
  /** Environment variables forwarded when spawning the daemon on cold start. */
  hostEnv?: Record<string, string | undefined>
  /** Custom executable/script command used by packaged Electron (`ELECTRON_RUN_AS_NODE=1`) to spawn the daemon. */
  daemonCommand?: DaemonCommandOverride
  /** @internal Override expected appVersion for version-mismatch tests. */
  appVersion?: string
  /** @internal Override expected protocolVersion for handshake tests. */
  protocolVersion?: number
  /** @internal Hook invoked when the daemon IPC socket closes unexpectedly. */
  onDisconnect?: (error: Error) => void
  /** Timeout (ms) for auto-starting and handshaking with the daemon. */
  timeoutMs?: number
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface ActiveClientLogin {
  interaction: AuthInteraction
  signal?: AbortSignal
  abortListener?: () => void
  prompts: Map<number, AbortController>
}

/**
 * Connects to the resident single-writer Vela daemon over IPC,
 * starting it on demand, and returns a full `VelaRuntime` proxy.
 */
export async function connectRuntime(
  options: ConnectRuntimeOptions = {},
): Promise<VelaRuntime> {
  // vela-boundary: allow
  const hostEnv = options.hostEnv ?? process.env
  const agentDir = options.agentDir ?? defaultAgentDir(hostEnv)
  const paths = servicePaths(agentDir, options.socketPath, hostEnv)
  const timeoutMs = options.timeoutMs ?? 15_000

  const endpoint =
    options.autoStart === false
      ? await probeReachableDaemon(
          paths,
          Boolean(options.socketPath ?? hostEnv.VELA_DAEMON_SOCKET),
          timeoutMs,
        )
      : await ensureDaemonRunning({
          ...options,
          agentDir: paths.agentDir,
          hostEnv,
        })
  if (!endpoint) {
    throw new Error(
      `No Vela daemon listening at ${paths.socketPath}. Check VELA_DAEMON_SOCKET or run "vela daemon start".`,
    )
  }
  const socket = await openSocket(endpoint.socketPath, timeoutMs)
  const { runtime, verifyHello } = createSocketRuntimeClient(
    paths.agentDir,
    socket,
    options.onDisconnect,
  )
  let helloTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const hello = await Promise.race([
      verifyHello(),
      new Promise<never>((_resolve, reject) => {
        helloTimer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for Vela daemon handshake at ${endpoint.socketPath}`,
            ),
          )
        }, timeoutMs)
      }),
    ])
    verifyDaemonIdentity(hello, paths.agentDir, endpoint.socketPath)
    verifyDaemonVersion(hello, options)
    verifyDevBuild(hello)
    daemonInstances.set(runtime, hello.instanceId)
    return runtime
  } catch (error) {
    await runtime.dispose().catch(() => {})
    throw error
  } finally {
    clearTimeout(helloTimer)
  }
}

async function openSocket(
  socketPath: string,
  timeoutMs: number,
): Promise<Socket> {
  assertSocketOwnership(socketPath)
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`Timed out connecting to Vela daemon at ${socketPath}`))
    }, timeoutMs)
    const onErr = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(err)
    }
    socket.once('error', onErr)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('error', onErr)
      resolve(socket)
    })
  })
}

function createSocketRuntimeClient(
  agentDir: string,
  socket: Socket,
  onDisconnect?: (error: Error) => void,
): { runtime: VelaRuntime; verifyHello: () => Promise<DaemonHello> } {
  let nextReqId = 1
  let nextLoginId = 1
  let nextLogoutId = 1
  let nextSetupId = 1
  let closed = false
  const pending = new Map<number, PendingRpc>()
  const eventListeners = new Set<RuntimeEventListener>()
  const deltaListeners = new Set<StreamDeltaListener>()
  const liveStateListeners = new Set<LiveTurnPatchListener>()
  const channelListeners = new Set<ChannelRuntimeEventListener>()
  const activeLogins = new Map<number, ActiveClientLogin>()

  const disconnectError = (message: string): Error =>
    Object.assign(new Error(message), { code: 'VELA_DAEMON_DISCONNECTED' })

  const writeMsg = (msg: DaemonWireMessage) => {
    if (closed || socket.destroyed || !socket.writable) {
      throw disconnectError('Daemon client connection is closed')
    }
    socket.write(encodeWireLine(msg))
  }

  const rpc = <T>(method: string, params?: unknown): Promise<T> => {
    if (closed) {
      return Promise.reject(
        disconnectError('Daemon runtime client has been disposed'),
      )
    }
    const id = nextReqId++
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      })
      try {
        writeMsg({ type: 'req', id, method, params })
      } catch (error) {
        pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  const failAll = (err: Error, unexpected = true) => {
    if (closed) return
    closed = true
    for (const p of pending.values()) p.reject(err)
    pending.clear()
    for (const login of activeLogins.values()) {
      if (login.abortListener && login.signal) {
        login.signal.removeEventListener('abort', login.abortListener)
      }
      for (const ctrl of login.prompts.values()) {
        ctrl.abort(err)
      }
      login.prompts.clear()
    }
    activeLogins.clear()
    eventListeners.clear()
    deltaListeners.clear()
    liveStateListeners.clear()
    channelListeners.clear()
    if (unexpected) {
      try {
        onDisconnect?.(err)
      } catch {}
    }
  }

  const parse = createNdjsonParser(
    (msg) => {
      if (msg.type === 'res') {
        const entry = pending.get(msg.id)
        if (!entry) return
        pending.delete(msg.id)
        if (msg.ok) entry.resolve(msg.result)
        else entry.reject(deserializeError(msg.error))
        return
      }
      if (msg.type === 'event') {
        for (const listener of [...eventListeners]) {
          try {
            listener(msg.event)
          } catch {}
        }
        return
      }
      if (msg.type === 'delta') {
        for (const listener of [...deltaListeners]) {
          try {
            listener(msg.delta)
          } catch {}
        }
        return
      }
      if (msg.type === 'live_turn_patch') {
        for (const listener of [...liveStateListeners]) {
          try {
            listener(msg)
          } catch {}
        }
        return
      }
      if (msg.type === 'channel_event') {
        for (const listener of [...channelListeners]) {
          try {
            listener(msg.event)
          } catch {}
        }
        return
      }
      if (msg.type === 'auth_event') {
        const login = activeLogins.get(msg.loginId)
        try {
          login?.interaction.notify(msg.event)
        } catch {}
        return
      }
      if (msg.type === 'auth_prompt_cancel') {
        const login = activeLogins.get(msg.loginId)
        const promptCtrl = login?.prompts.get(msg.promptId)
        if (promptCtrl) {
          login?.prompts.delete(msg.promptId)
          promptCtrl.abort(new DOMException('Prompt cancelled', 'AbortError'))
        }
        return
      }
      if (msg.type === 'auth_prompt') {
        const login = activeLogins.get(msg.loginId)
        if (!login) return
        const promptCtrl = new AbortController()
        const onLoginAbort = () =>
          promptCtrl.abort(new DOMException('Login cancelled', 'AbortError'))
        if (login.signal?.aborted) onLoginAbort()
        else
          login.signal?.addEventListener('abort', onLoginAbort, { once: true })
        login.prompts.set(msg.promptId, promptCtrl)
        Promise.resolve()
          .then(() =>
            login.interaction.prompt({
              ...msg.prompt,
              signal: promptCtrl.signal,
            }),
          )
          .then(
            (value) => {
              try {
                writeMsg({
                  type: 'auth_prompt_reply',
                  loginId: msg.loginId,
                  promptId: msg.promptId,
                  value,
                })
              } catch {}
            },
            (err) => {
              try {
                writeMsg({
                  type: 'auth_prompt_reply',
                  loginId: msg.loginId,
                  promptId: msg.promptId,
                  error: err instanceof Error ? err.message : String(err),
                })
              } catch {}
            },
          )
          .finally(() => {
            login.prompts.delete(msg.promptId)
            login.signal?.removeEventListener('abort', onLoginAbort)
          })
      }
    },
    (err) => {
      failAll(
        err instanceof Error
          ? err
          : new Error(`Daemon IPC parse error: ${err}`),
      )
      socket.destroy()
    },
  )

  socket.on('data', parse)
  socket.on('error', (err) => failAll(err))
  socket.on('close', () =>
    failAll(new Error('Disconnected from Vela daemon socket')),
  )

  const runtime: VelaRuntime = {
    agentDir,
    ready: () => rpc('runtime.ready'),
    extensionErrors: () => rpc('runtime.extensionErrors'),
    reloadConfig: () => rpc('runtime.reloadConfig'),
    memory: {
      get: (filename, projectId) => rpc('memory.get', { filename, projectId }),
      list: (projectId) => rpc('memory.list', { projectId }),
      save: (entry, options) => rpc('memory.save', { entry, options }),
      delete: (filename, projectId) =>
        rpc('memory.delete', { filename, projectId }),
      lint: (projectId) => rpc('memory.lint', { projectId }),
    },
    drivers: {
      list: () => rpc('drivers.list'),
      models: (id, options) => rpc('drivers.models', { id, options }),
    },
    environments: {
      list: () => rpc('environments.list'),
      save: (name, definition, options) =>
        rpc('environments.save', { name, definition, options }),
      delete: (name) => rpc('environments.delete', { name }),
      restart: (name, options) =>
        rpc('environments.restart', { name, options }),
      catalog: () => rpc('environments.catalog'),
    },
    worktrees: {
      list: (opts) => rpc('worktrees.list', opts),
      get: (id) => rpc('worktrees.get', { id }),
      create: (input) => rpc('worktrees.create', input),
      archive: (id) => rpc('worktrees.archive', { id }),
      restore: (id) => rpc('worktrees.restore', { id }),
      remove: (id, options) => rpc('worktrees.remove', { id, options }),
      status: (id) => rpc('worktrees.status', { id }),
    },
    projects: {
      getInstructions: (id) => rpc('projects.getInstructions', { id }),
      saveInstructions: (id, content) =>
        rpc('projects.saveInstructions', { id, content }),
      usage: (id) => rpc('projects.usage', { id }),
      list: (opts) => rpc('projects.list', opts),
      get: (id) => rpc('projects.get', { id }),
      ensureHub: (id) => rpc('projects.ensureHub', { id }),
      getByCwd: (cwd) => rpc('projects.getByCwd', { cwd }),
      create: (input) => rpc('projects.create', input),
      update: (id, patch) => rpc('projects.update', { id, patch }),
      remove: (id, opts) => rpc('projects.remove', { id, options: opts }),
    },
    trust: {
      check: (location) => rpc('trust.check', { location }),
      approve: (location, trusted) =>
        rpc('trust.approve', { location, trusted }),
    },
    oauthRegistrations: {
      get: (provider) => rpc('oauthRegistrations.get', { provider }),
      set: (provider, registration) =>
        rpc('oauthRegistrations.set', { provider, registration }),
      delete: (provider) => rpc('oauthRegistrations.delete', { provider }),
    },
    sessions: {
      list: (opts) => rpc('sessions.list', opts),
      listSummaries: (opts) => rpc('sessions.listSummaries', opts),
      get: (id) => rpc('sessions.get', { id }),
      create: (input) => rpc('sessions.create', input),
      setArchived: (id, archived) =>
        rpc('sessions.setArchived', { id, archived }),
      rename: (id, name) => rpc('sessions.rename', { id, name }),
      delete: (id, options) => rpc('sessions.delete', { id, options }),
      reset: (id) => rpc('sessions.reset', { id }),
      status: (id) => rpc('sessions.status', { id }),
      getLiveState: (sessionId) => rpc('sessions.getLiveState', { sessionId }),
      subscribeLiveState: (listener) => {
        const wasEmpty = liveStateListeners.size === 0
        liveStateListeners.add(listener)
        if (wasEmpty && !closed) {
          void rpc('sessions.subscribeLiveState').catch(() => {})
        }
        return () => {
          liveStateListeners.delete(listener)
          if (liveStateListeners.size === 0 && !closed) {
            void rpc('sessions.unsubscribeLiveState').catch(() => {})
          }
        }
      },
      messages: (input) => rpc('sessions.messages', input),
      activity: (input) => rpc('sessions.activity', input),
      searchMessages: (input) => rpc('sessions.searchMessages', input),
      configure: (sessionId, override) =>
        rpc('sessions.configure', { sessionId, override }),
      setDriver: (sessionId, driver, options) =>
        rpc('sessions.setDriver', { sessionId, driver, options }),
      setMode: (sessionId, mode) =>
        rpc('sessions.setMode', { sessionId, mode }),
      setModel: (sessionId, modelRef) =>
        rpc('sessions.setModel', { sessionId, modelRef }),
      setThinkingLevel: (sessionId, level) =>
        rpc('sessions.setThinkingLevel', { sessionId, level }),
      compact: (sessionId, instructions) =>
        rpc('sessions.compact', { sessionId, instructions }),
      branchInfo: (sessionId) => rpc('sessions.branchInfo', { sessionId }),
      forkPreview: (sessionId) => rpc('sessions.forkPreview', { sessionId }),
      tree: (sessionId) => rpc('sessions.tree', { sessionId }),
      navigateTree: (sessionId, targetId, opts) =>
        rpc('sessions.navigateTree', { sessionId, targetId, options: opts }),
      setLabel: (sessionId, entryId, label) =>
        rpc('sessions.setLabel', { sessionId, entryId, label }),
      fork: (sessionId, entryId, opts) =>
        rpc('sessions.fork', { sessionId, entryId, options: opts }),
      clone: (sessionId, opts) =>
        rpc('sessions.clone', { sessionId, options: opts }),
      diff: (sessionId, options) =>
        rpc('sessions.diff', { sessionId, options }),
      inspect: (sessionId, opts) =>
        rpc('sessions.inspect', { sessionId, options: opts }),
      execBash: (sessionId, command, opts) =>
        rpc('sessions.execBash', { sessionId, command, options: opts }),
      abortBash: (sessionId) => rpc('sessions.abortBash', { sessionId }),
      runCommand: (sessionId, input) =>
        rpc('sessions.runCommand', { sessionId, input }),
      clearQueue: (sessionId) => rpc('sessions.clearQueue', { sessionId }),
      export: (sessionId, format, outputPath, baseCwd) =>
        rpc('sessions.export', { sessionId, format, outputPath, baseCwd }),
    },
    prompt: (sessionId, input) => rpc('runtime.prompt', { sessionId, input }),
    steer: async (sessionId, text, images, options) => {
      if (
        options?.clientMessageId === undefined &&
        !images?.some((image) => image.blobId !== undefined)
      )
        return rpc<void>('runtime.steer', { sessionId, text, images })
      try {
        await rpc('runtime.steerWithReferences', {
          sessionId,
          text,
          images,
          options,
        })
      } catch (error) {
        if (
          error instanceof Error &&
          error.message ===
            'Unknown daemon RPC method: runtime.steerWithReferences'
        )
          throw Error(
            'Message not sent. Update and restart the Vela background service, then send again.',
          )
        throw error
      }
    },
    stop: (sessionId, reason, options) =>
      rpc('runtime.stop', { sessionId, reason, options }),
    waitForIdle: (sessionId) =>
      rpc('runtime.waitForIdle', sessionId ? { sessionId } : undefined),
    jobs: {
      list: (sessionId) =>
        rpc('jobs.list', sessionId ? { sessionId } : undefined),
      stop: (sessionId, jobId) => rpc('jobs.stop', { sessionId, jobId }),
      promoteForeground: (sessionId, toolCallId) =>
        rpc('jobs.promoteForeground', { sessionId, toolCallId }),
    },
    approvals: {
      list: (sessionId) =>
        rpc('approvals.list', sessionId ? { sessionId } : undefined),
      resolve: (input) => rpc('approvals.resolve', input),
    },
    timers: {
      list: (filter) => rpc('timers.list', filter),
      createRoutine: (input) => rpc('timers.createRoutine', input),
      createFollowup: (input) => rpc('timers.createFollowup', input),
      update: (id, patch) => rpc('timers.update', { id, patch }),
      delete: (id, filter) => rpc('timers.delete', { id, filter }),
    },
    subscriptions: {
      list: (filter) => rpc('subscriptions.list', filter),
      create: (input) => rpc('subscriptions.create', input),
      remove: (id) => rpc('subscriptions.remove', { id }),
    },
    bindings: {
      list: (filter) => rpc('bindings.list', filter),
      get: (id) => rpc('bindings.get', { id }),
      upsert: (input) => rpc('bindings.upsert', input),
      setEnabled: (id, enabled) => rpc('bindings.setEnabled', { id, enabled }),
      remove: (id) => rpc('bindings.remove', { id }),
    },
    channels: {
      list: () => rpc('channels.list'),
      setEnabled: (name, enabled) =>
        rpc('channels.setEnabled', { name, enabled }),
      chats: (channel) => rpc('channels.chats', { channel }),
      submit: (channel, input) => rpc('channels.submit', { channel, input }),
      subscribe: (listener) => {
        const wasEmpty = channelListeners.size === 0
        channelListeners.add(listener)
        if (wasEmpty && !closed) {
          void rpc('channels.subscribe').catch(() => {})
        }
        return () => {
          channelListeners.delete(listener)
          if (channelListeners.size === 0 && !closed) {
            void rpc('channels.unsubscribe').catch(() => {})
          }
        }
      },
    },
    settings: {
      get: () => rpc('settings.get'),
      saveModel: (input) => rpc('settings.saveModel', { input }),
      saveLark: (input) => rpc('settings.saveLark', { input }),
      discoverLarkGroup: async (opts) => {
        const signal = opts?.signal
        if (signal?.aborted) return undefined
        const setupId = nextSetupId++
        let abortListener: (() => void) | undefined
        const rpcPromise = rpc<
          Awaited<ReturnType<VelaRuntime['settings']['discoverLarkGroup']>>
        >('settings.discoverLarkGroup', { setupId })
        if (!signal) return rpcPromise
        return new Promise<
          Awaited<ReturnType<VelaRuntime['settings']['discoverLarkGroup']>>
        >((resolve, reject) => {
          let settled = false
          abortListener = () => {
            try {
              writeMsg({ type: 'discovery_cancel', setupId })
            } catch {}
          }
          signal.addEventListener('abort', abortListener, { once: true })
          rpcPromise.then(
            (res) => {
              if (settled) return
              settled = true
              resolve(signal.aborted ? undefined : res)
            },
            (err) => {
              if (settled) return
              settled = true
              if (signal.aborted) {
                resolve(undefined)
                return
              }
              reject(err)
            },
          )
        }).finally(() => {
          if (abortListener) {
            signal.removeEventListener('abort', abortListener)
          }
        })
      },
      confirmLarkGroup: (chatId) =>
        rpc('settings.confirmLarkGroup', { chatId }),
      cancelLarkSetup: () => rpc('settings.cancelLarkSetup'),
    },
    blobs: {
      get: (id) => rpc('blobs.get', { id }),
      list: (sessionId, direction) =>
        rpc('blobs.list', { sessionId, direction }),
      read: (id) => rpc('blobs.read', { id }),
      storeInbound: (input) => rpc('blobs.storeInbound', input),
    },
    events: {
      list: (opts) => rpc('events.list', opts),
      bufferedDeltas: (sessionId, afterSeq) =>
        rpc('events.bufferedDeltas', { sessionId, afterSeq }),
      subscribe: (listener) => {
        const wasEmpty = eventListeners.size === 0
        eventListeners.add(listener)
        if (wasEmpty && !closed) {
          void rpc('events.subscribe').catch(() => {})
        }
        return () => {
          eventListeners.delete(listener)
          if (eventListeners.size === 0 && !closed) {
            void rpc('events.unsubscribe').catch(() => {})
          }
        }
      },
      subscribeDeltas: (listener) => {
        const wasEmpty = deltaListeners.size === 0
        deltaListeners.add(listener)
        if (wasEmpty && !closed) {
          void rpc('events.subscribeDeltas').catch(() => {})
        }
        return () => {
          deltaListeners.delete(listener)
          if (deltaListeners.size === 0 && !closed) {
            void rpc('events.unsubscribeDeltas').catch(() => {})
          }
        }
      },
    },
    models: (opts) => rpc('runtime.models', opts),
    loginProviders: () => rpc('runtime.loginProviders'),
    login: async (
      provider,
      method,
      interaction,
      loginOptions?: LoginOptions,
    ) => {
      const signal = interaction.signal
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Login cancelled', 'AbortError')
      }
      const loginId = nextLoginId++
      const abortListener = () => {
        try {
          writeMsg({ type: 'auth_cancel', loginId })
        } catch {}
      }
      activeLogins.set(loginId, {
        interaction,
        signal,
        abortListener,
        prompts: new Map(),
      })
      signal.addEventListener('abort', abortListener, { once: true })
      const { getDeviceId, ...restLoginOptions } = loginOptions ?? {}
      const deviceId = getDeviceId?.()
      try {
        await rpc('auth.login', {
          loginId,
          provider,
          method,
          options: {
            ...restLoginOptions,
            ...(deviceId ? { deviceId } : {}),
          },
        })
      } finally {
        signal.removeEventListener('abort', abortListener)
        for (const ctrl of activeLogins.get(loginId)?.prompts.values() ?? []) {
          ctrl.abort(new DOMException('Login finished', 'AbortError'))
        }
        activeLogins.delete(loginId)
      }
    },
    logout: async (provider, logoutOptions) => {
      const { signal, ...restOpts } = logoutOptions ?? {}
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Logout cancelled', 'AbortError')
      }
      const logoutId = nextLogoutId++
      let abortListener: (() => void) | undefined
      const rpcPromise = rpc<Awaited<ReturnType<VelaRuntime['logout']>>>(
        'runtime.logout',
        { provider, logoutId, options: restOpts },
      )
      if (!signal) return rpcPromise
      return new Promise<Awaited<ReturnType<VelaRuntime['logout']>>>(
        (resolve, reject) => {
          let settled = false
          abortListener = () => {
            try {
              writeMsg({ type: 'logout_cancel', logoutId })
            } catch {}
            if (settled) return
            settled = true
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException('Logout cancelled', 'AbortError'),
            )
          }
          signal.addEventListener('abort', abortListener, { once: true })
          rpcPromise.then(
            (res) => {
              if (settled) return
              settled = true
              resolve(res)
            },
            (err) => {
              if (settled) return
              settled = true
              reject(err)
            },
          )
        },
      ).finally(() => {
        if (abortListener) {
          signal.removeEventListener('abort', abortListener)
        }
      })
    },
    recover: () => rpc('runtime.recover'),
    dispose: async () => {
      failAll(new Error('Daemon client disposed'), false)
      socket.end()
      socket.destroy()
    },
  }
  cliSessionReaders.set(runtime, {
    check: (id, allowMissing) => rpc('cli.checkSession', { id, allowMissing }),
    list: (cwd) => rpc('cli.listSessions', { cwd }),
    prompt: (id, input) => rpc('cli.prompt', { id, input }),
  })
  cliRecoveryReaders.set(runtime, (sessionId, keys) =>
    rpc('cli.recovery', { sessionId, keys }),
  )
  desktopMainSessionClients.set(runtime, {
    preflight: (sessionId) => rpc('desktop.mainPreflight', { sessionId }),
    restart: (sessionId, expectedFingerprint) =>
      rpc('desktop.restartMainSession', { sessionId, expectedFingerprint }),
    listPrevious: (sessionId) => rpc('desktop.listPreviousMain', { sessionId }),
    readPrevious: (input) => rpc('desktop.readPreviousMain', input),
  })
  return {
    runtime,
    verifyHello: () => rpc<DaemonHello>('daemon.hello'),
  }
}
