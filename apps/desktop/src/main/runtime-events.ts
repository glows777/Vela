import type { RuntimeEvent } from '@glows777/vela'
import type { Event, Message, Session } from '../shared/bridge.ts'
import {
  type DesktopClientIdTracker,
  toDesktopMessage,
} from './runtime-history.ts'
import {
  extractMessageText,
  formatFailedTaskReply,
} from './runtime-session-history.ts'
import { mapStreamRuntimeEvent } from './runtime-stream.ts'

/** Logs and formats a single actionable IPC error event when catch-up drops a poison-pill event. */
export function logAndBuildDroppedEventError(
  event: RuntimeEvent,
  error: unknown,
): Event {
  console.error(
    `Dropped runtime event ${event.type} (seq=${event.seq}, sessionId=${event.sessionId}):`,
    error,
  )
  const detail = error instanceof Error ? error.message : String(error)
  return {
    type: 'error',
    channel: 'local',
    value: {
      code: 'EVENT_DROPPED',
      message: `Skipped unreadable runtime event ${event.type} (seq ${event.seq}, session ${event.sessionId}) after repeated failures: ${detail}. Reload the session if output looks incomplete.`,
    },
  }
}

export function buildMessageProvenanceError(cause: unknown): Event {
  return {
    type: 'error',
    channel: 'local',
    value: {
      code: 'MESSAGE_PROVENANCE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    },
  }
}

/** True when a durable runtime event affects a standalone local Vela CLI transcript. */
export function isStandaloneVelaChangeEvent(event: RuntimeEvent): boolean {
  return (
    event.projectId === null &&
    (event.type === 'message_committed' ||
      event.type === 'run_finished' ||
      event.type === 'session_reset' ||
      event.type === 'branch_changed' ||
      event.type === 'notify')
  )
}

export function shouldRefreshTrayForEvent(event: RuntimeEvent): boolean {
  return (
    event.type === 'run_started' ||
    event.type === 'run_finished' ||
    event.type === 'approval_requested' ||
    event.type === 'approval_resolved' ||
    event.type === 'session_reset' ||
    event.type === 'thread_updated'
  )
}

/** Builds `connection` and `channel_status` desktop events from a runtime status event. */
export function mapChannelStatusEvents(event: {
  channel: string
  connected: boolean
  error?: string
  reset?: boolean
}): Event[] {
  return [
    {
      type: 'connection',
      channel: event.channel,
      value: {
        connected: event.connected,
        ...(event.error ? { error: event.error } : {}),
      },
    },
    {
      type: 'channel',
      channel: event.channel,
      value: {
        type: 'channel_status',
        connected: event.connected,
        ...(event.error ? { error: event.error } : {}),
        ...(event.reset ? { reset: true } : {}),
      },
    },
  ]
}

/** Builds a `channel_history_changed` desktop event from a runtime channel event. */
export function mapChannelHistoryChangedEvent(event: {
  channel: string
  chatId?: string
  sessionId?: string
}): Event {
  return {
    type: 'channel',
    channel: event.channel,
    value: {
      type: 'channel_history_changed',
      ...(event.chatId ? { chatId: event.chatId } : {}),
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    },
  }
}

export function mapThreadUpdatedEvent(
  event: Extract<RuntimeEvent, { type: 'thread_updated' }>,
  chatId: string | null,
  threadSession?: Session,
): Event | undefined {
  const base = {
    version: 1 as const,
    id: `evt-${event.seq}-thread`,
    time: event.timestamp,
    ...(chatId ? { projectId: chatId } : {}),
    sessionId: event.threadSessionId,
  }
  if (event.reason === 'deleted') {
    return {
      type: 'local',
      channel: 'local',
      value: {
        ...base,
        type: 'session_deleted',
        data: { sessionId: event.threadSessionId },
      },
    }
  }
  if (!threadSession) return undefined
  return {
    type: 'local',
    channel: 'local',
    value: { ...base, type: 'session', data: threadSession },
  }
}

export function publishDesktopRuntimeEvent(params: {
  event: RuntimeEvent
  info: {
    session: Session
    chatId: string | null
    channel: 'local' | 'lark'
  }
  clientIdTracker: DesktopClientIdTracker
  retryTimersBySession: Map<string, ReturnType<typeof setTimeout>>
  persistedMeta?: { details?: unknown; clientMessageIds?: string[] }
  isDisposed: () => boolean
  /** Delta cursor the dispatcher recorded for this commit, when the event is `message_committed`. */
  commitDeltaSeq?: number
  replayed?: boolean
  publish: (event: Event) => void
}): void {
  const {
    event,
    info,
    clientIdTracker,
    retryTimersBySession,
    persistedMeta,
    isDisposed,
    commitDeltaSeq,
    replayed,
    publish,
  } = params
  const emitStream = () => {
    const stream = mapStreamRuntimeEvent(event, {
      deltaSeq: commitDeltaSeq,
      replayed,
    })
    if (stream) {
      publish({ type: 'stream', channel: info.channel, value: stream })
    }
  }

  if (info.channel === 'local') {
    let mappedMsg: Message | undefined
    let extraClientIds: string[] = []
    if (event.type === 'message_committed') {
      const msgText = extractMessageText(event.message.content)
      const rawRole = event.message.role
      const msgRole =
        rawRole === 'user' ||
        rawRole === 'assistant' ||
        rawRole === 'tool' ||
        rawRole === 'system'
          ? rawRole
          : null
      const msgMeta =
        typeof event.message === 'object' && event.message !== null
          ? (event.message as {
              clientMessageIds?: unknown
              details?: { clientMessageIds?: unknown; dreamHumanText?: unknown }
            })
          : undefined
      const details =
        persistedMeta?.details ?? event.details ?? msgMeta?.details
      const rawPersistedIds =
        persistedMeta?.clientMessageIds ??
        event.details?.clientMessageIds ??
        msgMeta?.clientMessageIds ??
        msgMeta?.details?.clientMessageIds
      const persistedIds = Array.isArray(rawPersistedIds)
        ? rawPersistedIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          )
        : []
      const visiblePreview = toDesktopMessage({
        id: event.messageId,
        sessionId: event.sessionId,
        runId: event.runId,
        kind: event.customType ? 'custom_message' : 'message',
        role: msgRole,
        text: msgText,
        content: event.message.content,
        display: event.display,
        ...(persistedIds.length > 0 ? { clientMessageIds: persistedIds } : {}),
        ...(details !== undefined ? { details } : {}),
        createdAt: event.timestamp,
      })
      if (visiblePreview) {
        const consumed =
          visiblePreview.role === 'user'
            ? clientIdTracker.consumeForUserMessage(
                event.sessionId,
                event.runId,
                visiblePreview.text,
                event.messageId,
                !visiblePreview.images?.length,
              )
            : []
        if (persistedIds.length > 0) {
          mappedMsg = visiblePreview
        } else {
          const [firstId, ...restIds] = consumed
          extraClientIds = restIds
          mappedMsg = firstId
            ? {
                ...visiblePreview,
                clientMessageId: firstId,
                clientMessageIds: consumed,
              }
            : visiblePreview
        }
      }
    }
    if (
      event.type === 'run_started' ||
      event.type === 'tool_started' ||
      event.type === 'auto_retry_end'
    ) {
      const pendingTimer = retryTimersBySession.get(event.sessionId)
      if (pendingTimer) {
        clearTimeout(pendingTimer)
        retryTimersBySession.delete(event.sessionId)
      }
    }
    for (const desktopEvent of mapLocalRuntimeEvent(
      event,
      info.chatId,
      info.session,
      mappedMsg,
    )) {
      publish(desktopEvent)
    }
    if (mappedMsg && extraClientIds.length > 0) {
      extraClientIds.forEach((extraId, idx) => {
        publish({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: `evt-${event.seq}-batch-${idx + 1}`,
            time: event.timestamp,
            ...(info.chatId ? { projectId: info.chatId } : {}),
            sessionId: event.sessionId,
            ...(event.type === 'message_committed' && event.runId
              ? { runId: event.runId }
              : {}),
            type: 'message',
            data: { ...mappedMsg!, clientMessageId: extraId },
          },
        })
      })
    }
    if (event.type === 'run_finished' && event.status !== 'waiting_human') {
      clientIdTracker.onRunFinished(event.runId)
    }
    if (event.type === 'auto_retry_start') {
      const timer = setTimeout(() => {
        if (retryTimersBySession.get(event.sessionId) !== timer) return
        retryTimersBySession.delete(event.sessionId)
        if (isDisposed()) return
        publish({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: `evt-${event.seq}-retry-end`,
            time: new Date().toISOString(),
            ...(info.chatId ? { projectId: info.chatId } : {}),
            sessionId: event.sessionId,
            ...(event.runId ? { runId: event.runId } : {}),
            type: 'progress',
            data: { stage: 'retry', state: 'finished' },
          },
        })
      }, event.delayMs)
      timer.unref?.()
      retryTimersBySession.set(event.sessionId, timer)
    }
    emitStream()
    return
  }

  const rootId = info.session.topic?.rootId ?? info.session.sessionId
  if (event.type === 'run_started') {
    publish({
      type: 'session',
      channel: 'lark',
      value: {
        session: info.session,
        run: { type: 'started', runId: event.runId },
      },
    })
  } else if (event.type === 'run_finished') {
    const outcome =
      event.status === 'failed' || event.status === 'interrupted'
        ? 'failed'
        : event.status === 'stopped'
          ? 'stopped'
          : event.silent
            ? 'silent'
            : 'done'
    publish({
      type: 'session',
      channel: 'lark',
      value: {
        session: info.session,
        run: { type: 'finished', runId: event.runId, outcome },
      },
    })
    publish({
      type: 'status',
      channel: 'lark',
      value: {
        chatId: info.chatId ?? '',
        rootId,
        sessionId: info.session.sessionId,
        text: '',
      },
    })
  } else if (event.type === 'tool_started') {
    publish({
      type: 'status',
      channel: 'lark',
      value: {
        chatId: info.chatId ?? '',
        rootId,
        sessionId: info.session.sessionId,
        text: event.toolName,
      },
    })
  } else if (
    event.type === 'tool_finished' ||
    event.type === 'auto_retry_end'
  ) {
    publish({
      type: 'status',
      channel: 'lark',
      value: {
        chatId: info.chatId ?? '',
        rootId,
        sessionId: info.session.sessionId,
        text: '',
      },
    })
  } else if (event.type === 'auto_retry_start') {
    publish({
      type: 'status',
      channel: 'lark',
      value: {
        chatId: info.chatId ?? '',
        rootId,
        sessionId: info.session.sessionId,
        text: 'Retrying after a transient error',
      },
    })
  } else if (
    event.type === 'approval_requested' ||
    event.type === 'approval_resolved'
  ) {
    publish({
      type: 'session',
      channel: 'lark',
      value: { session: info.session },
    })
  } else if (event.type === 'session_reset') {
    publish({
      type: 'session',
      channel: 'lark',
      value: { session: info.session },
    })
    publish({
      type: 'status',
      channel: 'lark',
      value: {
        chatId: info.chatId ?? '',
        rootId,
        sessionId: info.session.sessionId,
        text: '',
      },
    })
    publish({
      type: 'session_reset',
      channel: 'lark',
      sessionId: info.session.sessionId,
    })
  }
  emitStream()
}

export function mapLocalRuntimeEvent(
  event: RuntimeEvent,
  chatId: string | null,
  desktopSession: Session,
  desktopMessage?: Message,
): Event[] {
  const base = {
    version: 1 as const,
    id: `evt-${event.seq}`,
    time: event.timestamp,
    ...(chatId ? { projectId: chatId } : {}),
    sessionId: event.sessionId,
    ...('runId' in event && event.runId ? { runId: event.runId } : {}),
  }
  const sessionFrame: Event = {
    type: 'local',
    channel: 'local',
    value: { ...base, type: 'session', data: desktopSession },
  }
  switch (event.type) {
    case 'run_started':
      return [
        {
          type: 'session',
          channel: 'local',
          value: {
            session: desktopSession,
            run: { type: 'started', runId: event.runId },
          },
        },
        sessionFrame,
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'run_started', data: {} },
        },
      ]
    case 'message_committed': {
      const events: Event[] = []
      if (desktopMessage) {
        events.push({
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'message', data: desktopMessage },
        })
      }
      events.push({
        type: 'local',
        channel: 'local',
        value: { ...base, type: 'session', data: desktopSession },
      })
      return events
    }
    case 'branch_changed':
      return [
        ...(event.navigation && desktopSession.chatKind === 'quick'
          ? [sessionFrame]
          : []),
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'branch_changed',
            data: { navigation: event.navigation },
          },
        },
      ]
    case 'session_reset':
      return [
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'session_reset', data: {} },
        },
        sessionFrame,
      ]
    case 'tool_started':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: { stage: 'tool', tool: event.toolName, state: 'started' },
          },
        },
      ]
    case 'tool_finished':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: {
              stage: 'tool',
              tool: event.toolName,
              state: event.isError ? 'failed' : 'finished',
            },
          },
        },
      ]
    case 'auto_retry_start':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: { stage: 'retry', state: 'started' },
          },
        },
      ]
    case 'auto_retry_end':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: {
              stage: 'retry',
              state: event.success ? 'finished' : 'failed',
            },
          },
        },
      ]
    case 'compaction_started':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: { stage: 'compaction', state: 'started' },
          },
        },
      ]
    case 'compaction_finished':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: { stage: 'compaction', state: 'finished' },
          },
        },
      ]
    case 'compaction_failed':
      return [
        {
          type: 'local',
          channel: 'local',
          value: {
            ...base,
            type: 'progress',
            data: { stage: 'compaction', state: 'failed' },
          },
        },
      ]
    case 'approval_requested':
    case 'approval_resolved':
      return [sessionFrame]
    case 'run_finished': {
      const outcome =
        event.status === 'failed' || event.status === 'interrupted'
          ? 'failed'
          : event.status === 'stopped'
            ? 'stopped'
            : event.silent
              ? 'silent'
              : 'done'
      const events: Event[] = []
      if (outcome === 'failed' && event.error) {
        events.push(
          {
            type: 'local',
            channel: 'local',
            value: {
              ...base,
              type: 'error',
              data: {
                code: event.errorKind ?? 'failed',
                message: event.error,
                ...(event.errorHint ? { hint: event.errorHint } : {}),
              },
            },
          },
          {
            type: 'local',
            channel: 'local',
            value: {
              ...base,
              id: `evt-${event.seq}-failed-msg`,
              type: 'message',
              data: {
                id: `failed-${event.runId}`,
                sessionId: event.sessionId,
                role: 'assistant',
                text: formatFailedTaskReply(event.error, event.errorHint),
                createdAt: event.timestamp,
              },
            },
          },
        )
      }
      events.push(
        {
          type: 'session',
          channel: 'local',
          value: {
            session: desktopSession,
            run: { type: 'finished', runId: event.runId, outcome },
          },
        },
        sessionFrame,
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'run_finished', data: { outcome } },
        },
      )
      return events
    }
    default:
      return []
  }
}
