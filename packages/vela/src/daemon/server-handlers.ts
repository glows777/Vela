import type { Socket } from 'node:net'
import type { LocalVelaRuntime } from '../runtime-sdk-types.ts'
import { createAuthLoginHandler, type PendingLoginClient } from './auth-rpc.ts'
import { readCliRecovery } from './cli-recovery.ts'
import { cliSessions } from './cli-sessions.ts'
import { desktopMainSession } from './desktop-main-session.ts'
import { resolveDaemonPaths } from './paths.ts'
import {
  type DaemonHello,
  type DaemonStatus,
  parseChannelChatsParams,
  parseChannelSetEnabledParams,
  parseChannelSubmitParams,
} from './protocol.ts'
import { resolveSettingsOwnerHooks } from './settings-discovery.ts'
import type {
  DaemonWebhooksHost,
  startDaemonConfigWatcher,
} from './webhooks-host.ts'

export interface ConnectedClient {
  socket: Socket
  disconnected: boolean
  subEvents: boolean
  subDeltas: boolean
  subLiveTurns: boolean
  subChannels: boolean
  configuredSessions: Set<string>
  activeLogins: Map<number, PendingLoginClient>
  activeLogouts: Map<number, AbortController>
  activeDiscoveries: Map<number, AbortController>
  preCancelledLogins: Set<number>
  preCancelledLogouts: Set<number>
  preCancelledDiscoveries: Set<number>
  isDisconnected: () => boolean
}

export type DaemonRpcHandler = (
  // biome-ignore lint/suspicious/noExplicitAny: RPC params decoded dynamically from NDJSON
  p: any,
  client: ConnectedClient,
) => Promise<unknown> | unknown

export function createDaemonHandlers(deps: {
  runtime: LocalVelaRuntime
  hello: DaemonHello
  startedAtMs: number
  webhooksHost?: DaemonWebhooksHost
  getConfigWatcher: () =>
    | ReturnType<typeof startDaemonConfigWatcher>
    | undefined
  requestClose: (reason: string) => void
  nextPromptId: () => number
  sessionOverrideOwners: Map<string, ConnectedClient>
  serializeSessionConfigure: <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ) => Promise<T>
}): Record<string, DaemonRpcHandler> {
  const {
    runtime,
    hello,
    startedAtMs,
    webhooksHost,
    getConfigWatcher,
    requestClose,
    nextPromptId,
    sessionOverrideOwners,
    serializeSessionConfigure,
  } = deps

  return {
    'daemon.hello': () => hello,
    'cli.checkSession': (p) => cliSessions(runtime).check(p.id, p.allowMissing),
    'cli.listSessions': (p) => cliSessions(runtime).list(p?.cwd),
    'cli.prompt': (p) => cliSessions(runtime).prompt(p.id, p.input),
    'cli.recovery': (p) => readCliRecovery(runtime, p.sessionId, p.keys),
    'desktop.mainPreflight': (p) =>
      desktopMainSession(runtime).preflight(p?.sessionId),
    'desktop.restartMainSession': (p) => {
      const sessionId = p?.sessionId
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw new Error('sessionId is required')
      }
      if (
        typeof p?.expectedFingerprint !== 'string' ||
        !p.expectedFingerprint
      ) {
        throw new Error('expectedFingerprint is required')
      }
      return serializeSessionConfigure(sessionId, () =>
        desktopMainSession(runtime).restart(sessionId, p.expectedFingerprint),
      )
    },
    'desktop.listPreviousMain': (p) =>
      desktopMainSession(runtime).listPrevious(p?.sessionId),
    'desktop.readPreviousMain': (p) =>
      desktopMainSession(runtime).readPrevious({
        sessionId: p?.sessionId,
        rootId: p?.rootId,
        ...(p?.tipId !== undefined ? { tipId: p.tipId } : {}),
        ...(p?.cursor !== undefined ? { cursor: p.cursor } : {}),
        ...(p?.limit !== undefined ? { limit: p.limit } : {}),
      }),
    'daemon.status': async (): Promise<DaemonStatus> => {
      await getConfigWatcher()?.checkNow()
      return {
        running: true,
        logPath: resolveDaemonPaths(hello.agentDir).logPath,
        agentDir: hello.agentDir,
        socketPath: hello.socketPath,
        pid: hello.pid,
        protocolVersion: hello.protocolVersion,
        appVersion: hello.appVersion,
        environment: hello.environment,
        build: hello.build,
        startedAt: hello.startedAt,
        uptimeMs: Math.max(0, Date.now() - startedAtMs),
        channels: await runtime.channels.list(),
        ...(webhooksHost ? { webhooks: webhooksHost.status() } : {}),
      }
    },
    'daemon.stop': () => {
      setImmediate(() => requestClose('rpc'))
      return { stopping: true }
    },
    'runtime.ready': () => runtime.ready(),
    'runtime.extensionErrors': () => runtime.extensionErrors(),
    'runtime.reloadConfig': () => runtime.reloadConfig(),
    'projects.getInstructions': (p) => runtime.projects.getInstructions(p.id),
    'projects.saveInstructions': (p) =>
      runtime.projects.saveInstructions(p.id, p.content),
    'projects.usage': (p) => runtime.projects.usage(p.id),
    'memory.get': (p) => runtime.memory.get(p.filename, p.projectId),
    'memory.list': (p) => runtime.memory.list(p.projectId),
    'memory.save': (p) => runtime.memory.save(p.entry, p.options),
    'memory.delete': (p) => runtime.memory.delete(p.filename, p.projectId),
    'memory.lint': (p) => runtime.memory.lint(p.projectId),
    'drivers.list': () => runtime.drivers.list(),
    'drivers.models': (p) => runtime.drivers.models(p.id, p.options),
    'environments.list': () => runtime.environments.list(),
    'environments.save': (p) =>
      runtime.environments.save(p.name, p.definition, p.options),
    'environments.delete': (p) => runtime.environments.delete(p.name),
    'environments.restart': (p) =>
      runtime.environments.restart(p.name, p.options),
    'environments.catalog': () => runtime.environments.catalog(),
    'worktrees.list': (p) => runtime.worktrees.list(p),
    'worktrees.get': (p) => runtime.worktrees.get(p.id),
    'worktrees.create': (p) => runtime.worktrees.create(p),
    'worktrees.archive': (p) => runtime.worktrees.archive(p.id),
    'worktrees.restore': (p) => runtime.worktrees.restore(p.id),
    'worktrees.remove': (p) => runtime.worktrees.remove(p.id, p.options),
    'worktrees.status': (p) => runtime.worktrees.status(p.id),
    'projects.list': (p) => runtime.projects.list(p),
    'projects.get': (p) => runtime.projects.get(p.id),
    'projects.ensureHub': (p) => runtime.projects.ensureHub(p.id),
    'projects.getByCwd': (p) => runtime.projects.getByCwd(p.cwd),
    'projects.create': (p) => runtime.projects.create(p),
    'projects.update': (p) => runtime.projects.update(p.id, p.patch),
    'projects.remove': (p) => runtime.projects.remove(p.id, p.options),
    'trust.check': (p) => runtime.trust.check(p.location),
    'trust.approve': (p) => runtime.trust.approve(p.location, p.trusted),
    'oauthRegistrations.get': (p) => runtime.oauthRegistrations.get(p.provider),
    'oauthRegistrations.set': (p) =>
      runtime.oauthRegistrations.set(p.provider, p.registration),
    'oauthRegistrations.delete': (p) =>
      runtime.oauthRegistrations.delete(p.provider),
    'sessions.list': (p) => runtime.sessions.list(p),
    'sessions.listSummaries': (p) => runtime.sessions.listSummaries(p),
    'sessions.get': (p) => runtime.sessions.get(p.id),
    'sessions.create': (p) => runtime.sessions.create(p),
    'sessions.setArchived': (p) =>
      runtime.sessions.setArchived(p.id, p.archived),
    'sessions.rename': (p) => runtime.sessions.rename(p.id, p.name),
    'sessions.delete': (p) =>
      serializeSessionConfigure(p.id, async () => {
        const prevOwner = sessionOverrideOwners.get(p.id)
        if (prevOwner) {
          prevOwner.configuredSessions.delete(p.id)
          sessionOverrideOwners.delete(p.id)
        }
        if (
          p.options?.force !== undefined &&
          typeof p.options.force !== 'boolean'
        )
          throw Error('force must be a boolean')
        return runtime.sessions.delete(p.id, p.options)
      }),
    'sessions.reset': (p) =>
      serializeSessionConfigure(p.id, () => runtime.sessions.reset(p.id)),
    'sessions.status': (p) => runtime.sessions.status(p.id),
    'sessions.getLiveState': (p) => runtime.sessions.getLiveState(p.sessionId),
    'sessions.subscribeLiveState': (_p, c) => {
      c.subLiveTurns = true
      return true
    },
    'sessions.unsubscribeLiveState': (_p, c) => {
      c.subLiveTurns = false
      return true
    },
    'sessions.activity': (p) => runtime.sessions.activity(p),
    'sessions.searchMessages': (p) => runtime.sessions.searchMessages(p),
    'sessions.messages': (p) => runtime.sessions.messages(p),
    'sessions.configure': (p, client) =>
      serializeSessionConfigure(p.sessionId, async () => {
        const empty = !p.override || Object.keys(p.override).length === 0
        if (empty) {
          if (sessionOverrideOwners.get(p.sessionId) !== client) {
            return
          }
          await runtime.sessions.configure(p.sessionId, p.override)
          if (sessionOverrideOwners.get(p.sessionId) === client) {
            sessionOverrideOwners.delete(p.sessionId)
            client.configuredSessions.delete(p.sessionId)
          }
          return
        }
        if (client.isDisconnected()) return
        const prevOwner = sessionOverrideOwners.get(p.sessionId)
        await runtime.sessions.configure(p.sessionId, p.override)
        if (prevOwner && prevOwner !== client) {
          prevOwner.configuredSessions.delete(p.sessionId)
        }
        sessionOverrideOwners.set(p.sessionId, client)
        client.configuredSessions.add(p.sessionId)
      }),
    'sessions.setDriver': (p) =>
      runtime.sessions.setDriver(p.sessionId, p.driver, p.options),
    'sessions.setMode': (p) => runtime.sessions.setMode(p.sessionId, p.mode),
    'sessions.setModel': (p) =>
      runtime.sessions.setModel(p.sessionId, p.modelRef),
    'sessions.setThinkingLevel': (p) =>
      runtime.sessions.setThinkingLevel(p.sessionId, p.level),
    'sessions.compact': (p) =>
      runtime.sessions.compact(p.sessionId, p.instructions),
    'sessions.branchInfo': (p) => runtime.sessions.branchInfo(p.sessionId),
    'sessions.forkPreview': (p) => runtime.sessions.forkPreview(p.sessionId),
    'sessions.tree': (p) => runtime.sessions.tree(p.sessionId),
    'sessions.navigateTree': (p) =>
      runtime.sessions.navigateTree(p.sessionId, p.targetId, p.options),
    'sessions.setLabel': (p) =>
      runtime.sessions.setLabel(p.sessionId, p.entryId, p.label),
    'sessions.fork': (p) =>
      runtime.sessions.fork(p.sessionId, p.entryId, p.options),
    'sessions.clone': (p) => runtime.sessions.clone(p.sessionId, p.options),
    'sessions.diff': (p) => runtime.sessions.diff(p.sessionId, p.options),
    'sessions.inspect': (p) => runtime.sessions.inspect(p.sessionId, p.options),
    'sessions.execBash': (p) =>
      runtime.sessions.execBash(p.sessionId, p.command, p.options),
    'sessions.abortBash': (p) => runtime.sessions.abortBash(p.sessionId),
    'sessions.runCommand': (p) =>
      runtime.sessions.runCommand(p.sessionId, p.input),
    'sessions.clearQueue': (p) => runtime.sessions.clearQueue(p.sessionId),
    'sessions.export': (p) =>
      runtime.sessions.export(p.sessionId, p.format, p.outputPath, p.baseCwd),
    'runtime.prompt': (p) => runtime.prompt(p.sessionId, p.input),
    'runtime.steer': (p) => runtime.steer(p.sessionId, p.text, p.images),
    'runtime.steerWithReferences': (p) =>
      runtime.steer(p.sessionId, p.text, p.images, p.options),
    'runtime.stop': (p) => runtime.stop(p.sessionId, p.reason, p.options),
    'runtime.waitForIdle': (p) => runtime.waitForIdle(p?.sessionId),
    'jobs.list': (p) => runtime.jobs.list(p?.sessionId),
    'jobs.stop': (p) => runtime.jobs.stop(p.sessionId, p.jobId),
    'jobs.promoteForeground': (p) =>
      runtime.jobs.promoteForeground(p.sessionId, p.toolCallId),
    'approvals.list': (p) => runtime.approvals.list(p?.sessionId),
    'approvals.resolve': (p) => runtime.approvals.resolve(p),
    'timers.list': (p) => runtime.timers.list(p),
    'timers.createRoutine': (p) => runtime.timers.createRoutine(p),
    'timers.createFollowup': (p) => runtime.timers.createFollowup(p),
    'timers.update': (p) => runtime.timers.update(p.id, p.patch),
    'timers.delete': (p) => runtime.timers.delete(p.id, p.filter),
    'subscriptions.list': (p) => runtime.subscriptions.list(p),
    'subscriptions.create': (p) => runtime.subscriptions.create(p),
    'subscriptions.remove': (p) => runtime.subscriptions.remove(p.id),
    'bindings.list': (p) => runtime.bindings.list(p),
    'bindings.get': (p) => runtime.bindings.get(p.id),
    'bindings.upsert': (p) => runtime.bindings.upsert(p),
    'bindings.setEnabled': (p) => runtime.bindings.setEnabled(p.id, p.enabled),
    'bindings.remove': (p) => runtime.bindings.remove(p.id),
    'channels.list': () => runtime.channels.list(),
    'channels.setEnabled': (p) => {
      const { name, enabled } = parseChannelSetEnabledParams(p)
      return runtime.channels.setEnabled(name, enabled)
    },
    'channels.chats': (p) => {
      const { channel } = parseChannelChatsParams(p)
      return runtime.channels.chats(channel)
    },
    'channels.submit': (p) => {
      const { channel, input } = parseChannelSubmitParams(p)
      return runtime.channels.submit(channel, input)
    },
    'channels.subscribe': (_p, c) => {
      c.subChannels = true
      return true
    },
    'channels.unsubscribe': (_p, c) => {
      c.subChannels = false
      return true
    },
    'settings.get': () => runtime.settings.get(),
    'settings.saveModel': (p) => runtime.settings.saveModel(p.input),
    'settings.saveLark': (p) => runtime.settings.saveLark(p.input),
    'settings.discoverLarkGroup': async (
      p: { setupId?: number } | undefined,
      client: ConnectedClient,
    ) => {
      if (client.isDisconnected()) return undefined
      const setupId = p?.setupId
      const controller = new AbortController()
      if (typeof setupId === 'number') {
        if (client.preCancelledDiscoveries.delete(setupId)) {
          controller.abort(new DOMException('Cancelled', 'AbortError'))
        }
        client.activeDiscoveries.set(setupId, controller)
      }
      if (controller.signal.aborted || client.isDisconnected()) {
        if (typeof setupId === 'number') {
          client.activeDiscoveries.delete(setupId)
        }
        return undefined
      }
      try {
        const hooks = await resolveSettingsOwnerHooks(runtime)
        if (client.isDisconnected() || controller.signal.aborted) {
          return undefined
        }
        if (hooks) {
          return await hooks.discoverLarkGroup(client, controller.signal)
        }
        return await runtime.settings.discoverLarkGroup({
          signal: controller.signal,
        })
      } finally {
        if (typeof setupId === 'number') {
          client.activeDiscoveries.delete(setupId)
        }
      }
    },
    'settings.confirmLarkGroup': async (p, client: ConnectedClient) => {
      const hooks = await resolveSettingsOwnerHooks(runtime)
      return hooks
        ? hooks.confirmLarkGroup(client, p.chatId)
        : runtime.settings.confirmLarkGroup(p.chatId)
    },
    'settings.cancelLarkSetup': async (_p, client: ConnectedClient) => {
      for (const ctrl of client.activeDiscoveries.values()) {
        ctrl.abort(new DOMException('Cancelled', 'AbortError'))
      }
      const hooks = await resolveSettingsOwnerHooks(runtime)
      if (hooks) {
        await hooks.cancelLarkSetup(client)
      }
    },
    'blobs.get': (p) => runtime.blobs.get(p.id),
    'blobs.list': (p) => runtime.blobs.list(p.sessionId, p.direction),
    'blobs.read': (p) => runtime.blobs.read(p.id),
    'blobs.storeInbound': (p) => runtime.blobs.storeInbound(p),
    'events.list': (p) => runtime.events.list(p),
    'events.bufferedDeltas': (p) =>
      runtime.events.bufferedDeltas(p.sessionId, p.afterSeq),
    'events.subscribe': (_p, c) => {
      c.subEvents = true
      return true
    },
    'events.unsubscribe': (_p, c) => {
      c.subEvents = false
      return true
    },
    'events.subscribeDeltas': (_p, c) => {
      c.subDeltas = true
      return true
    },
    'events.unsubscribeDeltas': (_p, c) => {
      c.subDeltas = false
      return true
    },
    'runtime.models': (p) => runtime.models(p),
    'runtime.loginProviders': () => runtime.loginProviders(),
    'runtime.logout': async (
      p: {
        provider: string
        logoutId?: number
        options?: { forget?: boolean }
      },
      client: ConnectedClient,
    ) => {
      if (client.isDisconnected()) {
        throw new DOMException('Client disconnected', 'AbortError')
      }
      const controller = new AbortController()
      if (typeof p.logoutId === 'number') {
        if (client.preCancelledLogouts.delete(p.logoutId)) {
          controller.abort(new DOMException('Logout cancelled', 'AbortError'))
        }
        client.activeLogouts.set(p.logoutId, controller)
      }
      try {
        return await runtime.logout(p.provider, {
          ...p.options,
          signal: controller.signal,
        })
      } finally {
        if (typeof p.logoutId === 'number') {
          client.activeLogouts.delete(p.logoutId)
        }
      }
    },
    'runtime.recover': () => runtime.recover(),
    'auth.login': createAuthLoginHandler(runtime, nextPromptId),
  }
}

export async function stopDaemonJobs(runtime: LocalVelaRuntime) {
  const sessions = await runtime.sessions
    .list({ includeArchived: true })
    .catch(() => [])
  await Promise.all(
    sessions.map(async (session) => {
      const jobs = await runtime.jobs.list(session.id).catch(() => [])
      await Promise.all(
        jobs
          .filter((job) => job.snapshot.state === 'running')
          .map((job) =>
            runtime.jobs.stop(session.id, job.snapshot.id).catch(() => {}),
          ),
      )
    }),
  )
}
