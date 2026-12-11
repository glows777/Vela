import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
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

/**
 * Subscribes to `rt.events` while replaying missed `afterSeq` events across daemon reconnects
 * in strict monotonic `seq` order without duplicate delivery, advancing the committed cursor
 * only after `onEvent` finishes while `isCurrent()` holds.
 */
export function createReconnectableEventCatchUp(options?: {
  retryDelayMs?: number
}) {
  const retryDelayMs = options?.retryDelayMs ?? 150
  let ackedSeq: number | undefined
  let activeDrain = Promise.resolve()

  return {
    drain(): Promise<void> {
      return activeDrain
    },
    bind(
      rt: VelaRuntime,
      onEvent: (event: RuntimeEvent) => Promise<void> | void,
      isCurrent: () => boolean,
      hooks?: {
        onIngress?: (event: RuntimeEvent) => void
        onSkipped?: (event: RuntimeEvent) => void
        onResetBarriers?: () => void
      },
    ): () => void {
      let mode: 'baseline' | 'sync' | 'live' =
        ackedSeq === undefined ? 'baseline' : 'sync'
      let minLiveSeqDuringBaseline: number | undefined
      const bufferedLive: RuntimeEvent[] = []
      let closed = false
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      let wakeSleep: (() => void) | undefined
      let pumping: Promise<void> | undefined

      const isActive = () => !closed && isCurrent()

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          if (!isActive()) {
            resolve()
            return
          }
          wakeSleep = () => {
            wakeSleep = undefined
            resolve()
          }
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            wakeSleep = undefined
            resolve()
          }, ms)
          retryTimer.unref?.()
        })

      const probeTailSeq = async (): Promise<number | undefined> => {
        if (minLiveSeqDuringBaseline !== undefined) {
          return Math.max(0, minLiveSeqDuringBaseline - 1)
        }
        const first = await rt.events.list({ afterSeq: 0, limit: 1 })
        if (!isActive()) return undefined
        if (minLiveSeqDuringBaseline !== undefined) {
          return Math.max(0, minLiveSeqDuringBaseline - 1)
        }
        if (first.length === 0) return 0
        let lo = first[0]!.seq
        let step = 1
        let hi: number | undefined
        while (isActive()) {
          const probe = lo + step
          const res = await rt.events.list({ afterSeq: probe, limit: 1 })
          if (!isActive()) return undefined
          if (minLiveSeqDuringBaseline !== undefined) {
            return Math.max(0, minLiveSeqDuringBaseline - 1)
          }
          if (res.length === 0) {
            hi = probe
            break
          }
          lo = res[0]!.seq
          step *= 2
        }
        if (hi === undefined) return undefined
        while (isActive() && lo < hi) {
          const mid = Math.floor((lo + hi) / 2)
          const res = await rt.events.list({ afterSeq: mid, limit: 1 })
          if (!isActive()) return undefined
          if (minLiveSeqDuringBaseline !== undefined) {
            return Math.max(0, minLiveSeqDuringBaseline - 1)
          }
          if (res.length === 0) {
            hi = mid
          } else {
            lo = res[0]!.seq
            if (lo > hi) hi = lo
          }
        }
        return lo
      }

      const deliverOne = async (event: RuntimeEvent): Promise<boolean> => {
        if (!isActive()) {
          hooks?.onSkipped?.(event)
          return false
        }
        if (ackedSeq !== undefined && event.seq <= ackedSeq) {
          hooks?.onSkipped?.(event)
          return true
        }
        await onEvent(event)
        if (!isActive()) return false
        if (ackedSeq === undefined || event.seq > ackedSeq) {
          ackedSeq = event.seq
        }
        return true
      }

      const runPump = async (): Promise<void> => {
        while (isActive()) {
          if (mode === 'baseline') {
            try {
              const tail = await probeTailSeq()
              if (!isActive() || tail === undefined) return
              ackedSeq ??= tail
              mode = 'live'
            } catch {
              if (!isActive()) return
              await sleep(retryDelayMs)
              continue
            }
          }

          if (mode === 'sync') {
            let cursor = ackedSeq ?? 0
            let failedSync = false
            while (isActive()) {
              let page: RuntimeEvent[]
              try {
                page = await rt.events.list({ afterSeq: cursor, limit: 200 })
              } catch {
                failedSync = true
                break
              }
              if (!isActive()) return
              const orderedPage = [...page].sort((a, b) => a.seq - b.seq)
              for (const evt of orderedPage) {
                try {
                  const ok = await deliverOne(evt)
                  if (!ok) return
                  cursor = evt.seq
                } catch {
                  failedSync = true
                  break
                }
              }
              if (failedSync) break
              const lastSeq = orderedPage.at(-1)?.seq
              if (page.length < 200 || lastSeq === undefined) break
              cursor = lastSeq
            }
            if (!isActive()) return
            if (failedSync) {
              await sleep(retryDelayMs)
              continue
            }
            mode = 'live'
          }

          if (bufferedLive.length === 0) {
            return
          }
          const pending = bufferedLive.splice(0).sort((a, b) => a.seq - b.seq)
          let failedLive = false
          for (let i = 0; i < pending.length; i++) {
            const live = pending[i]!
            if (ackedSeq !== undefined && live.seq <= ackedSeq) {
              hooks?.onSkipped?.(live)
              continue
            }
            try {
              const ok = await deliverOne(live)
              if (!ok) return
            } catch {
              // Keep live + remaining buffered events unacknowledged and resync from ackedSeq.
              bufferedLive.unshift(...pending.slice(i))
              mode = 'sync'
              hooks?.onResetBarriers?.()
              failedLive = true
              break
            }
          }
          if (failedLive) {
            if (!isActive()) return
            await sleep(retryDelayMs)
          }
        }
      }

      const schedulePump = (): void => {
        if (!isActive() || pumping) return
        const current = runPump()
          .catch(() => {})
          .finally(() => {
            pumping = undefined
            if (isActive() && (mode !== 'live' || bufferedLive.length > 0)) {
              schedulePump()
            }
          })
        pumping = current
        activeDrain = current
      }

      const unsub = rt.events.subscribe((event) => {
        if (!isActive()) return
        if (mode === 'live') {
          hooks?.onIngress?.(event)
        }
        if (
          mode === 'baseline' &&
          (minLiveSeqDuringBaseline === undefined ||
            event.seq < minLiveSeqDuringBaseline)
        ) {
          minLiveSeqDuringBaseline = event.seq
        }
        bufferedLive.push(event)
        schedulePump()
      })

      schedulePump()

      return () => {
        closed = true
        for (const buffered of bufferedLive.splice(0)) {
          hooks?.onSkipped?.(buffered)
        }
        if (ackedSeq === undefined && minLiveSeqDuringBaseline !== undefined) {
          ackedSeq = Math.max(0, minLiveSeqDuringBaseline - 1)
        }
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = undefined
        }
        wakeSleep?.()
        bufferedLive.length = 0
        unsub()
      }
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
    publish,
  } = params
  const emitStream = () => {
    const stream = mapStreamRuntimeEvent(event, { deltaSeq: commitDeltaSeq })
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
      const rawPersistedIds =
        persistedMeta?.clientMessageIds ??
        msgMeta?.clientMessageIds ??
        msgMeta?.details?.clientMessageIds
      const persistedIds = Array.isArray(rawPersistedIds)
        ? rawPersistedIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          )
        : []
      const details = persistedMeta?.details ?? msgMeta?.details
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
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'session', data: desktopSession },
        },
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
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'session', data: desktopSession },
        },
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
      return [
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'session', data: desktopSession },
        },
      ]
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
        {
          type: 'local',
          channel: 'local',
          value: { ...base, type: 'session', data: desktopSession },
        },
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
