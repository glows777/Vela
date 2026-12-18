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

function stringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function toolsEqual(
  a: readonly MessageToolCall[] | undefined,
  b: readonly MessageToolCall[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.status !== y.status ||
      x.isError !== y.isError ||
      x.durationMs !== y.durationMs ||
      x.output !== y.output
    ) {
      return false
    }
    if (
      x.input !== y.input &&
      JSON.stringify(x.input) !== JSON.stringify(y.input)
    ) {
      return false
    }
    if (
      x.resultBlocks !== y.resultBlocks &&
      JSON.stringify(x.resultBlocks) !== JSON.stringify(y.resultBlocks)
    ) {
      return false
    }
  }
  return true
}

function blocksEqual(
  a: readonly ReplyBlock[] | undefined,
  b: readonly ReplyBlock[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x.type !== y.type) return false
    if (x.type === 'tool' && y.type === 'tool') {
      if (x.id !== y.id) return false
    } else if (x.type === 'thinking' && y.type === 'thinking') {
      if (x.text !== y.text || x.index !== y.index) return false
    } else if (x.type === 'text' && y.type === 'text') {
      if (
        x.text !== y.text ||
        x.index !== y.index ||
        x.commentary !== y.commentary
      ) {
        return false
      }
    } else if (x.type === 'image' && y.type === 'image') {
      if (
        x.index !== y.index ||
        JSON.stringify(x.image) !== JSON.stringify(y.image)
      ) {
        return false
      }
    }
  }
  return true
}

function displayMessagesEqual(a: DisplayMessage, b: DisplayMessage): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.sessionId === b.sessionId &&
    a.role === b.role &&
    a.text === b.text &&
    a.thinking === b.thinking &&
    a.createdAt === b.createdAt &&
    a.durationMs === b.durationMs &&
    a.runId === b.runId &&
    a.senderName === b.senderName &&
    a.postedByApp === b.postedByApp &&
    stringArraysEqual(a.mergedMessageIds, b.mergedMessageIds) &&
    toolsEqual(a.tools, b.tools) &&
    blocksEqual(a.blocks, b.blocks) &&
    (a.images === b.images ||
      JSON.stringify(a.images) === JSON.stringify(b.images))
  )
}

/**
 * Merge consecutive assistant steps in a Herdr transcript into a single display turn
 * so multi-step tool runs show one speaker header and fold cleanly into a flat step block.
 * When `previous` is passed, unchanged historical turns reuse their exact prior object
 * references (structural sharing) so `MessageView` `memo()` stays intact across updates.
 */
export function mergeHerdrAssistantTurns(
  messages: readonly Message[],
  previous?: readonly DisplayMessage[],
): DisplayMessage[] {
  const prevById =
    previous && previous.length > 0
      ? new Map(previous.map((msg) => [msg.id, msg]))
      : null
  const result: DisplayMessage[] = []
  let i = 0
  while (i < messages.length) {
    const first = messages[i]!
    let next: DisplayMessage
    if (first.role !== 'assistant') {
      next = first
      i++
    } else {
      let j = i + 1
      while (j < messages.length && messages[j]!.role === 'assistant') {
        j++
      }
      if (j - i === 1) {
        next = first
      } else {
        next = mergeAssistantSpan(messages.slice(i, j))
      }
      i = j
    }
    const existing = prevById?.get(next.id)
    result.push(
      existing && displayMessagesEqual(existing, next) ? existing : next,
    )
  }
  if (
    previous &&
    previous.length === result.length &&
    result.every((item, idx) => item === previous[idx])
  ) {
    return previous as DisplayMessage[]
  }
  return result
}
