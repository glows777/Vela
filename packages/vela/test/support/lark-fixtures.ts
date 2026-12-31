import { Readable } from 'node:stream'
import {
  createLarkChannelAdapter,
  type LarkCard,
  type LarkCardAction,
  type LarkCardResponse,
  type LarkHistoryMessage,
  type LarkMessageEvent,
  type LarkTransport,
} from '../../src/lark/index.ts'
import { createRuntime } from '../../src/runtime-sdk.ts'
import { silentLogger } from '../../src/shared/logger.ts'
import type { CleanupTracker } from './runtime-fixtures.ts'

export function makeMockLarkTransport(
  overrides: Partial<LarkTransport> = {},
): LarkTransport {
  return {
    async start() {},
    async getBotId() {
      return 'bot_1'
    },
    stop() {},
    async startTopic() {
      return {
        messageId: 'om_topic',
        createTime: '1',
        rootId: 'om_root',
        threadId: 'omt_1',
      }
    },
    async forward() {
      return { messageId: 'om_fwd', createTime: '1' }
    },
    async send() {
      return { messageId: 'om_1', createTime: '1' }
    },
    async reply() {
      return { messageId: 'om_2', createTime: '1' }
    },
    async sendCard() {
      return 'om_3'
    },
    async patchCard() {},
    async addReaction() {
      return 'rx_1'
    },
    async removeReaction() {},
    async getResource() {
      throw new Error('unused')
    },
    async getSenderName() {
      return undefined
    },
    async listTopicMessages() {
      return { items: [] }
    },
    async searchMessages() {
      return { items: [] }
    },
    async listMessages() {
      return []
    },
    ...overrides,
  }
}

export interface SharedReplyLedger {
  visible: Array<{ messageId: string; text: string; uuid?: string }>
  byUuid: Map<string, { messageId: string; createTime: string }>
}

export interface FakeLarkTransportOptions {
  botId?: string
  initialAnchors?: Record<string, string>
  sharedReplies?: SharedReplyLedger
  names?: Record<string, string>
  defaultSenderName?: (id: string) => string | undefined
  failStart?: boolean
  failNextReplies?: number
  slowGetBotIdMs?: number
  getBotIdPromise?: Promise<string>
  delaySendCardMs?: number
  historyDelayMs?: number
  topicHistoryDelayMs?: number
  hangListMessages?: boolean
  threadIdForAnchor?: (messageId: string, index: number) => string
  replyIdPrefix?: 'messageId' | 'seq'
  overrides?: Partial<LarkTransport>
}

export function createFakeLarkTransport(
  options: FakeLarkTransportOptions = {},
) {
  let onMessage: ((event: LarkMessageEvent) => void) | undefined
  let onAction: ((event: LarkCardAction) => LarkCardResponse) | undefined
  let remainingReplyFailures = options.failNextReplies ?? 0
  let startedCalls = 0
  let stoppedCalls = 0
  let seq = 0

  const sent: Array<{
    chatId?: string
    messageId?: string
    text: string
  }> = []
  const sends: Array<{ chatId: string; text: string; uuid?: string }> = []
  const replies: Array<{ messageId: string; text: string; uuid?: string }> = []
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
    threadId?: string
    uuid?: string
  }> = []
  const forwards: Array<{
    messageId: string
    threadId: string
    uuid?: string
  }> = []
  const resources = new Map<string, Buffer[]>()
  const names = new Map<string, string>(
    Object.entries(
      options.names ?? {
        ou_alice: 'Alice',
        ou_bob: 'Bob',
      },
    ),
  )
  const history: LarkHistoryMessage[] = []
  const topicHistory: LarkHistoryMessage[][] = []
  const topicHistoryByThread = new Map<string, LarkHistoryMessage[]>()
  const searchResults: LarkHistoryMessage[] = []
  const anchorToThread = new Map<string, string>(
    Object.entries(options.initialAnchors ?? {}),
  )

  const transport: LarkTransport = {
    start: async (msgHandler, actionHandler) => {
      if (options.failStart) throw new Error('boom on start')
      startedCalls++
      onMessage = msgHandler
      onAction = actionHandler
    },
    stop: () => {
      stoppedCalls++
    },
    startTopic: async (messageId, title, uuid) => {
      seq++
      let threadId = anchorToThread.get(messageId)
      if (!threadId) {
        threadId = options.threadIdForAnchor
          ? options.threadIdForAnchor(messageId, anchorToThread.size + 1)
          : `thread_${messageId}`
        anchorToThread.set(messageId, threadId)
      }
      topics.push({ messageId, title, threadId, uuid })
      return {
        messageId:
          options.replyIdPrefix === 'seq'
            ? `topic_${topics.length}`
            : `topic_${messageId}`,
        rootId: messageId,
        threadId,
        createTime: String(Date.now()),
      }
    },
    forward: async (messageId, threadId, uuid) => {
      seq++
      forwards.push({ messageId, threadId, uuid })
      return {
        messageId:
          options.replyIdPrefix === 'seq'
            ? `fwd_${seq}`
            : `forward_${messageId}`,
        createTime: String(Date.now()),
      }
    },
    send: async (chatId, text, uuid) => {
      seq++
      sends.push({ chatId, text, uuid })
      sent.push({ chatId, text })
      return {
        messageId:
          options.replyIdPrefix === 'seq'
            ? `sent_${sends.length}`
            : `sent_${sent.length}`,
        createTime: String(Date.now()),
      }
    },
    reply: async (messageId, text, uuid) => {
      if (remainingReplyFailures > 0) {
        remainingReplyFailures--
        throw new Error('Transient Lark reply failure')
      }
      const ledger = options.sharedReplies
      if (ledger && uuid) {
        const existing = ledger.byUuid.get(uuid)
        if (existing) return existing
        const created = {
          messageId: `reply_ledger_${ledger.visible.length + 1}`,
          createTime: String(Date.now()),
        }
        ledger.byUuid.set(uuid, created)
        ledger.visible.push({ messageId, text, uuid })
        replies.push({ messageId, text, uuid })
        sent.push({ messageId, text })
        return created
      }
      seq++
      replies.push({ messageId, text, uuid })
      sent.push({ messageId, text })
      return {
        messageId:
          options.replyIdPrefix === 'seq'
            ? `reply_${seq}`
            : `reply_${messageId}`,
        createTime: String(Date.now()),
      }
    },
    sendFile: async (chatId, file, sendOpts) => {
      sentFiles.push({ chatId, ...file, ...sendOpts })
      return {
        messageId: `file_${sentFiles.length}`,
        createTime: String(Date.now()),
      }
    },
    sendCard: async (chatId, card, replyToId) => {
      if (options.delaySendCardMs) await Bun.sleep(options.delaySendCardMs)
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
    getBotId: async () => {
      if (options.getBotIdPromise) return options.getBotIdPromise
      if (options.slowGetBotIdMs) await Bun.sleep(options.slowGetBotIdMs)
      return options.botId ?? 'ou_bot'
    },
    getSenderName: async (id) =>
      names.get(id) ?? options.defaultSenderName?.(id),
    listMessages: async () => {
      if (options.hangListMessages) {
        return new Promise<LarkHistoryMessage[]>(() => {})
      }
      if (options.historyDelayMs) await Bun.sleep(options.historyDelayMs)
      return [...history]
    },
    listTopicMessages: async (threadId, token) => {
      if (options.topicHistoryDelayMs) {
        await Bun.sleep(options.topicHistoryDelayMs)
      }
      if (topicHistoryByThread.has(threadId)) {
        return { items: [...(topicHistoryByThread.get(threadId) ?? [])] }
      }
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
    ...options.overrides,
  }

  return {
    transport,
    sent,
    sends,
    replies,
    sentFiles,
    cards,
    patches,
    reactions,
    topics,
    forwards,
    resources,
    names,
    history,
    topicHistory,
    topicHistoryByThread,
    searchResults,
    deliver: (event: LarkMessageEvent) => onMessage?.(event),
    action: (event: LarkCardAction) => onAction?.(event),
    startedCount: () => startedCalls,
    stoppedCount: () => stoppedCalls,
  }
}

export function larkMessageEvent(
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

export function createControlledLarkTransport(opts?: {
  getBotIdPromise?: Promise<string>
  failNextReplies?: number
  delaySendCardMs?: number
  hangListMessages?: boolean
}) {
  const fake = createFakeLarkTransport({
    getBotIdPromise: opts?.getBotIdPromise,
    failNextReplies: opts?.failNextReplies,
    delaySendCardMs: opts?.delaySendCardMs,
    hangListMessages: opts?.hangListMessages,
    defaultSenderName: () => 'Bob',
    threadIdForAnchor: (messageId) => `omt_${messageId}`,
    replyIdPrefix: 'seq',
  })
  return {
    transport: fake.transport,
    replies: fake.replies,
    sends: fake.sends,
    cards: fake.cards,
    patches: fake.patches,
    reactions: fake.reactions,
    resources: fake.resources,
    topicHistory: fake.topicHistoryByThread,
    searchResults: fake.searchResults,
    deliver: fake.deliver,
    action: fake.action,
  }
}

export function createLarkAcceptanceTransport(
  initialAnchors: Record<string, string> = {},
  sharedReplies?: SharedReplyLedger,
) {
  return createFakeLarkTransport({
    initialAnchors,
    sharedReplies,
    names: { ou_alice: 'Liam' },
    defaultSenderName: (id) => id,
    threadIdForAnchor: (_messageId, n) => `thread_${n}`,
    replyIdPrefix: 'seq',
    overrides: {
      getResource: async () => Readable.from([]),
    },
  })
}

export async function createLarkGroupHarness(options: {
  tracker: CleanupTracker
  dir?: string
  fake?: ReturnType<typeof createFakeLarkTransport>
  defaultModel: NonNullable<Parameters<typeof createRuntime>[0]>['defaultModel']
  chatId?: string
  owners?: string[]
  transportOptions?: FakeLarkTransportOptions
  adapterOptions?: Partial<
    Omit<
      Parameters<typeof createLarkChannelAdapter>[0],
      'appId' | 'transport' | 'logger'
    >
  >
  runtimeOptions?: Partial<
    Omit<
      NonNullable<Parameters<typeof createRuntime>[0]>,
      'agentDir' | 'defaultModel' | 'logger'
    >
  >
  defaultLocation?: boolean
}) {
  const dir = options.dir ?? options.tracker.tempDir('vela-lark-group-')
  const chatId = options.chatId ?? 'oc_group'
  const fake = options.fake ?? createFakeLarkTransport(options.transportOptions)
  const runtime = createRuntime({
    agentDir: dir,
    defaultModel: options.defaultModel,
    logger: silentLogger,
    ...options.runtimeOptions,
  })
  options.tracker.add(() => runtime.dispose())
  const project = await runtime.projects.create({
    name: chatId,
    cwd: dir,
    hubSessionId: true,
    ...(options.defaultLocation
      ? { defaultLocation: { environment: 'local' as const, cwd: dir } }
      : {}),
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: chatId,
    threadId: null,
    kind: 'group',
    projectId: project.id,
    enabled: true,
  })
  const adapter = createLarkChannelAdapter({
    appId: 'ou_bot',
    owners: options.owners ?? ['ou_alice'],
    chats: [chatId],
    transport: fake.transport,
    logger: silentLogger,
    ...options.adapterOptions,
  })
  await runtime.registerChannel(adapter)
  return {
    dir,
    fake,
    runtime,
    project,
    sessionId: project.hubSessionId!,
    adapter,
  }
}
