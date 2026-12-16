import { afterEach, expect, test } from 'bun:test'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import type { ChannelAdapter } from '../../../src/runtime/channels.ts'
import {
  enrichChannelHistoryPage,
  listRuntimeSessionMessages,
  type RuntimeMessageDelivery,
  type RuntimeMessagePage,
  recordDeliveryOnAssistantMessageInTx,
} from '../../../src/runtime/messages.ts'
import { OutboxDispatcher } from '../../../src/runtime/outbox.ts'
import type { VelaLogger } from '../../../src/shared/logger.ts'

let db: VelaDatabase | undefined

afterEach(() => {
  db?.close()
  db = undefined
})

function openTestDb(): VelaDatabase {
  db = openDatabase({ path: ':memory:' })
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO sessions (id, kind, created_at, updated_at) VALUES (?, 'chat', ?, ?)`,
    's-delivery',
    now,
    now,
  )
  return db
}

function insertMessage(
  database: VelaDatabase,
  input: {
    id: string
    seq: number
    runId: string | null
    role: 'user' | 'assistant' | 'tool'
    text: string
    detailsJson?: string | null
  },
): void {
  database.run(
    `INSERT INTO vela_messages (
       session_id, id, parent_id, seq, run_id, kind, role, content_json,
       include_in_context, details_json, created_at
     ) VALUES ('s-delivery', ?, NULL, ?, ?, 'message', ?, ?, 1, ?, ?)`,
    input.id,
    input.seq,
    input.runId,
    input.role,
    JSON.stringify({ content: input.text }),
    input.detailsJson ?? null,
    new Date().toISOString(),
  )
}

function insertSentReply(
  database: VelaDatabase,
  input: {
    id: string
    runId: string | null
    externalMessageId: string
    sentAt: string
  },
): void {
  const now = new Date().toISOString()
  database.run(
    `INSERT INTO outbox (
       id, session_id, run_id, channel, external_chat_id, kind, payload_json,
       status, attempt, external_message_id, created_at, sent_at, updated_at
     ) VALUES (?, 's-delivery', ?, 'lark', 'oc_group', 'reply', '{"text":"reply"}',
       'sent', 0, ?, ?, ?, ?)`,
    input.id,
    input.runId,
    input.externalMessageId,
    now,
    input.sentAt,
    now,
  )
}

function delivery(
  externalMessageId: string,
  outboxId: string,
): RuntimeMessageDelivery {
  return {
    channel: 'lark',
    externalChatId: 'oc_group',
    externalMessageId,
    outboxId,
    sentAt: '2026-01-01T00:00:00.000Z',
  }
}

function channelPage(ids: readonly string[]): RuntimeMessagePage {
  return {
    messages: ids.map((id, index) => ({
      id,
      sessionId: 's-delivery',
      runId: null,
      seq: index + 1,
      kind: 'message',
      role: 'assistant',
      text: `channel text ${id}`,
      content: `channel text ${id}`,
      createdAt: new Date().toISOString(),
    })),
  }
}

test('delivered image history matches exact sent outbox and session-owned blob without exposing its path', () => {
  const database = openTestDb()
  const now = '2026-12-16T00:00:00.000Z'
  for (const [id, session, path] of [
    ['owned', 's-delivery', '/fixture/owned.png'],
    ['unbound', null, '/fixture/unbound.png'],
  ] as const) {
    database.run(
      `INSERT INTO blobs (id, session_id, direction, filename, mime_type, size_bytes, sha256, storage_path, created_at) VALUES (?, ?, 'outbound', 'sample.png', 'image/png', 1, 'fixture', ?, ?)`,
      id,
      session,
      path,
      now,
    )
  }
  for (const [id, status, path] of [
    ['delivered', 'sent', '/fixture/owned.png'],
    ['unowned', 'sent', '/fixture/unbound.png'],
    ['pending', 'pending', '/fixture/owned.png'],
  ] as const) {
    database.run(
      `INSERT INTO outbox (id, session_id, channel, external_chat_id, kind, payload_json, status, external_message_id, created_at, updated_at) VALUES (?, 's-delivery', 'lark', 'oc_group', 'file', ?, ?, ?, ?, ?)`,
      id,
      JSON.stringify({ text: '', files: [{ path }] }),
      status,
      id,
      now,
      now,
    )
  }
  const page = channelPage(['unowned', 'delivered', 'pending'])
  const enriched = enrichChannelHistoryPage(database, 's-delivery', page)
  expect(enriched.messages.map((row) => row.id)).toEqual([
    'unowned',
    'delivered',
    'pending',
  ])
  expect(enriched.messages.map((row) => row.text)).toEqual(
    page.messages.map((row) => row.text),
  )
  expect(enriched.messages.map((row) => row.details)).toEqual([
    undefined,
    {
      deliveredFiles: [
        { blobId: 'owned', name: 'sample.png', mimeType: 'image/png' },
      ],
    },
    undefined,
  ])
  expect(JSON.stringify(enriched)).not.toContain('/fixture/')
})

test('a malformed assistant message keeps its metadata and reports the failed receipt', async () => {
  const database = openTestDb()
  insertMessage(database, {
    id: 'a-broken',
    seq: 1,
    runId: 'r-1',
    role: 'assistant',
    text: 'answer',
    detailsJson: '{broken',
  })
  const now = new Date().toISOString()
  database.run(
    `INSERT INTO outbox (
       id, session_id, run_id, channel, external_chat_id, kind, payload_json,
       status, attempt, created_at, updated_at
     ) VALUES ('o-1', 's-delivery', 'r-1', 'lark', 'oc_group', 'reply', '{"text":"answer"}',
       'pending', 0, ?, ?)`,
    now,
    now,
  )
  const errors: string[] = []
  const logger: VelaLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message) => errors.push(message),
  }
  const adapter: ChannelAdapter = {
    name: 'lark',
    async start() {},
    async stop() {},
    async deliver() {
      return { externalMessageId: 'om_reply' }
    },
  }
  const outbox = new OutboxDispatcher(
    database,
    () => adapter,
    undefined,
    undefined,
    undefined,
    logger,
  )

  expect(await outbox.flushOnce()).toEqual({ delivered: 1, failed: 0 })
  const row = database.get<{ details_json: string | null }>(
    `SELECT details_json FROM vela_messages WHERE id = 'a-broken'`,
  )
  expect(row?.details_json).toBe('{broken')
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain('a-broken')
  expect(errors[0]).toContain('details_json is not valid JSON')
  expect(errors[0]).toContain('om_reply')
})

test('a valid assistant message keeps its other metadata when the delivery receipt is added', () => {
  const database = openTestDb()
  insertMessage(database, {
    id: 'a-valid',
    seq: 1,
    runId: 'r-1',
    role: 'assistant',
    text: 'answer',
    detailsJson: JSON.stringify({ clientMessageIds: ['client-1'] }),
  })

  const result = recordDeliveryOnAssistantMessageInTx(database, {
    sessionId: 's-delivery',
    runId: 'r-1',
    delivery: delivery('om_valid', 'o-valid'),
  })
  expect(result).toEqual({ persisted: true, messageId: 'a-valid' })
  const row = database.get<{ details_json: string }>(
    `SELECT details_json FROM vela_messages WHERE id = 'a-valid'`,
  )
  const details = JSON.parse(row!.details_json) as Record<string, unknown>
  expect(details.clientMessageIds).toEqual(['client-1'])
  expect(details.delivery).toMatchObject({
    externalMessageId: 'om_valid',
    messageId: 'a-valid',
  })

  // The read path parses the new field; receipts written before it existed parse without it.
  database.run(
    `UPDATE sessions SET leaf_message_id = 'a-valid' WHERE id = 's-delivery'`,
  )
  const page = listRuntimeSessionMessages(database, {
    sessionId: 's-delivery',
  })
  expect(page.messages[0]?.delivery).toMatchObject({
    externalMessageId: 'om_valid',
    messageId: 'a-valid',
  })
})

test('exact delivery receipts bind each reply of one run to its own assistant message', () => {
  const database = openTestDb()
  insertMessage(database, {
    id: 'a-first',
    seq: 1,
    runId: 'r-approval',
    role: 'assistant',
    text: 'first answer',
    detailsJson: JSON.stringify({ delivery: delivery('om_first', 'o-1') }),
  })
  insertMessage(database, {
    id: 'a-second',
    seq: 2,
    runId: 'r-approval',
    role: 'assistant',
    text: 'second answer',
    detailsJson: JSON.stringify({ delivery: delivery('om_second', 'o-2') }),
  })
  insertSentReply(database, {
    id: 'o-1',
    runId: 'r-approval',
    externalMessageId: 'om_first',
    sentAt: '2026-01-01T00:00:01.000Z',
  })
  insertSentReply(database, {
    id: 'o-2',
    runId: 'r-approval',
    externalMessageId: 'om_second',
    sentAt: '2026-01-01T00:00:02.000Z',
  })

  const page = enrichChannelHistoryPage(
    database,
    's-delivery',
    channelPage(['om_first', 'om_second']),
  )
  expect(page.messages[0]?.delivery?.externalMessageId).toBe('om_first')
  // Receipts written before `messageId` existed are linked from the persisted message on read.
  expect(page.messages[0]?.delivery?.messageId).toBe('a-first')
  expect(JSON.stringify(page.messages[0]?.content)).toContain('first answer')
  expect(JSON.stringify(page.messages[0]?.content)).not.toContain(
    'second answer',
  )
  expect(page.messages[1]?.delivery?.externalMessageId).toBe('om_second')
  expect(JSON.stringify(page.messages[1]?.content)).toContain('second answer')
  expect(JSON.stringify(page.messages[1]?.content)).not.toContain(
    'first answer',
  )
})

test('legacy replies without receipts fall back one-to-one instead of mapping both to the latest message', () => {
  const database = openTestDb()
  insertMessage(database, {
    id: 'a-first',
    seq: 1,
    runId: 'r-legacy',
    role: 'assistant',
    text: 'legacy first',
  })
  insertMessage(database, {
    id: 'a-second',
    seq: 2,
    runId: 'r-legacy',
    role: 'assistant',
    text: 'legacy second',
  })
  insertSentReply(database, {
    id: 'o-1',
    runId: 'r-legacy',
    externalMessageId: 'om_legacy_1',
    sentAt: '2026-01-01T00:00:01.000Z',
  })
  insertSentReply(database, {
    id: 'o-2',
    runId: 'r-legacy',
    externalMessageId: 'om_legacy_2',
    sentAt: '2026-01-01T00:00:02.000Z',
  })

  const page = enrichChannelHistoryPage(
    database,
    's-delivery',
    channelPage(['om_legacy_1', 'om_legacy_2']),
  )
  expect(page.messages[0]?.delivery?.externalMessageId).toBe('om_legacy_1')
  expect(page.messages[0]?.delivery?.messageId).toBe('a-first')
  expect(JSON.stringify(page.messages[0]?.content)).toContain('legacy first')
  expect(JSON.stringify(page.messages[0]?.content)).not.toContain(
    'legacy second',
  )
  expect(page.messages[1]?.delivery?.externalMessageId).toBe('om_legacy_2')
  expect(JSON.stringify(page.messages[1]?.content)).toContain('legacy second')
})

test('ambiguous legacy runs leave the external row unchanged', () => {
  const database = openTestDb()
  insertMessage(database, {
    id: 'a-only',
    seq: 1,
    runId: 'r-ambiguous',
    role: 'assistant',
    text: 'only assistant',
  })
  insertSentReply(database, {
    id: 'o-1',
    runId: 'r-ambiguous',
    externalMessageId: 'om_amb_1',
    sentAt: '2026-01-01T00:00:01.000Z',
  })
  insertSentReply(database, {
    id: 'o-2',
    runId: 'r-ambiguous',
    externalMessageId: 'om_amb_2',
    sentAt: '2026-01-01T00:00:02.000Z',
  })

  const page = enrichChannelHistoryPage(
    database,
    's-delivery',
    channelPage(['om_amb_1', 'om_amb_2']),
  )
  expect(page.messages[0]?.delivery).toBeUndefined()
  expect(page.messages[1]?.delivery).toBeUndefined()
  expect(page.messages[0]?.content).toBe('channel text om_amb_1')
  expect(page.messages[1]?.content).toBe('channel text om_amb_2')
})

test('a delayed reply binds its receipt to the assistant message recorded on its own outbox row', async () => {
  const database = openTestDb()
  insertMessage(database, {
    id: 'a-question',
    seq: 1,
    runId: 'r-shared',
    role: 'assistant',
    text: 'Which colour should I use?',
  })
  insertMessage(database, {
    id: 'a-answer',
    seq: 2,
    runId: 'r-shared',
    role: 'assistant',
    text: 'Blue it is.',
  })
  const now = new Date().toISOString()
  const insertReply = (
    id: string,
    text: string,
    assistantMessageId: string,
  ) => {
    database.run(
      `INSERT INTO outbox (
         id, session_id, run_id, channel, external_chat_id, kind, payload_json,
         status, attempt, created_at, updated_at
       ) VALUES (?, 's-delivery', 'r-shared', 'lark', 'oc_group', 'reply', ?,
         'pending', 0, ?, ?)`,
      id,
      JSON.stringify({ text, assistantMessageId }),
      now,
      now,
    )
  }
  // Both replies belong to one run, as a suspended run and its resumed completion do.
  insertReply('o-question', 'Which colour should I use?', 'a-question')
  insertReply('o-answer', 'Blue it is.', 'a-answer')

  let attempts = 0
  const adapter: ChannelAdapter = {
    name: 'lark',
    async start() {},
    async stop() {},
    async deliver() {
      attempts++
      if (attempts === 1) throw new Error('Lark is briefly unavailable')
      return {
        externalMessageId: attempts === 2 ? 'om_question' : 'om_answer',
      }
    },
  }
  const outbox = new OutboxDispatcher(database, () => adapter)

  const first = await outbox.flushOnce()
  expect(first.delivered).toBe(0)
  expect(attempts).toBe(1)
  // The retry becomes due after the backoff; both queued replies deliver in one pass.
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const res = await outbox.flushOnce()
    if (res.delivered === 2) break
    await Bun.sleep(50)
  }
  expect(attempts).toBe(3)

  // The write path must persist each receipt on the message its own row recorded; the read-side
  // legacy fallback would otherwise hide a missing receipt behind a synthesized one.
  const detailsOf = (id: string) =>
    JSON.parse(
      database.get<{ details_json: string }>(
        'SELECT details_json FROM vela_messages WHERE id = ?',
        id,
      )!.details_json,
    ) as { delivery?: RuntimeMessageDelivery }
  expect(detailsOf('a-question').delivery?.externalMessageId).toBe(
    'om_question',
  )
  expect(detailsOf('a-question').delivery?.outboxId).toBe('o-question')
  expect(detailsOf('a-question').delivery?.messageId).toBe('a-question')
  expect(detailsOf('a-answer').delivery?.externalMessageId).toBe('om_answer')
  expect(detailsOf('a-answer').delivery?.outboxId).toBe('o-answer')
  expect(detailsOf('a-answer').delivery?.messageId).toBe('a-answer')
})
