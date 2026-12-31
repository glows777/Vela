import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createLarkChannelAdapter,
  type LarkMessageEvent,
} from '../../../src/lark/index.ts'
import { LarkRuntimeProgressManager } from '../../../src/lark/runtime-progress.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createControlledLarkTransport as createControlledTransport,
  createLarkGroupHarness,
  larkMessageEvent,
} from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-steer-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-steer-') => tracker.tempDir(p)

afterEach(() => tracker.run())

function larkEvent(
  overrides: Partial<LarkMessageEvent['message']>,
  senderId = 'ou_alice',
  senderType = 'user',
): LarkMessageEvent {
  return larkMessageEvent(
    { chat_id: 'oc_chat_a', ...overrides },
    senderId,
    senderType,
  )
}

test('R2 #5,#6,#7,#11,#12,#13,#14,#16,#17: passive/topic steer, retries, late topic card, stop I/O cancellation, host-post author, excludeTools, timezone', async () => {
  const dir = makeTempDir('vela-r2-full-')
  const seenPrompts: string[] = []
  const passiveHoldFile = join(dir, 'passive-hold')
  const topicHoldFile = join(dir, 'topic-hold')
  const waitCmd = (file: string) =>
    `while [ ! -f ${JSON.stringify(file)} ]; do sleep 0.02; done; echo ok`

  let passiveStarted = false
  let topicStarted = false
  let dmTimerTimezone: string | undefined
  const model = createFauxModel({
    responses: [
      () => {
        passiveStarted = true
        return fauxToolCall('bash', { command: waitCmd(passiveHoldFile) })
      },
      () => fauxToolCall('skip_reply', {}),
      () => fauxText(''),
      () => fauxText('Explicit after passive'),
      () => fauxText('Retry delivered answer'),
      () => fauxText('Fast topic answer'),
      () => {
        topicStarted = true
        return fauxToolCall('bash', { command: waitCmd(topicHoldFile) })
      },
      (req) => {
        seenPrompts.push(JSON.stringify(req.prompt))
        return fauxText('Topic incorporated auto-steer')
      },
      () => fauxToolCall('timers', { action: 'list' }),
      (req) => {
        const out = req.toolResults.at(-1)?.output
        if (out) {
          try {
            dmTimerTimezone = (JSON.parse(out) as { timezone?: string })
              .timezone
          } catch {}
        }
        return fauxText('DM timer listed')
      },
    ],
  })

  // failNextReplies: 1 tests #12 outbox retry; delaySendCardMs: 120 tests #13 fast topic turn
  const fake = createControlledTransport({
    failNextReplies: 1,
    delaySendCardMs: 120,
  })
  const rt = createRuntime({
    agentDir: dir,
    defaultModel: model,
    logger: silentLogger,
  })
  cleanups.push(() => rt.dispose())

  const proj = await rt.projects.create({
    name: 'oc_chat_a',
    cwd: dir,
    hubSessionId: true,
    defaultTools: ['read', 'bash'],
  })
  await rt.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_chat_a',
    threadId: null,
    kind: 'group',
    projectId: proj.id,
    enabled: true,
    config: { readUntagged: true },
  })
  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_chat_a'],
    timezone: 'America/New_York',
    transport: fake.transport,
    logger: silentLogger,
  })
  await rt.registerChannel(adapter)

  // #5: Passive run active -> explicit @ arrives -> NO Steer card posted
  fake.deliver(
    larkEvent(
      {
        message_id: 'om_pass_hold',
        content: JSON.stringify({ text: 'ambient chatter' }),
        mentions: undefined,
      },
      'ou_bob',
    ),
  )
  await waitFor(() => passiveStarted, 'passive run started')
  fake.deliver(
    larkEvent({
      message_id: 'om_explicit_during_passive',
      content: JSON.stringify({ text: '@_user_1 urgent question' }),
    }),
  )
  await Bun.sleep(80)
  expect(
    fake.cards.some((c) => JSON.stringify(c.card).includes('"action":"steer"')),
  ).toBe(false)
  writeFileSync(passiveHoldFile, 'go')
  await waitFor(
    () => fake.replies.length === 1,
    'explicit after passive replied',
  )
  expect(fake.replies[0]?.text).toBe('Explicit after passive')

  // #12: Reply fails once then retries -> terminal reaction on om_retry MUST become DONE
  fake.deliver(
    larkEvent({
      message_id: 'om_retry',
      content: JSON.stringify({ text: '@_user_1 retry test' }),
    }),
  )
  await waitFor(
    () =>
      fake.reactions.some(
        (r) => r.messageId === 'om_retry' && r.emoji === 'DONE' && !r.removed,
      ),
    'retry eventually sets DONE reaction',
  )

  // #13: Fast topic turn where sendCard resolves AFTER run_finished still patches card
  fake.deliver(
    larkEvent({
      message_id: 'om_fast_topic',
      thread_id: 'omt_fast',
      root_id: 'om_fast_root',
      content: JSON.stringify({ text: '@_user_1 fast topic' }),
    }),
  )
  await waitFor(
    () => fake.patches.some((p) => JSON.stringify(p.card).includes('Finished')),
    'late topic card patched to Finished',
  )

  // #16: Busy topic follow-up auto-steers into running topic turn
  fake.deliver(
    larkEvent({
      message_id: 'om_topic_busy',
      thread_id: 'omt_steer',
      root_id: 'om_steer_root',
      content: JSON.stringify({ text: '@_user_1 start topic work' }),
    }),
  )
  await waitFor(() => topicStarted, 'topic busy run started')
  fake.deliver(
    larkEvent(
      {
        message_id: 'om_topic_followup',
        thread_id: 'omt_steer',
        root_id: 'om_steer_root',
        content: JSON.stringify({ text: 'use green background instead' }),
        mentions: undefined,
      },
      'ou_bob',
    ),
  )
  await Bun.sleep(60)
  writeFileSync(topicHoldFile, 'go')
  await rt.waitForIdle()
  expect(
    seenPrompts.some((p) => p.includes('use green background instead')),
  ).toBe(true)

  // #6: excludeTools removes bash even when project.defaultTools allows bash
  await rt.sessions.configure(proj.hubSessionId!, { excludeTools: ['bash'] })
  const inspected = await rt.sessions.inspect(proj.hubSessionId!)
  expect(inspected.activeTools).not.toContain('bash')
  expect(inspected.activeTools).toContain('read')

  // #11: Owner DM timers tool uses adapter timezone ('America/New_York') even when process.env.TZ differs
  const prevTz = process.env.TZ
  process.env.TZ = 'Asia/Tokyo'
  try {
    fake.deliver(
      larkEvent({
        chat_id: 'oc_dm_alice',
        chat_type: 'p2p',
        message_id: 'om_dm_tz',
        content: JSON.stringify({ text: 'Check timezone' }),
        mentions: undefined,
      }),
    )
    await waitFor(
      () => fake.sends.some((s) => s.chatId === 'oc_dm_alice'),
      'DM reply delivered',
    )
    expect(dmTimerTimezone).toBe('America/New_York')
  } finally {
    process.env.TZ = prevTz
  }

  // #17: Host post author persists across adapter unregister & fresh adapter registration
  const posted = await rt.channels.submit('lark', {
    chatId: 'oc_chat_a',
    sessionId: proj.hubSessionId!,
    author: { id: 'liam', name: 'Liam' },
    text: 'Check staging deploy',
  })
  expect(posted.outcome).toBe('posted')
  fake.searchResults.push({
    message_id: posted.messageId!,
    create_time: String(Date.now()),
    msg_type: 'text',
    body: { content: JSON.stringify({ text: 'Liam: Check staging deploy' }) },
    sender: { id: 'ou_bot', sender_type: 'app' },
  })
  await rt.unregisterChannel('lark')
  const adapter2 = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: ['ou_alice'],
    chats: ['oc_chat_a'],
    transport: fake.transport,
    logger: silentLogger,
  })
  await rt.registerChannel(adapter2)
  const histPage = await rt.sessions.messages({ sessionId: proj.hubSessionId! })
  expect(histPage.messages[0]).toMatchObject({
    id: posted.messageId,
    role: 'user',
    senderName: 'Liam',
    text: 'Check staging deploy',
  })

  // #14: Passive batch marks the NEWEST passive message with DONE
  const pmTransport = createControlledTransport()
  const pmEvents: Array<(e: unknown) => void> = []
  const pmDeltas: Array<(d: unknown) => void> = []
  const activeManager = new LarkRuntimeProgressManager(
    {
      ingest: async () => {},
      listBindings: () => [
        {
          id: 'b1',
          channel: 'lark',
          externalId: 'oc_chat_a',
          threadId: null,
          kind: 'group',
          projectId: proj.id,
          sessionId: proj.hubSessionId!,
          enabled: true,
        },
      ],
      subscribeEvents: (fn) => {
        pmEvents.push(fn as (e: unknown) => void)
        return () => {}
      },
      subscribeDeltas: (fn) => {
        pmDeltas.push(fn as (d: unknown) => void)
        return () => {}
      },
    },
    pmTransport.transport,
    { isChatEnabled: () => true, isOwner: () => true, logger: silentLogger },
  )
  activeManager.start()
  activeManager.noteAdmittedInbound({
    inboxEventId: 'inb_old',
    externalChatId: 'oc_chat_a',
    messageId: 'om_p_old',
    replyToId: 'om_p_old',
    text: 'old',
    isDirect: false,
    passive: true,
  })
  activeManager.noteAdmittedInbound({
    inboxEventId: 'inb_new',
    externalChatId: 'oc_chat_a',
    messageId: 'om_p_new',
    replyToId: 'om_p_new',
    text: 'new',
    isDirect: false,
    passive: true,
  })
  for (const fn of pmEvents) {
    fn({
      type: 'run_started',
      seq: 1,
      sessionId: proj.hubSessionId!,
      projectId: proj.id,
      runId: 'run_p',
      trigger: 'channel',
      inboxEventIds: ['inb_old', 'inb_new'],
      timestamp: new Date().toISOString(),
    })
  }
  for (const fn of pmDeltas) {
    fn({
      type: 'text_delta',
      sessionId: proj.hubSessionId!,
      runId: 'run_p',
      delta: 'Noted.',
    })
  }
  for (const fn of pmEvents) {
    fn({
      type: 'run_finished',
      seq: 2,
      sessionId: proj.hubSessionId!,
      projectId: proj.id,
      runId: 'run_p',
      status: 'completed',
      timestamp: new Date().toISOString(),
    })
  }
  await Bun.sleep(20)
  expect(
    pmTransport.reactions.some(
      (r) => r.messageId === 'om_p_new' && r.emoji === 'DONE',
    ),
  ).toBe(true)

  // #894: Commentary text_delta in a passive group with no final reply must not trigger OnIt/DONE reactions
  pmTransport.reactions.length = 0
  activeManager.noteAdmittedInbound({
    inboxEventId: 'inb_commentary',
    externalChatId: 'oc_chat_a',
    messageId: 'om_p_commentary',
    replyToId: 'om_p_commentary',
    text: 'passive note',
    isDirect: false,
    passive: true,
  })
  for (const fn of pmEvents) {
    fn({
      type: 'run_started',
      seq: 3,
      sessionId: proj.hubSessionId!,
      projectId: proj.id,
      runId: 'run_commentary',
      trigger: 'channel',
      inboxEventIds: ['inb_commentary'],
      timestamp: new Date().toISOString(),
    })
  }
  for (const fn of pmDeltas) {
    fn({
      type: 'commentary_delta',
      sessionId: proj.hubSessionId!,
      runId: 'run_commentary',
      contentIndex: 0,
      delta: 'Checking internally…',
    })
  }
  for (const fn of pmEvents) {
    fn({
      type: 'run_finished',
      seq: 4,
      sessionId: proj.hubSessionId!,
      projectId: proj.id,
      runId: 'run_commentary',
      status: 'completed',
      timestamp: new Date().toISOString(),
    })
  }
  await Bun.sleep(20)
  expect(pmTransport.reactions).toEqual([])
  await activeManager.stop()

  // #7: stop() completes quickly even when listMessages() hangs indefinitely
  const hungFake = createControlledTransport({ hangListMessages: true })
  const hungRt = createRuntime({
    agentDir: join(dir, 'hung'),
    logger: silentLogger,
  })
  cleanups.push(() => hungRt.dispose())
  const hungProj = await hungRt.projects.create({
    name: 'hung',
    cwd: dir,
    hubSessionId: true,
  })
  await hungRt.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_chat_a',
    threadId: null,
    kind: 'group',
    projectId: hungProj.id,
    enabled: true,
  })
  await hungRt.registerChannel(
    createLarkChannelAdapter({
      appId: 'ou_bot',
      owners: ['ou_alice'],
      chats: ['oc_chat_a'],
      transport: hungFake.transport,
      logger: silentLogger,
    }),
  )
  hungFake.deliver(
    larkEvent({
      message_id: 'om_hung',
      content: JSON.stringify({ text: '@_user_1 stuck history' }),
    }),
  )
  await Bun.sleep(30)
  const stopStart = performance.now()
  await hungRt.unregisterChannel('lark')
  expect(performance.now() - stopStart).toBeLessThan(400)
}, 15_000)

test('Lark group !stop/!restart shortcuts and approval/run-control cards require isOwner', async () => {
  let slowStarted = false
  const model = createFauxModel({
    responses: [
      () => {
        slowStarted = true
        return fauxHang()
      },
      () => fauxToolCall('bash', { command: 'echo approve-me' }),
      () => fauxText('approved and done'),
    ],
  })
  const {
    runtime: rt,
    fake,
    sessionId,
  } = await createLarkGroupHarness({
    tracker,
    chatId: 'oc_chat_a',
    owners: ['ou_alice'],
    defaultModel: model,
    runtimeOptions: {
      toolApprovalCheck: async (toolName) =>
        toolName === 'bash'
          ? { requireApproval: true, summary: 'Run bash' }
          : { requireApproval: false },
    },
  })
  await rt.projects.update((await rt.sessions.get(sessionId))!.projectId!, {
    defaultTools: ['bash'],
  })

  const findCallback = (
    needle: string,
    match: (v: Record<string, unknown>) => boolean,
  ) => {
    const card = fake.cards.find((c) =>
      JSON.stringify(c.card).includes(needle),
    )!
    for (const el of card.card.body.elements) {
      for (const col of el.columns ?? []) {
        for (const btn of col.elements ?? []) {
          for (const b of btn.behaviors ?? []) {
            if (
              b.type === 'callback' &&
              b.value &&
              typeof b.value === 'object' &&
              match(b.value as Record<string, unknown>)
            ) {
              return { cardId: card.id, value: b.value }
            }
          }
        }
      }
    }
    throw new Error(`Callback not found for ${needle}`)
  }

  const sendMention = (id: string, text: string, sender: string) =>
    fake.deliver(
      larkEvent(
        {
          message_id: id,
          content: JSON.stringify({ text }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
        },
        sender,
      ),
    )

  // 1) Start slow run, post run-control card, verify non-owner shortcuts & clicks are ignored
  sendMention('om_slow_1', '@_user_1 start slow', 'ou_alice')
  await waitFor(() => slowStarted, 'slow run started')
  sendMention('om_busy_2', '@_user_1 second msg', 'ou_alice')
  await waitFor(
    () =>
      fake.cards.some((c) =>
        JSON.stringify(c.card).includes('"action":"stop"'),
      ),
    'run-control card posted',
  )

  fake.deliver(
    larkEvent(
      {
        message_id: 'om_bob_stop_bare',
        content: JSON.stringify({ text: '!stop' }),
      },
      'ou_bob',
    ),
  )
  sendMention('om_bob_stop_mention', '@_user_1 !stop', 'ou_bob')
  fake.deliver(
    larkEvent(
      {
        message_id: 'om_bob_restart',
        content: JSON.stringify({ text: '!restart' }),
      },
      'ou_bob',
    ),
  )
  await Bun.sleep(60)
  expect((await rt.sessions.get(sessionId))?.state).toBe('running')

  const stopTarget = findCallback('"action":"stop"', (v) => v.action === 'stop')
  const clickAs = (
    openId: string,
    target: { cardId: string; value: unknown },
  ) =>
    fake.action({
      operator: { open_id: openId },
      context: { open_chat_id: 'oc_chat_a', open_message_id: target.cardId },
      action: { value: target.value },
    })

  expect(clickAs('ou_bob', stopTarget)?.toast?.content).toContain('unavailable')
  expect((await rt.sessions.get(sessionId))?.state).toBe('running')
  expect(clickAs('ou_alice', stopTarget)?.toast?.content).toBe(
    'Stopping the current run.',
  )
  await rt.waitForIdle(sessionId)

  // 2) Group approval card rejects non-owner clicks and accepts owner clicks
  sendMention('om_need_approval', '@_user_1 run bash', 'ou_alice')
  await waitFor(
    () =>
      fake.cards.some((c) =>
        JSON.stringify(c.card).includes('"choice":"approved"'),
      ),
    'approval card posted',
  )
  const approveTarget = findCallback(
    '"choice":"approved"',
    (v) => v.choice === 'approved',
  )
  expect(clickAs('ou_bob', approveTarget)?.toast?.content).toContain(
    'unavailable',
  )
  expect(await rt.approvals.list(sessionId)).toHaveLength(1)
  expect(clickAs('ou_alice', approveTarget)?.toast?.content).toBe(
    'Decision recorded.',
  )
  await waitFor(
    () => fake.replies.some((m) => m.text.includes('approved and done')),
    'approved bash turn finished',
  )
})
