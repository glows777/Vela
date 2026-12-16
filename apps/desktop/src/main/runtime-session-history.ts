import type { RuntimeEvent, SessionRecord, VelaRuntime } from '@glows777/vela'
import type { Message, SessionFailure } from '../shared/bridge.ts'

export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('\n')
}

export function formatFailedTaskReply(
  error: string,
  errorHint?: string,
): string {
  return errorHint
    ? `Task failed: ${error}\n\n${errorHint}`
    : `Task failed: ${error}`
}

export function compareMessagesChronological(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  return a.createdAt === b.createdAt
    ? a.id.localeCompare(b.id)
    : a.createdAt.localeCompare(b.createdAt)
}

export type LastRunSummary = {
  status?: string
  failure?: SessionFailure
}

const PAGE_SIZE = 200
const SYNTHETIC_INPUT_PREFIX =
  /^\[(Scheduled routine|Follow-up timer|External event )/

function extractRetryableUserText(content: unknown): string | undefined {
  if (Array.isArray(content)) {
    const hasNonText = content.some(
      (part) =>
        typeof part !== 'object' ||
        part === null ||
        (part as { type?: unknown }).type !== 'text',
    )
    if (hasNonText) return undefined
  }
  const text = extractMessageText(content).trim()
  if (!text || SYNTHETIC_INPUT_PREFIX.test(text)) return undefined
  return text
}

interface SessionHistory {
  firstSeq?: number
  afterSeq?: number
  summary: LastRunSummary
  activeRunId?: string
  toolFinishes: Map<string, Extract<RuntimeEvent, { type: 'tool_finished' }>>
  failuresById: Map<string, Message>
  userTextByRunId: Map<string, string | undefined>
}

function emptyHistory(): SessionHistory {
  return {
    summary: {},
    toolFinishes: new Map(),
    failuresById: new Map(),
    userTextByRunId: new Map(),
  }
}

function applyEvent(history: SessionHistory, event: RuntimeEvent): void {
  switch (event.type) {
    case 'branch_changed':
    case 'session_reset':
      if (event.type === 'branch_changed' && !event.navigation) break
      history.summary = {}
      history.activeRunId = undefined
      history.toolFinishes.clear()
      history.failuresById.clear()
      history.userTextByRunId.clear()
      break
    case 'run_started':
      history.summary = { status: 'running' }
      history.activeRunId = event.runId
      history.toolFinishes.clear()
      break
    case 'auto_retry_start':
      if (event.runId === history.activeRunId) history.toolFinishes.clear()
      break
    case 'tool_finished':
      if (event.runId === history.activeRunId)
        history.toolFinishes.set(event.toolCallId, event)
      break
    case 'message_committed':
      if (
        event.runId === history.activeRunId &&
        event.message.role === 'assistant'
      )
        history.toolFinishes.clear()
      if (
        event.runId &&
        !event.customType &&
        event.display !== false &&
        event.message.role === 'user' &&
        !history.userTextByRunId.has(event.runId)
      ) {
        history.userTextByRunId.set(
          event.runId,
          extractRetryableUserText(event.message.content),
        )
      }
      break
    case 'approval_resolved':
      if (event.decision === 'cancelled')
        history.summary = { status: 'stopped' }
      break
    case 'run_finished': {
      history.summary = { status: event.status }
      if (event.runId === history.activeRunId) {
        history.activeRunId = undefined
        history.toolFinishes.clear()
      }
      const retryText = history.userTextByRunId.get(event.runId)
      // An approved run resumes with the same id and original input.
      if (event.status !== 'waiting_human')
        history.userTextByRunId.delete(event.runId)
      if (
        (event.status === 'failed' || event.status === 'interrupted') &&
        event.error
      ) {
        const replyId = `failed-${event.runId}`
        history.summary.failure = {
          runId: event.runId,
          message: event.error,
          ...(event.errorKind ? { errorKind: event.errorKind } : {}),
          ...(event.errorHint ? { errorHint: event.errorHint } : {}),
          replyId,
          ...(retryText !== undefined ? { retryText } : {}),
        }
        history.failuresById.set(replyId, {
          id: replyId,
          sessionId: event.sessionId,
          role: 'assistant',
          text: formatFailedTaskReply(event.error, event.errorHint),
          createdAt: event.timestamp,
        })
      }
      break
    }
  }
}

interface CachedSessionHistory {
  createdAt: string
  history: SessionHistory
  observedSeq: number
  refreshing?: Promise<LastRunSummary>
}

const historiesByRuntime = new WeakMap<
  VelaRuntime,
  Map<string, CachedSessionHistory>
>()

export function evictSessionEventHistory(
  runtime: VelaRuntime,
  sessionId?: string,
): void {
  const sessions = historiesByRuntime.get(runtime)
  if (sessionId === undefined) sessions?.clear()
  else sessions?.delete(sessionId)
}

export function observeSessionHistoryEvent(
  runtime: VelaRuntime,
  event: RuntimeEvent,
): void {
  const cached = historiesByRuntime.get(runtime)?.get(event.sessionId)
  if (cached) cached.observedSeq = Math.max(cached.observedSeq, event.seq)
}

async function refreshSessionHistory(
  runtime: VelaRuntime,
  sessionId: string,
  cached: CachedSessionHistory,
): Promise<LastRunSummary> {
  const { firstSeq } = cached.history
  if (firstSeq !== undefined) {
    // An external delete can cascade events and recreate the same session id in the same ms.
    const probe = await runtime.events
      .list({ sessionId, afterSeq: firstSeq - 1, limit: 1 })
      .catch(() => undefined)
    if (probe && probe[0]?.seq !== firstSeq) cached.history = emptyHistory()
  }

  const { history } = cached
  const previousSummary = history.summary
  while (historiesByRuntime.get(runtime)?.get(sessionId) === cached) {
    const observedSeq = cached.observedSeq
    const page = await runtime.events
      .list({ sessionId, afterSeq: history.afterSeq, limit: PAGE_SIZE })
      .catch(() => undefined)
    if (!page) return previousSummary
    for (const event of page) {
      history.firstSeq ??= event.seq
      history.afterSeq = event.seq
      applyEvent(history, event)
    }
    // A live event can arrive after the daemon took the snapshot for this page.
    const newerEvent =
      cached.observedSeq > Math.max(observedSeq, history.afterSeq ?? 0)
    if (page.length < PAGE_SIZE && !newerEvent) break
  }
  return history.summary
}

/** One paged projection per Runtime session. Both readers share any in-flight refresh. */
async function readSessionHistory(
  runtime: VelaRuntime,
  sessionId: string,
  createdAt: string,
  throughSeq?: number,
): Promise<SessionHistory | undefined> {
  let sessions = historiesByRuntime.get(runtime)
  if (!sessions) {
    sessions = new Map()
    historiesByRuntime.set(runtime, sessions)
  }
  let cached = sessions.get(sessionId)
  if (!cached || cached.createdAt !== createdAt) {
    cached = { createdAt, history: emptyHistory(), observedSeq: 0 }
    sessions.set(sessionId, cached)
  }
  const entry = cached
  if (
    !entry.refreshing &&
    throughSeq !== undefined &&
    (entry.history.afterSeq ?? 0) >= Math.max(throughSeq, entry.observedSeq)
  ) {
    return entry.history
  }
  entry.refreshing ??= refreshSessionHistory(runtime, sessionId, entry).finally(
    () => {
      entry.refreshing = undefined
    },
  )
  const summary = await entry.refreshing
  // An evicted refresh belongs to the old generation, even when the id is reused.
  if (sessions.get(sessionId) !== entry) return undefined
  return { ...entry.history, summary }
}

export async function fetchActiveToolFinishes(
  runtime: VelaRuntime,
  session: Pick<SessionRecord, 'id' | 'createdAt'>,
  runId: string,
) {
  const history = await readSessionHistory(
    runtime,
    session.id,
    session.createdAt,
  )
  if (history?.activeRunId === runId) return history.toolFinishes
}

export async function fetchLastRunSummary(
  runtime: VelaRuntime,
  session: Pick<SessionRecord, 'id' | 'createdAt'>,
  options?: { active?: boolean; throughSeq?: number },
): Promise<LastRunSummary> {
  const history = await readSessionHistory(
    runtime,
    session.id,
    session.createdAt,
    options?.throughSeq,
  )
  const summary = history?.summary ?? {}
  return summary.status === 'running' && options?.active === false
    ? { status: 'interrupted' }
    : summary
}

export async function listAllSessionFailureMessages(
  runtime: VelaRuntime,
  sessionId: string,
  sessionCreatedAt: string,
  afterFailAt?: { createdAt: string; id: string } | null,
): Promise<Message[]> {
  if (afterFailAt === null) return []
  const history = await readSessionHistory(runtime, sessionId, sessionCreatedAt)
  const values = [...(history?.failuresById.values() ?? [])]
  return (
    afterFailAt
      ? values.filter(
          (item) => compareMessagesChronological(item, afterFailAt) > 0,
        )
      : values
  ).sort(compareMessagesChronological)
}
