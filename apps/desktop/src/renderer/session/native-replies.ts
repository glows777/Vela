import type { Message, ReplyBlock } from '../../shared/bridge.ts'

export type DisplayMessage = Message & {
  parts?: Message[]
  mergedMessageIds?: string[]
}

type Reply = {
  parts: Map<string, Message>
  position: number
  anchor: Message
}

function hasContent(part: Message) {
  return Boolean(
    part.text.trim() ||
      part.thinking?.trim() ||
      part.tools?.length ||
      part.blocks?.some((block) => block.type === 'image'),
  )
}

export function blocksOfMessage(
  msg: Message,
  treatTextAsCommentary: boolean,
): ReplyBlock[] {
  if (msg.blocks?.length) {
    return treatTextAsCommentary
      ? msg.blocks.map((b) =>
          b.type === 'text' ? { ...b, commentary: true } : b,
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

export function mergeSpanDuration(
  span: readonly Message[],
  spanDuration: number | undefined,
): number | undefined {
  let sum = 0
  let count = 0
  for (const m of span) {
    if (
      m.durationMs !== undefined &&
      Number.isFinite(m.durationMs) &&
      m.durationMs >= 0
    ) {
      sum += m.durationMs
      count++
    }
  }
  if (count === span.length) return sum
  if (count > 0 && spanDuration !== undefined)
    return Math.max(sum, spanDuration)
  return count > 0 ? sum : spanDuration
}

function mergeConsecutiveRunSteps(
  rows: readonly DisplayMessage[],
): DisplayMessage[] {
  const result: DisplayMessage[] = []
  let i = 0
  while (i < rows.length) {
    const first = rows[i]!
    if (
      first.role !== 'assistant' ||
      !first.runId ||
      first.nativePart ||
      first.parts ||
      first.postedByApp ||
      first.sourceMessageId
    ) {
      result.push(first)
      i++
      continue
    }
    let j = i + 1
    while (j < rows.length) {
      const next = rows[j]!
      if (
        next.role !== 'assistant' ||
        next.runId !== first.runId ||
        next.nativePart ||
        next.parts ||
        next.postedByApp ||
        next.sourceMessageId
      ) {
        break
      }
      j++
    }
    if (j - i === 1) {
      result.push(first)
      i++
      continue
    }
    const span = rows.slice(i, j)
    const last = span.at(-1)!
    const hasRunningTool = span.some((m) =>
      m.tools?.some((t) => t.status === 'running' || t.status === 'pending'),
    )
    if (hasRunningTool || !last.text.trim()) {
      result.push(...span)
      i = j
      continue
    }
    const blocks = span.flatMap((m, idx) =>
      blocksOfMessage(m, idx < span.length - 1),
    )
    const tools = span.flatMap((m) => m.tools ?? [])
    const thinking = span
      .map((m) => m.thinking)
      .filter(Boolean)
      .join('\n\n')
    const startMs = Date.parse(first.createdAt)
    const endMs = Date.parse(last.createdAt)
    const spanDuration =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
        ? endMs - startMs
        : undefined
    const durationMs = mergeSpanDuration(span, spanDuration)
    result.push({
      ...last,
      mergedMessageIds: span.map((m) => m.id),
      blocks,
      ...(thinking ? { thinking } : {}),
      ...(tools.length ? { tools } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
    i = j
  }
  return result
}

/** Combine only in the view. The terminal receipt follows all inputs and owns the visible position. */
export function groupNativeReplies(rows: readonly Message[]): DisplayMessage[] {
  const groups = new Map<string, Reply>()
  const visible: (DisplayMessage | undefined)[] = []
  for (const [index, row] of rows.entries()) {
    if (row.role !== 'assistant' || !row.nativePart) {
      visible[index] = row
      continue
    }
    const key = JSON.stringify([row.sessionId, row.nativePart.runId])
    let group = groups.get(key)
    if (!group) {
      group = { parts: new Map(), position: index, anchor: row }
      groups.set(key, group)
    }
    if (group.parts.has(row.id)) continue
    group.parts.set(row.id, row)
    if (!group.anchor.nativePart?.final || row.nativePart.messageIds?.length) {
      group.position = index
      group.anchor = row
    }
  }
  for (const { parts, position, anchor } of groups.values()) {
    // Channel history already contains every covered body and tool exactly once.
    if (anchor.nativePart?.messageIds?.length || parts.size === 1) {
      if (hasContent(anchor)) visible[position] = anchor
      continue
    }
    const ordered = [...parts.values()].filter((part) => part !== anchor)
    ordered.push(anchor)
    if (!ordered.some(hasContent)) continue
    const tools = ordered.flatMap((part) => part.tools ?? [])
    const thinking = ordered
      .map((part) => part.thinking)
      .filter(Boolean)
      .join('\n\n')
    visible[position] = {
      ...anchor,
      parts: ordered,
      text: ordered
        .map((part) => part.text)
        .filter((text) => text.trim())
        .join('\n\n'),
      ...(thinking ? { thinking } : {}),
      ...(tools.length ? { tools } : {}),
    }
  }
  return mergeConsecutiveRunSteps(
    visible.filter((row): row is DisplayMessage => row !== undefined),
  )
}
