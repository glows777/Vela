import type { VelaDatabase } from '../db/index.ts'

/** Receipt for the outbound delivery an assistant message became on its channel. */
export interface RuntimeMessageDelivery {
  channel: string
  externalChatId: string
  externalMessageId: string
  outboxId: string
  sentAt: string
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
}

type RawMessageRow = {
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

function rowToRuntimeMessage(row: RawMessageRow): RuntimeMessageRecord {
  const parsed = JSON.parse(row.content_json) as Record<string, unknown>
  let text = ''
  let content: unknown = parsed
  let customType: string | undefined
  let display: boolean | undefined
  if (row.kind === 'message') {
    content = parsed.content
    text = extractText(parsed.content)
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
  const details =
    row.details_json !== null
      ? (JSON.parse(row.details_json) as unknown)
      : undefined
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
    ...(details !== undefined ? { details } : {}),
    ...(clientMessageIds ? { clientMessageIds } : {}),
    ...(delivery ? { delivery } : {}),
    createdAt: row.created_at,
  }
}

/**
 * Reads paginated persisted active-branch messages for a session from `vela_messages`
 * in chronological order (returning empty after reset or while `leaf_message_id` is null).
 */
export function listRuntimeSessionMessages(
  db: VelaDatabase,
  input: { sessionId: string; cursor?: string; limit?: number },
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
  let afterSeq = -1
  if (input.cursor !== undefined) {
    if (!/^\d+$/.test(input.cursor)) {
      throw new Error(`Invalid messages cursor: "${input.cursor}"`)
    }
    afterSeq = Number(input.cursor)
  }

  if (session.leaf_message_id === null) {
    return { messages: [] }
  }

  const rows = db.all<RawMessageRow>(
    `WITH RECURSIVE branch(
       session_id, id, parent_id, seq, run_id, kind, role, content_json,
       stop_reason, produced_by, details_json, created_at, path
     ) AS (
       SELECT session_id, id, parent_id, seq, run_id, kind, role, content_json,
              stop_reason, produced_by, details_json, created_at, ',' || id || ','
       FROM vela_messages
       WHERE session_id = ? AND id = ?
       UNION ALL
       SELECT m.session_id, m.id, m.parent_id, m.seq, m.run_id, m.kind, m.role, m.content_json,
              m.stop_reason, m.produced_by, m.details_json, m.created_at, b.path || m.id || ','
       FROM vela_messages m
       JOIN branch b ON m.session_id = b.session_id AND m.id = b.parent_id
       WHERE instr(b.path, ',' || m.id || ',') = 0
     )
     SELECT id, session_id, run_id, seq, kind, role, content_json, stop_reason,
            produced_by, details_json, created_at
     FROM branch
     WHERE seq > ?
       AND kind IN ('message', 'custom_message', 'bash_execution', 'compaction', 'branch_summary')
     ORDER BY seq ASC
     LIMIT ?`,
    input.sessionId,
    session.leaf_message_id,
    afterSeq,
    limit + 1,
  )

  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const messages = pageRows.map(rowToRuntimeMessage)
  return {
    messages,
    ...(hasMore && messages.length > 0
      ? { nextCursor: String(messages.at(-1)!.seq) }
      : {}),
  }
}

/**
 * Persists the outbound delivery receipt on the assistant message a reply became.
 * Called inside the outbox success transaction so `sessions.messages` can expose the delivery ID
 * after a reconnect without depending on the outbox row still being present.
 */
export function recordDeliveryOnAssistantMessageInTx(
  db: VelaDatabase,
  input: { sessionId: string; runId: string; delivery: RuntimeMessageDelivery },
): void {
  const row = db.get<{ id: string; details_json: string | null }>(
    `SELECT id, details_json FROM vela_messages
     WHERE session_id = ? AND run_id = ? AND kind = 'message' AND role = 'assistant'
     ORDER BY seq DESC LIMIT 1`,
    input.sessionId,
    input.runId,
  )
  if (!row) return
  let details: Record<string, unknown> = {}
  if (row.details_json) {
    try {
      const parsed = JSON.parse(row.details_json) as unknown
      if (isRecord(parsed)) details = { ...parsed }
    } catch {
      /* replace malformed metadata with the delivery receipt */
    }
  }
  details.delivery = input.delivery
  db.run(
    'UPDATE vela_messages SET details_json = ? WHERE session_id = ? AND id = ?',
    JSON.stringify(details),
    input.sessionId,
    row.id,
  )
}

interface ChannelHistoryLink {
  message: RuntimeMessageRecord
  /** All persisted messages of the run that produced a delivered assistant record. */
  runMessages?: RuntimeMessageRecord[]
}

/**
 * Links external channel history rows to the persisted transcript.
 *
 * - User rows match `vela_messages.details_json.externalMessageIds` (host submissions).
 * - Assistant rows match the outbox reply receipt stored with the run's final assistant message.
 *   The outbox join also covers rows delivered before delivery receipts were persisted.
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

  const deliveredRows = db.all<
    RawMessageRow & {
      external_message_id: string
      delivery_channel: string
      delivery_external_chat_id: string
      delivery_outbox_id: string
      delivery_sent_at: string | null
    }
  >(
    `SELECT m.*,
            o.external_message_id AS external_message_id,
            o.channel AS delivery_channel,
            o.external_chat_id AS delivery_external_chat_id,
            o.id AS delivery_outbox_id,
            o.sent_at AS delivery_sent_at
     FROM outbox o
     JOIN vela_messages m
       ON m.session_id = o.session_id AND m.run_id = o.run_id
     WHERE o.session_id = ?
       AND o.kind = 'reply'
       AND o.status = 'sent'
       AND o.external_message_id IN (${placeholders})
       AND m.kind = 'message'
       AND m.role = 'assistant'
       AND m.seq = (
         SELECT MAX(m2.seq) FROM vela_messages m2
         WHERE m2.session_id = m.session_id
           AND m2.run_id = m.run_id
           AND m2.kind = 'message'
           AND m2.role = 'assistant'
       )`,
    sessionId,
    ...ids,
  )
  const runIds = [
    ...new Set(
      deliveredRows
        .map((row) => row.run_id)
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
  const messagesByRun = new Map<string, RuntimeMessageRecord[]>()
  for (const row of runRows) {
    if (!row.run_id) continue
    const list = messagesByRun.get(row.run_id) ?? []
    list.push(rowToRuntimeMessage(row))
    messagesByRun.set(row.run_id, list)
  }

  for (const row of deliveredRows) {
    const message = rowToRuntimeMessage(row)
    const delivery =
      message.delivery ??
      ({
        channel: row.delivery_channel,
        externalChatId: row.delivery_external_chat_id,
        externalMessageId: row.external_message_id,
        outboxId: row.delivery_outbox_id,
        sentAt: row.delivery_sent_at ?? row.created_at,
      } satisfies RuntimeMessageDelivery)
    links.set(row.external_message_id, {
      message: { ...message, delivery },
      ...(row.run_id ? { runMessages: messagesByRun.get(row.run_id) } : {}),
    })
  }
  return links
}

/** Joins one run's assistant steps and tool results into the structured content a client renders. */
function structuredRunContent(
  runMessages: readonly RuntimeMessageRecord[] | undefined,
): unknown {
  if (!runMessages?.length) return undefined
  const assistants = runMessages.filter(
    (message) => message.role === 'assistant' && message.kind === 'message',
  )
  const tools = runMessages.filter((message) => message.role === 'tool')
  const final = assistants.at(-1)
  if (!final) return undefined
  if (assistants.length <= 1 && tools.length === 0) return final.content

  const parts: unknown[] = []
  for (const message of assistants.slice(0, -1)) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (
        isRecord(part) &&
        (part.type === 'thinking' || part.type === 'tool_call')
      ) {
        parts.push(part)
      }
    }
  }
  if (Array.isArray(final.content)) {
    parts.push(...final.content)
  } else if (typeof final.content === 'string' && final.content) {
    parts.push({ type: 'text', text: final.content })
  }
  for (const message of tools) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (isRecord(part) && part.type === 'tool_result') parts.push(part)
    }
  }
  return parts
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
  const links = listChannelHistoryLinks(
    db,
    sessionId,
    page.messages.map((message) => message.id),
  )
  if (links.size === 0) return page
  const messages = page.messages.map((message) => {
    const link = links.get(message.id)
    if (!link) return message
    const persisted = link.message
    const next: RuntimeMessageRecord = { ...message }
    if (persisted.role === 'assistant') {
      const content = structuredRunContent(link.runMessages ?? [persisted])
      if (content !== undefined) next.content = content
      next.runId = persisted.runId
    }
    if (persisted.clientMessageIds) {
      next.clientMessageIds = persisted.clientMessageIds
    }
    if (persisted.delivery) next.delivery = persisted.delivery
    return next
  })
  return { ...page, messages }
}
