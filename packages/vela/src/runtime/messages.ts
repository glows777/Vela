import { activeBranch } from '../db/active-branch.ts'
import type { VelaDatabase } from '../db/index.ts'
import {
  legacyWorktreeDisplay,
  publicTurnDetails,
} from '../shared/managed-worktree-message.ts'
import type { ModelMessage } from '../shared/messages.ts'

/** Receipt for the outbound delivery an assistant message became on its channel. */
export interface RuntimeMessageDelivery {
  channel: string
  externalChatId: string
  externalMessageId: string
  outboxId: string
  sentAt: string
  /**
   * Persisted assistant message this receipt belongs to. Links an external channel row back to the
   * internal transcript message it was delivered as, so a client can retire that exact message
   * instead of comparing text. Older receipts and external rows without a linked message omit it.
   */
  messageId?: string
}

export interface RuntimeMessageRecord {
  id: string
  sessionId: string
  runId: string | null
  seq: number
  kind: string
  role: 'user' | 'assistant' | 'tool' | 'system' | null
  text: string
  content: unknown
  senderName?: string
  senderId?: string
  customType?: string
  display?: boolean
  stopReason?: string
  producedBy?: string
  details?: unknown
  /** Client correlation tokens of the inputs merged into this user message, in input order. */
  clientMessageIds?: string[]
  /** Channel delivery receipt for an assistant message that was delivered after its run. */
  delivery?: RuntimeMessageDelivery
  createdAt: string
}

export interface RuntimeMessagePage {
  messages: RuntimeMessageRecord[]
  nextCursor?: string
  /** Numeric sequence cursor for reading older active-branch rows with `before`. */
  prevCursor?: string
}

export type RawMessageRow = {
  id: string
  session_id: string
  run_id: string | null
  seq: number
  kind: string
  role: string | null
  content_json: string
  stop_reason: string | null
  produced_by: string | null
  details_json: string | null
  created_at: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseClientMessageIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const ids = value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  )
  return ids.length > 0 ? ids : undefined
}

function parseDelivery(value: unknown): RuntimeMessageDelivery | undefined {
  if (!isRecord(value)) return undefined
  const { channel, externalChatId, externalMessageId, outboxId, sentAt } = value
  if (
    typeof channel !== 'string' ||
    typeof externalChatId !== 'string' ||
    typeof externalMessageId !== 'string' ||
    typeof outboxId !== 'string' ||
    typeof sentAt !== 'string'
  ) {
    return undefined
  }
  return {
    channel,
    externalChatId,
    externalMessageId,
    outboxId,
    sentAt,
    ...(typeof value.messageId === 'string' && value.messageId.length > 0
      ? { messageId: value.messageId }
      : {}),
  }
}

function extractText(content: unknown): string {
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

export function rowToRuntimeMessage(row: RawMessageRow): RuntimeMessageRecord {
  const parsed = JSON.parse(row.content_json) as Record<string, unknown>
  let text = ''
  let content: unknown = parsed
  let customType: string | undefined
  let display: boolean | undefined
  const details =
    row.details_json !== null
      ? (JSON.parse(row.details_json) as unknown)
      : undefined
  if (row.kind === 'message') {
    content = legacyWorktreeDisplay(
      parsed as unknown as ModelMessage,
      isRecord(details) ? details : undefined,
    ).content
    text = extractText(content)
  } else if (row.kind === 'custom_message') {
    content = parsed.content
    text = extractText(parsed.content)
    if (typeof parsed.customType === 'string') customType = parsed.customType
    if (typeof parsed.display === 'boolean') display = parsed.display
  } else if (row.kind === 'bash_execution') {
    text = String(parsed.command ?? '')
  } else if (row.kind === 'compaction' || row.kind === 'branch_summary') {
    text = String(parsed.summary ?? '')
  }
  const clientMessageIds = isRecord(details)
    ? parseClientMessageIds(details.clientMessageIds)
    : undefined
  const delivery = isRecord(details)
    ? parseDelivery(details.delivery)
    : undefined
  return {
    id: row.id,
    sessionId: row.session_id,
    runId: row.run_id,
    seq: row.seq,
    kind: row.kind,
    role: row.role as RuntimeMessageRecord['role'],
    text,
    content,
    ...(customType !== undefined ? { customType } : {}),
    ...(display !== undefined ? { display } : {}),
    ...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
    ...(row.produced_by ? { producedBy: row.produced_by } : {}),
    ...(details !== undefined
      ? {
          details:
            row.kind === 'message' && row.role === 'user' && isRecord(details)
              ? publicTurnDetails(details)
              : details,
        }
      : {}),
    ...(clientMessageIds ? { clientMessageIds } : {}),
    ...(delivery ? { delivery } : {}),
    createdAt: row.created_at,
  }
}

export function parseSeqCursor(
  value: unknown,
  label: 'cursor' | 'before',
): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`Invalid messages ${label}: "${String(value)}"`)
  }
  const seq = Number(value)
  if (!Number.isSafeInteger(seq)) {
    throw new Error(`Invalid messages ${label}: "${value}"`)
  }
  return seq
}

/**
 * Reads paginated persisted active-branch messages for a session from `vela_messages`
 * in chronological order (returning empty after reset or while `leaf_message_id` is null).
 */
export function listRuntimeSessionMessages(
  db: VelaDatabase,
  input: {
    sessionId: string
    cursor?: string
    before?: string
    limit?: number
    recent?: boolean
    aroundMessageId?: string
  },
): RuntimeMessagePage {
  const session = db.get<{ id: string; leaf_message_id: string | null }>(
    'SELECT id, leaf_message_id FROM sessions WHERE id = ?',
    input.sessionId,
  )
  if (!session) throw new Error(`Session ${input.sessionId} not found`)

  const rawLimit = input.limit ?? 100
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    throw new Error(`Invalid messages limit: "${input.limit}"`)
  }
  const limit = Math.max(1, Math.min(500, Math.trunc(rawLimit)))
  let beforeSeq: number | undefined
  if (input.before !== undefined) {
    if (
      input.cursor !== undefined ||
      input.recent !== undefined ||
      input.aroundMessageId !== undefined
    ) {
      throw new Error(
        'before cannot be combined with cursor, recent, or aroundMessageId',
      )
    }
    beforeSeq = parseSeqCursor(input.before, 'before')
  }
  let afterSeq = -1
  if (input.cursor !== undefined) {
    if (input.recent)
      throw Error('Recent messages cannot be combined with a pagination cursor')
    afterSeq = parseSeqCursor(input.cursor, 'cursor')
  }

  const branchRows = `${activeBranch('?')}, visible AS (
    SELECT m.* FROM branch JOIN vela_messages m ON m.session_id=? AND m.id=branch.id
    WHERE m.kind IN ('message','custom_message','bash_execution','compaction','branch_summary')
  )`
  if (input.aroundMessageId !== undefined) {
    if (input.cursor !== undefined || input.recent !== undefined)
      throw Error('aroundMessageId cannot be combined with cursor or recent')
    if (typeof input.aroundMessageId !== 'string' || !input.aroundMessageId)
      throw Error('Expected a non-empty aroundMessageId')
    const rows = db.all<RawMessageRow & { n: number; total: number }>(
      `${branchRows}, numbered AS (
        SELECT id,seq,row_number() OVER (ORDER BY seq) AS n,count(*) OVER () AS total FROM visible
      ), bounds AS (
        SELECT max(1,min(n-?,total-?+1)) AS start FROM numbered WHERE id=?
      )
      SELECT v.*,p.n,p.total FROM bounds JOIN numbered p ON p.n>=start AND p.n<start+?
      JOIN visible v ON v.id=p.id ORDER BY p.n`,
      input.sessionId,
      input.sessionId,
      input.sessionId,
      Math.floor((limit - 1) / 2),
      limit,
      input.aroundMessageId,
      limit,
    )
    if (!rows.length)
      throw Error(
        'This message is no longer on the active session branch. Search again.',
      )
    const last = rows.at(-1)!
    return {
      messages: rows.map(rowToRuntimeMessage),
      ...(last.n < last.total && { nextCursor: String(last.seq) }),
    }
  }
  if (session.leaf_message_id === null) return { messages: [] }
  const backward = beforeSeq !== undefined || input.recent === true
  const rows = db.all<RawMessageRow>(
    `${branchRows} SELECT * FROM visible WHERE seq ${beforeSeq !== undefined ? '<' : '>'} ? ORDER BY seq ${backward ? 'DESC' : 'ASC'} LIMIT ?`,
    input.sessionId,
    input.sessionId,
    input.sessionId,
    beforeSeq ?? afterSeq,
    limit + 1,
  )

  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const messages = pageRows.map(rowToRuntimeMessage)
  if (backward) {
    messages.reverse()
    return {
      messages,
      ...(hasMore && messages.length > 0
        ? { prevCursor: String(messages[0]!.seq) }
        : {}),
    }
  }
  return {
    messages,
    ...(hasMore && messages.length > 0
      ? { nextCursor: String(messages.at(-1)!.seq) }
      : {}),
  }
}

/** Result of persisting a delivery receipt on the assistant message a reply became. */
export interface DeliveryReceiptPersistence {
  persisted: boolean
  /** Assistant message the receipt belongs to, when one was found. */
  messageId?: string
  /** Why the receipt was not persisted; the row is left untouched when this is set. */
  reason?: string
}

/**
 * Persists the outbound delivery receipt on the assistant message a reply became.
 * Called inside the outbox success transaction so `sessions.messages` can expose the delivery ID
 * after a reconnect without depending on the outbox row still being present.
 *
 * Malformed `details_json` is never rewritten: the caller must surface the returned `reason` after
 * the delivery transaction commits instead of silently replacing persisted metadata.
 */
export function recordDeliveryOnAssistantMessageInTx(
  db: VelaDatabase,
  input: {
    sessionId: string
    runId: string
    /**
     * Assistant message the reply was committed as, bound when the outbox row was created.
     * A resumed run keeps the same `runId`, so the run-level fallback alone can pick up a later
     * message; an exact id always wins when present.
     */
    assistantMessageId?: string
    delivery: RuntimeMessageDelivery
  },
): DeliveryReceiptPersistence {
  const row = input.assistantMessageId
    ? db.get<{ id: string; details_json: string | null }>(
        `SELECT id, details_json FROM vela_messages
         WHERE session_id = ? AND id = ? AND kind = 'message' AND role = 'assistant'`,
        input.sessionId,
        input.assistantMessageId,
      )
    : db.get<{ id: string; details_json: string | null }>(
        `SELECT id, details_json FROM vela_messages
         WHERE session_id = ? AND run_id = ? AND kind = 'message' AND role = 'assistant'
         ORDER BY seq DESC LIMIT 1`,
        input.sessionId,
        input.runId,
      )
  if (!row) {
    return input.assistantMessageId
      ? {
          persisted: false,
          messageId: input.assistantMessageId,
          reason: `assistant message ${input.assistantMessageId} not found`,
        }
      : { persisted: false }
  }
  let details: Record<string, unknown> = {}
  if (row.details_json) {
    let parsed: unknown
    try {
      parsed = JSON.parse(row.details_json) as unknown
    } catch {
      return {
        persisted: false,
        messageId: row.id,
        reason: 'details_json is not valid JSON',
      }
    }
    if (!isRecord(parsed)) {
      return {
        persisted: false,
        messageId: row.id,
        reason: 'details_json is not a JSON object',
      }
    }
    details = { ...parsed }
  }
  details.delivery = { ...input.delivery, messageId: row.id }
  db.run(
    'UPDATE vela_messages SET details_json = ? WHERE session_id = ? AND id = ?',
    JSON.stringify(details),
    input.sessionId,
    row.id,
  )
  return { persisted: true, messageId: row.id }
}

interface ChannelHistoryLink {
  message: RuntimeMessageRecord
  /** Run messages up to the delivered assistant record, used for structured content. */
  runMessages?: RuntimeMessageRecord[]
}

/**
 * Links external channel history rows to the persisted transcript.
 *
 * - User rows match `vela_messages.details_json.externalMessageIds` (host submissions).
 * - Assistant rows first match the receipt persisted on the exact assistant message a reply became;
 *   runs delivered before receipts were persisted fall back to a bounded one-to-one mapping.
 */
function listChannelHistoryLinks(
  db: VelaDatabase,
  sessionId: string,
  externalIds: readonly string[],
): Map<string, ChannelHistoryLink> {
  const ids = [...new Set(externalIds.filter((id) => id.length > 0))]
  const links = new Map<string, ChannelHistoryLink>()
  if (ids.length === 0) return links
  const placeholders = ids.map(() => '?').join(',')

  const userRows = db.all<RawMessageRow & { external_message_id: string }>(
    `SELECT m.*, j.value AS external_message_id
     FROM vela_messages m
     JOIN json_each(
       CASE WHEN json_valid(m.details_json)
         THEN json_extract(m.details_json, '$.externalMessageIds')
         ELSE '[]'
       END
     ) j
     WHERE m.session_id = ?
       AND m.kind = 'message'
       AND m.role = 'user'
       AND j.value IN (${placeholders})`,
    sessionId,
    ...ids,
  )
  for (const row of userRows) {
    if (!links.has(row.external_message_id)) {
      links.set(row.external_message_id, { message: rowToRuntimeMessage(row) })
    }
  }

  const sentReplies = db.all<{
    id: string
    session_id: string
    run_id: string | null
    channel: string
    external_chat_id: string
    external_message_id: string
    sent_at: string | null
    created_at: string
  }>(
    `SELECT id, session_id, run_id, channel, external_chat_id, external_message_id,
            sent_at, created_at
     FROM outbox
     WHERE session_id = ?
       AND kind = 'reply'
       AND status = 'sent'
       AND external_message_id IN (${placeholders})
     ORDER BY sent_at ASC, id ASC`,
    sessionId,
    ...ids,
  )
  if (sentReplies.length === 0) return links

  const runIds = [
    ...new Set(
      sentReplies
        .map((reply) => reply.run_id)
        .filter((runId): runId is string => typeof runId === 'string'),
    ),
  ]
  const runRows =
    runIds.length > 0
      ? db.all<RawMessageRow>(
          `SELECT * FROM vela_messages
           WHERE session_id = ? AND run_id IN (${runIds.map(() => '?').join(',')})
           ORDER BY seq ASC`,
          sessionId,
          ...runIds,
        )
      : []
  const rowsByRun = new Map<string, RuntimeMessageRecord[]>()
  for (const row of runRows) {
    if (!row.run_id) continue
    const list = rowsByRun.get(row.run_id) ?? []
    list.push(rowToRuntimeMessage(row))
    rowsByRun.set(row.run_id, list)
  }

  const linkFor = (
    message: RuntimeMessageRecord,
    reply: (typeof sentReplies)[number],
    boundRows: readonly RuntimeMessageRecord[] | undefined,
  ): ChannelHistoryLink => {
    const delivery =
      message.delivery ??
      ({
        channel: reply.channel,
        externalChatId: reply.external_chat_id,
        externalMessageId: reply.external_message_id,
        outboxId: reply.id,
        sentAt: reply.sent_at ?? reply.created_at,
      } satisfies RuntimeMessageDelivery)
    return {
      message: { ...message, delivery },
      ...(boundRows
        ? {
            runMessages: boundRows.filter(
              (candidate) =>
                typeof candidate.seq === 'number' &&
                candidate.seq <= message.seq,
            ),
          }
        : {}),
    }
  }

  const unmatched: Array<(typeof sentReplies)[number]> = []
  for (const reply of sentReplies) {
    if (!reply.run_id) {
      unmatched.push(reply)
      continue
    }
    const rows = rowsByRun.get(reply.run_id) ?? []
    // Exact receipts persisted with the reply always win: each assistant message records the
    // external ID it became, even when one run sends more than one reply (approval resume).
    const exact = rows.find(
      (message) =>
        message.role === 'assistant' &&
        message.kind === 'message' &&
        message.delivery?.externalMessageId === reply.external_message_id,
    )
    if (exact) {
      links.set(reply.external_message_id, linkFor(exact, reply, rows))
    } else {
      unmatched.push(reply)
    }
  }

  // Legacy rows delivered before receipts were persisted: keep the bounded fallback, but never
  // assign one assistant message to two replies and never attach content from a later reply.
  const unmatchedByRun = new Map<string, Array<(typeof sentReplies)[number]>>()
  for (const reply of unmatched) {
    if (!reply.run_id) continue
    const list = unmatchedByRun.get(reply.run_id) ?? []
    list.push(reply)
    unmatchedByRun.set(reply.run_id, list)
  }
  for (const [runId, replies] of unmatchedByRun) {
    const rows = rowsByRun.get(runId) ?? []
    const assistants = rows.filter(
      (message) =>
        message.role === 'assistant' &&
        message.kind === 'message' &&
        !message.delivery &&
        !nativePart(message),
    )
    if (assistants.length === 0) continue
    if (replies.length === 1) {
      const latest = assistants.at(-1)!
      links.set(
        replies[0]!.external_message_id,
        linkFor(latest, replies[0]!, rows),
      )
      continue
    }
    if (assistants.length !== replies.length) continue
    for (let index = 0; index < replies.length; index++) {
      links.set(
        replies[index]!.external_message_id,
        linkFor(assistants[index]!, replies[index]!, rows),
      )
    }
  }
  return links
}

function nativePart(message: RuntimeMessageRecord) {
  const details = message.details
  if (
    message.role === 'assistant' &&
    isRecord(details) &&
    isRecord(details.nativePart)
  )
    return details.nativePart
}

/** Joins one run's assistant steps and tool results into the structured content a client renders. */
function structuredRunContent(
  runMessages: readonly RuntimeMessageRecord[] | undefined,
) {
  if (!runMessages?.length) return undefined
  const assistants = runMessages.filter(
    (message) => message.role === 'assistant' && message.kind === 'message',
  )
  const tools = runMessages.filter((message) => message.role === 'tool')
  const final = assistants.at(-1)
  if (!final) return undefined
  if (assistants.length === 1 && tools.length === 0)
    return { content: final.content }
  const parts: unknown[] = []
  const displaySources: (null | { messageId: string; part: number })[] = []
  const append = (
    message: RuntimeMessageRecord,
    part: unknown,
    index: number,
  ) => {
    parts.push(part)
    displaySources.push({ messageId: message.id, part: index })
  }
  for (const message of assistants) {
    if (!Array.isArray(message.content)) continue
    for (const [index, part] of message.content.entries()) {
      if (
        message === final ||
        (isRecord(part) &&
          ['thinking', 'tool_call', 'tool_result', 'image', 'file'].includes(
            String(part.type),
          ))
      ) {
        append(message, part, index)
      }
    }
  }
  if (typeof final.content === 'string' && final.content) {
    parts.push({ type: 'text', text: final.content })
    displaySources.push(null)
  }
  for (const message of tools) {
    if (!Array.isArray(message.content)) continue
    for (const [index, part] of message.content.entries()) {
      if (isRecord(part) && part.type === 'tool_result')
        append(message, part, index)
    }
  }
  return { content: parts, displaySources }
}

function deliveredFiles(db: VelaDatabase, sessionId: string, ids: string[]) {
  const byMessage = new Map<
    string,
    { blobId: string; name: string; mimeType: string | null }[]
  >()
  const rows = db.all<{
    messageId: string
    blobId: string
    name: string
    mimeType: string | null
  }>(
    `SELECT o.external_message_id AS messageId,b.id AS blobId,b.filename AS name,b.mime_type AS mimeType
     FROM outbox o, json_each(o.payload_json,'$.files') f
     JOIN blobs b ON b.storage_path=json_extract(f.value,'$.path')
       AND b.session_id=o.session_id AND b.direction='outbound'
     WHERE o.session_id=? AND o.kind='file' AND o.status='sent'
       AND o.external_message_id IN (${ids.map(() => '?').join(',')})
     ORDER BY o.sent_at,o.id,f.key`,
    sessionId,
    ...ids,
  )
  for (const { messageId, ...image } of rows) {
    const list = byMessage.get(messageId) ?? []
    list.push(image)
    byMessage.set(messageId, list)
  }
  return byMessage
}

/**
 * Overlays persisted thinking/tool records and delivery IDs onto a connected channel page.
 * External rows stay the source of identity and order; unmatched rows are returned unchanged.
 */
export function enrichChannelHistoryPage(
  db: VelaDatabase,
  sessionId: string,
  page: RuntimeMessagePage,
): RuntimeMessagePage {
  if (page.messages.length === 0) return page
  const ids = page.messages.map((message) => message.id)
  const links = listChannelHistoryLinks(db, sessionId, ids)
  const files = deliveredFiles(db, sessionId, ids)
  if (!links.size && !files.size) return page
  const messages = page.messages.map((message) => {
    const delivered = files.get(message.id)
    const next: RuntimeMessageRecord = delivered
      ? {
          ...message,
          details: {
            ...(isRecord(message.details) ? message.details : {}),
            deliveredFiles: delivered,
          },
        }
      : { ...message }
    const link = links.get(message.id)
    if (!link) return delivered ? next : message
    const persisted = link.message
    if (persisted.role === 'assistant') {
      const rows = link.runMessages ?? [persisted]
      if (nativePart(persisted)?.final === true) {
        const parts = rows.filter((row) => nativePart(row))
        const tools = parts.flatMap(({ details }) =>
          isRecord(details) && Array.isArray(details.tools)
            ? details.tools
            : [],
        )
        const toolOwners = parts.flatMap(({ id, details }) =>
          isRecord(details) && Array.isArray(details.tools)
            ? details.tools.map(() => id)
            : [],
        )
        const blocks = parts.flatMap(({ details }) =>
          isRecord(details) && Array.isArray(details.blocks)
            ? details.blocks
            : [],
        )
        next.details = {
          ...(isRecord(next.details) ? next.details : {}),
          nativePart: { final: true, messageIds: parts.map((row) => row.id) },
          ...(tools.length && { tools, toolOwners }),
          ...(blocks.length && { blocks }),
        }
        next.content = [
          ...parts.flatMap(({ content }) =>
            Array.isArray(content)
              ? content.filter(
                  (part) => isRecord(part) && part.type === 'thinking',
                )
              : [],
          ),
          { type: 'text', text: message.text },
        ]
      } else {
        const structured = structuredRunContent(rows)
        if (structured) {
          next.content = structured.content
          if (structured.displaySources)
            next.details = {
              ...(isRecord(next.details) ? next.details : {}),
              displaySources: structured.displaySources,
            }
        }
      }
      next.runId = persisted.runId
    }
    if (persisted.clientMessageIds) {
      next.clientMessageIds = persisted.clientMessageIds
    }
    if (persisted.delivery) {
      next.delivery = persisted.delivery.messageId
        ? persisted.delivery
        : { ...persisted.delivery, messageId: persisted.id }
    }
    return next
  })
  return { ...page, messages }
}
