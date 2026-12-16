import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { openDatabase } from '../../src/db/sqlite.ts'
import {
  createLarkChannelAdapter,
  type LarkCard,
  type LarkCardAction,
  type LarkCardResponse,
  type LarkHistoryMessage,
  type LarkMessageEvent,
  type LarkTransport,
} from '../../src/lark/index.ts'
import { enqueueInboxEvent } from '../../src/runtime/inbox.ts'
import { enqueueOutboxInTx } from '../../src/runtime/outbox.ts'
import { createRuntime } from '../../src/runtime-sdk.ts'
import { silentLogger } from '../../src/shared/logger.ts'
import {
  createFauxModel,
  type FauxStep,
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../src/testing/core/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix = 'vela-s4b2-adapter-'): string {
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

function createFakeTransport() {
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
  const topics: Array<{ messageId: string; title: string }> = []
  const forwards: Array<{ messageId: string; threadId: string }> = []
  const resources = new Map<string, Buffer[]>()
  const names = new Map<string, string>([
    ['ou_alice', 'Alice'],
    ['ou_bob', 'Bob'],
  ])
  const history: LarkHistoryMessage[] = []
  const topicHistory: LarkHistoryMessage[][] = []
  const searchResults: LarkHistoryMessage[] = []

  const transport: LarkTransport = {
    start: async (msgHandler, actionHandler) => {
      onMessage = msgHandler
      onAction = actionHandler
    },
    stop: () => {},
    startTopic: async (messageId, title) => {
      topics.push({ messageId, title })
      return {
        messageId: `topic_${messageId}`,
        rootId: messageId,
        threadId: `thread_${messageId}`,
        createTime: String(Date.now()),
      }
    },
    forward: async (messageId, threadId) => {
      forwards.push({ messageId, threadId })
      return {
        messageId: `forward_${messageId}`,
        createTime: String(Date.now()),
      }
    },
    send: async (chatId, text) => {
      sent.push({ chatId, text })
      return {
        messageId: `sent_${sent.length}`,
        createTime: String(Date.now()),
      }
    },
    reply: async (messageId, text) => {
      sent.push({ messageId, text })
      return {
        messageId: `reply_${messageId}`,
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
    getResource: async (_messageId, key) => {
      const chunks = resources.get(key)
      if (!chunks) throw new Error(`Missing resource ${key}`)
      return Readable.from(chunks)
    },
    getBotId: async () => 'ou_bot',
    getSenderName: async (id) => names.get(id),
    listMessages: async () => [...history],
    listTopicMessages: async (_threadId, token) => {
      const page = Number(token ?? 0)
      return {
        items: topicHistory[page] ?? [],
        pageToken:
          page + 1 < topicHistory.length ? String(page + 1) : undefined,
      }
    },
    searchMessages: async () => ({
      items: [...searchResults],
    }),
  }

  return {
    transport,
    sent,
    sentFiles,
    cards,
    patches,
    reactions,
    topics,
    forwards,
    resources,
    history,
    topicHistory,
    searchResults,
    deliver: (event: LarkMessageEvent) => onMessage?.(event),
    action: (event: LarkCardAction) => onAction?.(event),
  }
}

function larkMsg(
  overrides: Partial<LarkMessageEvent['message']> = {},
  senderId = 'ou_alice',
  senderType = 'user',
): LarkMessageEvent {
  return {
    sender: { sender_type: senderType, sender_id: { open_id: senderId } },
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

test('LarkChannelAdapter handles group mentions, dedup, self-ignore, owner DM vs non-owner DM', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const prompts: string[] = []
  const model = createFauxModel({
    responses: [
      (ctx) => {
        prompts.push(JSON.stringify(ctx.prompt))
        return fauxText('Reply from runtime')
      },
      (ctx) => {
        prompts.push(JSON.stringify(ctx.prompt))
        return fauxText('Owner DM reply')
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
    defaultLocation: { environment: 'local', cwd: dir },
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

  // Duplicate group mention -> handled once
  const mentionEvt = larkMsg({ message_id: 'om_m1' })
  fake.deliver(mentionEvt)
  fake.deliver(mentionEvt)
  // Self bot message -> ignored
  fake.deliver(larkMsg({ message_id: 'om_self' }, 'ou_bot', 'app'))
  // Non-owner DM -> ignored
  fake.deliver(
    larkMsg(
      {
        chat_id: 'oc_dm_bob',
        chat_type: 'p2p',
        message_id: 'om_dm_bob',
        content: JSON.stringify({ text: 'secret' }),
        mentions: undefined,
      },
      'ou_bob',
    ),
  )

  await waitFor(() => fake.sent.length === 1, 'group reply')
  expect(fake.sent[0]).toEqual({
    messageId: 'om_m1',
    text: 'Reply from runtime',
  })
  expect(prompts[0]).toContain('Alice: hello')

  // Owner DM -> accepted and creates direct session
  fake.deliver(
    larkMsg(
      {
        chat_id: 'oc_dm_alice',
        chat_type: 'p2p',
        message_id: 'om_dm_alice',
        content: JSON.stringify({ text: 'owner ping' }),
        mentions: undefined,
      },
      'ou_alice',
    ),
  )
  await waitFor(() => fake.sent.length === 2, 'owner DM reply')
  expect(fake.sent[1]).toEqual({
    chatId: 'oc_dm_alice',
    text: 'Owner DM reply',
  })
  expect(adapter.status().connected).toBe(true)
})

async function failureFixture(responses: FauxStep[]) {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const model = createFauxModel({ responses })
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    limits: { maxRetries: 1, retryBaseMs: 0 },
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
    config: { readUntagged: true },
  })
  const adapter = () =>
    createLarkChannelAdapter({
      appId: 'ou_bot',
      owners: ['ou_alice'],
      chats: [{ id: 'oc_group', readUntagged: true }],
      transport: fake.transport,
      logger: silentLogger,
    })
  const registered = adapter()
  await runtime.registerChannel(registered)
  const finished: Array<{ status: string; errorHint?: string }> = []
  runtime.events.subscribe((event) => {
    if (event.type === 'run_finished') finished.push(event)
  })
  return { fake, runtime, model, finished, dir, project, adapter, registered }
}

test('Lark failure notice explains a terminal safety refusal even without a reaction', async () => {
  const refusal = fauxError(
    '503 Your request was rejected by the safety system. Private diagnostic: sk-secret',
  )
  const { fake, runtime, finished, model } = await failureFixture([
    refusal,
    refusal,
  ])
  let reactions = 0
  fake.transport.addReaction = async () => {
    reactions++
    throw new Error('Reaction unavailable')
  }
  fake.deliver(larkMsg({ message_id: 'om_refused' }))
  await waitFor(() => finished.length === 1, 'terminal failure')
  await runtime.waitForIdle()
  expect(finished[0]?.status).toBe('failed')
  expect(model.calls).toHaveLength(2)
  expect(reactions).toBeGreaterThan(0)
  expect(fake.sent).toEqual([
    {
      messageId: 'om_refused',
      text: 'The model provider declined this request for safety reasons. If this seems mistaken, report it to the provider’s support team.',
    },
  ])
  expect(finished[0]?.errorHint).toBe(fake.sent[0]?.text)
})

test.each([1, 2])(
  'Lark failure notice replies once to the newest of %i direct mentions queued before restart',
  async (count) => {
    const { fake, runtime, model, dir, adapter } = await failureFixture([
      fauxHang(),
    ])
    fake.deliver(
      larkMsg({
        mentions: [],
        content: JSON.stringify({ text: 'discussion' }),
      }),
    )
    await waitFor(() => model.calls.length === 1, 'passive run in progress')
    const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
    cleanups.push(() => db.close())
    if (count === 2)
      fake.deliver(larkMsg({ message_id: 'om_earlier' }, 'ou_bob'))
    fake.deliver(larkMsg({ message_id: 'om_queued' }, 'ou_bob'))
    await waitFor(
      () =>
        Boolean(
          db.get(
            `SELECT 1 FROM inbox_events WHERE status = 'pending' AND passive = 0
     AND json_extract(payload_json, '$.mentioned') = 1
     AND json_extract(payload_json, '$.messageId') = 'om_queued'`,
          ),
        ),
      'queued direct mention',
    )
    await runtime.dispose()

    const restarted = createRuntime({
      agentDir: dir,
      defaultModel: createFauxModel({
        responses: [fauxError('400 Invalid request')],
      }),
      logger: silentLogger,
    })
    cleanups.push(() => restarted.dispose())
    await restarted.registerChannel(adapter())
    await restarted.recover()
    await restarted.waitForIdle()
    expect(
      db.get(`SELECT r.status, count(*) AS mentions FROM inbox_events i JOIN runs r ON r.id = i.run_id
    WHERE i.status = 'done' AND i.passive = 0 GROUP BY r.id`),
    ).toEqual({ status: 'failed', mentions: count })
    await restarted.recover()
    expect(fake.sent).toEqual([
      {
        messageId: 'om_queued',
        text: 'I couldn’t complete this request. The bot operator can check what went wrong.',
      },
    ])
  },
)

test('Lark failure notice excludes a host post marked as mentioned', async () => {
  const { registered, runtime, project, finished, fake } = await failureFixture(
    [fauxError('400 Invalid request')],
  )
  const post = await registered.submitFromHost({
    chatId: 'oc_group',
    sessionId: project.hubSessionId!,
    author: { id: 'liam', name: 'Liam' },
    text: 'Host post',
  })
  expect(post.outcome).toBe('posted')
  await waitFor(() => finished.length === 1, 'host request failure')
  await runtime.waitForIdle()
  expect(finished[0]?.status).toBe('failed')
  expect(fake.sent).toHaveLength(1)
  expect(fake.sent[0]?.chatId).toBe('oc_group')
})

test('Lark failure notice uses safe copy and one delivery UUID across restart after a lost receipt', async () => {
  const { fake, runtime, dir, adapter } = await failureFixture([
    fauxError('400 Invalid safety_identifier. Prompt: hello, token=sk-secret'),
  ])
  const attempts: Array<string | undefined> = []
  const reply = fake.transport.reply
  fake.transport.reply = async (id, text, uuid) => {
    attempts.push(uuid)
    if (attempts.length === 1) {
      await reply(id, text, uuid)
      throw new Error('Lost acknowledgement')
    }
    if (uuid !== attempts[0]) return reply(id, text, uuid)
    return { messageId: `reply_${id}`, createTime: String(Date.now()) }
  }
  const mention = larkMsg({ message_id: 'om_generic' })
  fake.deliver(mention)
  await waitFor(() => attempts.length === 1, 'first delivery')
  await runtime.waitForIdle()
  await runtime.dispose()
  const restarted = createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel(),
    logger: silentLogger,
  })
  cleanups.push(() => restarted.dispose())
  await restarted.registerChannel(adapter())
  await restarted.recover()
  await waitFor(() => attempts.length === 2, 'retry after restart')
  await restarted.recover()
  expect(attempts[0]).toBeTruthy()
  expect(attempts).toEqual([attempts[0], attempts[0]])
  expect(fake.sent).toEqual([
    {
      messageId: 'om_generic',
      text: 'I couldn’t complete this request. The bot operator can check what went wrong.',
    },
  ])
})

test('Lark failure notice stays silent after a successful retry or an existing reply', async () => {
  const { fake, runtime, model, finished, dir } = await failureFixture([
    fauxError('503 Unavailable'),
    fauxText('Recovered'),
    fauxError('400 Failed'),
  ])
  fake.deliver(larkMsg({ message_id: 'om_retry' }))
  await waitFor(() => fake.sent.length === 1, 'successful retry')
  expect(model.calls).toHaveLength(2)
  const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
  cleanups.push(() => db.close())
  runtime.events.subscribe((event) => {
    if (event.type !== 'run_started') return
    db.transaction(() => {
      const row = enqueueOutboxInTx(db, {
        channel: 'lark',
        externalChatId: 'oc_group',
        sessionId: event.sessionId,
        runId: event.runId,
        replyToMessageId: 'om_answered',
        text: 'Already answered',
      })
      db.run("UPDATE outbox SET status = 'sent' WHERE id = ?", row.id)
    })
  })
  fake.deliver(larkMsg({ message_id: 'om_answered' }))
  await waitFor(() => finished.length === 2, 'failed after reply')
  await runtime.waitForIdle()
  expect(finished.map((e) => e.status)).toEqual(['completed', 'failed'])
  expect(fake.sent).toEqual([{ messageId: 'om_retry', text: 'Recovered' }])
})

test('Lark failure notice stays silent for passive, skipped, background, scheduled and stopped runs', async () => {
  const fail = fauxError('400 Provider failure')
  const { fake, runtime, model, finished, dir, project } = await failureFixture(
    [fail, fauxToolCall('skip_reply', {}), fail, fail, fail, fauxHang()],
  )
  fake.deliver(
    larkMsg({ mentions: [], content: JSON.stringify({ text: 'discussion' }) }),
  )
  await waitFor(() => finished.length === 1, 'passive failure')
  fake.deliver(larkMsg({ message_id: 'om_skip' }))
  await waitFor(() => finished.length === 2, 'failure after skip_reply')
  const db = openDatabase({ path: join(dir, 'vela.db'), mustExist: true })
  cleanups.push(() => db.close())
  const sessionId = project.hubSessionId!
  for (const source of ['job', 'timer']) {
    await runtime.waitForIdle()
    enqueueInboxEvent(db, {
      sessionId,
      projectId: project.id,
      source,
      payload:
        source === 'job'
          ? {
              type: 'background_job',
              jobId: 'job',
              status: 'completed',
              text: 'Done',
            }
          : {
              type: 'timer',
              kind: 'routine',
              timerId: 'timer',
              message: 'Reminder',
              channel: 'lark',
              externalChatId: 'oc_group',
            },
    })
    await runtime.recover()
    await runtime.waitForIdle()
  }
  expect(finished.map((e) => e.status)).toEqual([
    'failed',
    'failed',
    'failed',
    'failed',
  ])
  fake.deliver(larkMsg({ message_id: 'om_stopped' }))
  await waitFor(() => model.calls.length === 6, 'running request')
  fake.deliver(
    larkMsg({
      message_id: 'om_stop',
      mentions: [],
      content: JSON.stringify({ text: '!stop' }),
    }),
  )
  await waitFor(
    () => fake.sent.some((m) => m.messageId === 'om_stop'),
    'stop confirmation',
  )
  await runtime.waitForIdle()
  expect(finished.at(-1)?.status).toBe('stopped')
  expect(fake.sent).toEqual([
    { chatId: 'oc_group', text: '⏰ Reminder (set by Vela)' },
    { messageId: 'om_stop', text: 'Stopped active run.' },
  ])
})

test('Lark failure notice leaves topic and DM feedback unchanged', async () => {
  const fail = fauxError('400 Failed')
  const { fake, runtime, finished } = await failureFixture([fail, fail])
  fake.deliver(larkMsg({ thread_id: 'omt_topic', root_id: 'om_root' }))
  await waitFor(() => finished.length === 1, 'topic failure')
  fake.deliver(
    larkMsg({
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      mentions: [],
      content: JSON.stringify({ text: 'ping' }),
    }),
  )
  await waitFor(() => finished.length === 2, 'DM failure')
  await runtime.waitForIdle()
  expect(finished.map((e) => e.status)).toEqual(['failed', 'failed'])
  expect(fake.sent).toEqual([])
})

test('LarkChannelAdapter supports passive group evaluation, skip_reply, readUntagged: false, and topic routing', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const events: Array<{
    type: string
    toolName?: string
    isError?: boolean
    status?: string
    silent?: boolean
  }> = []
  const model = createFauxModel({
    responses: [
      // 1. Passive message in oc_passive -> valid empty schema skip_reply even with non-empty text (suppressed!)
      () => fauxToolCall('skip_reply', {}),
      () => fauxText('Suppressed because skip_reply succeeded'),
      // 2. Passive burst in oc_passive -> model replies with replyToMessageId preserved
      () => fauxText('Passive answer for Bob'),
      // 3. Mentioned topic message -> creates topic session & replies
      () => fauxText('Topic answer 1'),
      // 4. Follow-up unmentioned in same topic -> routes to existing topic session
      () => fauxText('Topic answer 2'),
    ],
  })
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => runtime.dispose())
  runtime.events.subscribe((e) => {
    if (e.type === 'tool_finished') {
      events.push({ type: e.type, toolName: e.toolName, isError: e.isError })
    } else if (e.type === 'run_finished') {
      events.push({ type: e.type, status: e.status, silent: e.silent })
    }
  })

  const p1 = await runtime.projects.create({
    name: 'oc_passive',
    cwd: dir,
    hubSessionId: true,
  })
  const p2 = await runtime.projects.create({
    name: 'oc_strict',
    cwd: dir,
    hubSessionId: true,
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_passive',
    threadId: null,
    kind: 'group',
    projectId: p1.id,
    enabled: true,
    config: { readUntagged: true },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_strict',
    threadId: null,
    kind: 'group',
    projectId: p2.id,
    enabled: true,
    config: { readUntagged: false },
  })

  await runtime.registerChannel(
    createLarkChannelAdapter({
      appId: 'ou_bot',
      owners: ['ou_alice'],
      chats: [
        { id: 'oc_passive', readUntagged: true },
        { id: 'oc_strict', readUntagged: false },
      ],
      transport: fake.transport,
      logger: silentLogger,
    }),
  )

  // Untagged in oc_strict -> completely ignored
  fake.deliver(
    larkMsg({
      chat_id: 'oc_strict',
      message_id: 'om_strict_1',
      content: JSON.stringify({ text: 'untagged ignored' }),
      mentions: undefined,
    }),
  )
  // Passive in oc_passive -> model skips reply (reaction removed, no sent msg)
  fake.deliver(
    larkMsg(
      {
        chat_id: 'oc_passive',
        message_id: 'om_pass_1',
        content: JSON.stringify({ text: 'just chatting' }),
        mentions: undefined,
      },
      'ou_bob',
    ),
  )
  await waitFor(
    () =>
      events.some(
        (e) =>
          e.type === 'tool_finished' &&
          e.toolName === 'skip_reply' &&
          e.isError === false,
      ) && events.some((e) => e.type === 'run_finished' && e.silent === true),
    'skip_reply completed cleanly',
  )
  await runtime.waitForIdle()
  expect(
    fake.reactions.filter((r) => r.messageId === 'om_pass_1'),
  ).toHaveLength(0)
  expect(fake.sent).toHaveLength(0)

  // Passive in oc_passive that chooses to reply -> keeps replyToMessageId
  fake.deliver(
    larkMsg(
      {
        chat_id: 'oc_passive',
        message_id: 'om_pass_2',
        content: JSON.stringify({ text: 'anyone know CI status?' }),
        mentions: undefined,
      },
      'ou_bob',
    ),
  )
  await waitFor(() => fake.sent.length === 1, 'passive reply sent')
  expect(fake.sent[0]).toEqual({
    messageId: 'om_pass_2',
    text: 'Passive answer for Bob',
  })

  // Unmentioned message in unknown thread -> ignored (requireExistingSession)
  fake.deliver(
    larkMsg({
      chat_id: 'oc_passive',
      message_id: 'om_unknown_topic',
      thread_id: 'omt_unknown',
      root_id: 'om_unknown_root',
      content: JSON.stringify({ text: 'unmentioned unknown topic' }),
      mentions: undefined,
    }),
  )

  // Mentioned message in topic -> creates topic binding & replies
  fake.deliver(
    larkMsg({
      chat_id: 'oc_passive',
      message_id: 'om_t_1',
      thread_id: 'omt_known',
      root_id: 'om_t_root',
      content: JSON.stringify({ text: '@_user_1 check topic' }),
    }),
  )
  await waitFor(() => fake.sent.length === 2, 'topic reply 1')
  expect(fake.sent[1]).toEqual({
    messageId: 'om_t_1',
    text: '<at user_id="ou_alice"></at> Topic answer 1',
  })

  // Follow-up unmentioned in omt_known -> routes to existing topic session
  fake.deliver(
    larkMsg({
      chat_id: 'oc_passive',
      message_id: 'om_t_2',
      thread_id: 'omt_known',
      root_id: 'om_t_root',
      content: JSON.stringify({ text: 'follow up without @' }),
      mentions: undefined,
    }),
  )
  await waitFor(() => fake.sent.length === 3, 'topic reply 2')
  expect(fake.sent[2]).toEqual({
    messageId: 'om_t_2',
    text: '<at user_id="ou_alice"></at> Topic answer 2',
  })
})

test('LarkChannelAdapter handles attachments, FileTooLarge, unsupported message types, deliver(topic_start/forward/file), and announce', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  fake.resources.set('img_ok', [
    Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ),
  ])
  fake.resources.set('file_big', [Buffer.alloc(21 * 1024 * 1024)])

  const model = createFauxModel({
    responses: [() => fauxText('Saw image')],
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

  // Unsupported sticker -> immediate reply
  fake.deliver(
    larkMsg({
      message_id: 'om_sticker',
      message_type: 'sticker',
      content: JSON.stringify({ file_key: 'st_1' }),
    }),
  )
  await waitFor(() => fake.sent.length === 1, 'unsupported message reply')
  expect(fake.sent[0]?.text).toContain('Only text, images and files')

  // Oversized file -> FileTooLarge reply
  fake.deliver(
    larkMsg({
      message_id: 'om_big',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_big', file_name: 'huge.zip' }),
    }),
  )
  await waitFor(() => fake.sent.length === 2, 'file too large reply')
  expect(fake.sent[1]?.text).toBe('File too large. The limit is 20MB.')

  // Valid image attachment -> routed into model turn
  fake.deliver(
    larkMsg({
      message_id: 'om_img',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_ok' }),
    }),
  )
  await waitFor(() => fake.sent.length === 3, 'image reply')
  expect(fake.sent[2]).toEqual({ messageId: 'om_img', text: 'Saw image' })

  // Direct adapter delivery kinds: topic_start, forward, file, announce
  const topicRes = await adapter.deliver({
    outboxId: 'ob-topic',
    kind: 'topic_start',
    channel: 'lark',
    externalChatId: 'oc_group',
    text: 'Incident #42',
  })
  expect(topicRes).toEqual({
    externalMessageId: 'topic_sent_4',
    threadId: 'thread_sent_4',
    rootId: 'sent_4',
  })

  const fwdRes = await adapter.deliver({
    outboxId: 'ob-fwd',
    kind: 'forward',
    channel: 'lark',
    externalChatId: 'oc_group',
    threadId: 'thread_sent_4',
    forwardMessageId: 'om_orig',
    text: '',
  })
  expect(fwdRes).toEqual({
    externalMessageId: 'forward_om_orig',
    threadId: 'thread_sent_4',
  })

  const txtFile = join(dir, 'notes.txt')
  writeFileSync(txtFile, 'hello attachment')
  const fileRes = await adapter.deliver({
    outboxId: 'ob-file',
    kind: 'file',
    channel: 'lark',
    externalChatId: 'oc_group',
    threadId: 'thread_sent_4',
    text: '',
    files: [{ path: txtFile, name: 'notes.txt' }],
  })
  expect(fileRes).toEqual({ externalMessageId: 'file_1' })
  expect(fake.sentFiles[0]).toMatchObject({
    chatId: 'oc_group',
    kind: 'file',
    name: 'notes.txt',
    replyToId: 'sent_4',
    replyInThread: true,
  })

  const ann = await adapter.announce!({
    externalChatId: 'oc_group',
    text: 'Build finished',
    idempotencyKey: 'ann-1',
  })
  expect(ann?.externalMessageId).toBeDefined()
})

test('LarkChannelAdapter supports listChats, listMessages, submitFromHost, lark_search_history, and run-control card stop', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  fake.searchResults.push(
    {
      message_id: 'hist_1',
      create_time: '1700000000000',
      msg_type: 'text',
      body: { content: JSON.stringify({ text: 'Release checklist ready' }) },
      sender: { id: 'ou_bob', sender_type: 'user' },
    },
    {
      message_id: 'hist_unrelated',
      create_time: '1700000000500',
      msg_type: 'text',
      body: { content: JSON.stringify({ text: 'Unrelated coffee chat' }) },
      sender: { id: 'ou_alice', sender_type: 'user' },
    },
  )
  fake.history.push({
    message_id: 'h_root',
    create_time: '1700000001000',
    msg_type: 'text',
    body: { content: JSON.stringify({ text: 'Recent group ping' }) },
    sender: { id: 'ou_alice', sender_type: 'user' },
  })

  let slowStarted = false
  const model = createFauxModel({
    responses: [
      () => fauxToolCall('lark_search_history', { keyword: 'release' }),
      (ctx) => {
        const toolOutput = JSON.stringify(ctx.prompt)
        const hasMatch = toolOutput.includes('Release checklist ready')
        const excludedNonmatch = !toolOutput.includes('Unrelated coffee chat')
        return fauxText(
          hasMatch && excludedNonmatch
            ? 'Searched and found release checklist'
            : `Unexpected filter output: ${toolOutput.slice(0, 120)}`,
        )
      },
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

  fake.topicHistory.push([
    {
      message_id: 'th_1',
      create_time: '1700000002000',
      msg_type: 'text',
      body: { content: JSON.stringify({ text: 'Topic thread history' }) },
      sender: { id: 'ou_alice', sender_type: 'user' },
    },
  ])
  expect(await adapter.listChats()).toEqual([{ chatId: 'oc_group' }])
  const page = await adapter.listMessages({
    sessionId: 's-1',
    externalChatId: 'oc_group',
    kind: 'group',
  })
  expect(page.messages[0]?.text).toContain('Release checklist ready')
  const topicPage = await adapter.listMessages({
    sessionId: 's-1',
    externalChatId: 'oc_group',
    threadId: 'omt_hist',
    kind: 'group',
  })
  expect(topicPage.messages[0]?.text).toContain('Topic thread history')

  // 1. Trigger tool call turn via submitFromHost
  const submitted = await adapter.submitFromHost({
    chatId: 'oc_group',
    sessionId: project.hubSessionId!,
    author: { id: 'liam', name: 'Liam' },
    text: 'Find release notes',
  })
  expect(submitted.outcome).toBe('posted')
  await waitFor(
    () =>
      fake.sent.some((m) => m.text === 'Searched and found release checklist'),
    'lark_search_history answer',
  )
  await runtime.waitForIdle()

  // Unconfigured chat rejects host submit
  const disabledSubmit = await adapter.submitFromHost({
    chatId: 'oc_unknown',
    sessionId: 'missing-sid',
    author: { id: 'liam', name: 'Liam' },
    text: 'No such chat',
  })
  expect(disabledSubmit.outcome).toBe('not-sent')

  // 2. Busy run + second inbound message posts run-control card and stop callback cancels run
  fake.deliver(
    larkMsg({
      message_id: 'om_slow',
      content: JSON.stringify({ text: '@_user_1 start slow work' }),
    }),
  )
  await waitFor(() => slowStarted, 'slow turn started')

  fake.deliver(
    larkMsg({
      message_id: 'om_interrupt',
      content: JSON.stringify({ text: '@_user_1 interrupt now' }),
    }),
  )
  await waitFor(
    () =>
      fake.cards.some((c) =>
        JSON.stringify(c.card).includes('"action":"stop"'),
      ),
    'run-control card posted',
  )

  const controlCard = fake.cards.find((c) =>
    JSON.stringify(c.card).includes('"action":"stop"'),
  )!
  const stopButton = controlCard.card.body.elements
    .flatMap((el) => el.columns ?? [])
    .flatMap((col) => col.elements ?? [])
    .flatMap((btn) => btn.behaviors ?? [])
    .find(
      (b) =>
        b.type === 'callback' &&
        typeof b.value === 'object' &&
        b.value !== null &&
        (b.value as { action?: string }).action === 'stop',
    )!

  const callbackRes = fake.action({
    operator: { open_id: 'ou_alice' },
    context: { open_chat_id: 'oc_group', open_message_id: controlCard.id },
    action: { value: stopButton.value },
  })
  expect(callbackRes?.toast?.content).toBe('Stopping the current run.')
  await waitFor(
    () => fake.reactions.some((r) => r.messageId === 'om_slow' && r.removed),
    'slow run finished/stopped cleanly',
  )
})

test('channels.submit uploads image and file blobs and persists the submit clientMessageId', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const prompts: string[] = []
  const model = createFauxModel({
    responses: [
      (ctx) => {
        prompts.push(JSON.stringify(ctx.prompt))
        return fauxText('Attachment received')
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
    defaultLocation: { environment: 'local', cwd: dir },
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
  const sessionId = project.hubSessionId!

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const image = await runtime.blobs.storeInbound({
    sessionId,
    filename: 'pixel.png',
    mimeType: 'image/png',
    bytes: png,
  })
  const file = await runtime.blobs.storeInbound({
    sessionId,
    filename: 'notes.txt',
    mimeType: 'text/plain',
    bytes: Buffer.from('release checklist\n'),
  })

  const submitted = await runtime.channels.submit('lark', {
    chatId: 'oc_group',
    sessionId,
    author: { id: 'liam', name: 'Liam' },
    text: 'Look at these',
    clientMessageId: 'host-submit-1',
    attachments: [
      { blobId: image.id, name: 'pixel.png', mimeType: 'image/png' },
      { blobId: file.id, name: 'notes.txt', mimeType: 'text/plain' },
    ],
  })
  expect(submitted.outcome).toBe('posted')
  expect(submitted.messageId).toBe('sent_1')
  expect(fake.sentFiles).toHaveLength(2)
  expect(fake.sentFiles[0]).toMatchObject({
    chatId: 'oc_group',
    kind: 'image',
    name: 'pixel.png',
    replyToId: 'sent_1',
  })
  expect(fake.sentFiles[1]).toMatchObject({
    chatId: 'oc_group',
    kind: 'file',
    name: 'notes.txt',
    replyToId: 'sent_1',
  })

  await waitFor(() => prompts.length > 0, 'attachment turn')
  expect(prompts[0]).toContain('"mediaType":"image/png"')
  expect(prompts[0]).toContain('[file: notes.txt, saved at ')
  await runtime.waitForIdle()

  fake.searchResults.push({
    message_id: 'sent_1',
    create_time: String(Date.now()),
    msg_type: 'text',
    body: { content: JSON.stringify({ text: 'Liam: Look at these' }) },
    sender: { id: 'ou_bot', sender_type: 'app' },
  })
  const page = await runtime.sessions.messages({ sessionId })
  const hostMessage = page.messages.find((message) => message.id === 'sent_1')
  expect(hostMessage?.role).toBe('user')
  expect(hostMessage?.text).toBe('Look at these')
  expect(hostMessage?.clientMessageIds).toEqual(['host-submit-1'])
})

test('connected Lark history carries persisted thinking, tool records, and the reply delivery ID', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const model = createFauxModel({
    responses: [
      fauxToolCall(
        'bash',
        { command: 'printf ok' },
        { reasoning: 'Checking the workspace.' },
      ),
      fauxText('All checks passed.', {
        reasoning: 'The command succeeded.',
      }),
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
    defaultLocation: { environment: 'local', cwd: dir },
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

  fake.deliver(larkMsg({ message_id: 'om_structured' }))
  await waitFor(
    () => fake.sent.some((message) => message.text === 'All checks passed.'),
    'structured reply',
  )
  const replyId = 'reply_om_structured'
  fake.searchResults.push({
    message_id: replyId,
    create_time: String(Date.now()),
    msg_type: 'text',
    body: { content: JSON.stringify({ text: 'All checks passed.' }) },
    sender: { id: 'ou_bot', sender_type: 'app' },
  })
  const sessionId = project.hubSessionId!
  let assistant:
    | Awaited<ReturnType<typeof runtime.sessions.messages>>['messages'][number]
    | undefined
  await waitFor(async () => {
    const page = await runtime.sessions.messages({ sessionId })
    assistant = page.messages.find((message) => message.id === replyId)
    return assistant?.delivery?.externalMessageId === replyId
  }, 'structured history delivery')

  expect(assistant?.role).toBe('assistant')
  expect(assistant?.text).toBe('All checks passed.')
  expect(assistant?.runId).toBeTruthy()
  expect(assistant?.delivery).toMatchObject({
    channel: 'lark',
    externalMessageId: replyId,
  })
  const parts = assistant?.content
  expect(Array.isArray(parts)).toBe(true)
  const typed = parts as Array<{
    type: string
    text?: string
    toolName?: string
  }>
  expect(
    typed.some(
      (part) =>
        part.type === 'thinking' &&
        part.text?.includes('Checking the workspace.'),
    ),
  ).toBe(true)
  expect(
    typed.some((part) => part.type === 'tool_call' && part.toolName === 'bash'),
  ).toBe(true)
  expect(typed.some((part) => part.type === 'tool_result')).toBe(true)
})

test('channels.submit rejects attachments owned by another session before posting or uploading', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const prompts: string[] = []
  const model = createFauxModel({
    responses: [
      () => {
        prompts.push('unexpected turn')
        return fauxText('should not run')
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
    defaultLocation: { environment: 'local', cwd: dir },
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
  const destination = project.hubSessionId!
  const other = await runtime.sessions.create({
    projectId: project.id,
    kind: 'work',
    name: 'other thread',
  })

  const unbound = await runtime.blobs.storeInbound({
    filename: 'unbound.txt',
    mimeType: 'text/plain',
    bytes: Buffer.from('not sent\n'),
  })
  const foreign = await runtime.blobs.storeInbound({
    sessionId: other.id,
    filename: 'foreign.png',
    mimeType: 'image/png',
    bytes: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  })

  // Mixed list: the valid unbound attachment must not be claimed when another one fails.
  const rejected = await runtime.channels.submit('lark', {
    chatId: 'oc_group',
    sessionId: destination,
    author: { id: 'liam', name: 'Liam' },
    text: 'Do not send this',
    clientMessageId: 'auth-rejected',
    attachments: [
      { blobId: unbound.id, name: 'unbound.txt', mimeType: 'text/plain' },
      { blobId: foreign.id, name: 'foreign.png', mimeType: 'image/png' },
    ],
  })
  expect(rejected.outcome).toBe('not-sent')
  expect(rejected.error).toContain(other.id)
  expect(fake.sent).toHaveLength(0)
  expect(fake.sentFiles).toHaveLength(0)
  expect(fake.topics).toHaveLength(0)
  expect(prompts).toHaveLength(0)
  expect(
    (await runtime.sessions.messages({ sessionId: destination })).messages,
  ).toEqual([])
  expect((await runtime.blobs.get(unbound.id))?.sessionId).toBeNull()
  expect((await runtime.blobs.get(foreign.id))?.sessionId).toBe(other.id)

  // A new topic has no destination yet, so it accepts only unbound attachments.
  const newTopicRejected = await runtime.channels.submit('lark', {
    chatId: 'oc_group',
    author: { id: 'liam', name: 'Liam' },
    text: 'Topic with a foreign attachment',
    newTopic: { title: 'Rejected topic' },
    attachments: [{ blobId: foreign.id, name: 'foreign.png' }],
  })
  expect(newTopicRejected.outcome).toBe('not-sent')
  expect(newTopicRejected.error).toContain(other.id)
  expect(fake.sent).toHaveLength(0)
  expect(fake.topics).toHaveLength(0)
  expect(fake.sentFiles).toHaveLength(0)
  expect((await runtime.blobs.get(foreign.id))?.sessionId).toBe(other.id)
})

test('channels.submit claims unbound attachments for an existing destination and for a new topic', async () => {
  const dir = makeTempDir()
  const fake = createFakeTransport()
  const prompts: string[] = []
  const model = createFauxModel({
    responses: [
      (ctx) => {
        prompts.push(JSON.stringify(ctx.prompt))
        return fauxText('Existing destination received the file')
      },
      (ctx) => {
        prompts.push(JSON.stringify(ctx.prompt))
        return fauxText('New topic received the file')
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
    defaultLocation: { environment: 'local', cwd: dir },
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
  const destination = project.hubSessionId!

  // An unbound blob is authorized for a known destination and claimed before the turn is admitted.
  const existingBlob = await runtime.blobs.storeInbound({
    filename: 'existing.txt',
    mimeType: 'text/plain',
    bytes: Buffer.from('existing destination\n'),
  })
  expect(existingBlob.sessionId).toBeNull()
  const existing = await runtime.channels.submit('lark', {
    chatId: 'oc_group',
    sessionId: destination,
    author: { id: 'liam', name: 'Liam' },
    text: 'Existing destination',
    attachments: [
      { blobId: existingBlob.id, name: 'existing.txt', mimeType: 'text/plain' },
    ],
  })
  expect(existing.outcome).toBe('posted')
  expect(fake.sentFiles).toHaveLength(1)
  expect(fake.sentFiles[0]).toMatchObject({
    chatId: 'oc_group',
    kind: 'file',
    name: 'existing.txt',
    replyToId: existing.messageId,
  })
  expect((await runtime.blobs.get(existingBlob.id))?.sessionId).toBe(
    destination,
  )
  await runtime.waitForIdle()
  expect(prompts[0]).toContain('[file: existing.txt, saved at ')

  // A new topic has no destination yet: it accepts the unbound blob and the ingest that creates
  // the topic session claims it there.
  const topicBlob = await runtime.blobs.storeInbound({
    filename: 'topic.txt',
    mimeType: 'text/plain',
    bytes: Buffer.from('new topic\n'),
  })
  expect(topicBlob.sessionId).toBeNull()
  const topic = await runtime.channels.submit('lark', {
    chatId: 'oc_group',
    author: { id: 'liam', name: 'Liam' },
    text: 'New topic',
    newTopic: { title: 'Ownership topic' },
    attachments: [
      { blobId: topicBlob.id, name: 'topic.txt', mimeType: 'text/plain' },
    ],
  })
  expect(topic.outcome).toBe('posted')
  expect(topic.sessionId).toBeTruthy()
  expect(fake.topics).toHaveLength(1)
  expect(fake.sentFiles).toHaveLength(2)
  expect(fake.sentFiles[1]).toMatchObject({
    chatId: 'oc_group',
    kind: 'file',
    name: 'topic.txt',
    replyToId: topic.messageId,
    replyInThread: true,
  })
  expect((await runtime.blobs.get(topicBlob.id))?.sessionId).toBe(
    topic.sessionId,
  )
  await runtime.waitForIdle()
  expect(prompts[1]).toContain('[file: topic.txt, saved at ')
})
