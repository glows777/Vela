import type { Message } from '../../shared/bridge.ts'

export type DisplayMessage = Message & { parts?: Message[] }

type Reply = {
  parts: Map<string, Message>
  position: number
  anchor: Message
}

function hasContent(part: Message) {
  return Boolean(
    part.text.trim() || part.thinking?.trim() || part.tools?.length,
  )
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
  return visible.filter((row): row is DisplayMessage => row !== undefined)
}
