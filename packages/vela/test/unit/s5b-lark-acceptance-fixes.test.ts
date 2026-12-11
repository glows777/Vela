import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { openDatabase } from '../../src/db/index.ts'
import { createVelaAgentDriver } from '../../src/driver/runtime-adapter.ts'
import {
  createLarkChannelAdapter,
  type LarkCard,
  type LarkCardAction,
  type LarkCardResponse,
  type LarkMessageEvent,
  type LarkTransport,
} from '../../src/lark/index.ts'
import type {
  ChannelAdapter,
  ChannelAdapterContext,
} from '../../src/runtime/channels.ts'
import { OutboxDispatcher } from '../../src/runtime/outbox.ts'
import { VelaRuntimeEngine } from '../../src/runtime/runtime.ts'
import { createRuntime } from '../../src/runtime-sdk.ts'
import { silentLogger } from '../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../src/testing/core/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix = 'vela-s5b-lark-fixes-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {})
  }
})

function createFakeTransport(
  initialAnchors: Record<string, string> = {},
  sharedReplies?: {
    visible: Array<{ messageId: string; text: string; uuid?: string }>
    byUuid: Map<string, { messageId: string; createTime: string }>
  },
) {
  let onMessage: ((event: LarkMessageEvent) => void) | undefined
  let onAction: ((event: LarkCardAction) => LarkCardResponse) | undefined
  const sent: Array<{ chatId?: string; messageId?: string; text: string }> = []
  const sentFiles: Array<{
    chatId: string
    kind: 'image' | 'file'
    name: string
    bytes: Uint8Array
    replyToId?: string
    replyInThread?: boolean
  }> = []
  const cards: Array<{
    id: string
    chatId: string
    replyToId?: string
    card: LarkCard
  }> = []
  const patches: Array<{ messageId: string; card: LarkCard }> = []
  const reactions: Array<{
    messageId: string
    emoji: string
    id: string
    removed?: boolean
  }> = []
  const topics: Array<{
    messageId: string
    title: string
    threadId: string
  }> = []
  // Model Feishu's thread collision invariant: replying in thread to the same
  // anchor message always returns the same threadId.
  const anchorToThread = new Map<string, string>(Object.entries(initialAnchors))

  const transport: LarkTransport = {
    start: async (msgHandler, actionHandler) => {
      onMessage = msgHandler
      onAction = actionHandler
    },
    stop: () => {},
    startTopic: async (messageId, title) => {
      const threadId =
        anchorToThread.get(messageId) ?? `thread_${anchorToThread.size + 1}`
      anchorToThread.set(messageId, threadId)
      topics.push({ messageId, title, threadId })
      return {
        messageId: `topic_${topics.length}`,
        rootId: messageId,
        threadId,
        createTime: String(Date.now()),
      }
    },
    forward: async (messageId) => ({
      messageId: `forward_${messageId}`,
      createTime: String(Date.now()),
    }),
    send: async (chatId, text) => {
      sent.push({ chatId, text })
      return {
        messageId: `sent_${sent.length}`,
        createTime: String(Date.now()),
      }
    },
    reply: async (messageId, text, uuid) => {
      if (sharedReplies && uuid) {
        const existing = sharedReplies.byUuid.get(uuid)
        if (existing) return existing
        const created = {
          messageId: `reply_ledger_${sharedReplies.visible.length + 1}`,
          createTime: String(Date.now()),
        }
        sharedReplies.byUuid.set(uuid, created)
        sharedReplies.visible.push({ messageId, text, uuid })
        sent.push({ messageId, text })
        return created
      }
      sent.push({ messageId, text })
      return {
        messageId: `reply_${sent.length}`,
        createTime: String(Date.now()),
      }
    },
    sendFile: async (chatId, file, options) => {
      sentFiles.push({ chatId, ...file, ...options })
      return {
        messageId: `file_${sentFiles.length}`,
        createTime: String(Date.now()),
      }
    },
    sendCard: async (chatId, card, replyToId) => {
      const id = `card_${cards.length + 1}`
      cards.push({ id, chatId, replyToId, card })
      return id
    },
    patchCard: async (messageId, card) => {
      patches.push({ messageId, card })
    },
    addReaction: async (messageId, emoji) => {
      const id = `rx_${reactions.length + 1}`
      reactions.push({ messageId, emoji, id })
      return id
    },
    removeReaction: async (_messageId, id) => {
      const match = reactions.find((r) => r.id === id)
      if (match) match.removed = true
    },
    getResource: async () => Readable.from([]),
    getBotId: async () => 'ou_bot',
    getSenderName: async (id) => (id === 'ou_alice' ? 'Liam' : id),
    listMessages: async () => [],
    listTopicMessages: async () => ({ items: [] }),
    searchMessages: async () => ({ items: [] }),
  }

  return {
    transport,
    sent,
    sentFiles,
    cards,
    patches,
    reactions,
    topics,
    deliver: (event: LarkMessageEvent) => onMessage?.(event),
    action: (event: LarkCardAction) => onAction?.(event),
  }
}

function larkMsg(
  overrides: Partial<LarkMessageEvent['message']> = {},
  senderId = 'ou_alice',
): LarkMessageEvent {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: senderId } },
    message: {
      chat_id: 'oc_group',
      chat_type: 'group',
      message_id: crypto.randomUUID(),
      create_time: String(Date.now()),
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 hello' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
      ...overrides,
    },
  }
}

test('#640: multiple session_start calls from one group message open distinct threads, keep both bindings, and deliver files from both children', async () => {
  const dir = makeTempDir()
  writeFileSync(join(dir, 'left.txt'), 'left payload\n')
  writeFileSync(join(dir, 'right.txt'), 'right payload\n')
  const fake = createFakeTransport()

  let stepIdx = 0
  const model = createFauxModel({
    responses: Array.from({ length: 16 }, () => (req) => {
      stepIdx++
      const text = req.lastUserText
      if (
        req.system.includes('You are the hub session') &&
        text.includes("Message from Vela's child session")
      ) {
        return req.toolResults.some((r) => r.toolName === 'skip_reply')
          ? fauxText('')
          : fauxToolCall('skip_reply', {})
      }
      const hasSessionStartResult = req.toolResults.some(
        (r) => r.toolName === 'session_start',
      )
      const hasSendFileResult = req.toolResults.some(
        (r) => r.toolName === 'send_file',
      )
      if (hasSessionStartResult) {
        return fauxText('Started both topics.')
      }
      if (hasSendFileResult) {
        const fileRes = req.toolResults.find((r) => r.toolName === 'send_file')
        if (fileRes?.output.includes('left.txt')) return fauxText('LEFT630')
        if (fileRes?.output.includes('right.txt')) return fauxText('RIGHT630')
        return fauxText('sent file')
      }
      if (text.includes('open two topics')) {
        return {
          toolCalls: [
            {
              id: `tc-start-${stepIdx}-1`,
              name: 'session_start',
              input: {
                title: 'S5B-TWIN-L',
                brief: 'Send left.txt using send_file and reply LEFT630.',
              },
            },
            {
              id: `tc-start-${stepIdx}-2`,
              name: 'session_start',
              input: {
                title: 'S5B-TWIN-R',
                brief: 'Send right.txt using send_file and reply RIGHT630.',
              },
            },
          ],
        }
      }
      if (text.includes('LEFT630')) {
        return fauxToolCall('send_file', { path: 'left.txt' })
      }
      if (text.includes('RIGHT630')) {
        return fauxToolCall('send_file', { path: 'right.txt' })
      }
      if (text.includes('follow-left')) {
        return fauxText('Reply from left child')
      }
      if (text.includes('follow-right')) {
        return fauxText('Reply from right child')
      }
      return fauxText('unexpected')
    }),
  })

  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())

  const project = await runtime.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  await runtime.trust.approve({ environment: 'local', cwd: dir }, true)
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fake.transport,
    logger: silentLogger,
  })
  await runtime.registerChannel(adapter)

  fake.deliver(
    larkMsg({
      message_id: 'om_trigger_twin',
      content: JSON.stringify({ text: '@_user_1 open two topics' }),
    }),
  )

  await waitFor(
    () =>
      fake.sentFiles.length === 2 &&
      fake.topics.some((m) => m.title.includes('LEFT630')) &&
      fake.topics.some((m) => m.title.includes('RIGHT630')),
    'both child topics reply and send files',
  )
  await runtime.waitForIdle()

  const topicBindings = (
    await runtime.bindings.list({ channel: 'lark' })
  ).filter((b) => b.threadId !== null)
  expect(topicBindings).toHaveLength(2)
  const threadIds = new Set(topicBindings.map((b) => b.threadId))
  expect(threadIds.size).toBe(2)

  expect(
    fake.topics.filter(
      (t) => t.title === 'S5B-TWIN-L' || t.title === 'S5B-TWIN-R',
    ),
  ).toHaveLength(2)
  expect(fake.topics[0]?.messageId).toBe('om_trigger_twin')
  expect(fake.topics[1]?.messageId).not.toBe('om_trigger_twin')

  const leftBinding = topicBindings.find(
    (b) => b.config?.rootId === 'om_trigger_twin',
  )!
  const rightBinding = topicBindings.find(
    (b) => b.config?.rootId !== 'om_trigger_twin',
  )!
  expect(leftBinding.sessionId).not.toBe(rightBinding.sessionId)

  // Both attachments arrived routed to each sibling's own topic root
  expect(fake.sentFiles.map((f) => f.name).sort()).toEqual([
    'left.txt',
    'right.txt',
  ])
  expect(fake.sentFiles.find((f) => f.name === 'left.txt')?.replyToId).toBe(
    String(leftBinding.config?.rootId),
  )
  expect(fake.sentFiles.find((f) => f.name === 'right.txt')?.replyToId).toBe(
    String(rightBinding.config?.rootId),
  )

  // Reopen vela.db with a brand new adapter (cold in-memory root cache) and verify durable follow-ups + files
  await runtime.dispose()
  writeFileSync(join(dir, 'left2.txt'), 'left-2\n')
  writeFileSync(join(dir, 'right2.txt'), 'right-2\n')
  const fakeReopened = createFakeTransport({
    [String(leftBinding.config?.rootId)]: leftBinding.threadId!,
    [String(rightBinding.config?.rootId)]: rightBinding.threadId!,
  })
  const modelReopened = createFauxModel({
    responses: Array.from({ length: 12 }, () => (req) => {
      if (req.toolResults.some((r) => r.toolName === 'send_file')) {
        const res = req.toolResults.find((r) => r.toolName === 'send_file')
        if (res?.output.includes('left2.txt')) {
          return fauxText('Reply from left child')
        }
        return fauxText('Reply from right child')
      }
      if (req.lastUserText.includes('follow-left')) {
        return fauxToolCall('send_file', { path: 'left2.txt' })
      }
      if (req.lastUserText.includes('follow-right')) {
        return fauxToolCall('send_file', { path: 'right2.txt' })
      }
      return fauxText('unexpected')
    }),
  })
  const runtime2 = createRuntime({
    agentDir: dir,
    defaultModel: modelReopened,
    logger: silentLogger,
  })
  cleanups.push(() => runtime2.dispose())
  const adapter2 = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fakeReopened.transport,
    logger: silentLogger,
  })
  await runtime2.registerChannel(adapter2)

  // Untagged follow-up in each thread reaches its own child session and sends a file via durable DB bindings
  fakeReopened.deliver(
    larkMsg({
      message_id: 'om_follow_l',
      thread_id: leftBinding.threadId!,
      root_id: String(leftBinding.config?.rootId),
      content: JSON.stringify({ text: 'follow-left' }),
      mentions: [],
    }),
  )
  fakeReopened.deliver(
    larkMsg({
      message_id: 'om_follow_r',
      thread_id: rightBinding.threadId!,
      root_id: String(rightBinding.config?.rootId),
      content: JSON.stringify({ text: 'follow-right' }),
      mentions: [],
    }),
  )

  await waitFor(
    () =>
      fakeReopened.sentFiles.length === 2 &&
      fakeReopened.sent.some((m) => m.text.includes('Reply from left child')) &&
      fakeReopened.sent.some((m) => m.text.includes('Reply from right child')),
    'untagged followups and files in both threads after reopen',
  )
  expect(
    fakeReopened.sentFiles.find((f) => f.name === 'left2.txt')?.replyToId,
  ).toBe(String(leftBinding.config?.rootId))
  expect(
    fakeReopened.sentFiles.find((f) => f.name === 'right2.txt')?.replyToId,
  ).toBe(String(rightBinding.config?.rootId))
})

test('#640: OutboxDispatcher refuses to overwrite another session topic binding when a platform returns a colliding threadId', async () => {
  const dir = makeTempDir()
  const db = openDatabase({ path: join(dir, 'vela.db') })
  cleanups.push(() => db.close())
  const runtime = new VelaRuntimeEngine({ db, agentDir: dir })
  cleanups.push(() => runtime.dispose())

  const s1 = runtime.sessions.create({ kind: 'topic', name: 'First' })
  const s2 = runtime.sessions.create({ kind: 'topic', name: 'Second' })
  runtime.bindings.upsert({
    channel: 'mock',
    externalId: 'chat_1',
    threadId: 'thread_shared',
    kind: 'group',
    sessionId: s1.id,
  })

  const adapter: ChannelAdapter = {
    name: 'mock',
    async start() {},
    async stop() {},
    async deliver() {
      return {
        externalMessageId: 'msg_2',
        threadId: 'thread_shared',
        rootId: 'root_1',
      }
    },
  }
  const outbox = new OutboxDispatcher(db, () => adapter)
  db.run(
    `INSERT INTO outbox (
       id, session_id, channel, external_chat_id, kind, payload_json, status, attempt, created_at, updated_at
     ) VALUES (?, ?, 'mock', 'chat_1', 'topic_start', '{"text":"Second"}', 'pending', 4, ?, ?)`,
    'ob-collide',
    s2.id,
    new Date().toISOString(),
    new Date().toISOString(),
  )

  const res = await outbox.flushOnce()
  expect(res.failed).toBe(1)
  const binding = runtime.bindings.findByExternal(
    'mock',
    'chat_1',
    'thread_shared',
  )
  expect(binding?.sessionId).toBe(s1.id)
})

test('#641: Stop button on queued group card replies with "Stopped the current run." and retires the chooser card', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  let slowStarted = false
  const model = createFauxModel({
    responses: [
      () => {
        slowStarted = true
        return fauxHang()
      },
    ],
  })

  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())

  const project = await runtime.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fake.transport,
    logger: silentLogger,
  })
  await runtime.registerChannel(adapter)

  fake.deliver(
    larkMsg({
      message_id: 'om_busy',
      content: JSON.stringify({ text: '@_user_1 run slow task' }),
    }),
  )
  await waitFor(() => slowStarted, 'slow run started')

  fake.deliver(
    larkMsg({
      message_id: 'om_queued',
      content: JSON.stringify({ text: '@_user_1 queued msg' }),
    }),
  )
  await waitFor(() => fake.cards.length === 1, 'run controls card sent')

  const controlCard = fake.cards[0]!
  expect(controlCard.card.config?.update_multi).toBe(true)
  const stopBtn = controlCard.card.body.elements
    .flatMap((el) => el.columns ?? [])
    .flatMap((col) => col.elements ?? [])
    .flatMap((btn) => btn.behaviors ?? [])
    .find(
      (b) =>
        b.type === 'callback' &&
        (b.value as { action?: string })?.action === 'stop',
    )!

  const cbRes = fake.action({
    operator: { open_id: 'ou_alice' },
    context: { open_chat_id: 'oc_group', open_message_id: controlCard.id },
    action: { value: stopBtn.value },
  })
  expect(cbRes?.toast?.content).toBe('Stopping the current run.')

  await waitFor(
    () =>
      fake.sent.some(
        (m) =>
          m.messageId === 'om_queued' && m.text === 'Stopped the current run.',
      ) && fake.patches.some((p) => p.messageId === controlCard.id),
    'stop ack reply and retired control card',
  )

  const retired = fake.patches.find((p) => p.messageId === controlCard.id)!
  expect(retired.card.header.title.content).toBe('Stopped')
  expect(
    retired.card.body.elements.every((el) => el.tag !== 'column_set'),
  ).toBe(true)
})

test('#642: !timers omits completed timers and displays schedule, deployment timezone, target, creator, and next local run', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel({
      responses: [
        () =>
          fauxToolCall('timers', {
            action: 'create',
            kind: 'followup',
            delay_seconds: 180,
            message: 'S5B-FOLLOWUP-TOOL',
          }),
        () => fauxText('Followup reminder set.'),
      ],
    }),
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())

  const project = await runtime.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  const topicSession = await runtime.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Reminder Topic',
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_timers',
    kind: 'group',
    projectId: project.id,
    sessionId: topicSession.id,
    enabled: true,
    config: { rootId: 'om_root_timers' },
  })

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    timezone: 'Asia/Shanghai',
    transport: fake.transport,
    logger: silentLogger,
  })
  await runtime.registerChannel(adapter)

  const completed = await runtime.timers.createFollowup({
    projectId: project.id,
    sessionId: topicSession.id,
    channel: 'lark',
    creatorId: 'ou_alice',
    creatorName: 'Liam',
    message: 'S5B-WAKE-A630',
    fireAt: new Date(Date.now() + 180_000).toISOString(),
  })
  await runtime.timers.update(completed.id, { enabled: false })

  await runtime.timers.createRoutine({
    projectId: project.id,
    sessionId: topicSession.id,
    channel: 'lark',
    creatorId: 'ou_alice',
    creatorName: 'Liam',
    message: 'S5B-WAKE-B630',
    schedule: { at: '2099-01-02T03:04:00.000Z' },
    timezone: 'Asia/Shanghai',
  })

  fake.deliver(
    larkMsg({
      message_id: 'om_create_followup',
      thread_id: 'omt_timers',
      root_id: 'om_root_timers',
      content: JSON.stringify({ text: 'Remind me in 3 minutes' }),
      mentions: [],
    }),
  )
  await waitFor(
    () => fake.sent.some((m) => m.text.includes('Followup reminder set.')),
    'followup timer tool reply sent',
  )

  fake.deliver(
    larkMsg({
      message_id: 'om_cmd_timers',
      thread_id: 'omt_timers',
      root_id: 'om_root_timers',
      content: JSON.stringify({ text: '!timers' }),
      mentions: [],
    }),
  )

  await waitFor(
    () => fake.sent.some((m) => m.messageId === 'om_cmd_timers'),
    '!timers reply sent',
  )
  const replyText = fake.sent.find((m) => m.messageId === 'om_cmd_timers')!.text
  expect(replyText).not.toContain('S5B-WAKE-A630')
  expect(replyText).toContain('S5B-WAKE-B630')
  expect(replyText).toContain('S5B-FOLLOWUP-TOOL')
  expect(replyText).toContain('Asia/Shanghai')
  expect(replyText).toContain('topic "Reminder Topic"')
  expect(replyText).toContain('Liam')
  expect(replyText).toContain('2099-01-02 11:04')

  // Only completed timers -> "No active timers."
  const allTimers = await runtime.timers.list({ projectId: project.id })
  for (const t of allTimers) {
    if (t.enabled) await runtime.timers.update(t.id, { enabled: false })
  }
  fake.deliver(
    larkMsg({
      message_id: 'om_cmd_timers_empty',
      thread_id: 'omt_timers',
      root_id: 'om_root_timers',
      content: JSON.stringify({ text: '!timers' }),
      mentions: [],
    }),
  )
  await waitFor(
    () => fake.sent.some((m) => m.messageId === 'om_cmd_timers_empty'),
    'empty !timers reply sent',
  )
  expect(
    fake.sent.find((m) => m.messageId === 'om_cmd_timers_empty')!.text,
  ).toBe('No active timers.')
})

test('#643: topic progress card finalizes on restart after mid-delivery crash without duplicate replies', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const ledgerPath = join(dir, 'ledger.jsonl')
  const dedupePath = join(dir, 'reply-dedupe.json')
  const repoRoot = resolve(import.meta.dir, '../../../..')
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

test('#641: natural run completion retires unclicked Queue/Steer/Stop card', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  let releaseSlow!: () => void
  const slowWait = new Promise<void>((resolve) => {
    releaseSlow = resolve
  })
  let slowStarted = false
  const model = createFauxModel({
    responses: [
      () => fauxToolCall('hold_turn', {}),
      () => fauxText('First done'),
      () => fauxText('Second done'),
    ],
  })

  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    tools: [
      {
        name: 'hold_turn',
        description: 'Hold turn open for testing.',
        inputSchema: z.object({}),
        execute: async () => {
          slowStarted = true
          await slowWait
          return { text: 'released' }
        },
      },
    ],
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())

  const project = await runtime.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fake.transport,
    logger: silentLogger,
  })
  await runtime.registerChannel(adapter)

  fake.deliver(
    larkMsg({
      message_id: 'om_first',
      content: JSON.stringify({ text: '@_user_1 slow first' }),
    }),
  )
  await waitFor(() => slowStarted, 'first run started')

  fake.deliver(
    larkMsg({
      message_id: 'om_second',
      content: JSON.stringify({ text: '@_user_1 queued second' }),
    }),
  )
  await waitFor(() => fake.cards.length === 1, 'chooser card posted')
  const cardId = fake.cards[0]!.id

  releaseSlow()
  await waitFor(
    () =>
      fake.patches.some((p) => p.messageId === cardId) &&
      fake.sent.some((s) => s.text.includes('Second done')),
    'unclicked chooser card retired when first run finishes',
  )
  const retired = fake.patches.find((p) => p.messageId === cardId)!
  expect(retired.card.header.title.content).toBe('Run finished')
  expect(
    retired.card.body.elements.every((el) => el.tag !== 'column_set'),
  ).toBe(true)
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

test('Codex R2 regressions: disabled group skips resumed card writes, shutdown saves late card receipt, DB lock preserves Stop button, and !timers uses invoking channel timezone', async () => {
  // 1. Disabled root group skips resumed child topic card/reaction writes
  const dir1 = makeTempDir()
  const dbPath1 = join(dir1, 'vela.db')
  const dbInit1 = openDatabase({ path: dbPath1 })
  const engInit1 = new VelaRuntimeEngine({ db: dbInit1, agentDir: dir1 })
  const proj1 = engInit1.projects.create({
    name: 'oc_group_dis',
    cwd: dir1,
    hubSessionId: true,
  })
  const topicDis = engInit1.sessions.create({
    projectId: proj1.id,
    kind: 'topic',
    name: 'Disabled Root Topic',
  })
  engInit1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group_dis',
    threadId: null,
    kind: 'group',
    projectId: proj1.id,
    enabled: false,
  })
  engInit1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group_dis',
    threadId: 'omt_dis_child',
    kind: 'group',
    projectId: proj1.id,
    sessionId: topicDis.id,
    enabled: true,
    config: { rootId: 'om_root_dis_child' },
  })
  const now1 = new Date().toISOString()
  dbInit1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, updated_at)
     VALUES ('run_dis_child', ?, ?, 'user', 'running', ?, ?)`,
    topicDis.id,
    proj1.id,
    now1,
    now1,
  )
  dbInit1.run(
    `INSERT INTO vela_messages (id, session_id, run_id, seq, kind, role, content_json, include_in_context, created_at)
     VALUES ('msg_dis_u', ?, 'run_dis_child', 1, 'message', 'user', ?, 1, ?)`,
    topicDis.id,
    JSON.stringify({ role: 'user', content: 'resume disabled group' }),
    now1,
  )
  dbInit1.run(
    `UPDATE sessions SET leaf_message_id = 'msg_dis_u', state = 'running', updated_at = ? WHERE id = ?`,
    now1,
    topicDis.id,
  )
  dbInit1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_dis_child',
    JSON.stringify({
      runId: 'run_dis_child',
      sessionId: topicDis.id,
      externalChatId: 'oc_group_dis',
      cardMessageId: 'card_dis_child',
      triggerMessageId: 'om_dis_child_1',
      reactionId: 'rx_dis_child_1',
      startedAt: Date.now() - 1000,
    }),
    now1,
  )
  await engInit1.dispose()
  dbInit1.close()

  const fakeDis = createFakeTransport()
  const dbRes1 = openDatabase({ path: dbPath1 })
  cleanups.push(() => dbRes1.close())
  const engRes1 = new VelaRuntimeEngine({ db: dbRes1, agentDir: dir1 })
  cleanups.push(() => engRes1.dispose())
  let disReplyRan = false
  engRes1.registerDriver(
    createVelaAgentDriver({
      db: dbRes1,
      agentDir: dir1,
      blobs: engRes1.blobs,
      environments: engRes1.environments,
      defaultModel: createFauxModel({
        responses: [
          () => {
            disReplyRan = true
            return fauxText('Completed quietly')
          },
        ],
      }),
    }),
  )
  const adapterDis = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: [],
    transport: fakeDis.transport,
    logger: silentLogger,
  })
  await engRes1.registerChannel(adapterDis)
  await engRes1.recover()
  await waitFor(() => disReplyRan, 'disabled group resumed run completed')
  await Bun.sleep(50)
  expect(fakeDis.cards).toHaveLength(0)
  expect(fakeDis.patches).toHaveLength(0)
  expect(fakeDis.reactions).toHaveLength(0)

  // 2. Receipt persistence failure (SQLite ABORT trigger) must NOT invalidate live Stop token or reaction
  const dir2 = makeTempDir()
  const fakeLock = createFakeTransport({ om_root_lock: 'omt_lock' })
  const dbLock = openDatabase({ path: join(dir2, 'vela.db') })
  cleanups.push(() => dbLock.close())
  dbLock.run(
    `CREATE TRIGGER block_progress_card_insert BEFORE INSERT ON kv_meta
     WHEN NEW.key LIKE 'channel_state:lark:progress_card:%'
     BEGIN
       SELECT RAISE(ABORT, 'SQLITE_BUSY');
     END`,
  )
  dbLock.run(
    `CREATE TRIGGER block_progress_card_update BEFORE UPDATE ON kv_meta
     WHEN NEW.key LIKE 'channel_state:lark:progress_card:%'
     BEGIN
       SELECT RAISE(ABORT, 'SQLITE_BUSY');
     END`,
  )
  const engLock = new VelaRuntimeEngine({ db: dbLock, agentDir: dir2 })
  cleanups.push(() => engLock.dispose())
  let lockToolStarted = false
  let releaseLockTool!: () => void
  const lockToolWait = new Promise<void>((r) => {
    releaseLockTool = r
  })
  engLock.registerDriver(
    createVelaAgentDriver({
      db: dbLock,
      agentDir: dir2,
      blobs: engLock.blobs,
      environments: engLock.environments,
      tools: [
        {
          name: 'hold_lock_tool',
          description: 'Hold run open during DB lock test',
          inputSchema: z.object({}),
          execute: async (_in, ctx) => {
            lockToolStarted = true
            ctx?.signal?.addEventListener('abort', () => releaseLockTool(), {
              once: true,
            })
            await lockToolWait
            return { text: 'done' }
          },
        },
      ],
      defaultModel: createFauxModel({
        responses: [() => fauxToolCall('hold_lock_tool', {})],
      }),
    }),
  )
  const projLock = engLock.projects.create({
    name: 'oc_lock',
    cwd: dir2,
    hubSessionId: true,
  })
  const topicLock = engLock.sessions.create({
    projectId: projLock.id,
    kind: 'topic',
    name: 'Lock Topic',
  })
  engLock.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_lock',
    threadId: null,
    kind: 'group',
    projectId: projLock.id,
    enabled: true,
  })
  engLock.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_lock',
    threadId: 'omt_lock',
    kind: 'group',
    projectId: projLock.id,
    sessionId: topicLock.id,
    enabled: true,
    config: { rootId: 'om_root_lock' },
  })
  const adapterLock = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_lock'],
    transport: fakeLock.transport,
    logger: silentLogger,
  })
  await engLock.registerChannel(adapterLock)
  fakeLock.deliver(
    larkMsg({
      chat_id: 'oc_lock',
      message_id: 'om_lock_1',
      thread_id: 'omt_lock',
      root_id: 'om_root_lock',
      content: JSON.stringify({ text: 'start under lock' }),
      mentions: [],
    }),
  )
  await waitFor(
    () =>
      lockToolStarted &&
      fakeLock.cards.length === 1 &&
      fakeLock.reactions.some((r) => r.messageId === 'om_lock_1'),
    'card and reaction succeeded even when receipt write threw SQLITE_BUSY',
  )
  const lockStopBtn = fakeLock.cards[0]!.card.body.elements.flatMap(
    (el) => el.columns ?? [],
  )
    .flatMap((col) => col.elements ?? [])
    .flatMap((btn) => btn.behaviors ?? [])
    .find(
      (b) =>
        b.type === 'callback' &&
        (b.value as { action?: string })?.action === 'stop',
    )!
  const lockStopResp = fakeLock.action({
    operator: { open_id: 'ou_alice' },
    context: {
      open_chat_id: 'oc_lock',
      open_message_id: fakeLock.cards[0]!.id,
    },
    action: { value: lockStopBtn.value },
  })
  expect(lockStopResp?.toast?.content).toBe('Stopping the current run.')
  await waitFor(
    () =>
      fakeLock.patches.some(
        (p) =>
          p.messageId === fakeLock.cards[0]!.id &&
          p.card.header.title.content === 'Stopped',
      ) &&
      fakeLock.reactions.some(
        (r) => r.messageId === 'om_lock_1' && r.removed === true,
      ),
    'Stop card and OnIt cleanup completed cleanly despite kv_meta failure',
  )

  // 3. In-flight sendCard completing during adapter.stop() persists progress_card receipt
  const dir3 = makeTempDir()
  const fakeStop = createFakeTransport({ om_root_late: 'omt_late' })
  let sendStarted!: () => void
  const sendStartedPromise = new Promise<void>((r) => {
    sendStarted = r
  })
  let resolveLateSend!: (id: string) => void
  const lateSendTransport: LarkTransport = {
    ...fakeStop.transport,
    sendCard: () => {
      sendStarted()
      return new Promise<string>((resolve) => {
        resolveLateSend = resolve
      })
    },
  }
  const dbStop = openDatabase({ path: join(dir3, 'vela.db') })
  cleanups.push(() => dbStop.close())
  const engStop = new VelaRuntimeEngine({ db: dbStop, agentDir: dir3 })
  cleanups.push(() => engStop.dispose())
  let lateToolStarted = false
  let releaseLateTool!: () => void
  const lateToolWait = new Promise<void>((r) => {
    releaseLateTool = r
  })
  engStop.registerDriver(
    createVelaAgentDriver({
      db: dbStop,
      agentDir: dir3,
      blobs: engStop.blobs,
      environments: engStop.environments,
      tools: [
        {
          name: 'hold_late_send',
          description: 'Hold run open during late card stop test',
          inputSchema: z.object({}),
          execute: async (_in, ctx) => {
            lateToolStarted = true
            ctx?.signal?.addEventListener('abort', () => releaseLateTool(), {
              once: true,
            })
            await lateToolWait
            return { text: 'done' }
          },
        },
      ],
      defaultModel: createFauxModel({
        responses: [() => fauxToolCall('hold_late_send', {})],
      }),
    }),
  )
  const projStop = engStop.projects.create({
    name: 'oc_late',
    cwd: dir3,
    hubSessionId: true,
  })
  const topicStop = engStop.sessions.create({
    projectId: projStop.id,
    kind: 'topic',
    name: 'Late Send Topic',
  })
  engStop.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_late',
    threadId: null,
    kind: 'group',
    projectId: projStop.id,
    enabled: true,
  })
  engStop.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_late',
    threadId: 'omt_late',
    kind: 'group',
    projectId: projStop.id,
    sessionId: topicStop.id,
    enabled: true,
    config: { rootId: 'om_root_late' },
  })
  const adapterLateStop = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_late'],
    transport: lateSendTransport,
    logger: silentLogger,
  })
  await engStop.registerChannel(adapterLateStop)
  fakeStop.deliver(
    larkMsg({
      chat_id: 'oc_late',
      message_id: 'om_late_1',
      thread_id: 'omt_late',
      root_id: 'om_root_late',
      content: JSON.stringify({ text: 'start late card' }),
      mentions: [],
    }),
  )
  await Promise.all([
    sendStartedPromise,
    waitFor(() => lateToolStarted, 'late tool started'),
  ])
  const stopPromise = adapterLateStop.stop()
  await Bun.sleep(20)
  resolveLateSend('card_late_shutdown')
  await stopPromise
  const lateRow = dbStop.get<{ value_json: string }>(
    `SELECT value_json FROM kv_meta WHERE key LIKE 'channel_state:lark:progress_card:%' LIMIT 1`,
  )
  expect(lateRow).toBeTruthy()
  expect(
    (JSON.parse(lateRow!.value_json) as { cardMessageId: string })
      .cardMessageId,
  ).toBe('card_late_shutdown')
  releaseLateTool()

  // 4. !timers uses invoking channel's timezone even when an earlier binding in another timezone exists
  const dir4 = makeTempDir()
  const dbTz = openDatabase({ path: join(dir4, 'vela.db') })
  cleanups.push(() => dbTz.close())
  const engTz = new VelaRuntimeEngine({ db: dbTz, agentDir: dir4 })
  cleanups.push(() => engTz.dispose())
  const deliveredReplies: Array<{ channel: string; text: string }> = []
  let ingestShanghai!: ChannelAdapterContext['ingest']
  const makeStubChannel = (
    name: string,
    timezone: string,
    onCtx?: (ctx: ChannelAdapterContext) => void,
  ): ChannelAdapter => ({
    name,
    description: `${name} stub`,
    timezone,
    async start(ctx) {
      onCtx?.(ctx)
    },
    async stop() {},
    async deliver(msg) {
      deliveredReplies.push({ channel: msg.channel, text: msg.text })
      return { externalMessageId: `out_${name}` }
    },
    status() {
      return { name, enabled: true, connected: true }
    },
  })
  await engTz.registerChannel(makeStubChannel('chan_utc', 'UTC'))
  await engTz.registerChannel(
    makeStubChannel('chan_shanghai', 'Asia/Shanghai', (ctx) => {
      ingestShanghai = ctx.ingest
    }),
  )
  const projTz = engTz.projects.create({
    name: 'multi-tz',
    cwd: dir4,
    hubSessionId: true,
  })
  engTz.bindings.upsert({
    channel: 'chan_utc',
    externalId: 'ext_utc',
    threadId: null,
    kind: 'group',
    projectId: projTz.id,
    enabled: true,
  })
  engTz.bindings.upsert({
    channel: 'chan_shanghai',
    externalId: 'ext_sh',
    threadId: null,
    kind: 'group',
    projectId: projTz.id,
    enabled: true,
  })
  engTz.timers.createFollowup({
    sessionId: projTz.hubSessionId!,
    projectId: projTz.id,
    channel: 'chan_shanghai',
    creatorName: 'Liam',
    message: 'TZ check wake',
    fireAt: '2099-03-04T01:02:00.000Z',
    timezone: 'UTC',
  })
  await ingestShanghai({
    channel: 'chan_shanghai',
    dedupeKey: 'dedupe_tz_1',
    externalChatId: 'ext_sh',
    kind: 'group',
    senderId: 'u_liam',
    senderName: 'Liam',
    text: '!timers',
    mentioned: true,
    timestamp: new Date().toISOString(),
  })
  expect(deliveredReplies).toHaveLength(1)
  expect(deliveredReplies[0]?.channel).toBe('chan_shanghai')
  expect(deliveredReplies[0]?.text).toContain(
    'next: 2099-03-04 09:02 (Asia/Shanghai)',
  )
}, 15_000)

test('Codex R2 regressions: late Lark registration reattaches running card, reaction and card track independently, permanent 404 retires receipt, and silent runs reconcile without DONE', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const db1 = openDatabase({ path: dbPath })
  const eng1 = new VelaRuntimeEngine({ db: db1, agentDir: dir })

  const project = eng1.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const runningTopic = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Late Start Running Topic',
  })
  const awaitingTopic = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Awaiting Outbox Topic',
  })
  const partialTopic = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Partial Reaction Topic',
  })
  const permTopic = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Permanent 404 Topic',
  })
  const silentTopic = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Silent Topic',
  })

  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  for (const [threadId, sessionId, rootId] of [
    ['omt_late_attach', runningTopic.id, 'om_root_la'],
    ['omt_await_outbox', awaitingTopic.id, 'om_root_ao'],
    ['omt_partial', partialTopic.id, 'om_root_pa'],
    ['omt_perm404', permTopic.id, 'om_root_404'],
    ['omt_silent', silentTopic.id, 'om_root_sil'],
  ] as const) {
    eng1.bindings.upsert({
      channel: 'lark',
      externalId: 'oc_group',
      threadId,
      kind: 'group',
      projectId: project.id,
      sessionId,
      enabled: true,
      config: { rootId },
    })
  }

  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_late_attach', ?, ?, 'user', 'running', ?, NULL, ?),
            ('run_await_outbox', ?, ?, 'user', 'completed', ?, ?, ?),
            ('run_partial', ?, ?, 'user', 'completed', ?, ?, ?),
            ('run_perm404', ?, ?, 'user', 'stopped', ?, ?, ?),
            ('run_silent_rec', ?, ?, 'user', 'completed', ?, ?, ?)`,
    runningTopic.id,
    project.id,
    now,
    now,
    awaitingTopic.id,
    project.id,
    now,
    now,
    now,
    partialTopic.id,
    project.id,
    now,
    now,
    now,
    permTopic.id,
    project.id,
    now,
    now,
    now,
    silentTopic.id,
    project.id,
    now,
    now,
    now,
  )
  db1.run(
    `INSERT INTO vela_messages (id, session_id, run_id, seq, kind, role, content_json, include_in_context, created_at)
     VALUES ('msg_late_u', ?, 'run_late_attach', 1, 'message', 'user', ?, 1, ?)`,
    runningTopic.id,
    JSON.stringify({ role: 'user', content: 'run slow tool' }),
    now,
  )
  db1.run(
    `UPDATE sessions SET leaf_message_id = 'msg_late_u', state = 'running', updated_at = ? WHERE id = ?`,
    now,
    runningTopic.id,
  )
  db1.run(
    `INSERT INTO events (session_id, project_id, run_id, type, payload_json, created_at)
     VALUES (?, ?, 'run_silent_rec', 'run_finished', ?, ?)`,
    silentTopic.id,
    project.id,
    JSON.stringify({
      type: 'run_finished',
      runId: 'run_silent_rec',
      status: 'completed',
      silent: true,
    }),
    now,
  )
  db1.run(
    `INSERT INTO outbox (id, session_id, run_id, channel, external_chat_id, thread_id, kind, payload_json, status, attempt, next_retry_at, created_at, updated_at)
     VALUES ('outbox_await', ?, 'run_await_outbox', 'lark', 'oc_group', 'omt_await_outbox', 'reply', ?, 'pending', 0, ?, ?, ?)`,
    awaitingTopic.id,
    JSON.stringify({ text: 'Awaiting reply' }),
    new Date(Date.now() + 60_000).toISOString(),
    now,
    now,
  )
  for (const card of [
    {
      runId: 'run_late_attach',
      sessionId: runningTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_late_attach',
      triggerMessageId: 'om_late_att_1',
      reactionId: 'rx_late_att_1',
      startedAt: Date.now() - 2000,
    },
    {
      runId: 'run_await_outbox',
      sessionId: awaitingTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_await_outbox',
      triggerMessageId: 'om_await_1',
      reactionId: 'rx_await_1',
      startedAt: Date.now() - 2000,
    },
    {
      runId: 'run_partial',
      sessionId: partialTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_partial',
      triggerMessageId: 'om_partial_1',
      reactionId: 'rx_partial_1',
      startedAt: Date.now() - 2000,
    },
    {
      runId: 'run_perm404',
      sessionId: permTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_perm404',
      startedAt: Date.now() - 2000,
    },
    {
      runId: 'run_silent_rec',
      sessionId: silentTopic.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_silent_rec',
      triggerMessageId: 'om_silent_rec_1',
      reactionId: 'rx_silent_rec_1',
      startedAt: Date.now() - 2000,
    },
  ]) {
    db1.run(
      `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
      `channel_state:lark:progress_card:${card.runId}`,
      JSON.stringify(card),
      now,
    )
  }
  await eng1.dispose()
  db1.close()

  const fake = createFakeTransport({
    om_root_la: 'omt_late_attach',
    om_root_ao: 'omt_await_outbox',
  })
  let failPartialDoneOnce = true
  let partialAddAttempts = 0
  let partialRemoveCount = 0
  let silentRemoved = false
  let partialPatchCount = 0
  let perm404PatchCount = 0
  const origAdd = fake.transport.addReaction
  const origRemove = fake.transport.removeReaction
  const origPatch = fake.transport.patchCard
  const transport: LarkTransport = {
    ...fake.transport,
    addReaction: async (messageId, emoji) => {
      if (messageId === 'om_partial_1' && emoji === 'DONE') {
        partialAddAttempts++
        if (failPartialDoneOnce) {
          failPartialDoneOnce = false
          throw new Error('transient reaction limit')
        }
      }
      return origAdd(messageId, emoji)
    },
    removeReaction: async (messageId, reactionId) => {
      if (messageId === 'om_partial_1') partialRemoveCount++
      if (messageId === 'om_silent_rec_1' && reactionId === 'rx_silent_rec_1') {
        silentRemoved = true
      }
      return origRemove(messageId, reactionId)
    },
    patchCard: async (messageId, card) => {
      if (messageId === 'card_partial') partialPatchCount++
      if (messageId === 'card_perm404') {
        perm404PatchCount++
        throw new Error('404 message not found')
      }
      return origPatch(messageId, card)
    },
  }

  const db2 = openDatabase({ path: dbPath })
  cleanups.push(() => db2.close())
  const eng2 = new VelaRuntimeEngine({ db: db2, agentDir: dir })
  cleanups.push(() => eng2.dispose())
  let lateToolStarted = false
  let releaseLateAttach!: () => void
  const lateAttachWait = new Promise<void>((r) => {
    releaseLateAttach = r
  })
  eng2.registerDriver(
    createVelaAgentDriver({
      db: db2,
      agentDir: dir,
      blobs: eng2.blobs,
      environments: eng2.environments,
      tools: [
        {
          name: 'hold_late_attach',
          description: 'Hold recovered run until adapter subscribes',
          inputSchema: z.object({}),
          execute: async (_in, ctx) => {
            lateToolStarted = true
            ctx?.signal?.addEventListener('abort', () => releaseLateAttach(), {
              once: true,
            })
            await lateAttachWait
            return { text: 'done' }
          },
        },
      ],
      defaultModel: createFauxModel({
        responses: [() => fauxToolCall('hold_late_attach', {})],
      }),
    }),
  )

  // Recover BEFORE registerChannel so run_started fires before Lark adapter subscribes
  await eng2.recover()
  await waitFor(() => lateToolStarted, 'recovered run started tool before Lark')

  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport,
    logger: silentLogger,
  })
  await eng2.registerChannel(adapter)

  await waitFor(
    () =>
      fake.patches.some(
        (p) =>
          p.messageId === 'card_late_attach' &&
          JSON.stringify(p.card).includes('"action":"stop"'),
      ) &&
      fake.patches.some((p) => p.messageId === 'card_silent_rec') &&
      Boolean(
        (() => {
          const row = db2.get<{ value_json: string }>(
            'SELECT value_json FROM kv_meta WHERE key = ?',
            'channel_state:lark:progress_card:run_partial',
          )
          if (!row) return false
          const p = JSON.parse(row.value_json) as {
            cardPatched?: boolean
            reactionRemoved?: boolean
            outcomeReactionAdded?: boolean
          }
          return p.cardPatched && p.reactionRemoved && !p.outcomeReactionAdded
        })(),
      ) &&
      !db2.get(
        'SELECT key FROM kv_meta WHERE key = ?',
        'channel_state:lark:progress_card:run_perm404',
      ) &&
      !db2.get(
        'SELECT key FROM kv_meta WHERE key = ?',
        'channel_state:lark:progress_card:run_silent_rec',
      ),
    'reattached running card, retired silent/404 cards, and saved partial state',
  )

  // Completed turn awaiting outbox must NOT have been reattached with Stop button or finalized early
  expect(fake.patches.some((p) => p.messageId === 'card_await_outbox')).toBe(
    false,
  )

  // Permanent 404 failed only once and retired immediately
  expect(perm404PatchCount).toBe(1)

  // Silent reconciliation removed OnIt, added NO outcome reaction, and patched card to 'No reply'
  expect(silentRemoved).toBe(true)
  expect(
    fake.reactions.some(
      (r) =>
        r.messageId === 'om_silent_rec_1' &&
        (r.emoji === 'DONE' || r.emoji === 'CrossMark'),
    ),
  ).toBe(false)
  const silentPatch = fake.patches.find(
    (p) => p.messageId === 'card_silent_rec',
  )!
  expect(silentPatch.card.header.title.content).toBe('No reply')
  expect(
    silentPatch.card.body.elements.every((el) => el.tag !== 'column_set'),
  ).toBe(true)

  // Partial reaction failure: advance backoff and recover() -> only addReaction retries (no duplicate patch/remove)
  const partialRow = db2.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    'channel_state:lark:progress_card:run_partial',
  )!
  const partialParsed = JSON.parse(partialRow.value_json) as Record<
    string,
    unknown
  >
  db2.run(
    'UPDATE kv_meta SET value_json = ? WHERE key = ?',
    JSON.stringify({ ...partialParsed, nextRetryAt: Date.now() - 1 }),
    'channel_state:lark:progress_card:run_partial',
  )
  await eng2.recover()
  await waitFor(
    () =>
      !db2.get(
        'SELECT key FROM kv_meta WHERE key = ?',
        'channel_state:lark:progress_card:run_partial',
      ),
    'partial reaction retry succeeded and cleaned up receipt',
  )
  expect(partialAddAttempts).toBe(2)
  expect(partialRemoveCount).toBe(1)
  expect(partialPatchCount).toBe(1)

  // Live Stop button on late-attached running card stops the run
  const lateStopCard = fake.patches.find(
    (p) =>
      p.messageId === 'card_late_attach' &&
      JSON.stringify(p.card).includes('"action":"stop"'),
  )!.card
  const lateStopBtn = lateStopCard.body.elements
    .flatMap((el) => el.columns ?? [])
    .flatMap((col) => col.elements ?? [])
    .flatMap((btn) => btn.behaviors ?? [])
    .find(
      (b) =>
        b.type === 'callback' &&
        (b.value as { action?: string })?.action === 'stop',
    )!
  const stopLateResp = fake.action({
    operator: { open_id: 'ou_alice' },
    context: { open_chat_id: 'oc_group', open_message_id: 'card_late_attach' },
    action: { value: lateStopBtn.value },
  })
  expect(stopLateResp?.toast?.content).toBe('Stopping the current run.')
  await waitFor(
    () =>
      fake.patches.some(
        (p) =>
          p.messageId === 'card_late_attach' &&
          p.card.header.title.content === 'Stopped',
      ),
    'late-attached card stopped cleanly via Stop button',
  )
}, 15_000)

test('Codex P2 (#4754343668): persisted retry deadline auto-arms timer on idle adapter and cancels on stop()', async () => {
  const dir = makeTempDir()
  const dbPath = join(dir, 'vela.db')
  const db1 = openDatabase({ path: dbPath })
  const eng1 = new VelaRuntimeEngine({ db: db1, agentDir: dir })
  const project = eng1.projects.create({
    name: 'oc_group',
    cwd: dir,
    hubSessionId: true,
  })
  const topicAuto = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Auto Retry Topic',
  })
  const topicStop = eng1.sessions.create({
    projectId: project.id,
    kind: 'topic',
    name: 'Stopped Retry Topic',
  })
  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_auto_retry',
    kind: 'group',
    projectId: project.id,
    sessionId: topicAuto.id,
    enabled: true,
    config: { rootId: 'om_root_auto' },
  })
  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_stop_retry',
    kind: 'group',
    projectId: project.id,
    sessionId: topicStop.id,
    enabled: true,
    config: { rootId: 'om_root_stop' },
  })
  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, project_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_auto_retry', ?, ?, 'user', 'stopped', ?, ?, ?),
            ('run_stop_retry', ?, ?, 'user', 'stopped', ?, ?, ?)`,
    topicAuto.id,
    project.id,
    now,
    now,
    now,
    topicStop.id,
    project.id,
    now,
    now,
    now,
  )
  db1.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_auto_retry',
    JSON.stringify({
      runId: 'run_auto_retry',
      sessionId: topicAuto.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_auto_retry',
      startedAt: Date.now() - 2000,
      reconcileAttempts: 1,
      nextRetryAt: Date.now() + 120,
    }),
    now,
  )
  await eng1.dispose()
  db1.close()

  // Part 1: Idle adapter automatically fires retry when nextRetryAt elapses without extra activity
  const fakeAuto = createFakeTransport()
  const db2 = openDatabase({ path: dbPath })
  cleanups.push(() => db2.close())
  const eng2 = new VelaRuntimeEngine({ db: db2, agentDir: dir })
  cleanups.push(() => eng2.dispose())
  eng2.registerDriver(
    createVelaAgentDriver({
      db: db2,
      agentDir: dir,
      blobs: eng2.blobs,
      environments: eng2.environments,
      defaultModel: createFauxModel({ responses: [] }),
    }),
  )
  const adapterAuto = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_group'],
    transport: fakeAuto.transport,
    logger: silentLogger,
  })
  await eng2.registerChannel(adapterAuto)
  await eng2.recover()

  // Not patched yet before nextRetryAt
  expect(fakeAuto.patches.some((p) => p.messageId === 'card_auto_retry')).toBe(
    false,
  )
  await waitFor(
    () =>
      fakeAuto.patches.some((p) => p.messageId === 'card_auto_retry') &&
      !db2.get(
        'SELECT key FROM kv_meta WHERE key = ?',
        'channel_state:lark:progress_card:run_auto_retry',
      ),
    'scheduled retry timer automatically finalized idle card after deadline',
  )

  // Part 2: stop() cancels pending retry timer cleanly
  db2.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
    'channel_state:lark:progress_card:run_stop_retry',
    JSON.stringify({
      runId: 'run_stop_retry',
      sessionId: topicStop.id,
      externalChatId: 'oc_group',
      cardMessageId: 'card_stop_retry',
      startedAt: Date.now() - 2000,
      reconcileAttempts: 1,
      nextRetryAt: Date.now() + 80,
    }),
    now,
  )
  await eng2.recover()
  await adapterAuto.stop()
  await Bun.sleep(130)
  expect(fakeAuto.patches.some((p) => p.messageId === 'card_stop_retry')).toBe(
    false,
  )
})
