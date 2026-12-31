import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mock } from 'node:test'
import type {
  LarkCard,
  LarkCardAction,
  LarkCardResponse,
} from '../../../packages/vela/src/lark/cards.ts'
import { LarkHost } from '../../../packages/vela/src/lark/host.ts'
import type {
  LarkMessageEvent,
  LarkTransport,
} from '../../../packages/vela/src/lark/transport.ts'
import { createRuntime } from '../../../packages/vela/src/runtime-sdk.ts'
import { silentLogger } from '../../../packages/vela/src/shared/logger.ts'
import {
  createFauxModel,
  type FauxResponse,
} from '../../../packages/vela/src/testing/core/faux.ts'

// A disposable real single-process Lark host. Only the model and external transport are scripted.
const [agentDir, behavior, script] = process.argv.slice(2) as [
  string,
  string,
  string,
]
const wire = join(agentDir, 'transport.jsonl')
type Send = {
  type: 'card'
  id: string
  uuid?: string
  chatId: string
  replyToId?: string
  card: LarkCard
}
const visible: Send[] = existsSync(wire)
  ? readFileSync(wire, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.type === 'card')
  : []
function record(event: object) {
  appendFileSync(wire, `${JSON.stringify(event)}\n`)
  process.stdout.write('\n')
}
let message!: (e: LarkMessageEvent) => void
let click!: (e: LarkCardAction) => LarkCardResponse
const textReceipt = (
  text: string,
  target: { chatId?: string; replyToId?: string },
) => {
  const messageId = crypto.randomUUID()
  record({ type: 'text', messageId, text, ...target })
  return { messageId, createTime: String(Date.now()) }
}
const transport: LarkTransport = {
  start: async (msg, action) => {
    message = msg
    click = action
  },
  stop() {},
  getBotId: async () => 'ou_bot',
  getSenderName: async () => 'Owner',
  sendCard: async (chatId, card, replyToId, uuid) => {
    const original = uuid ? visible.find((r) => r.uuid === uuid) : undefined
    const id = original?.id ?? crypto.randomUUID()
    record({ type: 'attempt', id, uuid, replyToId })
    if (!original) {
      const row: Send = { type: 'card', id, chatId, replyToId, uuid, card }
      visible.push(row)
      record(row)
    }
    if (uuid && behavior === 'lose-receipt')
      return new Promise<string>(() => {})
    return id
  },
  patchCard: async (id, card) => {
    if (!visible.some((row) => row.id === id))
      throw new Error('Unknown fixture message ID')
    if (
      behavior.startsWith('expired') &&
      visible.find((row) => row.id === id)?.uuid
    ) {
      if (behavior === 'expired-restart' && !retryClockStarted) {
        mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
        retryClockStarted = true
      }
      record({ type: 'patchFailure', id })
      throw new Error('Fixture card expired')
    }
    record({ type: 'patch', id, card })
  },
  reply: async (replyToId, text) => textReceipt(text, { replyToId }),
  send: async (chatId, text) => textReceipt(text, { chatId }),
  startTopic: async (rootId, text) => ({
    ...textReceipt(text, { replyToId: rootId }),
    rootId,
    threadId: 'thread',
  }),
  forward: async () => {
    throw new Error('Unexpected forward')
  },
  getResource: async () => {
    throw new Error('Unexpected attachment')
  },
  addReaction: async () => 'reaction',
  removeReaction: async () => {},
  listTopicMessages: async () => ({ items: [] }),
  searchMessages: async () => ({ items: [] }),
  listMessages: async () => [],
}
// The first recovered retry fires on the real clock, then the parent drives subsequent deadlines.
let retryClockStarted = false
const responses = JSON.parse(script) as FauxResponse[]
const hostEnv = { LARK_APP_ID: 'fixture', LARK_APP_SECRET: 'fixture' }
let larkHost: LarkHost | undefined
const runtime = createRuntime({
  agentDir,
  hostEnv,
  mcp: false,
  logger: silentLogger,
  defaultModel: createFauxModel({
    responses: responses.map((step) => () => {
      record({ type: 'model' })
      return step
    }),
  }),
  onLarkConfigReloaded: (cfg) => larkHost?.sync(cfg),
  onChannelEnabledChange: (name, enabled) =>
    name === 'lark' ? larkHost?.onEnabledChanged(enabled) : undefined,
  getKnownChannelInfo: () =>
    larkHost?.knownChannelInfo() ?? { names: [], errors: new Map() },
})
larkHost = new LarkHost(runtime, {
  agentDir,
  hostEnv,
  logger: silentLogger,
  transport,
})
await runtime.ready()
await larkHost.sync(runtime.getLarkConfig(), true)
await runtime.recover()

if (behavior === 'kill-on-decision')
  runtime.events.subscribe((e) => {
    if (e.type === 'approval_resolved') process.kill(process.pid, 'SIGKILL')
  })

async function callRuntime(method: string, args: unknown[]): Promise<unknown> {
  const parts = method.split('.')
  // biome-ignore lint/suspicious/noExplicitAny: thin test-only IPC dispatcher
  let target: any = runtime
  for (let i = 0; i < parts.length - 1; i++) target = target[parts[i]!]
  const fn = target[parts.at(-1)!]
  if (typeof fn !== 'function')
    throw new Error(`Unknown fixture method: ${method}`)
  return await fn.apply(target, args)
}

process.on(
  'message',
  (command: {
    reqId?: number
    message?: LarkMessageEvent
    click?: LarkCardAction
    advanceTo?: number
    rpc?: { method: string; args: unknown[] }
  }) => {
    if (command.rpc) {
      void callRuntime(command.rpc.method, command.rpc.args).then(
        (result) => process.send?.({ reqId: command.reqId, ok: true, result }),
        (error) =>
          process.send?.({
            reqId: command.reqId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
      return
    }
    if (command.advanceTo !== undefined)
      mock.timers.tick(Math.max(0, command.advanceTo - Date.now()))
    if (command.message) message(command.message)
    process.send?.({
      reqId: command.reqId,
      ok: true,
      result: command.click ? click(command.click) : { ok: true },
    })
  },
)
process.send?.({ ready: true })
