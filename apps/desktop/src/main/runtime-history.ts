import { Buffer } from 'node:buffer'
import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import type {
  Message,
  MessageToolCall,
  ReplyBlock,
  Request,
} from '../shared/bridge.ts'
import { stripUiTurnContract } from '../shared/intelligent-ui/ui-turn-contract.ts'
import { assistantBlocks, outputBlocks } from './output-image-parts.ts'
import { fetchLocalTailMessages } from './runtime-history-tail.ts'
import {
  compareMessagesChronological,
  extractMessageText,
  listAllSessionFailureMessages,
} from './runtime-session-history.ts'
import { resolveMessageSource } from './runtime-session-scope.ts'
import {
  clipToolInput,
  extractThinkingText,
  extractToolCalls,
  foldToolResults,
  formatToolOutputPreview,
} from './runtime-stream.ts'
import {
  imageCommit,
  userMedia,
  withActiveMessage,
  withUserMessage,
} from './user-image-slots.ts'

const BACKGROUND_NOTE_PREFIX_RE = /(?:^|\n\n)\[Background note\] /

/** Returns whether a user message carries a leading or paragraph-level `[Background note] ` block. */
export function hasBackgroundNotePrefix(text: string): boolean {
  return BACKGROUND_NOTE_PREFIX_RE.test(text)
}

/**
 * Resolves persisted message metadata (`details`, `clientMessageIds`) via `aroundMessageId`
 * so live `message_committed` events can use authoritative `details.dreamHumanText` provenance.
 * Returns `undefined` when off the active branch; wraps other failures with actionable context.
 */
export async function lookupPersistedMessageMeta(
  runtime: Pick<VelaRuntime, 'sessions'>,
  sessionId: string,
  messageId: string,
): Promise<{ details?: unknown; clientMessageIds?: string[] } | undefined> {
  try {
    const page = await runtime.sessions.messages({
      sessionId,
      aroundMessageId: messageId,
      limit: 1,
    })
    const match = (page.messages as RuntimeMessageRecord[]).find(
      (row) => row.id === messageId,
    )
    if (!match) return undefined
    return {
      ...(match.details !== undefined ? { details: match.details } : {}),
      ...(match.clientMessageIds?.length
        ? { clientMessageIds: match.clientMessageIds }
        : {}),
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    if (detail.includes('no longer on the active session branch')) {
      return undefined
    }
    throw new Error(
      `Failed to read persisted message metadata for ${sessionId} (${messageId}): ${detail}`,
      { cause },
    )
  }
}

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
  senderId?: string
  display?: boolean
  clientMessageIds?: string[]
  /** Channel delivery receipt; `messageId` names the persisted assistant message it belongs to. */
  delivery?: { messageId?: string }
  details?: unknown
  createdAt: string
}

/** Runtime may add model context to these user inputs. Fetch the persisted human text for display. */
function needsVisibleUserText(text: string): boolean {
  return text.startsWith('[Managed worktree] ') || hasBackgroundNotePrefix(text)
}

export function visibleUserMessageText(
  text: string,
  details?: unknown,
): string {
  let visible = text
  if (
    needsVisibleUserText(text) &&
    typeof details === 'object' &&
    details !== null
  ) {
    const dreamHumanText = (details as { dreamHumanText?: unknown })
      .dreamHumanText
    if (typeof dreamHumanText === 'string' && dreamHumanText.trim()) {
      visible = dreamHumanText
    }
  }
  return stripUiTurnContract(visible)
}

export function needsCommitMetadata(
  event: Extract<RuntimeEvent, { type: 'message_committed' }>,
): boolean {
  return (
    Boolean(event.details?.tools?.length) ||
    (event.message.role === 'user' &&
      needsVisibleUserText(extractMessageText(event.message.content)))
  )
}

/** A null result suppresses a commit that is no longer on the active branch. */
export function localCommitMetadata(
  rt: VelaRuntime,
  event: Extract<RuntimeEvent, { type: 'message_committed' }>,
) {
  if (imageCommit(event))
    return withUserMessage(
      rt,
      event.sessionId,
      event.messageId,
      async ({ details, clientMessageIds }) => ({ details, clientMessageIds }),
    ).then((row) => row ?? null)
  if (needsCommitMetadata(event) && event.message.role === 'assistant') {
    return withActiveMessage(
      rt,
      event.sessionId,
      event.messageId,
      async ({ details, clientMessageIds }) => ({ details, clientMessageIds }),
    ).then((row) => row ?? null)
  }
  if (needsCommitMetadata(event))
    return lookupPersistedMessageMeta(rt, event.sessionId, event.messageId)
}

function nativePartOf(
  details: unknown,
  runId: string | null,
): Message['nativePart'] {
  if (
    !runId ||
    !details ||
    typeof details !== 'object' ||
    !('nativePart' in details)
  )
    return
  const part = details.nativePart
  if (
    part &&
    typeof part === 'object' &&
    'final' in part &&
    typeof part.final === 'boolean'
  )
    return {
      runId,
      final: part.final,
      ...('messageIds' in part &&
      Array.isArray(part.messageIds) &&
      part.messageIds.every((id) => typeof id === 'string')
        ? { messageIds: part.messageIds }
        : {}),
    }
}

/** Native tool updates are persisted alongside the answer, outside the model content. */
function nativeTools(msg: BridgedMessage, tools: MessageToolCall[]) {
  const { details } = msg
  if (
    !details ||
    typeof details !== 'object' ||
    !('tools' in details) ||
    !Array.isArray(details.tools)
  )
    return
  const seen = new Set(tools.map((tool) => tool.id))
  const owners =
    'toolOwners' in details && Array.isArray(details.toolOwners)
      ? details.toolOwners
      : []
  for (const [index, item] of details.tools.entries()) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      seen.has(item.id)
    )
      continue
    seen.add(item.id)
    const result = item.output ?? item.content
    const owner = owners[index]
    const messageId = typeof owner === 'string' ? owner : msg.id
    const resultBlocks =
      item.status === 'in_progress'
        ? undefined
        : outputBlocks(
            result,
            item.status === 'failed' ? undefined : item.name,
            (part) => ({
              kind: 'native',
              messageId,
              callId: item.id,
              item: part,
            }),
          )
    const output = resultBlocks ? undefined : formatToolOutputPreview(result)
    tools.push({
      id: item.id,
      name: item.name,
      input: clipToolInput(item.input),
      status:
        item.status === 'failed'
          ? 'error'
          : item.status === 'completed'
            ? 'done'
            : 'pending',
      ...(item.status === 'failed' ? { isError: true } : {}),
      ...(output ? { output } : {}),
      ...(resultBlocks && { resultBlocks }),
    })
  }
}

function nativeBlocks(details: unknown): ReplyBlock[] | undefined {
  if (!details || typeof details !== 'object') return
  const raw = (details as { blocks?: unknown }).blocks
  if (!Array.isArray(raw)) return
  const blocks: ReplyBlock[] = []
  for (const part of raw) {
    if (!part || typeof part !== 'object') continue
    const rec = part as Record<string, unknown>
    const index = typeof rec.index === 'number' ? rec.index : undefined
    if (
      (rec.type === 'text' || rec.type === 'thinking') &&
      typeof rec.text === 'string'
    ) {
      blocks.push({
        type: rec.type,
        text: rec.text,
        ...(index !== undefined ? { index } : {}),
        ...(rec.commentary === true ? { commentary: true } : {}),
      })
    } else if (rec.type === 'tool' && typeof rec.id === 'string') {
      blocks.push({
        type: 'tool',
        id: rec.id,
        ...(index !== undefined ? { index } : {}),
      })
    }
  }
  return blocks.length > 0 ? blocks : undefined
}

function nativeDurationMs(details: unknown): number | undefined {
  if (!details || typeof details !== 'object') return
  const value = (details as { durationMs?: unknown }).durationMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

export function toDesktopMessage(
  msg: BridgedMessage,
  clientMessageId?: string,
): Message | undefined {
  if (msg.role === 'tool' || !msg.role) return undefined
  if (msg.role === 'system' && msg.display !== true) return undefined
  if (msg.kind === 'custom_message' && msg.display !== true) return undefined
  const { slots, files } = userMedia(msg)
  const text =
    msg.role === 'user'
      ? visibleUserMessageText(msg.text, msg.details) ||
        (files.length ? `[Attached: ${files.join(', ')}]` : '')
      : msg.text
  const thinking =
    msg.role === 'assistant' ? extractThinkingText(msg.content) : undefined
  const tools =
    msg.role === 'assistant'
      ? extractToolCalls(msg.content, {
          ...msg,
          id: msg.delivery?.messageId ?? msg.id,
        })
      : []
  const nativePart =
    msg.role === 'assistant' ? nativePartOf(msg.details, msg.runId) : undefined
  if (nativePart) nativeTools(msg, tools)
  const blocks =
    msg.role === 'assistant'
      ? nativePart
        ? nativeBlocks(msg.details)
        : assistantBlocks(msg)
      : undefined
  const durationMs =
    msg.role === 'assistant' ? nativeDurationMs(msg.details) : undefined
  if (
    !nativePart &&
    !text &&
    !thinking &&
    !blocks?.length &&
    tools.length === 0 &&
    msg.role === 'assistant'
  ) {
    return undefined
  }
  const persistedIds = msg.clientMessageIds?.filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  )
  const [primaryClientId] = persistedIds?.length
    ? persistedIds
    : clientMessageId
      ? [clientMessageId]
      : []
  return {
    id: msg.id,
    sessionId: msg.sessionId,
    role: msg.role,
    text,
    createdAt: msg.createdAt,
    ...(slots.length ? { images: slots.map((slot) => slot.image) } : {}),
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    ...(primaryClientId ? { clientMessageId: primaryClientId } : {}),
    ...(persistedIds?.length ? { clientMessageIds: persistedIds } : {}),
    ...(nativePart ? { nativePart } : {}),
    ...(msg.role === 'assistant' && msg.runId ? { runId: msg.runId } : {}),
    ...(blocks ? { blocks } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(msg.delivery?.messageId
      ? {
          sourceMessageId: msg.delivery.messageId,
          ...(msg.runId ? { sourceRunId: msg.runId } : {}),
        }
      : {}),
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
    const entry = { text: stripUiTurnContract(text), clientMessageId }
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
    matchSteerText = true,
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
    if (matchSteerText && ids.length === 0) {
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

const LARK_APP_AUTHOR_NAME = 'Vela app'

/** How many rows past a page boundary may be read to fold the calls the page ended on. */
const TOOL_FOLD_LOOKAHEAD_ROWS = 200

/** Whether a persisted row becomes a message the conversation draws. */
function drawsHistoryRow(row: BridgedMessage): boolean {
  if (
    row.role === 'user' &&
    !row.senderId &&
    row.senderName === LARK_APP_AUTHOR_NAME
  ) {
    return true
  }
  return toDesktopMessage(row) !== undefined
}

/**
 * Folds the results of tool calls a history page ended on.
 *
 * A page can end between an assistant `tool_call` and the `role: 'tool'` row that answers it, and
 * the fold map only knows calls the page itself produced — so the call the page already showed
 * would stay `pending` while its result was dropped on the next page. These continuation rows draw
 * nothing themselves (the page's cursor still points at them, so the next page reads them again
 * for free), and reading them here is what lets the trailing call arrive folded.
 */
export async function foldToolResultsAcrossPages(params: {
  read: (
    cursor: string,
    limit: number,
  ) => Promise<{ messages: BridgedMessage[]; nextCursor?: string }>
  cursor: string | undefined
  messages: readonly Message[]
  byId: ReadonlyMap<string, MessageToolCall>
}): Promise<void> {
  const { read, messages, byId } = params
  const pending = () =>
    messages.at(-1)?.tools?.some((tool) => tool.status === 'pending') === true
  if (!params.cursor || !pending()) return
  let cursor: string | undefined = params.cursor
  let budget = TOOL_FOLD_LOOKAHEAD_ROWS
  while (cursor && budget > 0 && pending()) {
    // Best effort: the page itself already read cleanly, so a failed continuation just leaves the
    // trailing call as pending instead of failing the whole history read.
    const next:
      | { messages: BridgedMessage[]; nextCursor?: string }
      | undefined = await read(cursor, budget).catch(() => undefined)
    if (!next || next.messages.length === 0) return
    for (const row of next.messages) {
      if (drawsHistoryRow(row)) return
      budget -= 1
      if (row.role === 'tool') foldToolResults(row.content, byId, row)
      if (budget <= 0) return
    }
    cursor = next.nextCursor
  }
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
): Promise<{ messages: Message[]; nextCursor?: string; prevCursor?: string }> {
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
        foldToolResults(row.content, larkToolsById, row)
        continue
      }
      if (
        row.role === 'user' &&
        !row.senderId &&
        row.senderName === LARK_APP_AUTHOR_NAME
      ) {
        const persistedIds = row.clientMessageIds?.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
        const { slots } = userMedia(row)
        larkMsgs.push({
          ...(slots.length ? { images: slots.map((slot) => slot.image) } : {}),
          id: row.id,
          sessionId: row.sessionId,
          role: 'assistant' as const,
          text: `${row.senderName}: ${stripUiTurnContract(row.text)}`,
          createdAt: row.createdAt,
          senderName: 'Vela',
          postedByApp: true,
          ...(persistedIds?.[0] ? { clientMessageId: persistedIds[0] } : {}),
          ...(persistedIds?.length ? { clientMessageIds: persistedIds } : {}),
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
    await foldToolResultsAcrossPages({
      read: (cursor, limit) =>
        runtime.sessions.messages({
          sessionId: input.sessionId,
          cursor,
          limit,
        }) as Promise<{ messages: BridgedMessage[]; nextCursor?: string }>,
      cursor: page.nextCursor,
      messages: larkMsgs,
      byId: larkToolsById,
    })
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

  if (input.before !== undefined || input.recent === true) {
    return fetchLocalTailMessages({
      runtime,
      sessionId: input.sessionId,
      sessionCreatedAt,
      after: input.after,
      cursor: input.cursor,
      before: input.before,
      recent: input.recent,
      limit: input.limit,
      getClientId,
      toDesktopMessage,
      foldToolResultsAcrossPages,
    })
  }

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
        foldToolResults(row.content, toolCallsById, row)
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

  await foldToolResultsAcrossPages({
    read: (cursor, limit) =>
      runtime.sessions.messages({
        sessionId: input.sessionId,
        cursor,
        limit,
      }) as Promise<{ messages: BridgedMessage[]; nextCursor?: string }>,
    cursor: reachedDbEnd ? undefined : msgCursor,
    messages: visibleMsgs.map((entry) => entry.msg),
    byId: toolCallsById,
  })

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
