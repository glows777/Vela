import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { createLarkChannelAdapter } from '../../../src/lark/index.ts'
import { enqueueInboxEvent } from '../../../src/runtime/inbox.ts'
import { enqueueOutboxInTx } from '../../../src/runtime/outbox.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  type FauxStep,
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createFakeLarkTransport,
  larkMessageEvent,
} from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-failure-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-failure-') => tracker.tempDir(p)

const createFakeTransport = () => createFakeLarkTransport()

const larkMsg = larkMessageEvent

afterEach(() => tracker.run())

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
