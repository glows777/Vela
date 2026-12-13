import { z } from 'zod'
import type { ExternalPeer, NativeEvents, NativeReport } from '../transport.ts'

const usage = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_creation_input_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
  output_tokens_details: z
    .object({ thinking_tokens: z.number().optional() })
    .optional(),
})
export function report(
  frame: Record<string, unknown>,
  model: string | undefined,
  baseline: number | undefined,
) {
  const data = usage.optional().parse(frame.usage)
  const total = z.number().nonnegative().optional().parse(frame.total_cost_usd)
  const increments = z
    .record(z.string(), z.object({ costUSD: z.number().nonnegative() }))
    .optional()
    .safeParse(frame.model_usage_since_last_result).data
  let amount: number | undefined
  if (increments && Object.keys(increments).length)
    amount = Object.values(increments).reduce(
      (sum, item) => sum + item.costUSD,
      0,
    )
  else if (total !== undefined && baseline !== undefined && total >= baseline)
    amount = total - baseline
  const cachedReadTokens = data?.cache_read_input_tokens ?? 0
  const cachedWriteTokens = data?.cache_creation_input_tokens ?? 0
  return {
    model,
    usage: data && {
      inputTokens: data.input_tokens,
      outputTokens: data.output_tokens,
      cachedReadTokens,
      cachedWriteTokens,
      totalTokens:
        data.input_tokens +
        data.output_tokens +
        cachedReadTokens +
        cachedWriteTokens,
      thoughtTokens: data.output_tokens_details?.thinking_tokens,
    },
    cost: amount === undefined ? undefined : { amount, currency: 'USD' },
  } satisfies NativeReport
}

const object = z.record(z.string(), z.unknown())
const blocks = z.array(object)
type Prompt = Parameters<ExternalPeer['prompt']>
export function stream(
  delta: Prompt[1],
  tool: Prompt[2],
  events?: NativeEvents,
) {
  let reasoning = false
  let after: string | undefined
  let model: string | undefined
  let messageId: string | undefined
  const text = new Map<number, string>()
  const thinking = new Map<number, string>()
  let blockIndex = 0
  let completedBlocks = 0
  const assistantIds = new Set<string>()
  let index = 0
  const tools = new Map<string, string>()
  function state(active: boolean) {
    if (reasoning === active) return
    reasoning = active
    events?.reasoning(active)
  }
  function emit(
    kind: 'text_delta' | 'thinking_delta',
    value: unknown,
    complete = false,
  ) {
    if (typeof value !== 'string' || !value) return
    const parts = kind === 'text_delta' ? text : thinking
    const previous = parts.get(blockIndex) ?? ''
    if (complete && !value.startsWith(previous)) return
    const part = complete ? value.slice(previous.length) : value
    if (!part) return
    state(kind === 'thinking_delta')
    parts.set(blockIndex, previous + part)
    delta(kind, part, index + blockIndex)
  }
  function partial(frame: Record<string, unknown>) {
    const event = object.parse(frame.event)
    if (event.type === 'message_start') {
      if (messageId) index += Math.max(blockIndex + 1, completedBlocks)
      messageId = z.string().parse(object.parse(event.message).id)
      blockIndex = completedBlocks = 0
      text.clear()
      thinking.clear()
    }
    if (typeof event.index === 'number') blockIndex = event.index
    if (frame.api_message_id && frame.api_message_id !== messageId) return
    if (event.type === 'content_block_start') {
      const block = object.parse(event.content_block)
      state(block.type === 'thinking' || block.type === 'redacted_thinking')
      if (block.type === 'text') emit('text_delta', block.text)
      if (block.type === 'thinking') emit('thinking_delta', block.thinking)
    }
    if (event.type === 'content_block_delta') {
      const part = object.parse(event.delta)
      if (part.type === 'text_delta') emit('text_delta', part.text)
      if (part.type === 'thinking_delta') {
        state(true)
        emit('thinking_delta', part.thinking)
      }
    }
    if (event.type === 'content_block_stop') {
      state(false)
    }
  }
  function message(frame: Record<string, unknown>) {
    const data = object.parse(frame.message)
    if (!Array.isArray(data.content)) return
    if (frame.type === 'assistant') {
      if (typeof frame.uuid === 'string') {
        if (assistantIds.has(frame.uuid)) return
        assistantIds.add(frame.uuid)
      }
      if (typeof data.model === 'string') model = data.model
      after = typeof frame.uuid === 'string' ? `after:${frame.uuid}` : undefined
    }
    for (const block of blocks.parse(data.content)) {
      if (frame.type === 'assistant') {
        blockIndex = completedBlocks++
        if (block.type === 'text') emit('text_delta', block.text, true)
        if (block.type === 'thinking')
          emit('thinking_delta', block.thinking, true)
        if (block.type === 'tool_use') {
          const id = z.string().parse(block.id)
          const name = z.string().parse(block.name)
          tools.set(id, name)
          tool?.({ id, name, input: block.input })
        }
      } else if (block.type === 'tool_result') {
        const id = z.string().parse(block.tool_use_id)
        const name = tools.get(id)
        if (name)
          tool?.({
            id,
            name,
            status: block.is_error ? 'failed' : 'completed',
            output: block.content,
          })
        tools.delete(id)
      }
    }
  }
  return {
    frame(frame: Record<string, unknown>) {
      if (frame.type === 'system' && frame.subtype === 'thinking_tokens')
        state(true)
      if (frame.type === 'stream_event') partial(frame)
      if (
        frame.type === 'assistant' ||
        (frame.type === 'user' && !frame.isReplay)
      )
        message(frame)
    },
    finish(result: unknown) {
      state(false)
      const emitted = [...text.values()].join('')
      const replyText = typeof result === 'string' ? result : emitted
      if (replyText.startsWith(emitted) && replyText.length > emitted.length)
        delta('text_delta', replyText.slice(emitted.length), index + blockIndex)
      return { model, after, replyText }
    },
    stop() {
      state(false)
    },
  }
}
