import { homedir } from 'node:os'
import type {
  ProjectRecord,
  RuntimeSettingsState,
  SessionRecord,
  VelaRuntime,
} from '@glows777/vela'
import {
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
  type WebContents,
} from 'electron'
import tokens from '../../design/tokens.json'
import {
  EVENT,
  type Event,
  type LocalProject,
  type Project,
  REQUEST,
  type Request,
  type SettingsState,
  type ThemePreference,
} from '../shared/bridge.ts'
import { loadPreferences, savePreferences } from './preferences.ts'
import {
  createDesktopSession,
  DesktopClientIdTracker,
  deleteDesktopSession,
  fetchDesktopMessages,
  getLarkProjectIds,
  openLocalDesktopProject,
  probeLocalProjectChecks,
  removeDesktopProject,
  renameDesktopSession,
  resolveSessionOwnership,
  stopDesktopTarget,
  submitDesktopMessage,
  toDesktopSession,
} from './runtime-bridge.ts'
import {
  createManagedDaemonClient,
  isDisconnectError,
  MUTATING_REQUEST_METHODS,
  safeUserDataDir,
} from './runtime-connection.ts'
import {
  createReconnectableEventCatchUp,
  publishDesktopRuntimeEvent,
} from './runtime-events.ts'
import {
  DesktopRunSummaryTracker,
  fetchLastRunSummary,
} from './runtime-history.ts'
import { evictSessionFailureCache } from './runtime-history-failures.ts'
import { handleDesktopRoutineRequest } from './runtime-routines.ts'
import {
  createSessionStreamDispatcher,
  isLarkChannelEnabled as isLarkEnabled,
  type SessionStreamDispatcher,
} from './runtime-stream.ts'

const larkChatLink = (chatId: string) =>
  `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`

const canvasColors = tokens.tokens['vela-white']

function resolveCanvasColor(theme: ThemePreference): string {
  const resolved =
    theme !== 'system'
      ? theme
      : nativeTheme.shouldUseHighContrastColors
        ? 'high-contrast'
        : nativeTheme.shouldUseDarkColors
          ? 'dark'
          : 'light'
  return canvasColors[resolved]
}

export interface DesktopHostController {
  initialTheme(): ThemePreference
  dispose(): Promise<void>
  beforeQuit(): Promise<boolean>
}

export async function startHost(): Promise<DesktopHostController> {
  const clientIdTracker = new DesktopClientIdTracker()
  const eventCatchUp = createReconnectableEventCatchUp()
  const runSummaryTracker = new DesktopRunSummaryTracker()
  const retryTimersBySession = new Map<string, ReturnType<typeof setTimeout>>()
  let activeDispatcher: SessionStreamDispatcher | undefined
  let activeDispatcherRt: VelaRuntime | undefined
  let hydratedSenders = new WeakSet<WebContents>()
  let pendingLarkDiscovery: { chatId: string; name?: string } | undefined
  let disposed = false

  const publish = (event: Event) => {
    if (disposed) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(EVENT, event)
    }
  }

  const clearTimersAndCache = () => {
    runSummaryTracker.clear()
    activeDispatcher?.dispose()
    activeDispatcher = undefined
    activeDispatcherRt = undefined
    hydratedSenders = new WeakSet()
    for (const timer of retryTimersBySession.values()) {
      clearTimeout(timer)
    }
    retryTimersBySession.clear()
  }

  let hydrateRunningStreams = async (
    _rt: VelaRuntime,
    _targetSender?: WebContents,
  ) => {}
  const conn = await createManagedDaemonClient(
    publish,
    clearTimersAndCache,
    (nextRt) => {
      void hydrateRunningStreams(nextRt).catch(() => {})
    },
  )
  const userDataDir = safeUserDataDir(conn.agentDir)

  const withPreferences = (state: RuntimeSettingsState): SettingsState => {
    const prefs = loadPreferences(userDataDir)
    return {
      ...state,
      stopDaemonOnQuit: prefs.stopDaemonOnQuit,
      theme: prefs.theme,
      homeDir: process.env.VELA_DESKTOP_HOME || homedir(),
    }
  }

  const getLarkContext = async (rt: VelaRuntime = conn.runtime()) => {
    const [bindings, allProjects] = await Promise.all([
      rt.bindings.list({ channel: 'lark' }),
      rt.projects.list({ includeArchived: true }),
    ])
    const projectsById = new Map<string, ProjectRecord>(
      allProjects.map((p) => [p.id, p]),
    )
    const larkProjectIds = getLarkProjectIds(bindings)
    return { bindings, projectsById, larkProjectIds }
  }

  const buildDesktopSession = async (
    recordOrId: SessionRecord | string,
    context?: Awaited<ReturnType<typeof getLarkContext>>,
    rt: VelaRuntime = conn.runtime(),
  ) => {
    const record =
      typeof recordOrId === 'string'
        ? await rt.sessions.get(recordOrId)
        : recordOrId
    if (!record || record.archived) return undefined
    const ctx = context ?? (await getLarkContext(rt))
    const ownership = resolveSessionOwnership(
      record,
      ctx.bindings,
      ctx.larkProjectIds,
      ctx.projectsById,
    )
    if (!ownership) return undefined
    const status = await rt.sessions.status(record.id).catch(() => undefined)
    let fallbackTask: string | undefined
    if (ownership.topic && !record.name?.trim()) {
      const firstPage = await rt.sessions
        .messages({ sessionId: record.id, limit: 1 })
        .catch(() => undefined)
      fallbackTask = firstPage?.messages[0]?.text.trim() || undefined
    }
    const waitingApproval =
      record.state === 'waiting_human'
        ? (await rt.approvals.list(record.id).catch(() => []))[0]
        : undefined
    const waitingRunId = !status?.activeRunId
      ? waitingApproval?.runId
      : undefined
    const active = Boolean(status?.activeRunId || record.state === 'running')
    const lastRunSummary = active
      ? { status: 'running' }
      : await fetchLastRunSummary(rt, runSummaryTracker.cache, record.id, {
          active: false,
          generations: runSummaryTracker.generations,
        })
    return {
      session: toDesktopSession(
        record,
        ownership,
        status,
        fallbackTask,
        lastRunSummary,
        waitingRunId,
        waitingApproval?.summary,
      ),
      chatId: ownership.chatId,
      channel: ownership.channel,
      isUnusedLarkHub:
        ownership.channel === 'lark' &&
        !ownership.topic &&
        !status?.activeRunId &&
        record.state === 'idle' &&
        !lastRunSummary.status,
    }
  }

  const resolveSessionOwnershipFresh = async (
    rt: VelaRuntime,
    sessionId: string,
  ) => {
    const [record, ctx] = await Promise.all([
      rt.sessions.get(sessionId),
      getLarkContext(rt),
    ])
    if (!record || record.archived) return undefined
    return resolveSessionOwnership(
      record,
      ctx.bindings,
      ctx.larkProjectIds,
      ctx.projectsById,
    )
  }

  hydrateRunningStreams = async (
    rt: VelaRuntime,
    targetSender?: WebContents,
  ) => {
    if (
      disposed ||
      conn.runtime() !== rt ||
      activeDispatcherRt !== rt ||
      !activeDispatcher
    ) {
      return
    }
    const dispatcher = activeDispatcher
    const publishTo = targetSender
      ? {
          target: (ev: Event) => {
            if (!disposed && !targetSender.isDestroyed()) {
              targetSender.send(EVENT, ev)
            }
          },
          others: (ev: Event) => {
            if (disposed) return
            for (const window of BrowserWindow.getAllWindows()) {
              if (
                !window.isDestroyed() &&
                window.webContents !== targetSender
              ) {
                window.webContents.send(EVENT, ev)
              }
            }
          },
        }
      : undefined
    const all = await rt.sessions
      .list({ includeArchived: false })
      .catch(() => [])
    const running = all.filter((record) => record.state === 'running')
    await Promise.all(
      running.map(async (record) => {
        if (disposed || conn.runtime() !== rt) return
        const status = await rt.sessions
          .status(record.id)
          .catch(() => undefined)
        const runId = status?.activeRunId ?? ''
        await dispatcher.hydrateSession(
          record.id,
          runId,
          () => rt.events.bufferedDeltas(record.id),
          publishTo,
        )
      }),
    )
  }

  try {
    const bindSubscriptions = (rt: VelaRuntime): (() => void) => {
      activeDispatcher?.dispose()
      const dispatcher = createSessionStreamDispatcher({
        isActive: () => !disposed && conn.runtime() === rt,
        resolveChannel: async (sessionId) => {
          const ownership = await resolveSessionOwnershipFresh(rt, sessionId)
          return ownership?.channel
        },
        isLarkAuthorized: async (sessionId) => {
          const [enabled, ownership] = await Promise.all([
            isLarkEnabled(rt).catch(() => false),
            resolveSessionOwnershipFresh(rt, sessionId).catch(() => undefined),
          ])
          return enabled && ownership?.channel === 'lark'
        },
        publish,
      })
      activeDispatcher = dispatcher
      activeDispatcherRt = rt

      const subs: (() => void)[] = []
      subs.push(
        eventCatchUp.bind(
          rt,
          (event) =>
            dispatcher.enqueueDurable(event.sessionId, event.seq, async () => {
              if (disposed || conn.runtime() !== rt) return
              runSummaryTracker.onEvent(event)
              if (event.type === 'run_finished') {
                clientIdTracker.onRunFinished(event.runId)
              } else if (event.type === 'session_reset') {
                evictSessionFailureCache(rt, event.sessionId)
                dispatcher.invalidateSession(event.sessionId)
              }
              const info = await buildDesktopSession(
                event.sessionId,
                undefined,
                rt,
              )
              if (!info || disposed || conn.runtime() !== rt) return
              if (info.channel === 'lark' && !(await isLarkEnabled(rt))) {
                return
              }
              if (event.type === 'run_started' && info.channel === 'local') {
                clientIdTracker.onRunStarted(event.runId, event.inboxEventIds)
              }
              publishDesktopRuntimeEvent({
                event,
                info,
                clientIdTracker,
                retryTimersBySession,
                isDisposed: () => disposed,
                publish,
              })
            }),
          () => !disposed && conn.runtime() === rt,
          {
            onIngress: (event) =>
              dispatcher.reserveDurable(event.sessionId, event.seq),
            onSkipped: (event) =>
              dispatcher.releaseDurable(event.sessionId, event.seq),
            onResetBarriers: () => dispatcher.clearBarriers(),
          },
        ),
      )

      subs.push(
        rt.channels.subscribe((event) => {
          if (event.type === 'channel_status') {
            publish({
              type: 'connection',
              channel: event.channel,
              value: {
                connected: event.connected,
                ...(event.error ? { error: event.error } : {}),
              },
            })
            publish({
              type: 'channel',
              channel: event.channel,
              value: {
                type: 'channel_status',
                connected: event.connected,
                ...(event.error ? { error: event.error } : {}),
                ...(event.reset ? { reset: true } : {}),
              },
            })
            return
          }
          if (event.type === 'channel_history_changed') {
            publish({
              type: 'channel',
              channel: event.channel,
              value: {
                type: 'channel_history_changed',
                ...(event.chatId ? { chatId: event.chatId } : {}),
                ...(event.sessionId ? { sessionId: event.sessionId } : {}),
              },
            })
          }
        }),
      )

      subs.push(
        rt.events.subscribeDeltas((delta) => {
          if (disposed || conn.runtime() !== rt) return
          dispatcher.enqueueDelta(delta)
        }),
      )

      return () => {
        if (activeDispatcher === dispatcher) {
          activeDispatcher = undefined
          activeDispatcherRt = undefined
        }
        dispatcher.dispose()
        for (const unsub of subs.splice(0)) {
          unsub()
        }
      }
    }

    conn.setSubscriptionBinder(bindSubscriptions)

    const sessionsFor = async (
      rt: VelaRuntime,
      channel: string,
      chatId?: string,
    ) => {
      const ctx = await getLarkContext(rt)
      if (channel === 'lark') {
        if (!(await isLarkEnabled(rt))) return []
        const all = await rt.sessions.list({ includeArchived: false })
        const matching = all.filter((record) => {
          const ownership = resolveSessionOwnership(
            record,
            ctx.bindings,
            ctx.larkProjectIds,
            ctx.projectsById,
          )
          return (
            ownership?.channel === 'lark' &&
            (!chatId || ownership.chatId === chatId)
          )
        })
        const built = await Promise.all(
          matching.map((record) => buildDesktopSession(record, ctx, rt)),
        )
        return built
          .filter(
            (
              entry,
            ): entry is NonNullable<
              Awaited<ReturnType<typeof buildDesktopSession>>
            > => Boolean(entry && !entry.isUnusedLarkHub),
          )
          .map((entry) => entry.session)
      }
      if (channel === 'local') {
        const all = await rt.sessions.list({ includeArchived: false })
        const matching = all.filter((record) => {
          const ownership = resolveSessionOwnership(
            record,
            ctx.bindings,
            ctx.larkProjectIds,
            ctx.projectsById,
          )
          if (ownership?.channel !== 'local') return false
          if (!chatId) return true
          return chatId === 'quick'
            ? ownership.chatKind === 'quick'
            : ownership.chatId === chatId
        })
        const built = await Promise.all(
          matching.map((record) => buildDesktopSession(record, ctx, rt)),
        )
        return built
          .filter(
            (
              entry,
            ): entry is NonNullable<
              Awaited<ReturnType<typeof buildDesktopSession>>
            > => Boolean(entry),
          )
          .map((entry) => entry.session)
      }
      throw new Error(`Unknown channel: ${channel}`)
    }

    const listProjects = async (rt: VelaRuntime): Promise<Project[]> => {
      const ctx = await getLarkContext(rt)
      const allProjects = await rt.projects.list({
        includeArchived: false,
      })
      const localProjects: LocalProject[] = []
      for (const p of allProjects) {
        if (ctx.larkProjectIds.has(p.id)) continue
        if (p.config?.cliImplicit === true) continue
        const effectiveLocation =
          p.defaultLocation ??
          (p.cwd ? { environment: 'local', cwd: p.cwd } : undefined)
        const effectiveCwd = effectiveLocation?.cwd
        if (!effectiveCwd) continue
        localProjects.push({
          id: p.id,
          channel: 'local' as const,
          cwd: effectiveCwd,
          ...(effectiveLocation ? { location: effectiveLocation } : {}),
          ...((effectiveLocation?.environment ?? 'local') === 'local'
            ? { checks: probeLocalProjectChecks(effectiveCwd) }
            : {}),
          name: p.name,
        })
      }

      const larkEnabled = await isLarkEnabled(rt)
      const larkProjects: Project[] = []
      if (larkEnabled) {
        const adapterChats = await rt.channels.chats('lark').catch(() => [])
        const seenChatIds = new Set<string>()
        for (const root of ctx.bindings) {
          if (root.threadId || !root.enabled || !root.projectId) continue
          const project = ctx.projectsById.get(root.projectId)
          if (!project || project.archived) continue
          const sessionId = root.sessionId ?? project.hubSessionId
          if (!sessionId) continue
          seenChatIds.add(root.externalId)
          const chatMeta = adapterChats.find(
            (c) => c.chatId === root.externalId,
          )
          larkProjects.push({
            id: root.externalId,
            channel: 'lark',
            ...(chatMeta?.name ? { name: chatMeta.name } : {}),
            sessionId,
          })
        }
        for (const chat of adapterChats) {
          if (seenChatIds.has(chat.chatId)) continue
          const root = ctx.bindings.find(
            (b) => b.externalId === chat.chatId && !b.threadId && b.enabled,
          )
          if (!root?.projectId) continue
          const project = ctx.projectsById.get(root.projectId)
          const sessionId = root.sessionId ?? project?.hubSessionId
          if (!project || project.archived || !sessionId) continue
          larkProjects.push({
            id: chat.chatId,
            channel: 'lark',
            ...(chat.name ? { name: chat.name } : {}),
            sessionId,
          })
        }
      }
      return [...localProjects, ...larkProjects]
    }

    const connectionState = async (rt: VelaRuntime, channel: string) => {
      if (channel === 'local') {
        return conn.disconnected
          ? {
              connected: false,
              error: 'Background service disconnected. Reconnecting…',
            }
          : { connected: true }
      }
      if (channel === 'lark') {
        const statuses = await rt.channels.list().catch(() => [])
        const larkStatus = statuses.find((s) => s.name === 'lark')
        const state = await rt.settings.get().catch(() => undefined)
        const enabled = state
          ? state.lark.enabled
          : larkStatus?.enabled !== false
        if (!enabled) return { connected: false }
        const error = state?.lark.startupError ?? larkStatus?.error
        return {
          connected: larkStatus?.connected ?? false,
          ...(error ? { error } : {}),
        }
      }
      throw new Error(`Unknown channel: ${channel}`)
    }

    const executeRequest = async (
      rt: VelaRuntime,
      request: Request,
      sender?: WebContents,
    ) => {
      switch (request.method) {
        case 'channels': {
          const state = await rt.settings.get().catch(() => undefined)
          const larkAvailable = state
            ? state.lark.enabled && !state.lark.startupError
            : await isLarkEnabled(rt)
          return [
            { name: 'local', description: 'Work on this computer' },
            ...(larkAvailable ? [{ name: 'lark', description: 'Lark' }] : []),
          ]
        }
        case 'settings': {
          const state = withPreferences(await rt.settings.get())
          if (sender && !hydratedSenders.has(sender)) {
            hydratedSenders.add(sender)
            void hydrateRunningStreams(rt, sender).catch(() => {})
          }
          return state
        }
        case 'saveModel':
          return withPreferences(await rt.settings.saveModel(request.input))
        case 'saveLark': {
          if (
            ('enabled' in request.input && request.input.enabled === false) ||
            (!('enabled' in request.input) && !('removeChat' in request.input))
          ) {
            pendingLarkDiscovery = undefined
          }
          return withPreferences(await rt.settings.saveLark(request.input))
        }
        case 'savePreferences': {
          const saved = savePreferences(request.input, userDataDir)
          const bg = resolveCanvasColor(saved.theme)
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) win.setBackgroundColor(bg)
          }
          return withPreferences(await rt.settings.get())
        }
        case 'discoverLarkGroup': {
          const found = await rt.settings.discoverLarkGroup()
          pendingLarkDiscovery = found
          return found
        }
        case 'confirmLarkGroup': {
          if (!pendingLarkDiscovery?.chatId) {
            throw new Error('No pending group approval.')
          }
          const chatId = pendingLarkDiscovery.chatId
          pendingLarkDiscovery = undefined
          await rt.settings.confirmLarkGroup(chatId)
          return
        }
        case 'cancelLarkSetup':
          pendingLarkDiscovery = undefined
          return rt.settings.cancelLarkSetup()
        case 'sessions':
          return sessionsFor(rt, request.channel, request.chatId)
        case 'createSession':
          return createDesktopSession(rt, request.input)
        case 'renameSession':
          return renameDesktopSession(rt, request.input)
        case 'deleteSession': {
          const deleted = await deleteDesktopSession(rt, request.input)
          if (deleted) {
            activeDispatcher?.invalidateSession(request.input.sessionId)
            runSummaryTracker.cache.delete(request.input.sessionId)
            evictSessionFailureCache(rt, request.input.sessionId)
            publish({
              type: 'channel',
              channel: 'local',
              value: { type: 'channel_status', connected: true, reset: true },
            })
          }
          return deleted
        }
        case 'connection':
          return connectionState(rt, request.channel)
        case 'submit':
          return submitDesktopMessage(
            rt,
            await isLarkEnabled(rt),
            clientIdTracker,
            request,
          )
        case 'stop':
          return stopDesktopTarget(rt, request)
        case 'projects':
          return listProjects(rt)
        case 'openProject':
          return openLocalDesktopProject(rt, request.input)
        case 'removeProject': {
          const removed = await removeDesktopProject(rt, request.input)
          if (removed) {
            evictSessionFailureCache(rt)
            publish({
              type: 'channel',
              channel: 'local',
              value: { type: 'channel_status', connected: true, reset: true },
            })
          }
          return removed
        }
        case 'chooseFolder': {
          const owner =
            BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
          const result = owner
            ? await dialog.showOpenDialog(owner, {
                properties: ['openDirectory'],
              })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
          return result.canceled ? undefined : result.filePaths[0]
        }
        case 'messages':
          return fetchDesktopMessages(rt, request.input, clientIdTracker)
        case 'openMessageLink': {
          const url =
            typeof request.url === 'string' && URL.canParse(request.url)
              ? new URL(request.url)
              : undefined
          if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
            throw new Error('Only HTTP and HTTPS links can be opened')
          }
          await shell.openExternal(url.href)
          return
        }
        case 'copyMessageCode':
          if (typeof request.text !== 'string') {
            throw new Error('Code to copy must be text')
          }
          clipboard.writeText(request.text)
          return
        case 'openLarkChat': {
          if (!(await isLarkEnabled(rt))) {
            throw new Error('Lark is not available in this app')
          }
          const chats = await rt.channels.chats('lark').catch(() => [])
          if (!chats.some((chat) => chat.chatId === request.chatId)) {
            throw new Error('Open a Lark group that is enabled in this app')
          }
          await shell.openExternal(larkChatLink(request.chatId))
          return
        }
        case 'listRoutines':
        case 'createRoutine':
        case 'editRoutine':
        case 'cancelRoutine':
          return handleDesktopRoutineRequest(rt, undefined, request)
        default:
          throw new Error('Unknown desktop request')
      }
    }

    const handle = async (request: Request, sender?: WebContents) => {
      const mutating = MUTATING_REQUEST_METHODS.has(request.method)
      if (conn.disconnected) {
        if (mutating) {
          void conn.reconnect().catch(() => {})
          throw new Error(
            'Background service disconnected and is reconnecting. Please try again.',
          )
        }
        await conn.reconnect()
      }

      try {
        return await executeRequest(conn.runtime(), request, sender)
      } catch (error) {
        if (!isDisconnectError(error) || disposed) throw error
        if (mutating) {
          void conn.reconnect({ force: true }).catch(() => {})
          throw error
        }
        const recovered = await conn.reconnect({ force: true })
        return executeRequest(recovered, request, sender)
      }
    }

    ipcMain.handle(REQUEST, (event, request: Request) =>
      handle(request, event.sender),
    )

    const dispose = async () => {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(REQUEST)
      clearTimersAndCache()
      await eventCatchUp.drain().catch(() => {})
      await conn.dispose()
    }

    const beforeQuit = async (): Promise<boolean> => {
      const prefs = loadPreferences(userDataDir)
      const quitOk = await conn.confirmAndStopBeforeQuit(prefs.stopDaemonOnQuit)
      if (quitOk) {
        disposed = true
        ipcMain.removeHandler(REQUEST)
        clearTimersAndCache()
        await eventCatchUp.drain().catch(() => {})
      }
      return quitOk
    }

    return {
      initialTheme: () => loadPreferences(userDataDir).theme,
      dispose,
      beforeQuit,
    }
  } catch (error) {
    ipcMain.removeHandler(REQUEST)
    clearTimersAndCache()
    await conn.dispose()
    throw error
  }
}
