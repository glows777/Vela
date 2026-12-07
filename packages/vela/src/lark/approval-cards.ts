import type { ChannelAdapterStateStore } from '../runtime/channel-state.ts'
import type {
  ChannelAdapterContext,
  ChannelBinding,
  ChannelOutboundMessage,
} from '../runtime/channels.ts'
import type { VelaLogger } from '../shared/logger.ts'
import type { LarkCard, LarkCardAction, LarkCardResponse } from './cards.ts'
import { errorMessage } from './log.ts'
import { larkMessageUuid } from './message-uuid.ts'
import type { LarkTransport } from './transport.ts'

type CardData = NonNullable<ChannelOutboundMessage['approvalCard']>
type Approval = NonNullable<
  ReturnType<NonNullable<ChannelAdapterContext['getApproval']>>
>
interface CardState {
  data: CardData
  text: string
  outboxId: string
  externalChatId: string
  threadId?: string
  kind: ChannelBinding['kind']
  cardMessageId?: string
  patch: 'pending' | 'patched' | 'failed'
  attempts: number
  nextRetryAt?: number
  error?: string
}

const prefix = 'approval_card:'
const retryDelays = [1000, 2000, 5000]

function render(state: CardState, resolved?: Approval): LarkCard {
  const { data } = state
  const decision = data.cardKind === 'decision'
  const title = decision
    ? 'Decision requested'
    : `Approve tool: ${data.toolName}`
  const body = [state.text]
  if (data.summary !== state.text) body.push(data.summary)
  const buttons = decision
    ? data.options
    : [
        { id: 'approved', label: 'Approve' },
        { id: 'denied', label: 'Deny' },
      ]
  const elements: LarkCard['body']['elements'] = [
    { tag: 'markdown', content: body.join('\n\n') },
  ]
  if (resolved) {
    const option = decision
      ? data.options.find((o) => o.id === resolved.optionId)
      : undefined
    const outcome = [
      resolved.status,
      option?.label,
      resolved.decisionReason,
    ].filter(Boolean)
    elements.push({
      tag: 'markdown',
      content: `${[...new Set(outcome)].join(' · ')}\n${resolved.decidedBy || (resolved.status === 'cancelled' ? 'Runtime' : 'Desktop / SDK')}`,
    })
  } else {
    for (const button of buttons) {
      if ('description' in button && button.description)
        elements.push({ tag: 'markdown', content: button.description })
      elements.push({
        tag: 'column_set',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            elements: [
              {
                tag: 'button',
                text: {
                  tag: 'plain_text',
                  content:
                    'recommended' in button && button.recommended
                      ? `${button.label} (recommended)`
                      : button.label,
                },
                type:
                  !decision && button.id === 'denied' ? 'danger' : 'primary',
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'approval',
                      token: data.approvalId,
                      choice: button.id,
                    },
                  },
                ],
              },
            ],
          },
        ],
      })
    }
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: {
        tag: 'plain_text',
        content: resolved
          ? decision
            ? 'Decision recorded'
            : 'Tool approval resolved'
          : title,
      },
    },
    body: { elements },
  }
}

export class LarkApprovalCards {
  private readonly inflight = new Map<string, Promise<void>>()
  private stopped = false

  constructor(
    private readonly ctx: ChannelAdapterContext,
    private readonly store: ChannelAdapterStateStore | undefined,
    private readonly transport: LarkTransport,
    private readonly binding: (sessionId: string) => ChannelBinding | undefined,
    private readonly isOwner: (id: string) => boolean,
    private readonly retryAt: (at: number) => void,
    private readonly logger: VelaLogger,
  ) {}

  async deliver(
    message: ChannelOutboundMessage,
    data: CardData,
    replyToId?: string,
  ) {
    const binding = this.binding(data.sessionId)
    if (
      !this.store ||
      !binding ||
      binding.externalId !== message.externalChatId ||
      (binding.threadId ?? undefined) !== message.threadId
    )
      throw new Error(
        'Cannot deliver approval card outside its bound Lark session',
      )
    const key = prefix + data.approvalId
    const state = this.store.get<CardState>(key) ?? {
      data,
      text: message.text,
      outboxId: message.outboxId,
      externalChatId: message.externalChatId,
      threadId: message.threadId,
      kind: binding.kind,
      attempts: 0,
      patch: 'pending',
    }
    if (state.outboxId !== message.outboxId)
      throw new Error('Approval already has a different outbox row')
    if (!state.cardMessageId) {
      this.store.set(key, state)
      const uuid = larkMessageUuid(
        message.outboxId,
        replyToId ? 'reply' : 'send',
      )
      const id = await this.transport.sendCard(
        message.externalChatId,
        render(state),
        replyToId,
        uuid,
        Boolean(message.threadId),
      )
      if (!id) throw new Error('Lark approval card returned no message ID')
      state.cardMessageId = id
      this.store.set(key, state)
    }
    this.reconcile(data.approvalId)
    return { externalMessageId: state.cardMessageId }
  }

  private active(state: CardState) {
    const binding = this.binding(state.data.sessionId)
    return (
      binding?.externalId === state.externalChatId &&
      binding.kind === state.kind &&
      (binding.threadId ?? undefined) === state.threadId
    )
  }

  click(event: LarkCardAction, id: string, choice: unknown): LarkCardResponse {
    const ignored = {
      toast: {
        type: 'info',
        content: 'This approval is unavailable or already resolved.',
      },
    } as const
    const state = this.store?.get<CardState>(prefix + id)
    const actor = event.operator?.open_id
    if (
      !state?.cardMessageId ||
      !actor ||
      this.stopped ||
      !this.ctx.resolveApproval ||
      event.context?.open_message_id !== state.cardMessageId ||
      event.context.open_chat_id !== state.externalChatId ||
      !this.active(state) ||
      (state.kind === 'direct' && !this.isOwner(actor))
    )
      return ignored
    const { data } = state
    const pending = this.ctx.getApproval?.(data.sessionId, id)
    if (pending?.status !== 'pending' || typeof choice !== 'string')
      return ignored
    const isQuestion = data.cardKind === 'decision'
    if (
      isQuestion
        ? !data.options.some((o) => o.id === choice)
        : choice !== 'approved' && choice !== 'denied'
    )
      return ignored
    try {
      this.ctx.resolveApproval(data.sessionId, {
        approvalId: id,
        decision: !isQuestion && choice === 'denied' ? 'denied' : 'approved',
        decidedBy: event.operator?.name?.trim() || `Lark (${actor})`,
        ...(isQuestion ? { optionId: choice } : {}),
      })
    } catch (error) {
      this.logger.warn(`[lark] Approval ${id} rejected: ${errorMessage(error)}`)
      return ignored
    }
    return { toast: { type: 'success', content: 'Decision recorded.' } }
  }

  reconcile(id?: string): void {
    if (this.stopped || !this.store) return
    if (!id) {
      for (const { value } of this.store.list<CardState>(prefix)) {
        if (value.patch === 'pending') this.reconcile(value.data.approvalId)
      }
      return
    }
    const key = prefix + id
    const state = this.store.get<CardState>(key)
    if (
      !state?.cardMessageId ||
      state.patch !== 'pending' ||
      this.inflight.has(id) ||
      !this.active(state)
    )
      return
    const approval = this.ctx.getApproval?.(state.data.sessionId, id)
    if (!approval || approval.status === 'pending') return
    if (state.nextRetryAt && state.nextRetryAt > Date.now()) {
      this.retryAt(state.nextRetryAt)
      return
    }
    if (state.attempts > retryDelays.length) {
      this.store.set(key, {
        ...state,
        patch: 'failed',
        error: state.error ?? 'Last patch attempt was interrupted',
      })
      return
    }
    const messageId = state.cardMessageId
    state.attempts++
    this.store.set(key, state)
    const task = Promise.resolve()
      .then(() => this.transport.patchCard(messageId, render(state, approval)))
      .then(() => {
        this.store?.set(key, {
          ...state,
          patch: 'patched',
          error: undefined,
          nextRetryAt: undefined,
        })
      })
      .catch((error) => {
        const delay = retryDelays[state.attempts - 1]
        state.error = errorMessage(error)
        state.patch = delay === undefined ? 'failed' : 'pending'
        state.nextRetryAt = delay === undefined ? undefined : Date.now() + delay
        this.store?.set(key, state)
        this.logger.warn(
          `[lark] Approval card ${id} patch ${state.attempts}: ${state.error}`,
        )
        if (state.nextRetryAt) this.retryAt(state.nextRetryAt)
      })
      .finally(() => this.inflight.delete(id))
    this.inflight.set(id, task)
  }

  async stop() {
    this.stopped = true
    await Promise.allSettled(this.inflight.values())
  }
}
