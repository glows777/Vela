import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/index.ts'
import { createLarkChannelAdapter } from '../../../src/lark/index.ts'
import type { ChannelAdapter } from '../../../src/runtime/channels.ts'
import { OutboxDispatcher } from '../../../src/runtime/outbox.ts'
import { VelaRuntimeEngine } from '../../../src/runtime/runtime.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createLarkAcceptanceTransport as createFakeTransport,
  createLarkGroupHarness,
  larkMessageEvent,
} from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-topics-cards-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-topics-cards-') => tracker.tempDir(p)

afterEach(() => tracker.run())

const larkMsg = larkMessageEvent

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

  const hub = await runtime.sessions.create({
    kind: 'hub',
    name: 'oc_group',
    location: { environment: 'local', cwd: dir },
  })
  await runtime.trust.approve({ environment: 'local', cwd: dir }, true)
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    sessionId: hub.id,
    enabled: true,
    config: { cwd: dir },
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
  let slowStarted = false
  const model = createFauxModel({
    responses: [
      () => {
        slowStarted = true
        return fauxHang()
      },
    ],
  })
  const { fake } = await createLarkGroupHarness({
    tracker,
    fake: createFakeTransport(),
    defaultModel: model,
  })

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

  const hub = await runtime.sessions.create({
    kind: 'hub',
    name: 'oc_group',
    location: { environment: 'local', cwd: dir },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    sessionId: hub.id,
    enabled: true,
    config: { cwd: dir },
  })
  const topicSession = await runtime.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Reminder Topic',
    location: { environment: 'local', cwd: dir },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_timers',
    kind: 'group',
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
    sessionId: topicSession.id,
    channel: 'lark',
    creatorId: 'ou_alice',
    creatorName: 'Liam',
    message: 'S5B-WAKE-A630',
    fireAt: new Date(Date.now() + 180_000).toISOString(),
  })
  await runtime.timers.update(completed.id, { enabled: false })

  await runtime.timers.createRoutine({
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
  const allTimers = await runtime.timers.list({ sessionId: topicSession.id })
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

  await createLarkGroupHarness({
    tracker,
    dir,
    fake,
    defaultModel: model,
    runtimeOptions: {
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
    },
  })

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
