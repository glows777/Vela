import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'
import { reconcileMessagesById } from '../../shared/message-equal.ts'
import {
  blocksOfMessage,
  type DisplayMessage,
  mergeSpanDuration,
} from '../session/native-replies.ts'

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

function stepHasNonEmptyThinking(msg: Message): boolean {
  if (msg.blocks?.length) {
    return msg.blocks.some(
      (block) => block.type === 'thinking' && block.text.trim().length > 0,
    )
  }
  return Boolean(msg.thinking?.trim())
}

function collectStepToolIds(msg: Message, out: Set<string>): void {
  for (const block of msg.blocks ?? []) {
    if (block.type === 'tool') out.add(block.id)
  }
  for (const tool of msg.tools ?? []) {
    out.add(tool.id)
  }
}

function stepHasUnseenTool(
  msg: Message,
  seenToolIds: ReadonlySet<string>,
): boolean {
  for (const block of msg.blocks ?? []) {
    if (block.type === 'tool' && !seenToolIds.has(block.id)) return true
  }
  for (const tool of msg.tools ?? []) {
    if (!seenToolIds.has(tool.id)) return true
  }
  return false
}

/**
 * True when an assistant step concludes with a non-commentary final text reply.
 * Subsequent assistant messages carrying new work belong to a separate wakeup/turn
 * and must not merge into this turn or demote its final answer to commentary.
 */
function endsWithFinalAnswer(msg: Message): boolean {
  if (msg.blocks?.length) {
    for (let idx = msg.blocks.length - 1; idx >= 0; idx--) {
      const block = msg.blocks[idx]!
      if (block.type === 'image') continue
      if (block.type === 'text') {
        if (!block.text.trim()) continue
        return !block.commentary
      }
      return false
    }
    return false
  }
  return !msg.tools?.length && msg.text.trim().length > 0
}

/**
 * True when a step following a completed final answer carries only trailing
 * receipts for that same turn (e.g. a trailing image block or a status update
 * for an already-seen tool ID), with no new text, thinking, or tool calls.
 */
function isPureTrailingReceipt(
  msg: Message,
  seenToolIds: ReadonlySet<string>,
): boolean {
  return (
    !stepHasNonEmptyText(msg) &&
    !stepHasNonEmptyThinking(msg) &&
    !stepHasUnseenTool(msg, seenToolIds)
  )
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
 * so multi-step tool runs show one speaker header and fold cleanly into a flat step block.
 * When `previous` is passed, unchanged historical turns reuse their exact prior object
 * references (structural sharing) so `MessageView` `memo()` stays intact across updates.
 */
export function mergeHerdrAssistantTurns(
  messages: readonly Message[],
  previous?: readonly DisplayMessage[],
): DisplayMessage[] {
  const result: DisplayMessage[] = []
  let i = 0
  while (i < messages.length) {
    const first = messages[i]!
    if (first.role !== 'assistant') {
      result.push(first)
      i++
    } else {
      const seenToolIds = new Set<string>()
      collectStepToolIds(first, seenToolIds)
      let sealed = endsWithFinalAnswer(first)
      let j = i + 1
      while (j < messages.length && messages[j]!.role === 'assistant') {
        const next = messages[j]!
        if (sealed && !isPureTrailingReceipt(next, seenToolIds)) {
          break
        }
        collectStepToolIds(next, seenToolIds)
        if (!sealed && endsWithFinalAnswer(next)) {
          sealed = true
        }
        j++
      }
      result.push(
        j - i === 1 ? first : mergeAssistantSpan(messages.slice(i, j)),
      )
      i = j
    }
  }
  return previous && previous.length > 0
    ? reconcileMessagesById(previous, result)
    : result
}
