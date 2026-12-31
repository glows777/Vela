import { afterEach, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  ChannelAdapter,
  ChannelAdapterContext,
  ChannelAnnouncementInput,
  ChannelOutboundMessage,
} from '../../../src/runtime/channels.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { createFauxModel, fauxText } from '../../../src/testing/core/index.ts'
import { createCleanupTracker } from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-channels-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (p = 'vela-channels-') => tracker.tempDir(p)

afterEach(() => tracker.run())

test('ChannelAdapter control plane: DM auto-bind, requireExistingSession, messages() routing, channel tools, topicModel, preformatted/inlineOnly, routine announce() skip-on-fail, and channels RPC', async () => {
  const root = makeTempDir('vela-s4b1-ctrl-')
  const agentDir = join(root, 'agent')
  const projDir = join(root, 'proj')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projDir, { recursive: true })

  const model = createFauxModel({
    responses: [
      fauxText('DM reply'),
      fauxText('Topic reply'),
      fauxText('Preformatted reply'),
      fauxText('Routine reply'),
    ],
  })

  let failNextAnnounce = false
  const announced: ChannelAnnouncementInput[] = []
  const delivered: ChannelOutboundMessage[] = []
  const channelMessagesLog = [
    {
      id: 'ext-1',
      sessionId: '',
      runId: null,
      seq: 1,
      kind: 'message',
      role: 'user' as const,
      text: 'Visible human unmentioned',
      content: 'Visible human unmentioned',
      senderName: 'Bob',
      senderId: 'ou_bob',
      createdAt: '2026-11-27T00:00:00Z',
    },
  ]
  let ctxRef!: ChannelAdapterContext

  const adapter: ChannelAdapter = {
    name: 'lark',
    async start(ctx) {
      ctxRef = ctx
    },
    async stop() {},
    status: () => ({ connected: true }),
    async fetchAttachment() {
      // 1x1 transparent PNG
      return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      )
    },
    async deliver(msg) {
      delivered.push(msg)
      return { externalMessageId: `m-${delivered.length}` }
    },
    async announce(input) {
      if (failNextAnnounce) {
        failNextAnnounce = false
        throw new Error('lark announce transport down')
      }
      announced.push(input)
      return { externalMessageId: `ann-${announced.length}` }
    },
    async listMessages({ sessionId }) {
      return {
        messages: channelMessagesLog.map((m) => ({ ...m, sessionId })),
      }
    },
    async listChats() {
      return [{ chatId: 'oc_grp', name: 'Dev Group' }]
    },
    getTools(binding) {
      if (binding.kind !== 'group') return []
      return [
        {
          name: 'search_history',
          description: 'Search channel history',
          inputSchema: z.object({ q: z.string() }),
          readOnly: true,
          execute: ({ q }: { q: string }, toolCtx) => ({
            q,
            chat: toolCtx.externalChatId,
          }),
        },
      ]
    },
  }

  let enabledFlag = true
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    onChannelEnabledChange: async (_name, enabled) => {
      enabledFlag = enabled
    },
  })
  cleanups.push(() => runtime.dispose())
  await runtime.registerChannel(adapter)

  // 1. DM auto-creates standalone chat session + direct binding
  await ctxRef.ingest({
    channel: 'lark',
    dedupeKey: 'dm-1',
    externalChatId: 'oc_dm_alice',
    kind: 'direct',
    senderId: 'ou_alice',
    senderName: 'Alice',
    text: 'hello dm',
    timestamp: '2026-11-27T00:00:00Z',
  })
  await runtime.waitForIdle()
  const dmBinding = (await runtime.bindings.list({ channel: 'lark' })).find(
    (b) => b.externalId === 'oc_dm_alice',
  )
  expect(dmBinding?.kind).toBe('direct')
  expect(dmBinding?.sessionId).toBeTruthy()
  expect(delivered.some((d) => d.text === 'DM reply')).toBe(true)

  // Topic inherits topicModel/topicThinkingLevel when created under a group hub with topic overrides
  const inheritHub = await runtime.sessions.create({
    kind: 'hub',
    name: 'InheritProj',
    location: { environment: 'local', cwd: projDir },
    model: 'openai/gpt-4o',
    thinkingLevel: 'low',
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_inherit',
    kind: 'group',
    sessionId: inheritHub.id,
    enabled: true,
    config: {
      cwd: projDir,
      defaultModel: 'openai/gpt-4o',
      defaultThinkingLevel: 'low',
      topicModel: 'openai/gpt-4.1',
      topicThinkingLevel: 'high',
    },
  })
  const topicInherited = await runtime.sessions.create({
    parentSessionId: inheritHub.id,
    kind: 'topic',
    name: 'Inherited',
  })
  expect(topicInherited.model).toBe('openai/gpt-4.1')
  expect(topicInherited.thinkingLevel).toBe('high')

  // Group hub with explicit defaultTools + channel tool (uses injected faux defaultModel)
  const hub = await runtime.sessions.create({
    kind: 'hub',
    name: 'LarkGroup',
    location: { environment: 'local', cwd: projDir },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_grp',
    kind: 'group',
    sessionId: hub.id,
    enabled: true,
    config: { cwd: projDir, defaultTools: ['read', 'search_history'] },
  })

  // Unknown thread with requireExistingSession=true does NOT create a topic session
  const beforeCount = (await runtime.sessions.list({ parentSessionId: hub.id }))
    .length
  await ctxRef.ingest({
    channel: 'lark',
    dedupeKey: 'unmentioned-thread-1',
    externalChatId: 'oc_grp',
    kind: 'group',
    threadId: 'omt_unknown',
    messageId: 'om_unknown',
    senderId: 'ou_bob',
    senderName: 'Bob',
    text: 'unmentioned foreign thread',
    requireExistingSession: true,
    timestamp: '2026-11-27T00:00:01Z',
  })
  expect(
    (await runtime.sessions.list({ parentSessionId: hub.id })).length,
  ).toBe(beforeCount)

  // Create topic with faux model to test channel tools, defaultTools preservation, preformatted, and inlineOnly
  const topicWork = await runtime.sessions.create({
    parentSessionId: hub.id,
    kind: 'topic',
    name: 'WorkTopic',
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_grp',
    threadId: 'omt_work',
    kind: 'group',
    sessionId: topicWork.id,
    enabled: true,
  })
  // Inspect shows search_history AND preserved control tools despite explicit defaultTools=['read', 'search_history']
  const topicSnap = await runtime.sessions.inspect(topicWork.id)
  expect(topicSnap.allTools).toContain('search_history')
  expect(topicSnap.activeTools).toContain('search_history')
  expect(topicSnap.activeTools).toContain('session_list')
  expect(topicSnap.activeTools).toContain('skip_reply')
  expect(topicSnap.activeTools).toContain('wait_for_input')
  expect(topicSnap.activeTools).not.toContain('session_start')

  // Unbound local session does NOT get lark's search_history tool
  const localSess = await runtime.sessions.create({
    location: { environment: 'local', cwd: projDir },
  })
  expect((await runtime.sessions.inspect(localSess.id)).allTools).not.toContain(
    'search_history',
  )

  // messages() routes bound session via adapter.listMessages(), unbound via vela_messages
  const boundMsgs = await runtime.sessions.messages({ sessionId: topicWork.id })
  expect(boundMsgs.messages).toHaveLength(1)
  expect(boundMsgs.messages[0]!.senderName).toBe('Bob')
  const unboundMsgs = await runtime.sessions.messages({
    sessionId: localSess.id,
  })
  expect(unboundMsgs.messages).toEqual([])

  // Preformatted + inlineOnly image attachment avoids double "Bob:" prefix and [file:] line
  await runtime.sessions.configure(topicWork.id, { cwd: projDir })
  await ctxRef.ingest({
    channel: 'lark',
    dedupeKey: 'topic-msg-1',
    externalChatId: 'oc_grp',
    kind: 'group',
    threadId: 'omt_work',
    messageId: 'om_t1',
    senderId: 'ou_bob',
    senderName: 'Bob',
    text: 'Context:\nBob: check this',
    preformatted: true,
    rawText: 'check this',
    attachments: [
      {
        name: 'img.png',
        mimeType: 'image/png',
        ref: 'img_key_1',
        inlineOnly: true,
      },
    ],
    timestamp: '2026-11-27T00:00:02Z',
  })
  await runtime.waitForIdle()
  const topicPromptText = JSON.stringify(model.calls[1]!.prompt)
  expect(topicPromptText).toContain('Context:\\nBob: check this')
  expect(topicPromptText).not.toContain('Bob: Context:')
  expect(topicPromptText).not.toContain('[file: img.png')

  // Slash command without preformatted avoids "Bob: /help-ext"
  await ctxRef.ingest({
    channel: 'lark',
    dedupeKey: 'topic-msg-2',
    externalChatId: 'oc_grp',
    kind: 'group',
    threadId: 'omt_work',
    messageId: 'om_t2',
    senderId: 'ou_bob',
    senderName: 'Bob',
    text: '/custom_cmd arg',
    timestamp: '2026-11-27T00:00:03Z',
  })
  await runtime.waitForIdle()
  const cmdPromptText = JSON.stringify(model.calls[2]!.prompt)
  expect(cmdPromptText).toContain('/custom_cmd arg')
  expect(cmdPromptText).not.toContain('Bob: /custom_cmd')

  // Routine top-level announcement: success then fail-to-skip without LLM call
  const hubId = hub.id
  await runtime.sessions.configure(hubId, { cwd: projDir })
  // First: failing announce skips LLM turn completely (model.calls stays at 3)
  failNextAnnounce = true
  const rFail = await runtime.timers.createRoutine({
    sessionId: hubId,
    target: { channel: 'lark', externalChatId: 'oc_grp' },
    creatorId: 'ou_alice',
    creatorName: 'Alice',
    message: 'Daily standup',
    schedule: { at: new Date(Date.now() - 5_000).toISOString() },
    nowMs: Date.now() - 10_000,
  })
  await runtime.recover()
  await new Promise((r) => setTimeout(r, 30))
  await runtime.waitForIdle()
  expect(failNextAnnounce).toBe(false)
  expect(model.calls.length).toBe(3)
  void rFail

  // Second: succeeding announce posts ⏰ header and threads reply under ann-1
  await runtime.timers.createRoutine({
    sessionId: hubId,
    target: { channel: 'lark', externalChatId: 'oc_grp' },
    creatorId: 'ou_alice',
    creatorName: 'Alice',
    message: 'Daily sync',
    schedule: { at: new Date(Date.now() - 5_000).toISOString() },
    nowMs: Date.now() - 10_000,
  })
  await runtime.recover()
  await new Promise((r) => setTimeout(r, 30))
  await runtime.waitForIdle()
  expect(model.calls.length).toBe(4)
  expect(announced).toHaveLength(1)
  expect(announced[0]!.text).toContain('⏰ Daily sync (set by Alice')
  const routineOut = delivered.find(
    (d) => d.replyToMessageId === 'ann-1' && d.text === 'Routine reply',
  )
  expect(routineOut).toBeDefined()
  expect(routineOut!.isRoutine).toBe(true)

  // channels.{list, setEnabled, chats}
  expect(await runtime.channels.chats('lark')).toEqual([
    { chatId: 'oc_grp', name: 'Dev Group' },
  ])
  const toggled = await runtime.channels.setEnabled('lark', false)
  expect(toggled.enabled).toBe(false)
  expect(enabledFlag).toBe(false)
})
