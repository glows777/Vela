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
const SUMMARY_INITIAL_LIMIT = 10
const SYNTHETIC_INPUT_PREFIX =
  /^\[(Scheduled routine|Follow-up timer|External event )/

const SUMMARY_EVENT_TYPES = [
  'run_started',
  'run_finished',
  'approval_resolved',
  'session_reset',
  'branch_changed',
] as const satisfies readonly RuntimeEvent['type'][]

const FAILURE_EVENT_TYPES = [
  'run_finished',
  'session_reset',
  'branch_changed',
] as const satisfies readonly RuntimeEvent['type'][]

const TOOL_EVENT_TYPES = [
  'run_started',
  'run_finished',
  'auto_retry_start',
  'tool_finished',
  'message_committed',
  'session_reset',
  'branch_changed',
] as const satisfies readonly RuntimeEvent['type'][]

const SUMMARY_EVENT_TYPE_SET = new Set<RuntimeEvent['type']>(
  SUMMARY_EVENT_TYPES,
)
const FAILURE_EVENT_TYPE_SET = new Set<RuntimeEvent['type']>(
  FAILURE_EVENT_TYPES,
)
const TOOL_EVENT_TYPE_SET = new Set<RuntimeEvent['type']>(TOOL_EVENT_TYPES)

type RunFinishedEvent = Extract<RuntimeEvent, { type: 'run_finished' }>
type ToolFinishedEvent = Extract<RuntimeEvent, { type: 'tool_finished' }>

function isHistoryReset(event: RuntimeEvent): boolean {
  return (
    event.type === 'session_reset' ||
    (event.type === 'branch_changed' && event.navigation)
  )
}

function isFailedRunEvent(event: RunFinishedEvent): boolean {
  return Boolean(
    (event.status === 'failed' || event.status === 'interrupted') &&
      event.error,
  )
}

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

interface PagedSlice<T> {
  firstSeq?: number
  afterSeq?: number
  observedSeq: number
  data: T
  refreshing?: Promise<T>
}

interface ToolFinishState {
  activeRunId?: string
  toolFinishes: Map<string, ToolFinishedEvent>
}

interface CachedSessionHistory {
  createdAt: string
  summary: LastRunSummary
  summaryAfterSeq?: number
  summaryObservedSeq: number
  summarySyncedThroughSeq?: number
  summaryUpdatedAt?: string
  summaryFailedSeq?: number
  summaryRefreshing?: Promise<LastRunSummary>
  failures: PagedSlice<Map<string, Message>>
  tools: PagedSlice<ToolFinishState>
}

interface RuntimeHistoryState {
  sessions: Map<string, CachedSessionHistory>
  observedSeq: number
}

const emptyFailures = (): Map<string, Message> => new Map()
const emptyTools = (): ToolFinishState => ({ toolFinishes: new Map() })

function createCachedSession(createdAt: string): CachedSessionHistory {
  return {
    createdAt,
    summary: {},
    summaryObservedSeq: 0,
    failures: { observedSeq: 0, data: emptyFailures() },
    tools: { observedSeq: 0, data: emptyTools() },
  }
}

const historiesByRuntime = new WeakMap<VelaRuntime, RuntimeHistoryState>()

function getRuntimeState(runtime: VelaRuntime): RuntimeHistoryState {
  let state = historiesByRuntime.get(runtime)
  if (!state) {
    state = { sessions: new Map(), observedSeq: 0 }
    historiesByRuntime.set(runtime, state)
  }
  return state
}

function getOrCreateEntry(
  state: RuntimeHistoryState,
  sessionId: string,
  createdAt: string,
): CachedSessionHistory {
  let cached = state.sessions.get(sessionId)
  if (!cached || cached.createdAt !== createdAt) {
    cached = createCachedSession(createdAt)
    state.sessions.set(sessionId, cached)
  }
  return cached
}

export function evictSessionEventHistory(
  runtime: VelaRuntime,
  sessionId?: string,
): void {
  const state = historiesByRuntime.get(runtime)
  if (!state) return
  if (sessionId === undefined) {
    state.sessions.clear()
    state.observedSeq = 0
  } else {
    state.sessions.delete(sessionId)
  }
}

export function observeSessionHistoryEvent(
  runtime: VelaRuntime,
  event: RuntimeEvent,
): void {
  const state = getRuntimeState(runtime)
  state.observedSeq = Math.max(state.observedSeq, event.seq)
  const cached = state.sessions.get(event.sessionId)
  if (!cached) return
  if (SUMMARY_EVENT_TYPE_SET.has(event.type)) {
    cached.summaryObservedSeq = Math.max(cached.summaryObservedSeq, event.seq)
  }
  if (FAILURE_EVENT_TYPE_SET.has(event.type)) {
    cached.failures.observedSeq = Math.max(
      cached.failures.observedSeq,
      event.seq,
    )
  }
  if (TOOL_EVENT_TYPE_SET.has(event.type)) {
    cached.tools.observedSeq = Math.max(cached.tools.observedSeq, event.seq)
  }
}

function applyFailureEvent(
  failuresById: Map<string, Message>,
  event: RuntimeEvent,
): void {
  if (isHistoryReset(event)) {
    failuresById.clear()
    return
  }
  if (event.type === 'run_finished' && isFailedRunEvent(event)) {
    const replyId = `failed-${event.runId}`
    failuresById.set(replyId, {
      id: replyId,
      sessionId: event.sessionId,
      role: 'assistant',
      text: formatFailedTaskReply(event.error!, event.errorHint),
      createdAt: event.timestamp,
    })
  }
}

function applyToolEvent(state: ToolFinishState, event: RuntimeEvent): void {
  if (isHistoryReset(event)) {
    state.activeRunId = undefined
    state.toolFinishes.clear()
    return
  }
  switch (event.type) {
    case 'run_started':
      if (state.activeRunId !== event.runId) {
        state.activeRunId = event.runId
        state.toolFinishes.clear()
      }
      break
    case 'auto_retry_start':
      if (event.runId === state.activeRunId) state.toolFinishes.clear()
      break
    case 'tool_finished':
      if (event.runId === state.activeRunId) {
        state.toolFinishes.set(event.toolCallId, event)
      }
      break
    case 'message_committed':
      if (
        event.runId === state.activeRunId &&
        event.message.role === 'assistant'
      ) {
        state.toolFinishes.clear()
      }
      break
    case 'run_finished':
      if (
        event.runId === state.activeRunId &&
        event.status !== 'waiting_human'
      ) {
        state.activeRunId = undefined
        state.toolFinishes.clear()
      }
      break
  }
}

async function readPagedSlice<T>(options: {
  runtime: VelaRuntime
  sessions: Map<string, CachedSessionHistory>
  sessionId: string
  entry: CachedSessionHistory
  slice: PagedSlice<T>
  types: readonly RuntimeEvent['type'][]
  createEmpty: () => T
  clone: (data: T) => T
  apply: (data: T, event: RuntimeEvent) => void
}): Promise<T | undefined> {
  const { runtime, sessions, sessionId, entry, slice, types } = options
  slice.refreshing ??= (async (): Promise<T> => {
    const previousFirstSeq = slice.firstSeq
    const previousAfterSeq = slice.afterSeq
    const previous = options.clone(slice.data)
    if (slice.firstSeq !== undefined) {
      // An external delete can cascade events and recreate the same session id in the same ms.
      const probe = await runtime.events
        .list({ sessionId, types, afterSeq: slice.firstSeq - 1, limit: 1 })
        .catch(() => undefined)
      if (sessions.get(sessionId) !== entry) return options.createEmpty()
      if (probe && probe[0]?.seq !== slice.firstSeq) {
        slice.firstSeq = undefined
        slice.afterSeq = undefined
        slice.data = options.createEmpty()
      }
    }
    while (sessions.get(sessionId) === entry) {
      const observedBefore = slice.observedSeq
      const page = await runtime.events
        .list({ sessionId, types, afterSeq: slice.afterSeq, limit: PAGE_SIZE })
        .catch(() => undefined)
      if (sessions.get(sessionId) !== entry) return options.createEmpty()
      if (!page) {
        slice.firstSeq = previousFirstSeq
        slice.afterSeq = previousAfterSeq
        slice.data = previous
        return previous
      }
      for (const event of page) {
        slice.firstSeq ??= event.seq
        slice.afterSeq = event.seq
        options.apply(slice.data, event)
      }
      // A live event can arrive after the daemon took the snapshot for this page.
      const newerEvent =
        slice.observedSeq > Math.max(observedBefore, slice.afterSeq ?? 0)
      if (page.length < PAGE_SIZE && !newerEvent) break
    }
    return slice.data
  })().finally(() => {
    slice.refreshing = undefined
  })
  const result = await slice.refreshing
  // An evicted refresh belongs to the old generation, even when the id is reused.
  if (sessions.get(sessionId) !== entry) return undefined
  return result
}

function findRetryLowerBound(
  descPage: readonly RuntimeEvent[],
  startIndex: number,
  runId: string,
): number | undefined {
  for (let i = startIndex; i < descPage.length; i++) {
    const prev = descPage[i]!
    if (isHistoryReset(prev)) return prev.seq
    if (prev.type === 'run_started' && prev.runId !== runId) return prev.seq
    if (
      prev.type === 'run_finished' &&
      (prev.runId !== runId || prev.status !== 'waiting_human')
    ) {
      return prev.seq
    }
  }
  return undefined
}

async function readLatestSummaryEvent(
  runtime: VelaRuntime,
  sessions: Map<string, CachedSessionHistory>,
  sessionId: string,
  entry: CachedSessionHistory,
): Promise<
  | {
      latestSeq?: number
      summary: LastRunSummary
      failedEvent?: RunFinishedEvent
      retryAfterSeq?: number
    }
  | undefined
> {
  let limit = SUMMARY_INITIAL_LIMIT
  while (sessions.get(sessionId) === entry) {
    const page = await runtime.events
      .list({ sessionId, types: SUMMARY_EVENT_TYPES, order: 'desc', limit })
      .catch(() => undefined)
    if (!page) return undefined
    const latestSeq = page[0]?.seq
    for (let i = 0; i < page.length; i++) {
      const event = page[i]!
      if (isHistoryReset(event)) return { latestSeq, summary: {} }
      if (event.type === 'approval_resolved') {
        if (event.decision === 'cancelled') {
          return { latestSeq, summary: { status: 'stopped' } }
        }
        continue
      }
      if (event.type === 'run_started') {
        return { latestSeq, summary: { status: 'running' } }
      }
      if (event.type === 'run_finished') {
        if (isFailedRunEvent(event)) {
          return {
            latestSeq,
            summary: { status: event.status },
            failedEvent: event,
            retryAfterSeq: findRetryLowerBound(page, i + 1, event.runId),
          }
        }
        return { latestSeq, summary: { status: event.status } }
      }
    }
    if (page.length < limit) return { latestSeq, summary: {} }
    limit *= 2
  }
  return undefined
}

async function findRetryTextForRun(
  runtime: VelaRuntime,
  sessions: Map<string, CachedSessionHistory>,
  sessionId: string,
  entry: CachedSessionHistory,
  runId: string,
  failedSeq: number,
  retryAfterSeq: number | undefined,
): Promise<{ ok: true; text?: string } | { ok: false }> {
  let afterSeq = retryAfterSeq
  while (sessions.get(sessionId) === entry) {
    const page = await runtime.events
      .list({
        sessionId,
        types: ['message_committed'],
        afterSeq,
        limit: PAGE_SIZE,
      })
      .catch(() => undefined)
    if (!page) return { ok: false }
    for (const event of page) {
      if (event.seq >= failedSeq) return { ok: true }
      if (
        event.type === 'message_committed' &&
        event.runId === runId &&
        !event.customType &&
        event.display !== false &&
        event.message.role === 'user'
      ) {
        return {
          ok: true,
          text: extractRetryableUserText(event.message.content),
        }
      }
      afterSeq = event.seq
    }
    if (page.length < PAGE_SIZE) return { ok: true }
  }
  return { ok: true }
}

function sameFailedEvent(
  entry: CachedSessionHistory,
  failed: RunFinishedEvent,
): boolean {
  const prev = entry.summary.failure
  return Boolean(
    prev &&
      entry.summaryFailedSeq === failed.seq &&
      prev.runId === failed.runId &&
      prev.message === failed.error &&
      prev.errorKind === failed.errorKind &&
      prev.errorHint === failed.errorHint,
  )
}

async function refreshSessionSummary(
  runtime: VelaRuntime,
  sessions: Map<string, CachedSessionHistory>,
  sessionId: string,
  entry: CachedSessionHistory,
  updatedAt: string | undefined,
  throughSeq: number | undefined,
): Promise<LastRunSummary> {
  const previousSummary = entry.summary
  while (sessions.get(sessionId) === entry) {
    const observedBefore = entry.summaryObservedSeq
    const fetched = await readLatestSummaryEvent(
      runtime,
      sessions,
      sessionId,
      entry,
    )
    if (sessions.get(sessionId) !== entry) return {}
    if (!fetched) return previousSummary
    let nextSummary = fetched.summary
    let nextFailedSeq: number | undefined
    if (fetched.failedEvent) {
      const failed = fetched.failedEvent
      let retryText: string | undefined
      if (sameFailedEvent(entry, failed)) {
        retryText = entry.summary.failure?.retryText
      } else {
        const retryResult = await findRetryTextForRun(
          runtime,
          sessions,
          sessionId,
          entry,
          failed.runId,
          failed.seq,
          fetched.retryAfterSeq,
        )
        if (sessions.get(sessionId) !== entry) return {}
        if (!retryResult.ok) return previousSummary
        retryText = retryResult.text
      }
      nextSummary = {
        status: failed.status,
        failure: {
          runId: failed.runId,
          message: failed.error!,
          ...(failed.errorKind ? { errorKind: failed.errorKind } : {}),
          ...(failed.errorHint ? { errorHint: failed.errorHint } : {}),
          replyId: `failed-${failed.runId}`,
          ...(retryText !== undefined ? { retryText } : {}),
        },
      }
      nextFailedSeq = failed.seq
    }
    entry.summary = nextSummary
    entry.summaryAfterSeq = fetched.latestSeq
    entry.summaryUpdatedAt = updatedAt
    entry.summaryFailedSeq = nextFailedSeq
    if (throughSeq !== undefined) {
      entry.summarySyncedThroughSeq = Math.max(
        entry.summarySyncedThroughSeq ?? 0,
        throughSeq,
      )
    }
    const newerEvent =
      entry.summaryObservedSeq >
      Math.max(observedBefore, entry.summaryAfterSeq ?? 0)
    if (!newerEvent) break
  }
  return entry.summary
}

export async function resolveStreamHydrationTarget(
  rt: VelaRuntime,
  record: Pick<SessionRecord, 'id' | 'state'>,
): Promise<{ runId: string; suspended: boolean } | undefined> {
  const status = await rt.sessions.status(record.id).catch(() => undefined)
  if (status?.activeRunId)
    return { runId: status.activeRunId, suspended: false }
  const state = status?.session.state ?? record.state
  if (state === 'running') return { runId: '', suspended: false }
  if (state !== 'waiting_human') return undefined
  const waiting = (await rt.approvals.list(record.id).catch(() => []))[0]
  if (waiting?.runId) return { runId: waiting.runId, suspended: true }
  const latest = (
    await rt.events
      .list({
        sessionId: record.id,
        types: ['run_started', 'run_finished'],
        order: 'desc',
        limit: 1,
      })
      .catch(() => [])
  )[0]
  if (latest?.type === 'run_started') {
    return { runId: latest.runId, suspended: false }
  }
  if (latest?.type === 'run_finished' && latest.status === 'waiting_human') {
    return { runId: latest.runId, suspended: true }
  }
  return undefined
}

export async function fetchActiveToolFinishes(
  runtime: VelaRuntime,
  session: Pick<SessionRecord, 'id' | 'createdAt'>,
  runId: string,
) {
  const state = getRuntimeState(runtime)
  const entry = getOrCreateEntry(state, session.id, session.createdAt)
  const tools = await readPagedSlice({
    runtime,
    sessions: state.sessions,
    sessionId: session.id,
    entry,
    slice: entry.tools,
    types: TOOL_EVENT_TYPES,
    createEmpty: emptyTools,
    clone: (data) => ({
      activeRunId: data.activeRunId,
      toolFinishes: new Map(data.toolFinishes),
    }),
    apply: applyToolEvent,
  })
  if (tools?.activeRunId === runId) return tools.toolFinishes
}

export async function fetchLastRunSummary(
  runtime: VelaRuntime,
  session: Pick<SessionRecord, 'id' | 'createdAt'> & { updatedAt?: string },
  options?: { active?: boolean; throughSeq?: number },
): Promise<LastRunSummary> {
  const state = getRuntimeState(runtime)
  const entry = getOrCreateEntry(state, session.id, session.createdAt)
  const throughSeq = options?.throughSeq
  const updatedAt = session.updatedAt
  const coveredThrough =
    entry.summarySyncedThroughSeq !== undefined
      ? Math.max(entry.summarySyncedThroughSeq, state.observedSeq)
      : undefined
  let summary: LastRunSummary
  if (
    !entry.summaryRefreshing &&
    throughSeq !== undefined &&
    coveredThrough !== undefined &&
    coveredThrough >= throughSeq &&
    (entry.summaryAfterSeq ?? 0) >= entry.summaryObservedSeq &&
    entry.summaryUpdatedAt === updatedAt
  ) {
    entry.summarySyncedThroughSeq = coveredThrough
    summary = entry.summary
  } else {
    entry.summaryRefreshing ??= refreshSessionSummary(
      runtime,
      state.sessions,
      session.id,
      entry,
      updatedAt,
      throughSeq,
    ).finally(() => {
      entry.summaryRefreshing = undefined
    })
    const refreshed = await entry.summaryRefreshing
    summary = state.sessions.get(session.id) === entry ? refreshed : {}
  }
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
  const state = getRuntimeState(runtime)
  const entry = getOrCreateEntry(state, sessionId, sessionCreatedAt)
  const failures = await readPagedSlice({
    runtime,
    sessions: state.sessions,
    sessionId,
    entry,
    slice: entry.failures,
    types: FAILURE_EVENT_TYPES,
    createEmpty: emptyFailures,
    clone: (data) => new Map(data),
    apply: applyFailureEvent,
  })
  const values = [...(failures?.values() ?? [])]
  return (
    afterFailAt
      ? values.filter(
          (item) => compareMessagesChronological(item, afterFailAt) > 0,
        )
      : values
  ).sort(compareMessagesChronological)
}
