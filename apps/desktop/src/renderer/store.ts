import type {
  DesktopPreferences,
  Event,
  Message,
  ModelSetup,
  Project,
  ProjectUpdatePatch,
  Session,
  SettingsState,
} from '../shared/bridge.ts'
import { discardComposerDraft } from './components/composer-drafts.ts'
import { errorMessage } from './errors.ts'
import { sessionProjectId } from './format.ts'
import {
  cancelSessionSend,
  clearSessionBranchDrafts,
  discardSessionDrafts,
  reconcileSessionBranchDrafts,
  restoreBranchBeforeArchive,
} from './session/branch-drafts.ts'
import { confirmCheckout } from './session/checkout-confirmation.ts'
import { applyStreamEvent } from './session/stream-state.ts'
import {
  clearLarkCursors,
  createLocalHistoryController,
  readLarkGroupHistory,
  readLarkTopicHistory,
} from './store-history.ts'
import { publish, snapshot } from './store-snapshot.ts'
import {
  applyChannelEventState,
  applyLocalEventState,
  deleteSessionSnapshotState,
  type LiveFailure,
  mergeSessionMessages,
  readDesktopFrame,
  reconcileFailures,
  reconcileLarkMessagesSnapshot,
  reconcileLocalMessages,
  removeProjectSnapshotState,
  type Snapshot,
  sessionMap,
  syncVisibleLarkState,
} from './store-state.ts'
import { createSubmitActions } from './store-submit.ts'
import { vela } from './vela.ts'

export { useStore } from './store-snapshot.ts'
export type { Snapshot }

const navigationListeners = new Set<
  (sessionId: string, channel?: string) => void
>()
let starting: Promise<void> | undefined
const attempts = new Map<string, LiveFailure>()

export function onNavigateSession(
  listener: (sessionId: string, channel?: string) => void,
): () => void {
  navigationListeners.add(listener)
  return () => {
    navigationListeners.delete(listener)
  }
}

let errorView = 'home'
let viewGeneration = 0

const pageError = (view = errorView) => {
  const generation = viewGeneration
  return (error: string) => {
    if (error && (generation !== viewGeneration || view !== errorView)) return
    publish({ error })
  }
}

export function dismissPageError() {
  publish({ error: '' })
}

export function reportPageError(view: string, cause: unknown) {
  pageError(view)(errorMessage(cause))
}

export function setErrorView(view: string) {
  if (view === errorView) return
  errorView = view
  viewGeneration += 1
  if (snapshot.error) publish({ error: '' })
}

export { errorMessage } from './errors.ts'

function mergeMessages(
  sessionId: string,
  incoming: Message[],
  handedOver?: Snapshot['streams'],
) {
  localHistory.noteLive(sessionId, incoming)
  const existingList = snapshot.messages[sessionId] ?? []
  if (incoming.length === 0) {
    if (snapshot.messages[sessionId] === undefined) {
      publish({
        messages: { ...snapshot.messages, [sessionId]: [] },
      })
    }
    return
  }
  // One publish, so the committed message and the live turn it replaced land in the same render.
  publish({
    ...(handedOver ? { streams: handedOver } : {}),
    messages: {
      ...snapshot.messages,
      [sessionId]: mergeSessionMessages(existingList, incoming),
    },
  })
}

function replaceMessages(
  sessionId: string,
  incoming: Message[],
  liveSinceReadStart?: ReadonlySet<string>,
) {
  publish({
    messages: {
      ...snapshot.messages,
      [sessionId]: reconcileLocalMessages(
        snapshot.messages[sessionId] ?? [],
        incoming,
        liveSinceReadStart,
        snapshot.sessions[sessionId]?.engine?.driver,
      ),
    },
  })
}

function mergeSessions(sessions: Session[], optimistic = false) {
  const merged = { ...snapshot.sessions }
  for (const session of sessions) {
    const previous = merged[session.sessionId]
    if (!optimistic && session.archived) {
      if (!previous?.archived) cancelSessionSend(session.sessionId)
      clearSessionBranchDrafts(session.sessionId)
    }
    merged[session.sessionId] =
      session.worktreeId &&
      session.worktreeId === previous?.worktreeId &&
      !session.workspaceCwd
        ? { ...session, workspaceCwd: previous.workspaceCwd }
        : session
  }
  publish({
    sessions: merged,
    ...reconcileFailures(sessions, snapshot.failures, snapshot.hidden),
  })
}

const localHistory = createLocalHistoryController({
  hasMessages: (sessionId) => (snapshot.messages[sessionId] ?? []).length > 0,
  onMerge: (sessionId, incoming) => mergeMessages(sessionId, incoming),
  onReplace: replaceMessages,
  report: (place, message) => pageError(place)(message),
})

const clearLocalSessionState = (sessionId: string) => {
  localHistory.clearSession(sessionId)
}

const invalidateAllLocalHistory = () => {
  localHistory.invalidateAll([
    ...Object.keys(snapshot.messages),
    ...[...visibleLocalSessions].map((item) => item.sessionId),
  ])
}

const loadLocalMessages = (
  place: string,
  sessionId: string,
  firstOnly = false,
) => localHistory.load(place, sessionId, firstOnly)

const reconcileLark = (
  sessionId: string,
  messages: Message[],
  hasEarlier?: boolean,
) =>
  publish(
    reconcileLarkMessagesSnapshot(snapshot, sessionId, messages, hasEarlier),
  )

function loadLarkGroupPage(
  project: Extract<Project, { channel: 'lark' }>,
  older = false,
): Promise<string | undefined> {
  return readLarkGroupHistory({
    project,
    older,
    shown: (sessionId) => snapshot.messages[sessionId] ?? [],
    onPage: reconcileLark,
  })
}

function loadLarkTopicMessages(sessionId: string): Promise<string | undefined> {
  return readLarkTopicHistory({
    sessionId,
    shown: (sessionId) => snapshot.messages[sessionId] ?? [],
    onMessages: reconcileLark,
  })
}

const visibleLocalSessions = new Set<{ place: string; sessionId: string }>()
let visibleLarkGroup: Extract<Project, { channel: 'lark' }> | undefined
let visibleLarkTopic:
  | { projectId: string; session: Session; report: (notice: string) => void }
  | undefined

/** Only the mounted Lark group page receives automatic history refreshes. */
export function watchLarkProject(project: Project) {
  if (project.channel !== 'lark') return
  visibleLarkGroup = project
  return () => {
    if (visibleLarkGroup === project) visibleLarkGroup = undefined
  }
}

/** Reads one session's whole history; full-width SessionView and Lark Topics use it. */
export function loadSession(
  place: string,
  sessionId: string,
  report: (notice: string) => void,
) {
  const session = snapshot.sessions[sessionId]
  if (session?.channel !== 'lark') {
    const localTarget = { place, sessionId }
    visibleLocalSessions.add(localTarget)
    void loadLocalMessages(place, sessionId)
    return () => {
      visibleLocalSessions.delete(localTarget)
    }
  }
  const projectId = sessionProjectId(session) ?? place.replace(/^project:/, '')
  const topic = { projectId, session, report }
  visibleLarkTopic = topic
  void loadLarkTopicMessages(sessionId).then((error) => {
    if (error && visibleLarkTopic === topic) report(error)
  })
  return () => {
    if (visibleLarkTopic === topic) visibleLarkTopic = undefined
  }
}

export async function loadQuickChats() {
  const report = pageError('quick')
  try {
    const sessions = await vela.sessions('local', 'quick')
    mergeSessions(sessions)
    if (sessions[0]) {
      await loadLocalMessages('quick', sessions[0].sessionId)
    }
  } catch (cause) {
    report(errorMessage(cause))
  }
}

/** Reads a project's sessions, ensures a Local hub session exists, and loads initial history. */
export async function loadProject(projectId: string) {
  const report = pageError(`project:${projectId}`)
  let project = snapshot.projects.find((item) => item.id === projectId)
  if (!project) return
  if (project.channel === 'lark') {
    if (snapshot.connections.lark?.connected !== true) return
    try {
      mergeSessions(await vela.sessions('lark', project.id))
    } catch (cause) {
      report(errorMessage(cause))
      return
    }
    const error = await loadLarkGroupPage(project)
    if (error) report(error)
    return
  }
  try {
    if (!project.hubSessionId) {
      const ensured = await vela.ensureProjectHub({ projectId })
      if (ensured) {
        project = ensured
        publish({
          projects: snapshot.projects.map((p) =>
            p.id === projectId ? ensured : p,
          ),
        })
      }
    }
    const sessions = await vela.sessions('local', projectId)
    mergeSessions(sessions)
    const hubId =
      project.hubSessionId ?? sessions.find((s) => s.isHub)?.sessionId
    if (hubId) await loadLocalMessages(`project:${projectId}`, hubId)
    const latest = sessions.find((s) => !s.isHub && !s.archived)
    if (latest)
      await loadLocalMessages(`project:${projectId}`, latest.sessionId)
  } catch (cause) {
    report(errorMessage(cause))
  }
}

/** One older page of a Lark group's history. */
export function loadEarlierLark(project: Project) {
  if (project.channel !== 'lark') return
  const report = pageError(`project:${project.id}`)
  void loadLarkGroupPage(project, true).then((error) => {
    if (error) report(error)
  })
}

export async function refreshLocalSessions(): Promise<void> {
  mergeSessions(await vela.sessions('local'))
}

export async function refresh() {
  const report = pageError()
  try {
    const { projects, sessions, connections } = await readDesktopFrame(
      vela,
      errorMessage,
    )
    const nextSessions = sessionMap(sessions)
    if (connections.local?.connected) reconcileSessionBranchDrafts(nextSessions)
    publish({
      projects,
      sessions: nextSessions,
      connections,
      ...reconcileFailures(sessions, snapshot.failures, snapshot.hidden),
    })
  } catch (cause) {
    report(errorMessage(cause))
  }
}

async function reload() {
  const report = pageError()
  try {
    const [settings, frame] = await Promise.all([
      vela.settings(),
      readDesktopFrame(vela, errorMessage),
    ])
    const sessions = sessionMap(frame.sessions)
    if (frame.connections.local?.connected)
      reconcileSessionBranchDrafts(sessions)
    publish({
      ready: true,
      settings,
      projects: frame.projects,
      sessions,
      connections: frame.connections,
      ...reconcileFailures(frame.sessions, snapshot.failures, snapshot.hidden),
    })
    report('')
  } catch (cause) {
    report(errorMessage(cause))
  }
}

export async function saveModel(input: ModelSetup): Promise<SettingsState> {
  const settings = await vela.saveModel(input)
  publish({ settings })
  return settings
}
export async function savePreferences(
  input: Partial<DesktopPreferences>,
): Promise<SettingsState> {
  const prev = snapshot.settings
  if (prev) {
    publish({ settings: { ...prev, ...input } })
  }
  try {
    const settings = await vela.savePreferences(input)
    publish({ settings })
    if (input.pinnedWorkspaces !== undefined) await refresh()
    return settings
  } catch (cause) {
    if (prev) publish({ settings: prev })
    throw cause
  }
}
export async function pinWorkspace(cwd: string): Promise<string> {
  const res = await vela.pinWorkspace(cwd)
  publish({ settings: res.settings })
  await refreshLocalSessions()
  return res.cwd
}

export async function confirmLarkGroup(chatId: string) {
  await vela.confirmLarkGroup()
  await reload()
  const project = snapshot.projects.find(
    (item) => item.channel === 'lark' && item.id === chatId,
  )
  if (!project) {
    throw new Error(
      'Group saved, but it is missing from the active Lark configuration.',
    )
  }
  return project
}

export async function openProject(input: {
  cwd: string
  name?: string
  environment?: string
}) {
  const project = await vela.openProject(input)
  await reload()
  await loadProject(project.id)
  return project
}

export async function refreshProjects(): Promise<void> {
  try {
    const projects = await vela.projects()
    publish({ projects })
  } catch (cause) {
    pageError()(errorMessage(cause))
  }
}

export async function updateProjectSettings(
  projectId: string,
  patch: ProjectUpdatePatch,
) {
  const updated = await vela.updateProject(projectId, patch)
  await reload()
  return updated
}

export async function removeProject(projectId: string): Promise<boolean> {
  const prevProjects = snapshot.projects
  const prevSessions = snapshot.sessions
  const prevMessages = snapshot.messages
  publish(
    removeProjectSnapshotState(snapshot, projectId, clearLocalSessionState),
  )
  try {
    const removed = await vela.removeProject({ projectId })
    if (removed) {
      discardComposerDraft(`home:${projectId}`)
      discardComposerDraft(`project:${projectId}`)
      for (const session of Object.values(prevSessions))
        if (session.projectId === projectId)
          discardSessionDrafts(session.sessionId)
    } else {
      publish({
        projects: prevProjects,
        sessions: prevSessions,
        messages: prevMessages,
      })
    }
    return removed
  } catch (cause) {
    publish({
      projects: prevProjects,
      sessions: prevSessions,
      messages: prevMessages,
    })
    pageError()(errorMessage(cause))
    return false
  }
}

export async function applyEngine(
  sessionId: string,
  choice: import('../shared/engine.ts').EngineChoice,
  handoff: boolean,
) {
  const updated = await vela.applySessionEngine(sessionId, choice, handoff)
  mergeSessions([updated])
  return updated
}

export async function createSession(
  projectId: string | null,
  opts?:
    | string
    | {
        name?: string
        cwd?: string
        driver?: string
        model?: string | null
        thinkingLevel?: string | null
      },
): Promise<Session> {
  const input =
    typeof opts === 'string'
      ? { projectId, name: opts }
      : { projectId, ...opts }
  const created = await vela.createSession(input)
  localHistory.markComplete(created.sessionId)
  publish({
    sessions: { ...snapshot.sessions, [created.sessionId]: created },
    messages: {
      ...snapshot.messages,
      [created.sessionId]: snapshot.messages[created.sessionId] ?? [],
    },
  })
  return created
}

export async function renameSession(
  sessionId: string,
  name: string,
): Promise<Session | undefined> {
  const prev = snapshot.sessions[sessionId]
  if (prev) {
    mergeSessions([{ ...prev, task: name }])
  }
  try {
    const renamed = await vela.renameSession({ sessionId, name })
    if (renamed) mergeSessions([renamed])
    return renamed
  } catch (cause) {
    if (prev) mergeSessions([prev])
    throw cause
  }
}

export async function setSessionArchived(
  sessionId: string,
  archived: boolean,
): Promise<Session | undefined> {
  const prev = snapshot.sessions[sessionId]
  if (archived) {
    if (prev?.worktreeId && !(await confirmCheckout(prev, 'Resolve')))
      return prev
    cancelSessionSend(sessionId)
    await restoreBranchBeforeArchive(sessionId)
  }
  if (prev) {
    mergeSessions([{ ...prev, archived }], true)
  }
  try {
    const updated = await vela.setSessionArchived({ sessionId, archived })
    if (updated) mergeSessions([updated])
    else if (prev) mergeSessions([prev])
    return updated
  } catch (cause) {
    if (prev) mergeSessions([prev])
    throw cause
  }
}

export async function deleteSession(
  sessionId: string,
  report = pageError(),
): Promise<boolean> {
  const target = snapshot.sessions[sessionId]
  const confirmed = target?.worktreeId
    ? await confirmCheckout(target, 'Delete')
    : undefined
  if (target?.worktreeId && !confirmed) return false
  cancelSessionSend(sessionId)
  const prevSessions = snapshot.sessions
  const prevMessages = snapshot.messages
  const hadSession = Boolean(prevSessions[sessionId])
  if (hadSession) {
    publish(deleteSessionSnapshotState(snapshot, sessionId))
  }
  try {
    const deleted = await vela.deleteSession({
      sessionId,
      ...(confirmed ? { confirmed } : {}),
    })
    if (deleted) {
      clearLocalSessionState(sessionId)
      discardSessionDrafts(sessionId)
      publish(deleteSessionSnapshotState(snapshot, sessionId))
      report('')
    } else if (hadSession) {
      publish({ sessions: prevSessions, messages: prevMessages })
    }
    return deleted
  } catch (cause) {
    if (hadSession) {
      publish({ sessions: prevSessions, messages: prevMessages })
    }
    report(errorMessage(cause))
    return false
  }
}

const submitActions = createSubmitActions({
  getSnapshot: () => snapshot,
  getViewGeneration: () => viewGeneration,
  pageError,
  publish,
  mergeMessages,
  mergeSessions,
  onUnknownLocal: (sid) => localHistory.deleteComplete(sid),
  loadLarkGroupPage,
  loadLarkTopicMessages,
  createSession,
  deleteSession,
})

export const {
  sendInProject,
  startSession,
  sendInSession,
  sendInNewLocalSession,
} = submitActions

/** Opens the enabled group in Lark; a topic has no documented deep link. */
export async function openLarkChat(
  chatId: string,
  report: (notice: string) => void,
) {
  try {
    await vela.openLarkChat(chatId)
    report('')
  } catch (cause) {
    report(errorMessage(cause))
  }
}

function apply(value: Extract<Event, { type: 'local' }>['value']) {
  if (value.type === 'branch_changed' && value.sessionId) {
    const id = value.sessionId
    if (value.data.navigation) {
      cancelSessionSend(id)
      applyLocalEventState({
        value: { ...value, type: 'session_reset', data: {} },
        snapshot,
        attempts,
        publish,
        mergeSessions,
        mergeMessages,
        onSessionReset: clearLocalSessionState,
      })
      const view = [...visibleLocalSessions].find(
        (item) => item.sessionId === id,
      )
      if (view) void loadLocalMessages(view.place, id)
    }
    window.dispatchEvent(new CustomEvent('vela-branch-changed', { detail: id }))
    return
  }
  if (value.type === 'session_deleted')
    discardSessionDrafts(value.data.sessionId)
  applyLocalEventState({
    value,
    snapshot,
    attempts,
    publish,
    mergeSessions,
    mergeMessages,
    onSessionReset: clearLocalSessionState,
  })
}

/** Re-reads Local/Lark history or frame state after a channel event arrives. */
function syncVisibleLarkViews() {
  syncVisibleLarkState({
    visibleGroup: visibleLarkGroup,
    visibleTopic: visibleLarkTopic,
    fetchLarkSessions: (chatId) => vela.sessions('lark', chatId),
    loadGroupPage: loadLarkGroupPage,
    loadTopicMessages: loadLarkTopicMessages,
    mergeSessions,
    pageError,
    isCurrentGroup: (id) => visibleLarkGroup?.id === id,
    isCurrentTopic: (topic) => visibleLarkTopic === topic,
  })
}

function applyChannel(
  channel: string,
  value: Extract<Event, { type: 'channel' }>['value'],
) {
  applyChannelEventState({
    channel,
    value,
    getSnapshot: () => snapshot,
    publish,
    invalidateAllLocalHistory,
    clearLarkCursors,
    refresh,
    visibleLocal: [...visibleLocalSessions],
    visibleGroup: visibleLarkGroup,
    visibleTopic: visibleLarkTopic,
    loadLocal: loadLocalMessages,
    loadGroupPage: loadLarkGroupPage,
    loadTopicMessages: loadLarkTopicMessages,
    fetchLarkSessions: (chatId) => vela.sessions('lark', chatId),
    mergeSessions,
    pageError,
    isCurrentGroup: (id) => visibleLarkGroup?.id === id,
    isCurrentTopic: (topic) => visibleLarkTopic === topic,
  })
}

/** Stops the run this session is in, if it still has one. */
export async function stop(session: Session, report = pageError()) {
  const runId = session.runId ?? session.waitingRunId
  if (!runId) return
  try {
    await vela.stop(
      session.channel,
      {
        sessionId: session.sessionId,
        ...(session.chatId ? { chatId: session.chatId } : {}),
        ...(session.topic ? { rootId: session.topic.rootId } : {}),
      },
      runId,
    )
  } catch (cause) {
    report(errorMessage(cause))
  }
}
/** Subscribes once and reads the recorded projects and sessions. */
export async function start() {
  starting ??= (async () => {
    vela.onEvent((event) => {
      if (event.type === 'local') apply(event.value)
      else if (event.type === 'stream') {
        const delta = event.value
        const live = snapshot.streams[delta.sessionId]
        const batch =
          delta.type === 'thinking_delta' ||
          delta.type === 'tool_output_delta' ||
          (delta.type === 'text_delta' &&
            !!live?.text &&
            !live.textStepCommitted)
        publish(
          applyStreamEvent({
            streams: snapshot.streams,
            messages: snapshot.messages,
            finishedRuns: snapshot.finishedRuns,
            channel: event.channel,
            driver: snapshot.sessions[delta.sessionId]?.engine?.driver,
            event: delta,
          }),
          batch,
        )
      } else if (event.type === 'session' && event.channel !== 'local') {
        mergeSessions([event.value.session])
      } else if (
        event.type === 'status' &&
        event.channel === 'lark' &&
        event.value.sessionId
      ) {
        publish({
          statuses: {
            ...snapshot.statuses,
            [event.value.sessionId]: event.value.text,
          },
        })
      } else if (event.type === 'connection') {
        const wasConnected = snapshot.connections[event.channel]?.connected
        publish({
          connections: {
            ...snapshot.connections,
            [event.channel]: event.value,
          },
        })
        if (
          event.channel === 'lark' &&
          wasConnected !== true &&
          event.value.connected
        ) {
          void refresh().then(() => syncVisibleLarkViews())
        }
      } else if (event.type === 'channel') {
        applyChannel(event.channel, event.value)
      } else if (event.type === 'settings') {
        publish({ settings: event.value })
        void refresh()
      } else if (event.type === 'navigate_session') {
        for (const listener of navigationListeners) {
          listener(event.sessionId, event.channel)
        }
      } else if (event.type === 'error') {
        publish({ error: event.value.message })
      }
    })
    await reload()
  })()
  return starting
}

export async function saveLark(input: Parameters<typeof vela.saveLark>[0]) {
  try {
    publish({ settings: await vela.saveLark(input) })
  } finally {
    await reload()
  }
}
