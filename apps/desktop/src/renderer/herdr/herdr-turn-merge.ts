import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'
import type { DisplayMessage } from '../session/native-replies.ts'

const TOOL_STATUS_RANK: Readonly<Record<MessageToolCall['status'], number>> = {
  pending: 0,
  running: 1,
  done: 2,
  error: 2,
}

function stepHasNonEmptyText(msg: Message): boolean {
  if (msg.blocks?.length) {
    return msg.blocks.some(
      (block) => block.type === 'text' && block.text.trim().length > 0,
    )
  }
  return msg.text.trim().length > 0
}

function blocksOfMessage(
  msg: Message,
  treatTextAsCommentary: boolean,
): ReplyBlock[] {
  if (msg.blocks?.length) {
    return treatTextAsCommentary
      ? msg.blocks.map((block) =>
          block.type === 'text' ? { ...block, commentary: true } : block,
        )
      : [...msg.blocks]
  }
  const out: ReplyBlock[] = []
  if (msg.thinking?.trim()) out.push({ type: 'thinking', text: msg.thinking })
  if (msg.text.trim() && treatTextAsCommentary) {
    out.push({ type: 'text', text: msg.text, commentary: true })
  }
  if (msg.tools?.length) {
    for (const tool of msg.tools) out.push({ type: 'tool', id: tool.id })
  }
  if (msg.text.trim() && !treatTextAsCommentary) {
    out.push({ type: 'text', text: msg.text })
  }
  return out
}

function mergeSpanDuration(
  span: readonly Message[],
  spanDuration: number | undefined,
): number | undefined {
  let sum = 0
  let count = 0
  for (const msg of span) {
    if (
      msg.durationMs !== undefined &&
      Number.isFinite(msg.durationMs) &&
      msg.durationMs >= 0
    ) {
      sum += msg.durationMs
      count++
    }
  }
  if (count === span.length) return sum
  if (count > 0 && spanDuration !== undefined) {
    return Math.max(sum, spanDuration)
  }
  return count > 0 ? sum : spanDuration
}

function mergeAssistantSpan(span: readonly Message[]): DisplayMessage {
  const first = span[0]!
  const last = span.at(-1)!

  const toolIndex = new Map<string, number>()
  const tools: MessageToolCall[] = []
  for (const msg of span) {
    for (const tool of msg.tools ?? []) {
      const existingIdx = toolIndex.get(tool.id)
      if (existingIdx === undefined) {
        toolIndex.set(tool.id, tools.length)
        tools.push(tool)
      } else {
        const existing = tools[existingIdx]!
        if (TOOL_STATUS_RANK[tool.status] > TOOL_STATUS_RANK[existing.status]) {
          const input = tool.input ?? existing.input
          tools[existingIdx] = {
            ...existing,
            ...tool,
            ...(input !== undefined ? { input } : {}),
          }
        }
      }
    }
  }

  const seenToolIds = new Set<string>()
  const stepHasNewTool = span.map((msg) => {
    let added = false
    for (const block of msg.blocks ?? []) {
      if (block.type === 'tool' && !seenToolIds.has(block.id)) {
        seenToolIds.add(block.id)
        added = true
      }
    }
    for (const tool of msg.tools ?? []) {
      if (!seenToolIds.has(tool.id)) {
        seenToolIds.add(tool.id)
        added = true
      }
    }
    return added
  })

  const hasLaterTextOrTool = new Array<boolean>(span.length).fill(false)
  let seenLater = false
  for (let idx = span.length - 1; idx >= 0; idx--) {
    hasLaterTextOrTool[idx] = seenLater
    if (stepHasNonEmptyText(span[idx]!) || stepHasNewTool[idx]) {
      seenLater = true
    }
  }

  let nextImageIndex = 0
  const seenToolBlocks = new Set<string>()
  const blocks: ReplyBlock[] = []
  for (let idx = 0; idx < span.length; idx++) {
    const msg = span[idx]!
    const stepBlocks = blocksOfMessage(msg, hasLaterTextOrTool[idx]!)
    for (const block of stepBlocks) {
      if (block.type === 'tool') {
        if (seenToolBlocks.has(block.id)) continue
        seenToolBlocks.add(block.id)
        blocks.push(block)
      } else if (block.type === 'image') {
        blocks.push({ ...block, index: nextImageIndex++ })
      } else {
        blocks.push(block)
      }
    }
  }

  let text = ''
  for (let idx = span.length - 1; idx >= 0; idx--) {
    const candidate = span[idx]!.text
    if (candidate.trim()) {
      text = candidate
      break
    }
  }

  const thinking = span
    .map((msg) => msg.thinking)
    .filter((value): value is string => Boolean(value?.trim()))
    .join('\n\n')

  const createdAt =
    first.createdAt || span.find((msg) => msg.createdAt)?.createdAt || ''
  const lastCreatedAt =
    last.createdAt || span.findLast((msg) => msg.createdAt)?.createdAt || ''
  const startMs = Date.parse(createdAt)
  const endMs = Date.parse(lastCreatedAt)
  const spanDuration =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? endMs - startMs
      : undefined
  const durationMs = mergeSpanDuration(span, spanDuration)

  const {
    blocks: _blocks,
    thinking: _thinking,
    tools: _tools,
    durationMs: _durationMs,
    ...base
  } = first

  // Keeps first.id so live-appended steps never remount TurnRollup; `mergedMessageIds`
  // is emitted as `data-reading-ids` so `Conversation.restore()` keeps reading anchors
  // stable when an earlier page prepends steps into a page-split assistant turn.
  return {
    ...base,
    createdAt,
    text,
    mergedMessageIds: span.map((msg) => msg.id),
    ...(blocks.length > 0 ? { blocks } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

/**
 * Merge consecutive assistant steps in a Herdr transcript into a single display turn
 * so multi-step tool runs show one speaker header and fold cleanly into `TurnRollup`.
 */
export function mergeHerdrAssistantTurns(
  messages: readonly Message[],
): DisplayMessage[] {
  const result: DisplayMessage[] = []
  let i = 0
  while (i < messages.length) {
    const first = messages[i]!
    if (first.role !== 'assistant') {
      result.push(first)
      i++
      continue
    }
    let j = i + 1
    while (j < messages.length && messages[j]!.role === 'assistant') {
      j++
    }
    if (j - i === 1) {
      result.push(first)
      i++
      continue
    }
    result.push(mergeAssistantSpan(messages.slice(i, j)))
    i = j
  }
  return result
}
