import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLarkChannelAdapter } from '../../../src/lark/index.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import {
  createFakeLarkTransport,
  createLarkGroupHarness,
  larkMessageEvent,
} from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  waitFor,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-adapter-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-lark-adapter-') => tracker.tempDir(p)

const createFakeTransport = () => createFakeLarkTransport()

const larkMsg = larkMessageEvent

afterEach(() => tracker.run())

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
  const { adapter } = await createLarkGroupHarness({
    tracker,
    dir,
    fake,
    defaultModel: model,
    defaultLocation: true,
  })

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

  const h1 = await runtime.sessions.create({
    kind: 'hub',
    name: 'oc_passive',
    location: { environment: 'local', cwd: dir },
  })
  const h2 = await runtime.sessions.create({
    kind: 'hub',
    name: 'oc_strict',
    location: { environment: 'local', cwd: dir },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_passive',
    threadId: null,
    kind: 'group',
    sessionId: h1.id,
    enabled: true,
    config: { cwd: dir, readUntagged: true },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_strict',
    threadId: null,
    kind: 'group',
    sessionId: h2.id,
    enabled: true,
    config: { cwd: dir, readUntagged: false },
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
  const { adapter } = await createLarkGroupHarness({
    tracker,
    dir,
    fake,
    defaultModel: model,
  })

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

  const { runtime, adapter } = await createLarkGroupHarness({
    tracker,
    dir,
    fake,
    defaultModel: model,
  })

  expect(await adapter.listChats()).toEqual([{ chatId: 'oc_group' }])

  // 1. Trigger tool call turn via inbound mention
  fake.deliver(
    larkMsg({
      message_id: 'om_search',
      content: JSON.stringify({ text: '@_user_1 Find release notes' }),
    }),
  )
  await waitFor(
    () =>
      fake.sent.some((m) => m.text === 'Searched and found release checklist'),
    'lark_search_history answer',
  )
  await runtime.waitForIdle()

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

test('persisted Lark history carries thinking, tool records, and the reply delivery ID', async () => {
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
  const { runtime, sessionId } = await createLarkGroupHarness({
    tracker,
    dir,
    fake,
    defaultModel: model,
    defaultLocation: true,
  })

  fake.deliver(larkMsg({ message_id: 'om_structured' }))
  await waitFor(
    () => fake.sent.some((message) => message.text === 'All checks passed.'),
    'structured reply',
  )
  await runtime.waitForIdle()
  const page = await runtime.sessions.messages({ sessionId })
  const assistant = page.messages.find(
    (message) =>
      message.role === 'assistant' && message.text === 'All checks passed.',
  )
  expect(assistant?.role).toBe('assistant')
  expect(assistant?.text).toBe('All checks passed.')
  expect(assistant?.runId).toBeTruthy()
  const parts = page.messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as Array<{
    type: string
    text?: string
    toolName?: string
  }>
  expect(
    parts.some(
      (part) =>
        part.type === 'thinking' &&
        part.text?.includes('Checking the workspace.'),
    ),
  ).toBe(true)
  expect(
    parts.some((part) => part.type === 'tool_call' && part.toolName === 'bash'),
  ).toBe(true)
  expect(page.messages.some((m) => m.role === 'tool')).toBe(true)
})
