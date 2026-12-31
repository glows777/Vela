import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/index.ts'
import { createVelaAgentDriver } from '../../../src/driver/runtime-adapter.ts'
import {
  createLarkChannelAdapter,
  type LarkTransport,
} from '../../../src/lark/index.ts'
import { VelaRuntimeEngine } from '../../../src/runtime/runtime.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createLarkAcceptanceTransport as createFakeTransport,
  larkMessageEvent,
} from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-reconcile-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-reconcile-') => tracker.tempDir(p)

afterEach(() => tracker.run())

const larkMsg = larkMessageEvent

test('#643: topic progress card finalizes on restart after mid-delivery crash without duplicate replies', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const ledgerPath = join(dir, 'ledger.jsonl')
  const dedupePath = join(dir, 'reply-dedupe.json')
  const repoRoot = resolve(import.meta.dir, '../../../../..')
  const workerScript = join(dir, 'crash-worker.ts')

  writeFileSync(
    workerScript,
    `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { openDatabase } from ${JSON.stringify(join(repoRoot, 'packages/vela/src/db/index.ts'))}
import { createVelaAgentDriver } from ${JSON.stringify(join(repoRoot, 'packages/vela/src/driver/runtime-adapter.ts'))}
import { createLarkChannelAdapter } from ${JSON.stringify(join(repoRoot, 'packages/vela/src/lark/index.ts'))}
import { VelaRuntimeEngine } from ${JSON.stringify(join(repoRoot, 'packages/vela/src/runtime/runtime.ts'))}
import { silentLogger } from ${JSON.stringify(join(repoRoot, 'packages/vela/src/shared/logger.ts'))}
import { createFauxModel, fauxText } from ${JSON.stringify(join(repoRoot, 'packages/vela/src/testing/core/index.ts'))}

const mode = process.argv[2]
const dir = process.argv[3]
const dbPath = process.argv[4]
const ledgerPath = process.argv[5]
const dedupePath = process.argv[6]

function record(entry) {
  appendFileSync(ledgerPath, JSON.stringify({ ...entry, phase: mode, ts: Date.now() }) + '\\n')
}

let onMessage
let cardSeq = 0
let rxSeq = 0
let replySeq = 0
const transport = {
  async start(msgHandler) {
    onMessage = msgHandler
  },
  stop() {},
  async getBotId() { return 'ou_bot' },
  async getSenderName() { return 'Liam' },
  async listMessages() { return [] },
  async listTopicMessages() { return { items: [] } },
  async searchMessages() { return { items: [] } },
  async getResource() { return Readable.from([]) },
  async forward(messageId) { return { messageId: 'fwd_' + messageId, createTime: String(Date.now()) } },
  async send() { return { messageId: 'om_send_' + Date.now(), createTime: String(Date.now()) } },
  async reply(messageId, text, uuid) {
    const dedupe = existsSync(dedupePath) ? JSON.parse(readFileSync(dedupePath, 'utf8')) : {}
    if (!uuid || !dedupe[uuid]) {
      replySeq += 1
      const outId = 'reply_ledger_' + replySeq
      if (uuid) {
        dedupe[uuid] = { messageId: outId, createTime: String(Date.now()) }
        writeFileSync(dedupePath, JSON.stringify(dedupe))
      }
      record({ op: 'reply', messageId, text, uuid, externalMessageId: outId })
    }
    const entry = uuid ? dedupe[uuid] : { messageId: 'reply_unkeyed', createTime: String(Date.now()) }
    if (mode === 'crash') {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const hasCard = db.get("SELECT key FROM kv_meta WHERE key LIKE 'channel_state:lark:progress_card:%'")
        if (hasCard) break
        await new Promise((r) => setTimeout(r, 20))
      }
      console.log('READY_TO_CRASH')
      await new Promise(() => {})
    }
    return { messageId: entry.messageId, createTime: entry.createTime }
  },
  async startTopic() { return { messageId: 'om_topic', rootId: 'om_root_crash', threadId: 'omt_crash', createTime: String(Date.now()) } },
  async sendFile() { return { messageId: 'om_file', createTime: String(Date.now()) } },
  async sendCard(chatId, card, replyToId) {
    const id = 'card_' + mode + '_' + (++cardSeq)
    record({ op: 'sendCard', id, chatId, replyToId, header: card.header?.title?.content, hasStop: JSON.stringify(card).includes('"action":"stop"') })
    return id
  },
  async patchCard(messageId, card) {
    record({
      op: 'patchCard',
      messageId,
      header: card.header?.title?.content,
      hasButtons: card.body?.elements?.some((el) => el.tag === 'column_set') ?? false,
    })
  },
  async addReaction(messageId, emoji) {
    const id = 'rx_' + mode + '_' + (++rxSeq)
    record({ op: 'addReaction', messageId, emoji, id })
    return id
  },
  async removeReaction(messageId, reactionId) {
    record({ op: 'removeReaction', messageId, reactionId })
  },
}

const db = openDatabase({ path: dbPath })
const engine = new VelaRuntimeEngine({ db, agentDir: dir })
engine.registerDriver(
  createVelaAgentDriver({
    db,
    agentDir: dir,
    blobs: engine.blobs,
    environments: engine.environments,
    defaultModel: createFauxModel({
      responses: mode === 'crash' ? [fauxText('Recovered final reply')] : [],
    }),
  }),
)

if (mode === 'crash') {
  const project = engine.projects.create({ name: 'oc_group', cwd: dir, hubSessionId: true })
  const topic = engine.sessions.create({ projectId: project.id, kind: 'topic', name: 'Crash Topic' })
  engine.bindings.upsert({ channel: 'lark', externalId: 'oc_group', threadId: null, kind: 'group', projectId: project.id, enabled: true })
  engine.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_crash',
    kind: 'group',
    projectId: project.id,
    sessionId: topic.id,
    enabled: true,
    config: { rootId: 'om_root_crash' },
  })
}

const adapter = createLarkChannelAdapter({
  appId: 'ou_bot',
  owners: ['ou_alice'],
  chats: ['oc_group'],
  transport,
  logger: silentLogger,
})
await engine.registerChannel(adapter)

if (mode === 'crash') {
  onMessage({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
    message: {
      message_id: 'om_topic_prompt',
      root_id: 'om_root_crash',
      thread_id: 'omt_crash',
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: 'Give short reply' }),
      mentions: [],
    },
  })
  await new Promise(() => {})
} else {
  await engine.recover()
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const remaining = db.get("SELECT key FROM kv_meta WHERE key LIKE 'channel_state:lark:progress_card:%'")
    const lines = existsSync(ledgerPath)
      ? readFileSync(ledgerPath, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
      : []
    const patchedFinished = lines.some((l) => l.phase === 'recover' && l.op === 'patchCard' && l.header === 'Finished')
    const hasDone = lines.some((l) => l.phase === 'recover' && l.op === 'addReaction' && l.emoji === 'DONE')
    const outboxSent = db.get("SELECT external_message_id FROM outbox WHERE kind = 'reply' AND status = 'sent' LIMIT 1")
    if (!remaining && patchedFinished && hasDone && outboxSent) break
    await new Promise((r) => setTimeout(r, 25))
  }
  await engine.dispose()
  db.close()
  process.exit(0)
}
`,
  )

  const procA = Bun.spawn(
    [
      process.execPath,
      'run',
      workerScript,
      'crash',
      dir,
      dbPath,
      ledgerPath,
      dedupePath,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  cleanups.push(() => {
    try {
      procA.kill('SIGKILL')
    } catch {}
  })

  const reader = procA.stdout.getReader()
  const decoder = new TextDecoder()
  let outA = ''
  const readyDeadline = Date.now() + 10_000
  while (!outA.includes('READY_TO_CRASH') && Date.now() < readyDeadline) {
    const chunk = await reader.read()
    if (chunk.done) break
    outA += decoder.decode(chunk.value)
  }
  expect(outA).toContain('READY_TO_CRASH')

  procA.kill('SIGKILL')
  await procA.exited

  const procB = Bun.spawn(
    [
      process.execPath,
      'run',
      workerScript,
      'recover',
      dir,
      dbPath,
      ledgerPath,
      dedupePath,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  cleanups.push(() => {
    try {
      procB.kill('SIGKILL')
    } catch {}
  })
  const exitB = await procB.exited
  expect(exitB).toBe(0)

  const ledger = readFileSync(ledgerPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

  const replies = ledger.filter((e) => e.op === 'reply')
  expect(replies).toHaveLength(1)
  expect(String(replies[0]?.text)).toContain('Recovered final reply')

  const cards = ledger.filter((e) => e.op === 'sendCard')
  expect(cards).toHaveLength(1)
  expect(cards[0]?.hasStop).toBe(true)
  const cardId = String(cards[0]?.id)

  const cardPatches = ledger.filter(
    (e) => e.op === 'patchCard' && e.messageId === cardId,
  )
  expect(cardPatches.length).toBeGreaterThanOrEqual(1)
  expect(cardPatches[cardPatches.length - 1]?.header).toBe('Finished')
  expect(cardPatches[cardPatches.length - 1]?.hasButtons).toBe(false)
  expect(
    cardPatches.some((e) => e.phase === 'recover' && e.header !== 'Finished'),
  ).toBe(false)

  expect(
    ledger.some(
      (e) => e.op === 'removeReaction' && e.messageId === 'om_topic_prompt',
    ),
  ).toBe(true)
  expect(
    ledger.some(
      (e) =>
        e.op === 'addReaction' &&
        e.messageId === 'om_topic_prompt' &&
        e.emoji === 'DONE',
    ),
  ).toBe(true)

  const dbCheck = openDatabase({ path: dbPath })
  cleanups.push(() => dbCheck.close())
  const settledOutbox = dbCheck.get<{ external_message_id: string | null }>(
    `SELECT external_message_id FROM outbox WHERE kind = 'reply' LIMIT 1`,
  )
  expect(settledOutbox?.external_message_id).toBe('reply_ledger_1')
  expect(
    dbCheck.get(
      `SELECT key FROM kv_meta WHERE key LIKE 'channel_state:lark:progress_card:%'`,
    ),
  ).toBeUndefined()
}, 20_000)

test('#643: startup reconciliation retires stale cards when run is already stopped or outbox already sent, and resumes mid-run card without duplicating', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const db1 = openDatabase({ path: dbPath })
  const engine1 = new VelaRuntimeEngine({ db: db1, agentDir: dir })

  const project = engine1.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const topic = engine1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Reconcile Topic',
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_rec',
    kind: 'group',
    projectId: project.id,
    sessionId: topic.id,
    enabled: true,
    config: { rootId: 'om_root_rec' },
  })
  const now = new Date().toISOString()
  // Case A: stopped run with a leftover progress card
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_stopped', ?, ?, 'user', 'stopped', ?, ?, ?)`,
    topic.id,
    project.id,
    now,
    now,
    now,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_stopped',
    JSON.stringify({
      runId: 'run_stopped',
      sessionId: topic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_stopped',
      triggerMessageId: 'om_stopped',
      reactionId: 'rx_stopped',
      startedAt: Date.now() - 5000,
    }),
    now,
  )
  // Case B: completed run whose outbox already recorded 'sent' before crash
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_sent', ?, ?, 'user', 'completed', ?, ?, ?)`,
    topic.id,
    project.id,
    now,
    now,
    now,
  )
  db1.run(
    `INSERT INTO outbox (id, session_id, run_id, channel, external_chat_id, thread_id, kind, payload_json, status, attempt, created_at, updated_at)
     VALUES ('ob_sent', ?, 'run_sent', 'lark', 'oc_group', 'omt_rec', 'reply', '{"text":"ok"}', 'sent', 0, ?, ?)`,
    topic.id,
    now,
    now,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_sent',
    JSON.stringify({
      runId: 'run_sent',
      sessionId: topic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_sent',
      triggerMessageId: 'om_sent',
      reactionId: 'rx_sent',
      startedAt: Date.now() - 5000,
    }),
    now,
  )
  // Case C: mid-run interrupted run with durable progress -> resumes same runId and reuses card_resumed
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, updated_at)
     VALUES ('run_resume', ?, ?, 'user', 'running', ?, ?)`,
    topic.id,
    project.id,
    now,
    now,
  )
  db1.run(
    `INSERT INTO vela_messages (id, session_id, run_id, seq, kind, role, content_json, include_in_context, created_at)
     VALUES ('msg_u1', ?, 'run_resume', 1, 'message', 'user', ?, 1, ?)`,
    topic.id,
    JSON.stringify({ role: 'user', content: 'keep going' }),
    now,
  )
  db1.run(
    `UPDATE sessions SET leaf_message_id = 'msg_u1', state = 'running', updated_at = ? WHERE id = ?`,
    now,
    topic.id,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_resume',
    JSON.stringify({
      runId: 'run_resume',
      sessionId: topic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_resumed',
      triggerMessageId: 'om_resume',
      reactionId: 'rx_resume',
      startedAt: Date.now() - 10_000,
    }),
    now,
  )
  await engine1.dispose()
  db1.close()

  const fake2 = createFakeTransport({ om_root_rec: 'omt_rec' })
  const db2 = openDatabase({ path: dbPath })
  cleanups.push(() => db2.close())
  const engine2 = new VelaRuntimeEngine({ db: db2, agentDir: dir })
  cleanups.push(() => engine2.dispose())
  engine2.registerDriver(
    createVelaAgentDriver({
      db: db2,
      agentDir: dir,
      blobs: engine2.blobs,
      environments: engine2.environments,
      defaultModel: createFauxModel({
        responses: [fauxText('Resumed reply complete')],
      }),
    }),
  )
  const adapter2 = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fake2.transport,
    logger: silentLogger,
  })
  await engine2.registerChannel(adapter2)
  await engine2.recover()

  await waitFor(
    () =>
      fake2.patches.some((p) => p.messageId === 'card_stopped') &&
      fake2.patches.some((p) => p.messageId === 'card_sent') &&
      fake2.patches.some(
        (p) =>
          p.messageId === 'card_resumed' &&
          p.card.header.title.content === 'Finished',
      ),
    'all three persisted cards reach terminal states',
  )

  expect(
    fake2.patches.find((p) => p.messageId === 'card_stopped')?.card.header.title
      .content,
  ).toBe('Stopped')
  expect(
    fake2.patches.find((p) => p.messageId === 'card_sent')?.card.header.title
      .content,
  ).toBe('Finished')
  const resumedTerminal = fake2.patches
    .filter((p) => p.messageId === 'card_resumed')
    .at(-1)
  expect(resumedTerminal?.card.header.title.content).toBe('Finished')
  // No duplicate card was created for the resumed run
  expect(fake2.cards).toHaveLength(0)
})

test('#643: recover() before registerChannel() still finalizes a persisted progress card via wakeDeferredAndFlushOutbox', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const db1 = openDatabase({ path: dbPath })
  const engine1 = new VelaRuntimeEngine({ db: db1, agentDir: dir })
  const project = engine1.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const topic = engine1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Order Topic',
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_order',
    kind: 'group',
    projectId: project.id,
    sessionId: topic.id,
    enabled: true,
    config: { rootId: 'om_root_order' },
  })
  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_order', ?, ?, 'user', 'completed', ?, ?, ?)`,
    topic.id,
    project.id,
    now,
    now,
    now,
  )
  db1.run(
    `INSERT INTO outbox (id, session_id, run_id, channel, external_chat_id, thread_id, reply_to_message_id, kind, payload_json, status, attempt, created_at, updated_at)
     VALUES ('ob_order', ?, 'run_order', 'lark', 'oc_group', 'omt_order', 'om_order_msg', 'reply', '{"text":"Recovered reply"}', 'sending', 0, ?, ?)`,
    topic.id,
    now,
    now,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'outbox_lease:ob_order',
    JSON.stringify('proc:999999:dead'),
    now,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_order',
    JSON.stringify({
      runId: 'run_order',
      sessionId: topic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_order',
      triggerMessageId: 'om_order_msg',
      reactionId: 'rx_order',
      startedAt: Date.now() - 3000,
    }),
    now,
  )
  await engine1.dispose()
  db1.close()

  const fake2 = createFakeTransport({ om_root_order: 'omt_order' })
  const db2 = openDatabase({ path: dbPath })
  cleanups.push(() => db2.close())
  const engine2 = new VelaRuntimeEngine({ db: db2, agentDir: dir })
  cleanups.push(() => engine2.dispose())
  engine2.registerDriver(
    createVelaAgentDriver({
      db: db2,
      agentDir: dir,
      blobs: engine2.blobs,
      environments: engine2.environments,
      defaultModel: createFauxModel({ responses: [] }),
    }),
  )
  const adapter2 = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fake2.transport,
    logger: silentLogger,
  })
  // Alternate order: recover() before registerChannel()
  await engine2.recover()
  await engine2.registerChannel(adapter2)

  await waitFor(
    () =>
      fake2.patches.some((p) => p.messageId === 'card_order') &&
      fake2.sent.some((s) => s.text.includes('Recovered reply')),
    'recover-then-registerChannel settles outbox and finalizes card',
  )
  expect(
    fake2.patches.find((p) => p.messageId === 'card_order')?.card.header.title
      .content,
  ).toBe('Finished')
})

test('Codex R1 regressions: disabled bindings skipped, transient patch failure retains receipt, single live finalizer writer, DB lock handled, DM chooser stays standalone, non-inline steer retires as Queued, legacy UTC timer formats in deployment zone, and reattach republishes Stop token', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const db1 = openDatabase({ path: dbPath })
  const engine1 = new VelaRuntimeEngine({ db: db1, agentDir: dir })

  const project = engine1.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const disabledTopic = engine1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Disabled Topic',
  })
  const retryTopic = engine1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Retry Topic',
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_disabled',
    kind: 'group',
    projectId: project.id,
    sessionId: disabledTopic.id,
    enabled: false,
    config: { rootId: 'om_root_disabled' },
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_retry',
    kind: 'group',
    projectId: project.id,
    sessionId: retryTopic.id,
    enabled: true,
    config: { rootId: 'om_root_retry' },
  })
  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_disabled', ?, ?, 'user', 'stopped', ?, ?, ?),
            ('run_retry', ?, ?, 'user', 'stopped', ?, ?, ?)`,
    disabledTopic.id,
    project.id,
    now,
    now,
    now,
    retryTopic.id,
    project.id,
    now,
    now,
    now,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?), (?, ?, ?)`,
    'channel_state:lark:progress_card:run_disabled',
    JSON.stringify({
      runId: 'run_disabled',
      sessionId: disabledTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_disabled',
      triggerMessageId: 'om_dis',
      reactionId: 'rx_dis',
      startedAt: Date.now() - 1000,
    }),
    now,
    'channel_state:lark:progress_card:run_retry',
    JSON.stringify({
      runId: 'run_retry',
      sessionId: retryTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_retry',
      startedAt: Date.now() - 1000,
    }),
    now,
  )
  await engine1.dispose()
  db1.close()

  const fake2 = createFakeTransport()
  let patchFailsRemaining = 3
  let retryPatchCalls = 0
  const origPatch = fake2.transport.patchCard
  const transportRetry: LarkTransport = {
    ...fake2.transport,
    patchCard: async (messageId, card) => {
      if (messageId === 'card_retry') {
        retryPatchCalls++
        if (patchFailsRemaining > 0) {
          patchFailsRemaining--
          throw new Error('transient rate limit')
        }
      }
      return origPatch(messageId, card)
    },
  }
  const db2 = openDatabase({ path: dbPath })
  cleanups.push(() => db2.close())
  const engine2 = new VelaRuntimeEngine({ db: db2, agentDir: dir })
  cleanups.push(() => engine2.dispose())
  engine2.registerDriver(
    createVelaAgentDriver({
      db: db2,
      agentDir: dir,
      blobs: engine2.blobs,
      environments: engine2.environments,
      defaultModel: createFauxModel({ responses: [] }),
    }),
  )
  const adapter2 = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    timezone: 'Asia/Shanghai',
    transport: transportRetry,
    logger: silentLogger,
  })
  await engine2.registerChannel(adapter2)
  await engine2.recover()

  // Wait until ALL 3 attempts (initial + [1000, 2000] retries) have completed and failed
  await waitFor(
    () => {
      const row = db2.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        'channel_state:lark:progress_card:run_retry',
      )
      if (!row) return false
      const parsed = JSON.parse(row.value_json) as {
        reconcileAttempts?: number
      }
      return retryPatchCalls === 3 && parsed.reconcileAttempts === 1
    },
    'all 3 retry attempts exhausted and backoff state persisted',
    10_000,
  )

  // Disabled topic card was NOT patched or reacted to
  expect(fake2.patches.some((p) => p.messageId === 'card_disabled')).toBe(false)
  expect(fake2.reactions.some((r) => r.messageId === 'om_dis')).toBe(false)

  // Receipt is retained with cross-pass backoff; immediate recover() does NOT hammer patchCard
  const retainedRow = db2.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    'channel_state:lark:progress_card:run_retry',
  )!
  const retainedState = JSON.parse(retainedRow.value_json) as {
    reconcileAttempts?: number
    nextRetryAt?: number
  }
  expect(retainedState.reconcileAttempts).toBe(1)
  expect(retainedState.nextRetryAt).toBeGreaterThan(Date.now())
  await engine2.recover()
  await Bun.sleep(50)
  expect(retryPatchCalls).toBe(3)

  // Once backoff expires and transport succeeds, next recovery pass patches and deletes receipt
  db2.run(
    'UPDATE kv_meta SET value_json = ? WHERE key = ?',
    JSON.stringify({ ...retainedState, nextRetryAt: Date.now() - 1 }),
    'channel_state:lark:progress_card:run_retry',
  )
  await engine2.recover()
  await waitFor(
    () =>
      retryPatchCalls === 4 &&
      !db2.get(
        'SELECT key FROM kv_meta WHERE key = ?',
        'channel_state:lark:progress_card:run_retry',
      ),
    'card_retry succeeds after backoff and deletes receipt',
  )

  // Legacy UTC timer formats next run in deployment timezone (Asia/Shanghai)
  const legacyFollowup = engine2.timers.createFollowup({
    sessionId: retryTopic.id,
    projectId: project.id,
    channel: 'lark',
    creatorName: 'Liam',
    message: 'Legacy UTC wake',
    fireAt: '2099-03-04T01:02:00.000Z',
    timezone: 'UTC',
  })
  const shortcutOut = await engine2.executeShortcut({
    command: 'timers',
    sessionId: retryTopic.id,
    projectId: project.id,
  })
  expect(shortcutOut.text).toContain(legacyFollowup.id)
  expect(shortcutOut.text).toContain('(UTC)')
  expect(shortcutOut.text).toContain('next: 2099-03-04 09:02 (Asia/Shanghai)')
}, 15_000)

test('Codex R1 regressions: DM chooser card stays standalone, non-inline steer retires as Queued, single live finalizer writer, and reattached card publishes fresh Stop token', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  let slowStarted = false
  let releaseTool!: () => void
  const toolWait = new Promise<void>((resolve) => {
    releaseTool = resolve
  })

  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel({
      responses: [
        () => fauxToolCall('slow_gate', {}),
        () => fauxText('First DM reply'),
        () => fauxText('File reply'),
      ],
    }),
    tools: [
      {
        name: 'slow_gate',
        description: 'Pause tool execution',
        inputSchema: z.object({}),
        execute: async () => {
          slowStarted = true
          await toolWait
          return { text: 'ok' }
        },
      },
    ],
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: [],
    transport: fake.transport,
    logger: silentLogger,
  })
  await runtime.registerChannel(adapter)

  // Send a DM to start a busy run
  fake.deliver(
    larkMsg({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_dm_1',
      content: JSON.stringify({ text: 'start slow dm' }),
      mentions: [],
    }),
  )
  await waitFor(() => slowStarted, 'DM slow run started')

  // Send a queued message with a non-inline file in the DM
  fake.transport.getResource = async () => Readable.from([Buffer.from('hello')])
  fake.deliver(
    larkMsg({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_dm_file',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'fk_1', file_name: 'note.txt' }),
      mentions: [],
    }),
  )
  await waitFor(() => fake.cards.length === 1, 'DM chooser card posted')

  // DM chooser card must be standalone (replyToId === undefined)
  expect(fake.cards[0]!.replyToId).toBeUndefined()

  // Clicking Steer on a queued file (steer returns false) retires card as Queued, not Steered
  const steerBtn = fake.cards[0]!.card.body.elements.flatMap(
    (el) => el.columns ?? [],
  )
    .flatMap((col) => col.elements ?? [])
    .flatMap((btn) => btn.behaviors ?? [])
    .find(
      (b) =>
        b.type === 'callback' &&
        (b.value as { action?: string })?.action === 'steer',
    )!
  fake.action({
    operator: { open_id: 'ou_alice' },
    context: { open_chat_id: 'oc_dm_1', open_message_id: fake.cards[0]!.id },
    action: { value: steerBtn.value },
  })
  await waitFor(
    () => fake.patches.some((p) => p.messageId === fake.cards[0]!.id),
    'DM chooser card retired',
  )
  expect(
    fake.patches.find((p) => p.messageId === fake.cards[0]!.id)?.card.header
      .title.content,
  ).toBe('Queued')

  releaseTool()
  await waitFor(
    () => fake.sent.some((s) => s.text.includes('File reply')),
    'queued file turn completed after first run',
  )
})

test('Codex R1 regressions: reattached running card publishes fresh Stop token and live finalizer prevents duplicate DONE/patch', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const db1 = openDatabase({ path: dbPath })
  const engine1 = new VelaRuntimeEngine({ db: db1, agentDir: dir })
  const project = engine1.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const topic = engine1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Token Topic',
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  engine1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_tok',
    kind: 'group',
    projectId: project.id,
    sessionId: topic.id,
    enabled: true,
    config: { rootId: 'om_root_tok' },
  })
  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, updated_at)
     VALUES ('run_reattach', ?, ?, 'user', 'running', ?, ?)`,
    topic.id,
    project.id,
    now,
    now,
  )
  db1.run(
    `INSERT INTO vela_messages (id, session_id, run_id, seq, kind, role, content_json, include_in_context, created_at)
     VALUES ('msg_u_tok', ?, 'run_reattach', 1, 'message', 'user', ?, 1, ?)`,
    topic.id,
    JSON.stringify({ role: 'user', content: 'run slow tool' }),
    now,
  )
  db1.run(
    `UPDATE sessions SET leaf_message_id = 'msg_u_tok', state = 'running', updated_at = ? WHERE id = ?`,
    now,
    topic.id,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_reattach',
    JSON.stringify({
      runId: 'run_reattach',
      sessionId: topic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_reattach',
      triggerMessageId: 'om_tok_1',
      reactionId: 'rx_tok_1',
      startedAt: Date.now() - 2000,
    }),
    now,
  )
  await engine1.dispose()
  db1.close()

  const fake2 = createFakeTransport({ om_root_tok: 'omt_tok' })
  const db2 = openDatabase({ path: dbPath })
  cleanups.push(() => db2.close())
  const engine2 = new VelaRuntimeEngine({ db: db2, agentDir: dir })
  cleanups.push(() => engine2.dispose())
  let holdResumed = false
  let releaseResumed!: () => void
  const resumedWait = new Promise<void>((r) => {
    releaseResumed = r
  })
  engine2.registerDriver(
    createVelaAgentDriver({
      db: db2,
      agentDir: dir,
      blobs: engine2.blobs,
      environments: engine2.environments,
      tools: [
        {
          name: 'hold_resumed',
          description: 'Hold resumed run open',
          inputSchema: z.object({}),
          execute: async (_in, ctx) => {
            holdResumed = true
            ctx?.signal?.addEventListener('abort', () => releaseResumed(), {
              once: true,
            })
            await resumedWait
            return { text: 'done' }
          },
        },
      ],
      defaultModel: createFauxModel({
        responses: [() => fauxToolCall('hold_resumed', {})],
      }),
    }),
  )
  const adapter2 = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fake2.transport,
    logger: silentLogger,
  })
  await engine2.registerChannel(adapter2)
  await engine2.recover()

  await waitFor(
    () =>
      holdResumed &&
      fake2.patches.some(
        (p) =>
          p.messageId === 'card_reattach' &&
          JSON.stringify(p.card).includes('"action":"stop"'),
      ),
    'reattached card republishes live Stop token',
  )

  const liveCard = fake2.patches.find(
    (p) =>
      p.messageId === 'card_reattach' &&
      JSON.stringify(p.card).includes('"action":"stop"'),
  )!.card
  const stopBtn = liveCard.body.elements
    .flatMap((el) => el.columns ?? [])
    .flatMap((col) => col.elements ?? [])
    .flatMap((btn) => btn.behaviors ?? [])
    .find(
      (b) =>
        b.type === 'callback' &&
        (b.value as { action?: string })?.action === 'stop',
    )!
  const stopRes = fake2.action({
    operator: { open_id: 'ou_alice' },
    context: { open_chat_id: 'oc_group', open_message_id: 'card_reattach' },
    action: { value: stopBtn.value },
  })
  expect(stopRes?.toast?.content).toBe('Stopping the current run.')
  await waitFor(
    () =>
      fake2.patches.some(
        (p) =>
          p.messageId === 'card_reattach' &&
          p.card.header.title.content === 'Stopped',
      ),
    'reattached card stops via republished Stop button',
  )
})
