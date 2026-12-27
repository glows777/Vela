import type {
  ComposerAttachment,
  Connection,
  DesktopBridge,
  Event,
  Message,
  Project,
  Session,
  SettingsState,
} from '../shared/bridge.ts'
import { usesNativeReceipts } from '../shared/engine.ts'
import { stripUiTurnContract } from '../shared/intelligent-ui/ui-turn-contract.ts'
import type { SessionProgress } from './session/progress.ts'
import { rememberTextStarts } from './session/reply-blocks.ts'
import {
  clientMessageIdsOf,
  commitLiveStep,
  type FinishedRunsPatch,
  type LiveStreamState,
  retireCommittedLarkSpans,
  stripCommittedStreamTurn,
} from './session/stream-state.ts'

type Progress = SessionProgress
type VisibleLocalTarget = { place: string; sessionId: string }
type VisibleTopic = {
  projectId: string
  session: Session
  report: (notice: string) => void
}
type ChannelReloadCallbacks = {
  loadLocal: (place: string, sessionId: string) => Promise<unknown>
  loadGroupPage: (
    project: Extract<Project, { channel: 'lark' }>,
  ) => Promise<string | undefined>
  loadTopicMessages: (sessionId: string) => Promise<string | undefined>
  pageError: (view?: string) => (notice: string) => void
  isCurrentGroup: (id: string) => boolean
}

export type LiveFailure = {
  message: string
  errorKind?: string
  errorHint?: string
  runId?: string
  replyId?: string
}

export interface Snapshot {
  ready: boolean
  /** What Settings and the setup gate show; absent until the first read. */
  settings?: SettingsState
  projects: Project[]
  /** Every session the app hosts, by id. */
  sessions: Record<string, Session>
  /** Visible history per session id, loaded on demand. */
  messages: Record<string, Message[]>
  /** Latest progress per running session, from Local `progress` events. */
  progress: Record<string, Progress>
  /** Live streaming turns (`thinking_delta`, `text_delta`, `tool_*`) by session id. */
  streams: Record<string, LiveStreamState>
  /** Recently finished `runId`s per session so late buffered deltas cannot resurrect closed turns. */
  finishedRuns: FinishedRunsPatch
  /**
   * A failed run per session, shown as one card. `replyId` stays hidden while
   * the card is up and comes back if a newer run replaces it.
   */
  failures: Record<string, LiveFailure>
  /** Replies that repeat a failure the card already shows. */
  hidden: Record<string, true>
  /** The last status line a Lark topic recorded, by session id. */
  statuses: Record<string, string>
  /** Connection state per hosted channel. */
  connections: Record<string, Connection>
  /** Group/topic sessions with older history behind a cursor. */
  earlier: Record<string, true>
  /** The last action that failed, for the page to show. */
  error: string
}

export const initialSnapshot: Snapshot = {
  ready: false,
  projects: [],
  sessions: {},
  messages: {},
  progress: {},
  streams: {},
  finishedRuns: {},
  failures: {},
  hidden: {},
  statuses: {},
  connections: {},
  earlier: {},
  error: '',
}

export const withoutKey = <Value>(
  record: Record<string, Value>,
  key?: string,
) => {
  if (key === undefined || record[key] === undefined) return record
  const next = { ...record }
  delete next[key]
  return next
}

export const sessionMap = (sessions: Session[]) =>
  Object.fromEntries(sessions.map((session) => [session.sessionId, session]))

export function removeProjectSnapshotState(
  snapshot: Snapshot,
  projectId: string,
  onClearSession: (sessionId: string) => void,
): Partial<Snapshot> {
  const sessions = { ...snapshot.sessions }
  const messages = { ...snapshot.messages }
  const streams = { ...snapshot.streams }
  const finishedRuns = { ...snapshot.finishedRuns }
  let earlier = snapshot.earlier
  for (const [sid, session] of Object.entries(sessions)) {
    if (session.projectId === projectId) {
      delete sessions[sid]
      delete messages[sid]
      delete streams[sid]
      delete finishedRuns[sid]
      earlier = withoutKey(earlier, sid)
      onClearSession(sid)
    }
  }
  return {
    projects: snapshot.projects.filter((p) => p.id !== projectId),
    sessions,
    messages,
    streams,
    finishedRuns,
    ...(earlier !== snapshot.earlier ? { earlier } : {}),
    error: '',
  }
}

/** Clears transient Lark coordinator state after `session_reset` without wiping the group timeline. */
export function applyLarkSessionResetState(
  snapshot: Snapshot,
  sessionId: string,
): Partial<Snapshot> {
  const shown = snapshot.failures[sessionId]
  return {
    failures: withoutKey(snapshot.failures, sessionId),
    statuses: withoutKey(snapshot.statuses, sessionId),
    streams: withoutKey(snapshot.streams, sessionId),
    hidden: shown?.replyId
      ? withoutKey(snapshot.hidden, shown.replyId)
      : snapshot.hidden,
  }
}

export function deleteSessionSnapshotState(
  snapshot: Snapshot,
  sessionId: string,
): Partial<Snapshot> {
  return {
    sessions: withoutKey(snapshot.sessions, sessionId),
    messages: withoutKey(snapshot.messages, sessionId),
    failures: withoutKey(snapshot.failures, sessionId),
    progress: withoutKey(snapshot.progress, sessionId),
    streams: withoutKey(snapshot.streams, sessionId),
    finishedRuns: withoutKey(snapshot.finishedRuns, sessionId),
    earlier: withoutKey(snapshot.earlier, sessionId),
  }
}

export function reconcileLarkMessagesSnapshot(
  snapshot: Snapshot,
  sessionId: string,
  messages: Message[],
  hasEarlier?: boolean,
): Partial<Snapshot> {
  // Retire the steps whose exact rows landed (message identity), then let the legacy text fallback
  // handle rows without a delivery receipt. A fresh repeat of a modern row is never text-trimmed.
  const retired = retireCommittedLarkSpans(
    snapshot.streams,
    sessionId,
    messages,
    snapshot.messages[sessionId] ?? [],
  )
  return {
    messages: { ...snapshot.messages, [sessionId]: messages },
    streams: stripCommittedStreamTurn(retired, sessionId, messages),
    ...(hasEarlier === undefined
      ? {}
      : {
          earlier: hasEarlier
            ? { ...snapshot.earlier, [sessionId]: true }
            : withoutKey(snapshot.earlier, sessionId),
        }),
  }
}

/** Clears cached live failures superseded by newer refreshed/reconnected session states. */
export function reconcileFailures(
  sessions: readonly Session[],
  failures: Snapshot['failures'],
  hidden: Snapshot['hidden'],
) {
  let nextFailures = failures
  let nextHidden = hidden
  for (const session of sessions) {
    const shown = nextFailures[session.sessionId]
    if (!shown) continue
    const superseded =
      session.state === 'running' ||
      (session.lastFailure &&
        shown.runId &&
        shown.runId !== session.lastFailure.runId) ||
      (!session.lastFailure && session.state !== 'stopped')
    if (superseded) {
      nextFailures = withoutKey(nextFailures, session.sessionId)
      if (shown.replyId) nextHidden = withoutKey(nextHidden, shown.replyId)
    }
  }
  return {
    ...(nextFailures !== failures ? { failures: nextFailures } : {}),
    ...(nextHidden !== hidden ? { hidden: nextHidden } : {}),
  }
}

const byTime = (messages: Message[]) =>
  messages.toSorted((one, other) =>
    one.createdAt.localeCompare(other.createdAt),
  )

function isUncertainSubmitError(cause: unknown): boolean {
  const msg = cause instanceof Error ? cause.message : String(cause ?? '')
  return /Disconnected from Vela daemon|ECONNRESET|EPIPE|socket hang up|IPC/i.test(
    msg,
  )
}

function reloadAfterChannelReset(
  params: ChannelReloadCallbacks & {
    snapshot: Snapshot
    visibleLocal?: VisibleLocalTarget | readonly VisibleLocalTarget[]
    visibleGroup?: Extract<Project, { channel: 'lark' }>
    visibleTopic?: VisibleTopic
    isCurrentTopic: () => boolean
  },
): void {
  const { visibleLocal, visibleGroup, visibleTopic, snapshot } = params
  const localTargets = !visibleLocal
    ? []
    : Array.isArray(visibleLocal)
      ? visibleLocal
      : [visibleLocal]
  for (const target of localTargets) {
    if (snapshot.sessions[target.sessionId]) {
      void params.loadLocal(target.place, target.sessionId)
    }
  }
  if (visibleGroup) {
    const refreshedGroup = snapshot.projects.find(
      (item): item is Extract<Project, { channel: 'lark' }> =>
        item.channel === 'lark' && item.id === visibleGroup.id,
    )
    if (refreshedGroup) {
      const report = params.pageError(`project:${refreshedGroup.id}`)
      void params.loadGroupPage(refreshedGroup).then((error) => {
        if (error && params.isCurrentGroup(refreshedGroup.id)) report(error)
      })
    }
  }
  if (visibleTopic && snapshot.sessions[visibleTopic.session.sessionId]) {
    void params
      .loadTopicMessages(visibleTopic.session.sessionId)
      .then((error) => {
        if (error && params.isCurrentTopic()) visibleTopic.report(error)
      })
  }
}

export async function readDesktopFrame(
  api: Pick<
    DesktopBridge,
    'channels' | 'legacyProjects' | 'sessions' | 'connection'
  >,
  formatError: (cause: unknown) => string,
) {
  const channels = await api.channels()
  const names = channels.map((channel) => channel.name)
  const projects = await api.legacyProjects()
  const sessions = [
    ...(names.includes('local') ? await api.sessions('local') : []),
    ...(names.includes('lark') ? await api.sessions('lark') : []),
  ]
  const connectionChannels =
    projects.some((p) => p.channel === 'lark') && !names.includes('lark')
      ? [...names, 'lark']
      : names
  const connections = Object.fromEntries(
    await Promise.all(
      connectionChannels.map(async (name) => {
        try {
          return [name, await api.connection(name)] as const
        } catch (cause) {
          return [
            name,
            { connected: false, error: formatError(cause) },
          ] as const
        }
      }),
    ),
  )
  return { projects, sessions, connections }
}

export function mergeSessionMessages(
  existingList: Message[],
  incoming: Message[],
): Message[] {
  if (incoming.length === 0) return existingList
  const merged = new Map<string, Message>()
  for (const message of existingList) merged.set(message.id, message)
  for (const message of incoming) {
    const clientIds = clientMessageIdsOf(message)
    if (clientIds.length > 0) {
      for (const [id, existing] of merged) {
        if (
          id.startsWith('pending:') &&
          clientMessageIdsOf(existing).some((clientId) =>
            clientIds.includes(clientId),
          )
        ) {
          merged.delete(id)
        }
      }
    }
    merged.set(message.id, message)
  }
  return byTime([...merged.values()])
}

/** A native call may already be streaming or finished when its transcript row lands. */
function preserveToolActivity(
  message: Message,
  previous: Message['tools'],
): Message {
  if (!message.tools?.length || !previous?.length) return message
  const prior = new Map(previous.map((tool) => [tool.id, tool]))
  const tools = message.tools.map((tool) => {
    const live = prior.get(tool.id)
    if (tool.status !== 'pending' || !live || live.status === 'pending')
      return tool
    return { ...live, ...tool, status: live.status }
  })
  return { ...message, tools }
}

export function reconcileLocalMessages(
  existingList: Message[],
  incoming: Message[],
  liveSinceReadStart?: ReadonlySet<string>,
  driver?: string,
): Message[] {
  if (incoming.length === 0) {
    return existingList.filter(
      (m) => m.id.startsWith('pending:') || liveSinceReadStart?.has(m.id),
    )
  }
  const incomingClientIds = new Set(incoming.flatMap(clientMessageIdsOf))
  const existingNonPendingIds = new Set(
    existingList.filter((m) => !m.id.startsWith('pending:')).map((m) => m.id),
  )
  const newIncomingUsers = incoming.filter(
    (m) =>
      m.role === 'user' &&
      !m.images?.length &&
      clientMessageIdsOf(m).length === 0 &&
      !existingNonPendingIds.has(m.id),
  )
  const usedUserIndices = new Set<number>()
  const pendingUnmatched: Message[] = []
  for (const m of existingList) {
    if (!m.id.startsWith('pending:')) continue
    if (clientMessageIdsOf(m).some((id) => incomingClientIds.has(id))) {
      continue
    }
    if (m.role === 'user' && !m.images?.length && !usesNativeReceipts(driver)) {
      const trimmed = m.text.trim()
      const idx = newIncomingUsers.findIndex(
        (inc, i) =>
          !usedUserIndices.has(i) &&
          inc.text.trim() === trimmed &&
          inc.createdAt >= m.createdAt,
      )
      if (idx !== -1) {
        usedUserIndices.add(idx)
        continue
      }
    }
    pendingUnmatched.push(m)
  }
  const existingById = new Map(existingList.map((m) => [m.id, m]))
  const mergedIncoming = incoming.map((inc) =>
    preserveToolActivity(inc, existingById.get(inc.id)?.tools),
  )
  const incomingIds = new Set(mergedIncoming.map((m) => m.id))
  const newerLive = existingList.filter(
    (m) =>
      !m.id.startsWith('pending:') &&
      !incomingIds.has(m.id) &&
      Boolean(liveSinceReadStart?.has(m.id)),
  )
  return byTime([...mergedIncoming, ...pendingUnmatched, ...newerLive])
}

export function applyLocalEventState(params: {
  value: Extract<Event, { type: 'local' }>['value']
  snapshot: Snapshot
  attempts: Map<string, LiveFailure>
  publish: (change: Partial<Snapshot>) => void
  mergeSessions: (sessions: Session[]) => void
  /**
   * Merges a live message. A committing Local message also passes the live turn it replaced, so the
   * store can add the message and take the step off that turn in one publish (#645).
   */
  mergeMessages: (
    sessionId: string,
    incoming: Message[],
    handedOver?: Record<string, LiveStreamState>,
  ) => void
  onSessionReset?: (sessionId: string) => void
}) {
  const {
    value,
    snapshot,
    attempts,
    publish,
    mergeSessions,
    mergeMessages,
    onSessionReset,
  } = params
  const sessionId = value.sessionId
  if (value.type === 'session') {
    mergeSessions([value.data])
    return
  }
  if (value.type === 'session_deleted') {
    onSessionReset?.(value.data.sessionId)
    publish(deleteSessionSnapshotState(snapshot, value.data.sessionId))
    return
  }
  if (value.type === 'session_reset' && sessionId) {
    attempts.delete(sessionId)
    onSessionReset?.(sessionId)
    const shown = snapshot.failures[sessionId]
    publish({
      messages: withoutKey(snapshot.messages, sessionId),
      failures: withoutKey(snapshot.failures, sessionId),
      progress: withoutKey(snapshot.progress, sessionId),
      streams: withoutKey(snapshot.streams, sessionId),
      earlier: withoutKey(snapshot.earlier, sessionId),
      hidden: shown?.replyId
        ? withoutKey(snapshot.hidden, shown.replyId)
        : snapshot.hidden,
    })
    return
  }
  if (value.type === 'message') {
    const message = value.data
    const attempt = attempts.get(message.sessionId)
    if (message.role === 'assistant' && attempt && !attempt.replyId) {
      // A failure card replaces this reply, so the live turn keeps its partial answer until the
      // run's own event ends it rather than handing over words nobody will see again.
      attempt.replyId = message.id
      publish({ hidden: { ...snapshot.hidden, [message.id]: true } })
      mergeMessages(message.sessionId, [message])
      return
    }
    // The host sends a Local commit as the message and then the stream event that clears the live
    // turn, so on their own those frames leave one render holding the answer twice (#645). Hand the
    // step over in this same publish, keyed on the commit and its run, not on the words.
    const handedOver = commitLiveStep(snapshot.streams, message, value.runId)
    const live = handedOver && snapshot.streams[message.sessionId]
    const committed = preserveToolActivity(message, live?.tools)
    if (live) rememberTextStarts(committed, live.blocks)
    mergeMessages(message.sessionId, [committed], handedOver)
    return
  }
  if (value.type === 'progress') {
    if (sessionId) {
      publish({ progress: { ...snapshot.progress, [sessionId]: value.data } })
    }
    return
  }
  if (value.type === 'run_started') {
    if (sessionId) attempts.delete(sessionId)
    const shown = sessionId ? snapshot.failures[sessionId] : undefined
    publish({
      progress: withoutKey(snapshot.progress, sessionId),
      failures: withoutKey(snapshot.failures, sessionId),
      hidden: shown?.replyId
        ? withoutKey(snapshot.hidden, shown.replyId)
        : snapshot.hidden,
    })
    return
  }
  if (value.type === 'run_finished') {
    const attempt = sessionId ? attempts.get(sessionId) : undefined
    if (sessionId) attempts.delete(sessionId)
    const finished = value.data.outcome === 'failed' && attempt !== undefined
    publish({
      progress: withoutKey(snapshot.progress, sessionId),
      failures: finished
        ? {
            ...snapshot.failures,
            [sessionId!]: {
              message: attempt.message,
              ...(attempt.errorKind ? { errorKind: attempt.errorKind } : {}),
              ...(attempt.errorHint ? { errorHint: attempt.errorHint } : {}),
              ...((attempt.runId ?? value.runId)
                ? { runId: attempt.runId ?? value.runId }
                : {}),
              ...(attempt.replyId ? { replyId: attempt.replyId } : {}),
            },
          }
        : snapshot.failures,
      hidden:
        attempt?.replyId && !finished
          ? withoutKey(snapshot.hidden, attempt.replyId)
          : snapshot.hidden,
    })
    return
  }
  if (value.type === 'error' && sessionId) {
    const session = snapshot.sessions[sessionId]
    if (!session) return
    attempts.set(sessionId, {
      message: value.data.message,
      ...(value.data.code ? { errorKind: value.data.code } : {}),
      ...(value.data.hint ? { errorHint: value.data.hint } : {}),
      ...(value.runId ? { runId: value.runId } : {}),
    })
  }
}

export type LocalSendOutcome = 'accepted' | 'rejected' | 'unknown'

export function draftImages(attachments?: readonly ComposerAttachment[]) {
  const images = attachments?.flatMap((file) =>
    file.isImage && file.dataBase64
      ? [
          {
            source: 'draft' as const,
            name: file.name,
            preview: `data:${file.mimeType};base64,${file.dataBase64}`,
          },
        ]
      : [],
  )
  return images?.length ? { images } : {}
}

function formatOptimisticUserText(
  text: string,
  attachments?: readonly ComposerAttachment[],
): string {
  const trimmed = stripUiTurnContract(text).trim()
  const names = attachments
    ?.filter((file) => !file.isImage || !file.dataBase64)
    .map((att) => att.name)
    .join(', ')
  if (!names) return trimmed
  return trimmed ? `${trimmed}\n[Attached: ${names}]` : `[Attached: ${names}]`
}

export async function submitLocalFlow(params: {
  expectedLeafId?: string | null
  worktree?: boolean
  projectId: string | null
  sessionId: string
  text: string
  attachments?: ComposerAttachment[]
  model?: string
  thinkingLevel?: string
  getSnapshot: () => Snapshot
  publish: (change: Partial<Snapshot>) => void
  mergeMessages: (sessionId: string, incoming: Message[]) => void
  onUnknown: (sessionId: string) => void
  submit: DesktopBridge['submit']
  report: (notice: string) => void
  formatError: (cause: unknown) => string
}): Promise<LocalSendOutcome> {
  const { projectId, sessionId, text, attachments, model, thinkingLevel } =
    params
  const clientMessageId = crypto.randomUUID()
  params.mergeMessages(sessionId, [
    {
      id: `pending:${clientMessageId}`,
      sessionId,
      role: 'user',
      text: formatOptimisticUserText(text, attachments),
      ...draftImages(attachments),
      createdAt: new Date().toISOString(),
      clientMessageId,
    },
  ])
  try {
    await params.submit('local', {
      ...(params.expectedLeafId !== undefined && {
        expectedLeafId: params.expectedLeafId,
      }),
      ...(params.worktree ? { worktree: true } : {}),
      projectId,
      sessionId,
      text,
      ...(attachments?.length ? { attachments } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      clientMessageId,
    })
    params.report('')
    return 'accepted'
  } catch (cause) {
    const current = params.getSnapshot()
    // An authoritative receipt can beat a failed IPC response back to the renderer.
    if (
      current.messages[sessionId]?.some(
        (row) =>
          !row.id.startsWith('pending:') &&
          clientMessageIdsOf(row).includes(clientMessageId),
      )
    ) {
      params.report('')
      return 'accepted'
    }
    if (isUncertainSubmitError(cause)) {
      params.onUnknown(sessionId)
      params.report(params.formatError(cause))
      return 'unknown'
    }
    params.publish({
      messages: {
        ...current.messages,
        [sessionId]: (current.messages[sessionId] ?? []).filter(
          (message) => message.id !== `pending:${clientMessageId}`,
        ),
      },
    })
    params.report(params.formatError(cause))
    return 'rejected'
  }
}

export function syncVisibleLarkState(
  params: Omit<ChannelReloadCallbacks, 'loadLocal'> & {
    visibleGroup?: Extract<Project, { channel: 'lark' }>
    visibleTopic?: VisibleTopic
    fetchLarkSessions: (chatId: string) => Promise<Session[]>
    mergeSessions: (sessions: Session[]) => void
    isCurrentTopic: (topic: VisibleTopic) => boolean
  },
): void {
  const { visibleGroup, visibleTopic } = params
  if (visibleGroup) {
    const report = params.pageError(`project:${visibleGroup.id}`)
    void params
      .fetchLarkSessions(visibleGroup.id)
      .then((sessions) => params.mergeSessions(sessions))
      .catch(() => {})
    void params.loadGroupPage(visibleGroup).then((error) => {
      if (error && params.isCurrentGroup(visibleGroup.id)) report(error)
    })
  }
  if (visibleTopic) {
    void params
      .loadTopicMessages(visibleTopic.session.sessionId)
      .then((error) => {
        if (error && params.isCurrentTopic(visibleTopic)) {
          visibleTopic.report(error)
        }
      })
  }
}

export function applyChannelEventState(
  params: ChannelReloadCallbacks & {
    channel: string
    value: Extract<Event, { type: 'channel' }>['value']
    getSnapshot: () => Snapshot
    publish: (change: Partial<Snapshot>) => void
    invalidateAllLocalHistory: () => void
    clearLarkCursors: () => void
    refresh: () => Promise<void>
    visibleLocal?: VisibleLocalTarget | readonly VisibleLocalTarget[]
    visibleGroup?: Extract<Project, { channel: 'lark' }>
    visibleTopic?: VisibleTopic
    fetchLarkSessions: (chatId: string) => Promise<Session[]>
    mergeSessions: (sessions: Session[]) => void
    isCurrentTopic: (topic: VisibleTopic) => boolean
  },
): void {
  const { channel, value } = params
  const snapshot = params.getSnapshot()
  const prevLocalConnected = snapshot.connections.local?.connected
  if (channel === 'local' && value.type === 'channel_status') {
    params.publish({
      connections: {
        ...snapshot.connections,
        local: {
          connected: value.connected,
          ...(value.error ? { error: value.error } : {}),
        },
      },
    })
    if (!value.connected && value.error) {
      params.publish({ error: value.error })
    } else if (
      value.connected &&
      prevLocalConnected === false &&
      snapshot.error
    ) {
      params.publish({ error: '' })
    }
  }
  const reset = value.type === 'channel_status' && value.reset === true
  if (reset) {
    const isLarkReset = channel === 'lark'
    const isReconnectReset = channel === 'local' && prevLocalConnected === false
    if (isReconnectReset) {
      params.publish({ streams: {}, finishedRuns: {} })
    } else if (isLarkReset) {
      const preservedStreams: Record<string, LiveStreamState> = {}
      for (const [sid, stream] of Object.entries(snapshot.streams)) {
        if (stream.channel !== 'lark') preservedStreams[sid] = stream
      }
      params.publish({ streams: preservedStreams })
    }
    if (!isLarkReset) params.invalidateAllLocalHistory()
    params.clearLarkCursors()
    const { visibleLocal, visibleGroup, visibleTopic } = params
    void params.refresh().then(() => {
      const latest = params.getSnapshot()
      if (!isLarkReset && !isReconnectReset) {
        const activeStreams: Record<string, LiveStreamState> = {}
        for (const [sid, stream] of Object.entries(latest.streams)) {
          const sess = latest.sessions[sid]
          if (sess && sess.state === 'running') activeStreams[sid] = stream
        }
        if (
          Object.keys(activeStreams).length !==
          Object.keys(latest.streams).length
        ) {
          params.publish({ streams: activeStreams })
        }
      }
      reloadAfterChannelReset({
        snapshot: latest,
        visibleLocal,
        visibleGroup,
        visibleTopic,
        loadLocal: params.loadLocal,
        loadGroupPage: params.loadGroupPage,
        loadTopicMessages: params.loadTopicMessages,
        pageError: params.pageError,
        isCurrentGroup: params.isCurrentGroup,
        isCurrentTopic: () =>
          visibleTopic !== undefined && params.isCurrentTopic(visibleTopic),
      })
    })
    return
  }
  if (channel !== 'lark' || value.type === 'channel_status') return

  const chatId =
    value.type === 'channel_history_changed' ? value.chatId : undefined
  const targetSessionId =
    value.type === 'channel_history_changed' ? value.sessionId : undefined

  const group = params.visibleGroup
  if (group && chatId === group.id) {
    const report = params.pageError(`project:${group.id}`)
    void params.loadGroupPage(group).then((error) => {
      if (error && params.isCurrentGroup(group.id)) report(error)
    })
  }

  const topic = params.visibleTopic
  if (
    topic &&
    chatId === topic.projectId &&
    targetSessionId === topic.session.sessionId
  ) {
    void params.loadTopicMessages(topic.session.sessionId).then((error) => {
      if (error && params.isCurrentTopic(topic)) topic.report(error)
    })
  }
}
