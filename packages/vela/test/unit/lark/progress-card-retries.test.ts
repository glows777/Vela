import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/index.ts'
import { createVelaAgentDriver } from '../../../src/driver/runtime-adapter.ts'
import {
  createLarkChannelAdapter,
  type LarkTransport,
} from '../../../src/lark/index.ts'
import type {
  ChannelAdapter,
  ChannelAdapterContext,
} from '../../../src/runtime/channels.ts'
import { VelaRuntimeEngine } from '../../../src/runtime/runtime.ts'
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

const tracker = createCleanupTracker('vela-lark-retries-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-retries-') => tracker.tempDir(p)

afterEach(() => tracker.run())

const larkMsg = larkMessageEvent

test('Codex R2 regressions: disabled group skips resumed card writes, shutdown saves late card receipt, DB lock preserves Stop button, and !timers uses invoking channel timezone', async () => {
  // 1. Disabled root group skips resumed child topic card/reaction writes
  const dir1 = makeTempDir()
  const dbPath1 = join(dir1, 'vela.db')
  const dbInit1 = openDatabase({ path: dbPath1 })
  const engInit1 = new VelaRuntimeEngine({ db: dbInit1, agentDir: dir1 })
  const hub1 = engInit1.sessions.create({
    kind: 'hub',
    name: 'oc_group_dis',
    location: { environment: 'local', cwd: dir1 },
  })
  const topicDis = engInit1.sessions.create({
    parentSessionId: hub1.id,
    kind: 'topic',
    name: 'Disabled Root Topic',
    location: { environment: 'local', cwd: dir1 },
  })
  engInit1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group_dis',
    threadId: null,
    kind: 'group',
    sessionId: hub1.id,
    enabled: false,
    config: { cwd: dir1 },
  })
  engInit1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group_dis',
    threadId: 'omt_dis_child',
    kind: 'group',
    sessionId: topicDis.id,
    enabled: true,
    config: { rootId: 'om_root_dis_child' },
  })
  const now1 = new Date().toISOString()
  dbInit1.run(
    `INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at)
     VALUES ('run_dis_child', ?, 'user', 'running', ?, ?)`,
    topicDis.id,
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
  const hubLock = engLock.sessions.create({
    kind: 'hub',
    name: 'oc_lock',
    location: { environment: 'local', cwd: dir2 },
  })
  const topicLock = engLock.sessions.create({
    parentSessionId: hubLock.id,
    kind: 'topic',
    name: 'Lock Topic',
    location: { environment: 'local', cwd: dir2 },
  })
  engLock.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_lock',
    threadId: null,
    kind: 'group',
    sessionId: hubLock.id,
    enabled: true,
    config: { cwd: dir2 },
  })
  engLock.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_lock',
    threadId: 'omt_lock',
    kind: 'group',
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
  const hubStop = engStop.sessions.create({
    kind: 'hub',
    name: 'oc_late',
    location: { environment: 'local', cwd: dir3 },
  })
  const topicStop = engStop.sessions.create({
    parentSessionId: hubStop.id,
    kind: 'topic',
    name: 'Late Send Topic',
    location: { environment: 'local', cwd: dir3 },
  })
  engStop.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_late',
    threadId: null,
    kind: 'group',
    sessionId: hubStop.id,
    enabled: true,
    config: { cwd: dir3 },
  })
  engStop.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_late',
    threadId: 'omt_late',
    kind: 'group',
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
  const hubTz = engTz.sessions.create({
    kind: 'hub',
    name: 'multi-tz',
    location: { environment: 'local', cwd: dir4 },
  })
  engTz.bindings.upsert({
    channel: 'chan_utc',
    externalId: 'ext_utc',
    threadId: null,
    kind: 'group',
    sessionId: hubTz.id,
    enabled: true,
    config: { cwd: dir4 },
  })
  engTz.bindings.upsert({
    channel: 'chan_shanghai',
    externalId: 'ext_sh',
    threadId: null,
    kind: 'group',
    sessionId: hubTz.id,
    enabled: true,
    config: { cwd: dir4 },
  })
  engTz.timers.createFollowup({
    sessionId: hubTz.id,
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

  const hub = eng1.sessions.create({
    kind: 'hub',
    name: 'oc_group',
    location: { environment: 'local', cwd: dir },
  })
  const runningTopic = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Late Start Running Topic',
    location: { environment: 'local', cwd: dir },
  })
  const awaitingTopic = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Awaiting Outbox Topic',
    location: { environment: 'local', cwd: dir },
  })
  const partialTopic = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Partial Reaction Topic',
    location: { environment: 'local', cwd: dir },
  })
  const permTopic = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Permanent 404 Topic',
    location: { environment: 'local', cwd: dir },
  })
  const silentTopic = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Silent Topic',
    location: { environment: 'local', cwd: dir },
  })

  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    sessionId: hub.id,
    enabled: true,
    config: { cwd: dir },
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
      sessionId,
      enabled: true,
      config: { rootId },
    })
  }

  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_late_attach', ?, 'user', 'running', ?, NULL, ?),
            ('run_await_outbox', ?, 'user', 'completed', ?, ?, ?),
            ('run_partial', ?, 'user', 'completed', ?, ?, ?),
            ('run_perm404', ?, 'user', 'stopped', ?, ?, ?),
            ('run_silent_rec', ?, 'user', 'completed', ?, ?, ?)`,
    runningTopic.id,
    now,
    now,
    awaitingTopic.id,
    now,
    now,
    now,
    partialTopic.id,
    now,
    now,
    now,
    permTopic.id,
    now,
    now,
    now,
    silentTopic.id,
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
    `INSERT INTO events (session_id, run_id, type, payload_json, created_at)
     VALUES (?, 'run_silent_rec', 'run_finished', ?, ?)`,
    silentTopic.id,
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
  const hub = eng1.sessions.create({
    kind: 'hub',
    name: 'oc_group',
    location: { environment: 'local', cwd: dir },
  })
  const topicAuto = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Auto Retry Topic',
    location: { environment: 'local', cwd: dir },
  })
  const topicStop = eng1.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'Stopped Retry Topic',
    location: { environment: 'local', cwd: dir },
  })
  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: null,
    kind: 'group',
    sessionId: hub.id,
    enabled: true,
    config: { cwd: dir },
  })
  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_auto_retry',
    kind: 'group',
    sessionId: topicAuto.id,
    enabled: true,
    config: { rootId: 'om_root_auto' },
  })
  eng1.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    threadId: 'omt_stop_retry',
    kind: 'group',
    sessionId: topicStop.id,
    enabled: true,
    config: { rootId: 'om_root_stop' },
  })
  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, trigger, status, started_at, finished_at, updated_at)
     VALUES ('run_auto_retry', ?, 'user', 'stopped', ?, ?, ?),
            ('run_stop_retry', ?, 'user', 'stopped', ?, ?, ?)`,
    topicAuto.id,
    now,
    now,
    now,
    topicStop.id,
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
