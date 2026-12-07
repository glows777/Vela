import { randomUUID } from 'node:crypto'
import type { ChannelAdapterStateStore } from '../runtime/channel-state.ts'
import type {
  ChannelAdapterContext,
  ChannelBinding,
} from '../runtime/channels.ts'
import {
  type LarkCardAction,
  type LarkCardResponse,
  resolvedRunControlsCard,
  runControlsCard,
} from './cards.ts'
import { larkMessageUuid } from './message-uuid.ts'
import type { LarkTransport } from './transport.ts'

async function sendControlStopAck(params: {
  transport: LarkTransport
  externalChatId: string
  replyToId?: string
  key: string
}): Promise<void> {
  const uuid = larkMessageUuid(params.key, 'stop-ack')
  if (params.replyToId) {
    await params.transport.reply(
      params.replyToId,
      'Stopped the current run.',
      uuid,
    )
  } else {
    await params.transport.send(
      params.externalChatId,
      'Stopped the current run.',
      uuid,
    )
  }
}

interface Control {
  token: string
  sessionId: string
  runId: string
  externalChatId: string
  threadId?: string
  isDirect: boolean
  inboxEventId?: string
  replyToId?: string
  cardMessageId?: string
  text: string
}
const prefix = 'control_card:'
type Action = 'queue' | 'steer' | 'stop'

export class LarkRunControls {
  // Adapters hosted without a Runtime state store keep process-local controls.
  private readonly transient = new Map<string, Control>()
  constructor(
    private readonly ctx: ChannelAdapterContext,
    private readonly store: ChannelAdapterStateStore | undefined,
    private readonly transport: LarkTransport,
    private readonly binding: (id: string) => ChannelBinding | undefined,
    private readonly owner: (id: string) => boolean,
    private readonly live: (sessionId: string, runId: string) => boolean,
    private readonly stopped: () => boolean,
    private readonly track: (task: Promise<void>) => void,
  ) {}

  private save(control: Control) {
    if (this.store) this.store.set(prefix + control.token, control)
    else this.transient.set(control.token, control)
  }
  private get(token: string) {
    return this.store
      ? this.store.get<Control>(prefix + token)
      : this.transient.get(token)
  }
  private entries() {
    return this.store
      ? this.store.list<Control>(prefix).map((r) => r.value)
      : [...this.transient.values()]
  }
  private remove(token: string) {
    return this.store
      ? this.store.delete(prefix + token)
      : this.transient.delete(token)
  }
  topic(input: Omit<Control, 'token' | 'isDirect' | 'text'>) {
    const existing =
      input.cardMessageId &&
      this.entries().find(
        (c) =>
          c.runId === input.runId && c.cardMessageId === input.cardMessageId,
      )
    if (existing) return existing.token
    const token = randomUUID()
    this.save({ ...input, token, isDirect: false, text: '' })
    return token
  }
  received(token: string, cardMessageId: string) {
    const control = this.get(token)
    if (control) this.save({ ...control, cardMessageId })
    return Boolean(control)
  }
  forget(token: string) {
    this.remove(token)
  }
  async send(input: Omit<Control, 'token' | 'cardMessageId'>) {
    const token = randomUUID()
    this.save({ ...input, token })
    try {
      const id = await this.transport.sendCard(
        input.externalChatId,
        runControlsCard(token),
        input.isDirect ? undefined : input.replyToId,
      )
      if (!this.received(token, id) && !this.stopped())
        await this.transport.patchCard(id, resolvedRunControlsCard('expired'))
    } catch (error) {
      this.remove(token)
      throw error
    }
  }
  private retire(c: Control, action: Action | 'expired') {
    if (
      !this.stopped() &&
      c.cardMessageId &&
      !c.threadId &&
      this.binding(c.sessionId)?.externalId === c.externalChatId
    ) {
      this.track(
        this.transport.patchCard(
          c.cardMessageId,
          resolvedRunControlsCard(action),
        ),
      )
    }
  }
  expire(runId?: string) {
    for (const c of this.entries()) {
      if (runId ? c.runId !== runId : this.pending(c)) continue
      if (this.remove(c.token)) this.retire(c, 'expired')
    }
  }
  private pending(c: Control) {
    return this.store
      ? this.store.isControlPending(c.sessionId, c.runId, c.inboxEventId)
      : this.live(c.sessionId, c.runId)
  }
  click(
    event: LarkCardAction,
    token: string,
    action: Action,
  ): LarkCardResponse {
    const ignored = {
      toast: {
        type: 'info',
        content: 'This control is unavailable or has expired.',
      },
    } as const
    const c = this.get(token)
    const operator = event.operator?.open_id
    if (
      !c?.cardMessageId ||
      !operator ||
      event.context?.open_chat_id !== c.externalChatId ||
      event.context.open_message_id !== c.cardMessageId ||
      (c.threadId && action !== 'stop')
    )
      return ignored
    const binding = this.binding(c.sessionId)
    if (
      !binding ||
      binding.externalId !== c.externalChatId ||
      (binding.threadId ?? undefined) !== c.threadId ||
      (binding.kind === 'direct') !== c.isDirect ||
      (c.isDirect && !this.owner(operator)) ||
      !this.pending(c) ||
      !this.remove(token)
    )
      return ignored
    this.track(this.apply(c, action))
    return {
      toast: {
        type: 'success',
        content: {
          queue: 'Message queued.',
          steer: 'Adding the message to the current run.',
          stop: 'Stopping the current run.',
        }[action],
      },
    }
  }
  private async apply(c: Control, action: Action) {
    if (action === 'stop') {
      if (c.inboxEventId) this.ctx.discardInboxEvent?.(c.inboxEventId)
      const stopped = await this.ctx.stopSession?.(
        c.sessionId,
        'lark_card_stop',
        c.runId,
      )
      if (this.stopped() || c.threadId) return
      this.retire(c, stopped === false ? 'expired' : 'stop')
      if (stopped !== false)
        await sendControlStopAck({
          transport: this.transport,
          externalChatId: c.externalChatId,
          replyToId: c.replyToId,
          key: c.inboxEventId ?? c.token,
        })
    } else if (action === 'steer' && c.inboxEventId && c.text) {
      let steered = true
      if (this.ctx.steerInboxEvent)
        steered = await this.ctx.steerInboxEvent(
          c.sessionId,
          c.inboxEventId,
          c.text,
          c.runId,
        )
      else await this.ctx.steerSession?.(c.sessionId, c.text)
      this.retire(c, steered ? 'steer' : 'queue')
    } else this.retire(c, 'queue')
  }
}
