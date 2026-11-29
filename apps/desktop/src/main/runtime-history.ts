import { Buffer } from 'node:buffer'
import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import type {
  Message,
  MessageToolCall,
  Request,
  SessionFailure,
} from '../shared/bridge.ts'
import {
  extractThinkingText,
  extractToolCalls,
  foldToolResults,
} from './runtime-stream.ts'

type RuntimeMessageRecord = Awaited<
  ReturnType<VelaRuntime['sessions']['messages']>
>['messages'][number]

export type BridgedMessage = {
  id: string
  sessionId: string
  runId: string | null
  kind: string
  role: 'user' | 'assistant' | 'tool' | 'system' | null
  text: string
  content: unknown
  senderName?: string
  display?: boolean
  createdAt: string
}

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

export function toDesktopMessage(
  msg: BridgedMessage,
  clientMessageId?: string,
): Message | undefined {
  if (msg.role === 'tool' || !msg.role) return undefined
  if (msg.role === 'system' && msg.display !== true) return undefined
  if (msg.kind === 'custom_message' && msg.display !== true) return undefined
  const thinking =
    msg.role === 'assistant' ? extractThinkingText(msg.content) : undefined
  const tools = msg.role === 'assistant' ? extractToolCalls(msg.content) : []
  if (
    !msg.text &&
    !thinking &&
    tools.length === 0 &&
    msg.role === 'assistant'
  ) {
    return undefined
  }
  return {
    id: msg.id,
    sessionId: msg.sessionId,
    role: msg.role,
    text: msg.text,
    createdAt: msg.createdAt,
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  }
}

/**
 * Tracks optimistic `clientMessageId` tokens across batched Runtime `inbox_events`
 * (`prompt`), active task steering (`steer`), and committed messages.
 */
export class DesktopClientIdTracker {
  private readonly byInboxId = new Map<string, string>()
  private readonly runIdByInboxId = new Map<string, string>()
  private readonly inboxIdsByRunId = new Map<string, string[]>()
  private readonly bySteerText = new Map<
    string,
    Array<{ text: string; clientMessageId: string }>
  >()
  private readonly byRunId = new Map<string, string[]>()
  private readonly byMessageId = new Map<string, string>()

  trackPrompt(inboxEventId: string, clientMessageId: string): void {
    const existingRunId = this.runIdByInboxId.get(inboxEventId)
    if (existingRunId) {
      this.runIdByInboxId.delete(inboxEventId)
      const list = this.byRunId.get(existingRunId) ?? []
      list.push(clientMessageId)
      this.byRunId.set(existingRunId, list)
      return
    }
    this.byInboxId.set(inboxEventId, clientMessageId)
  }

  trackSteer(
    sessionId: string,
    text: string,
    clientMessageId: string,
  ): () => void {
    const queue = this.bySteerText.get(sessionId) ?? []
    const entry = { text, clientMessageId }
    queue.push(entry)
    this.bySteerText.set(sessionId, queue)
    return () => {
      const current = this.bySteerText.get(sessionId)
      if (!current) return
      const idx = current.indexOf(entry)
      if (idx >= 0) current.splice(idx, 1)
      if (current.length === 0) this.bySteerText.delete(sessionId)
    }
  }

  onRunStarted(runId: string, inboxEventIds?: readonly string[]): void {
    if (!inboxEventIds?.length) return
    const ids: string[] = []
    const trackedInboxIds = this.inboxIdsByRunId.get(runId) ?? []
    for (const inboxId of inboxEventIds) {
      const clientId = this.byInboxId.get(inboxId)
      if (clientId) {
        this.byInboxId.delete(inboxId)
        ids.push(clientId)
      } else {
        this.runIdByInboxId.set(inboxId, runId)
        trackedInboxIds.push(inboxId)
      }
    }
    if (trackedInboxIds.length > 0) {
      this.inboxIdsByRunId.set(runId, trackedInboxIds)
    }
    if (ids.length > 0) {
      const prev = this.byRunId.get(runId) ?? []
      this.byRunId.set(runId, [...prev, ...ids])
    }
  }

  private cleanupRunInboxIndex(runId: string): void {
    const inboxIds = this.inboxIdsByRunId.get(runId)
    if (!inboxIds) return
    this.inboxIdsByRunId.delete(runId)
    for (const inboxId of inboxIds) {
      this.runIdByInboxId.delete(inboxId)
    }
  }

  consumeForUserMessage(
    sessionId: string,
    runId: string | null,
    text: string,
    messageId: string,
  ): string[] {
    let ids: string[] = []
    if (runId) {
      this.cleanupRunInboxIndex(runId)
      const batched = this.byRunId.get(runId)
      if (batched?.length) {
        this.byRunId.delete(runId)
        ids = batched
      }
    }
    if (ids.length === 0) {
      const queue = this.bySteerText.get(sessionId)
      const idx = queue?.findIndex((q) => q.text === text) ?? -1
      if (queue && idx >= 0) {
        ids = [queue.splice(idx, 1)[0]!.clientMessageId]
        if (queue.length === 0) this.bySteerText.delete(sessionId)
      }
    }
    if (ids[0]) {
      if (this.byMessageId.size >= 2000 && !this.byMessageId.has(messageId)) {
        const oldest = this.byMessageId.keys().next().value
        if (oldest !== undefined) this.byMessageId.delete(oldest)
      }
      this.byMessageId.set(messageId, ids[0])
    }
    return ids
  }

  onRunFinished(runId: string): void {
    this.cleanupRunInboxIndex(runId)
    this.byRunId.delete(runId)
  }

  getForMessage(messageId: string): string | undefined {
    return this.byMessageId.get(messageId)
  }

  clear(): void {
    this.byInboxId.clear()
    this.runIdByInboxId.clear()
    this.inboxIdsByRunId.clear()
    this.bySteerText.clear()
    this.byRunId.clear()
    this.byMessageId.clear()
  }
}

interface LocalHistoryCursorV2 {
  msgCursor: string | null
  failAt?: { createdAt: string; id: string } | null
}

const V2_CURSOR_PREFIX = 'v2:'

function decodeLocalHistoryCursor(after?: string): LocalHistoryCursorV2 {
  if (!after) return { msgCursor: '' }
  if (after.startsWith(V2_CURSOR_PREFIX)) {
    try {
      const parsed = JSON.parse(
        Buffer.from(after.slice(V2_CURSOR_PREFIX.length), 'base64url').toString(
          'utf8',
        ),
      ) as Partial<LocalHistoryCursorV2>
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed.msgCursor === null || typeof parsed.msgCursor === 'string')
      ) {
        return {
          msgCursor: parsed.msgCursor,
          failAt: parsed.failAt,
        }
      }
    } catch {
      // Fall through to invalid cursor error below.
    }
    throw new Error('Invalid local history cursor')
  }
  if (after.startsWith('db:')) {
    return { msgCursor: after.slice(3), failAt: null }
  }
  return { msgCursor: after, failAt: null }
}

function encodeLocalHistoryCursor(cursor: LocalHistoryCursorV2): string {
  return `${V2_CURSOR_PREFIX}${Buffer.from(JSON.stringify(cursor)).toString('base64url')}`
}

function compareMessagesChronological(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  return a.createdAt === b.createdAt
    ? a.id.localeCompare(b.id)
    : a.createdAt.localeCompare(b.createdAt)
}

interface CachedSessionFailures {
  createdAt: string
  afterSeq: number | undefined
  firstSeq: number | undefined
  byId: Map<string, Message>
}

const sessionFailuresByRuntime = new WeakMap<
  VelaRuntime,
  Map<string, CachedSessionFailures>
>()

export function evictSessionFailureCache(
  runtime: VelaRuntime,
  sessionId?: string,
): void {
  const perRuntime = sessionFailuresByRuntime.get(runtime)
  if (!perRuntime) return
  if (sessionId === undefined) {
    perRuntime.clear()
    return
  }
  perRuntime.delete(sessionId)
}

async function listAllSessionFailureMessages(
  runtime: VelaRuntime,
  sessionId: string,
  sessionCreatedAt: string,
  afterFailAt?: { createdAt: string; id: string } | null,
): Promise<Message[]> {
  if (afterFailAt === null) return []
  let perRuntime = sessionFailuresByRuntime.get(runtime)
  if (!perRuntime) {
    perRuntime = new Map()
    sessionFailuresByRuntime.set(runtime, perRuntime)
  }
  let cached = perRuntime.get(sessionId)
  if (!cached || cached.createdAt !== sessionCreatedAt) {
    cached = {
      createdAt: sessionCreatedAt,
      afterSeq: undefined,
      firstSeq: undefined,
      byId: new Map(),
    }
    perRuntime.set(sessionId, cached)
  } else if (cached.firstSeq !== undefined && cached.byId.size > 0) {
    // Guard against external delete + same-millisecond session recreation cascading old events.
    const probe = await runtime.events
      .list({ sessionId, afterSeq: cached.firstSeq - 1, limit: 1 })
      .catch(() => undefined)
    if (probe !== undefined && probe[0]?.seq !== cached.firstSeq) {
      cached = {
        createdAt: sessionCreatedAt,
        afterSeq: undefined,
        firstSeq: undefined,
        byId: new Map(),
      }
      perRuntime.set(sessionId, cached)
    }
  }
  while (true) {
    const page: RuntimeEvent[] = await runtime.events
      .list({
        sessionId,
        ...(cached.afterSeq !== undefined ? { afterSeq: cached.afterSeq } : {}),
        limit: 200,
      })
      .catch(() => [])
    for (const evt of page) {
      cached.firstSeq ??= evt.seq
      if (evt.type === 'session_reset') {
        cached.byId.clear()
        continue
      }
      if (
        evt.type === 'run_finished' &&
        (evt.status === 'failed' || evt.status === 'interrupted') &&
        evt.error
      ) {
        const id = `failed-${evt.runId}`
        cached.byId.set(id, {
          id,
          sessionId,
          role: 'assistant',
          text: formatFailedTaskReply(evt.error, evt.errorHint),
          createdAt: evt.timestamp,
        })
      }
    }
    const lastSeq = page.at(-1)?.seq
    if (lastSeq !== undefined) cached.afterSeq = lastSeq
    if (page.length < 200 || lastSeq === undefined) break
  }
  const values = [...cached.byId.values()]
  return (
    afterFailAt
      ? values.filter(
          (item) => compareMessagesChronological(item, afterFailAt) > 0,
        )
      : values
  ).sort(compareMessagesChronological)
}

const LARK_APP_AUTHOR_NAME = 'Vela app'

async function resolveMessageSource(
  runtime: VelaRuntime,
  sessionId: string,
): Promise<{ source: 'local' | 'lark'; createdAt: string }> {
  const session = await runtime.sessions.get(sessionId)
  if (!session) {
    throw new Error(`Session ${sessionId} not found`)
  }
  const [bindings, statuses] = await Promise.all([
    runtime.bindings.list({ channel: 'lark' }),
    runtime.channels.list().catch(() => []),
  ])
  const larkChannelEnabled =
    statuses.find((s) => s.name === 'lark')?.enabled !== false
  const anyBinding = bindings.find((b) => b.sessionId === sessionId)
  if (anyBinding) {
    const root = anyBinding.threadId
      ? bindings.find(
          (b) => b.externalId === anyBinding.externalId && !b.threadId,
        )
      : anyBinding
    if (!larkChannelEnabled || !anyBinding.enabled || !root?.enabled) {
      throw new Error(`Unknown or disabled Lark chat for session ${sessionId}`)
    }
    return { source: 'lark', createdAt: session.createdAt }
  }
  const larkProjectIds = new Set(
    bindings.map((b) => b.projectId).filter((id): id is string => Boolean(id)),
  )
  if (session.projectId) {
    const project = await runtime.projects.get(session.projectId)
    if (!project || project.archived) {
      throw new Error(`Unknown project ${session.projectId}`)
    }
    if (larkProjectIds.has(project.id)) {
      const root = bindings.find(
        (b) => b.projectId === project.id && !b.threadId && b.enabled,
      )
      if (larkChannelEnabled && root && project.hubSessionId === sessionId) {
        return { source: 'lark', createdAt: session.createdAt }
      }
      throw new Error(`Unknown or disabled Lark session ${sessionId}`)
    }
  }
  return { source: 'local', createdAt: session.createdAt }
}

/**
 * Fetches unified paginated conversation history for Local, Quick Chat, and Lark sessions.
 */
export async function fetchDesktopMessages(
  runtime: VelaRuntime,
  input: Extract<Request, { method: 'messages' }>['input'],
  clientIdsByMessage:
    | ReadonlyMap<string, string>
    | Pick<DesktopClientIdTracker, 'getForMessage'>,
): Promise<{ messages: Message[]; nextCursor?: string }> {
  const { source, createdAt: sessionCreatedAt } = await resolveMessageSource(
    runtime,
    input.sessionId,
  )
  if (source === 'lark') {
    const page = await runtime.sessions.messages({
      sessionId: input.sessionId,
      cursor: input.cursor,
      limit: input.limit,
    })
    const larkMsgs: Message[] = []
    const larkToolsById = new Map<string, MessageToolCall>()
    for (const row of page.messages as RuntimeMessageRecord[]) {
      if (row.role === 'tool') {
        foldToolResults(row.content, larkToolsById)
        continue
      }
      if (
        row.role === 'user' &&
        !row.senderId &&
        row.senderName === LARK_APP_AUTHOR_NAME
      ) {
        larkMsgs.push({
          id: row.id,
          sessionId: row.sessionId,
          role: 'assistant' as const,
          text: `${row.senderName}: ${row.text}`,
          createdAt: row.createdAt,
          senderName: 'Vela',
          postedByApp: true,
        })
        continue
      }
      const mapped = toDesktopMessage(row)
      if (mapped) {
        if (mapped.tools?.length) {
          for (const tool of mapped.tools) larkToolsById.set(tool.id, tool)
        }
        larkMsgs.push(mapped)
      }
    }
    return {
      messages: larkMsgs,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    }
  }

  const getClientId = (messageId: string) =>
    clientIdsByMessage instanceof Map
      ? clientIdsByMessage.get(messageId)
      : 'getForMessage' in clientIdsByMessage
        ? clientIdsByMessage.getForMessage(messageId)
        : (clientIdsByMessage as ReadonlyMap<string, string>).get(messageId)

  const decoded = decodeLocalHistoryCursor(input.after ?? input.cursor)
  const want = Math.max(1, input.limit ?? 100)

  const visibleMsgs: Array<{ msg: Message; seq: number }> = []
  const toolCallsById = new Map<string, MessageToolCall>()
  let msgCursor: string | undefined =
    decoded.msgCursor === null
      ? undefined
      : decoded.msgCursor === ''
        ? undefined
        : decoded.msgCursor
  let reachedDbEnd = decoded.msgCursor === null
  while (!reachedDbEnd && visibleMsgs.length <= want) {
    const page = await runtime.sessions.messages({
      sessionId: input.sessionId,
      cursor: msgCursor,
      limit: Math.max(want - visibleMsgs.length + 1, 20),
    })
    for (const row of page.messages as RuntimeMessageRecord[]) {
      if (row.role === 'tool') {
        foldToolResults(row.content, toolCallsById)
        continue
      }
      const mapped = toDesktopMessage(row, getClientId(row.id))
      if (mapped) {
        if (mapped.tools?.length) {
          for (const tool of mapped.tools) {
            toolCallsById.set(tool.id, tool)
          }
        }
        visibleMsgs.push({ msg: mapped, seq: row.seq })
      }
    }
    if (!page.nextCursor) {
      reachedDbEnd = true
      break
    }
    msgCursor = page.nextCursor
  }

  const failures = await listAllSessionFailureMessages(
    runtime,
    input.sessionId,
    sessionCreatedAt,
    decoded.failAt,
  )

  const collected: Message[] = []
  let mi = 0
  let fi = 0
  let lastEmittedMsgSeq: number | undefined
  let lastEmittedFailAt: { createdAt: string; id: string } | undefined

  while (
    collected.length < want &&
    (mi < visibleMsgs.length || fi < failures.length)
  ) {
    const nextMsg = visibleMsgs[mi]
    const nextFail = failures[fi]
    if (
      nextMsg &&
      (!nextFail || compareMessagesChronological(nextMsg.msg, nextFail) <= 0)
    ) {
      collected.push(nextMsg.msg)
      lastEmittedMsgSeq = nextMsg.seq
      mi += 1
    } else if (nextFail) {
      collected.push(nextFail)
      lastEmittedFailAt = { createdAt: nextFail.createdAt, id: nextFail.id }
      fi += 1
    }
  }

  const hasMoreMsgs = mi < visibleMsgs.length || !reachedDbEnd
  const hasMoreFails = fi < failures.length
  if (!hasMoreMsgs && !hasMoreFails) {
    return { messages: collected }
  }

  const nextCursor: LocalHistoryCursorV2 = {
    msgCursor: hasMoreMsgs
      ? lastEmittedMsgSeq !== undefined
        ? String(lastEmittedMsgSeq)
        : decoded.msgCursor
      : null,
    failAt: hasMoreFails
      ? (lastEmittedFailAt ?? decoded.failAt ?? undefined)
      : null,
  }

  return {
    messages: collected,
    nextCursor: encodeLocalHistoryCursor(nextCursor),
  }
}

export type LastRunSummary = {
  status?: string
  failure?: SessionFailure
}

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

function isTrackableUserCommit(
  event: Extract<RuntimeEvent, { type: 'message_committed' }>,
): boolean {
  return (
    !event.customType &&
    event.display !== false &&
    event.message.role === 'user' &&
    Boolean(event.runId)
  )
}

/** Tracks per-session last run status and failure metadata across live events and history reads. */
export class DesktopRunSummaryTracker {
  readonly cache = new Map<string, LastRunSummary>()
  readonly generations = new Map<string, number>()
  private readonly startedRuns = new Set<string>()
  private readonly liveUserText = new Map<string, string | undefined>()

  private bump(sessionId: string) {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1)
  }

  clear() {
    this.cache.clear()
    this.generations.clear()
    this.startedRuns.clear()
    this.liveUserText.clear()
  }

  onEvent(event: RuntimeEvent) {
    if (event.type === 'session_reset') {
      this.bump(event.sessionId)
      this.cache.delete(event.sessionId)
      return
    }
    if (event.type === 'run_started') {
      this.bump(event.sessionId)
      this.startedRuns.add(event.runId)
      this.cache.set(event.sessionId, { status: 'running' })
      return
    }
    if (event.type === 'message_committed') {
      if (
        isTrackableUserCommit(event) &&
        event.runId &&
        this.startedRuns.has(event.runId) &&
        !this.liveUserText.has(event.runId)
      ) {
        this.liveUserText.set(
          event.runId,
          extractRetryableUserText(event.message.content),
        )
      }
      return
    }
    if (event.type === 'approval_resolved' && event.decision === 'cancelled') {
      this.bump(event.sessionId)
      this.cache.set(event.sessionId, { status: 'stopped' })
      return
    }
    if (event.type === 'run_finished') {
      this.bump(event.sessionId)
      const sawStart = this.startedRuns.delete(event.runId)
      const hasRecorded = this.liveUserText.has(event.runId)
      const retryText = this.liveUserText.get(event.runId)
      this.liveUserText.delete(event.runId)
      if (
        (event.status === 'failed' || event.status === 'interrupted') &&
        event.error
      ) {
        if (sawStart && hasRecorded) {
          this.cache.set(event.sessionId, {
            status: event.status,
            failure: {
              runId: event.runId,
              message: event.error,
              ...(event.errorKind ? { errorKind: event.errorKind } : {}),
              ...(event.errorHint ? { errorHint: event.errorHint } : {}),
              replyId: `failed-${event.runId}`,
              ...(retryText !== undefined ? { retryText } : {}),
            },
          })
        } else {
          // Mid-run attach or unseen initiating commit: rebuild from history events.
          this.cache.delete(event.sessionId)
        }
        return
      }
      this.cache.set(event.sessionId, { status: event.status })
    }
  }
}

function resolveRunSummary(
  raw: LastRunSummary,
  active?: boolean,
): LastRunSummary {
  if (raw.status === 'running' && active === false) {
    return { status: 'interrupted' }
  }
  return raw
}

export async function fetchLastRunSummary(
  runtime: VelaRuntime,
  cache: Map<string, LastRunSummary>,
  sessionId: string,
  options?: { active?: boolean; generations?: ReadonlyMap<string, number> },
): Promise<LastRunSummary> {
  const cached = cache.get(sessionId)
  if (cached !== undefined) return resolveRunSummary(cached, options?.active)
  const startGeneration = options?.generations?.get(sessionId)
  let afterSeq: number | undefined
  let latestStatus: string | undefined
  let latestFailure: SessionFailure | undefined
  const userTextByRunId = new Map<string, string | undefined>()
  try {
    while (true) {
      const events = await runtime.events.list({
        sessionId,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        limit: 200,
      })
      for (const evt of events) {
        if (evt.type === 'session_reset') {
          latestStatus = undefined
          latestFailure = undefined
          userTextByRunId.clear()
        } else if (evt.type === 'message_committed') {
          if (
            isTrackableUserCommit(evt) &&
            evt.runId &&
            !userTextByRunId.has(evt.runId)
          ) {
            userTextByRunId.set(
              evt.runId,
              extractRetryableUserText(evt.message.content),
            )
          }
        } else if (evt.type === 'run_started') {
          latestStatus = 'running'
          latestFailure = undefined
        } else if (
          evt.type === 'approval_resolved' &&
          evt.decision === 'cancelled'
        ) {
          latestStatus = 'stopped'
          latestFailure = undefined
        } else if (evt.type === 'run_finished') {
          latestStatus = evt.status
          if (
            (evt.status === 'failed' || evt.status === 'interrupted') &&
            evt.error
          ) {
            const retryText = userTextByRunId.get(evt.runId)
            latestFailure = {
              runId: evt.runId,
              message: evt.error,
              ...(evt.errorKind ? { errorKind: evt.errorKind } : {}),
              ...(evt.errorHint ? { errorHint: evt.errorHint } : {}),
              replyId: `failed-${evt.runId}`,
              ...(retryText !== undefined ? { retryText } : {}),
            }
          } else {
            latestFailure = undefined
          }
        }
      }
      if (events.length < 200) break
      const nextSeq = events.at(-1)?.seq
      if (nextSeq === undefined) break
      afterSeq = nextSeq
    }
  } catch {
    return {}
  }
  const summary: LastRunSummary = {
    ...(latestStatus ? { status: latestStatus } : {}),
    ...(latestFailure ? { failure: latestFailure } : {}),
  }
  if (
    options?.generations &&
    options.generations.get(sessionId) !== startGeneration
  ) {
    return resolveRunSummary(cache.get(sessionId) ?? summary, options.active)
  }
  cache.set(sessionId, summary)
  return resolveRunSummary(summary, options?.active)
}
