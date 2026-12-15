import type {
  Message,
  MessageToolCall,
  ReplyBlock,
  StreamEvent,
} from '../../shared/bridge.ts'

type Input = Extract<
  StreamEvent,
  { type: 'text_delta' | 'thinking_delta' | 'toolcall_end' | 'tool_started' }
>

/** Only a step owns indices. Execution-only calls have no index and stay in arrival order. */
export function updateBlocks(
  blocks: ReplyBlock[] = [],
  event: Input,
  driver?: string,
): ReplyBlock[] {
  const index = 'contentIndex' in event ? event.contentIndex : undefined
  // pi restarts contentIndex after each message. An execution-only call separates
  // those steps even if the driver commits only the final response.
  const start =
    driver === 'pi'
      ? blocks.findLastIndex(
          (b) => b.type === 'tool' && b.index === undefined,
        ) + 1
      : 0
  let block: ReplyBlock
  if ('toolCallId' in event) {
    block = { type: 'tool', id: event.toolCallId, index }
  } else {
    const type = event.type === 'text_delta' ? 'text' : 'thinking'
    const match =
      index === undefined
        ? blocks.length - 1
        : blocks.findIndex(
            (b, i) => i >= start && b.type === type && b.index === index,
          )
    const previous = blocks[match]
    if (previous?.type === type && previous.index === index) {
      return blocks.with(match, {
        ...previous,
        text: previous.text + event.delta,
      })
    }
    block = { type, text: event.delta, index }
  }
  const before =
    index === undefined
      ? -1
      : blocks.findIndex(
          (b, i) => i >= start && b.index !== undefined && b.index > index,
        )
  return before < 0 ? [...blocks, block] : blocks.toSpliced(before, 0, block)
}

/** A legacy history prefix can leave the entire current step or only a suffix. */
export function legacySuffix(
  blocks: ReplyBlock[] | undefined,
  text: string,
  thinking: string,
): ReplyBlock[] | undefined {
  const parts = blocks?.flatMap((b) => (b.type === 'text' ? [b] : []))
  if (
    text &&
    parts
      ?.map((b) => b.text)
      .join('')
      .trim() === text
  )
    return blocks
  const suffix: ReplyBlock[] = []
  if (thinking) suffix.push({ type: 'thinking', text: thinking })
  if (text) suffix.push({ type: 'text', text, index: parts?.at(-1)?.index })
  return suffix.length ? suffix : undefined
}

/** A committed call keeps its slot as execution events update that same run. */
export function patchCommittedTool(
  messages: Record<string, Message[]>,
  sessionId: string,
  runId: string,
  callId: string,
  update?: (tool: MessageToolCall) => MessageToolCall,
) {
  const list = messages[sessionId]
  if (!list) return
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]!
    if (!message.tools?.length || (message.runId && message.runId !== runId))
      continue
    const index = message.tools.findLastIndex((t) => t.id === callId)
    if (index < 0) continue
    if (!update) return messages
    const tools = message.tools.with(index, update(message.tools[index]!))
    return { ...messages, [sessionId]: list.with(i, { ...message, tools }) }
  }
}
