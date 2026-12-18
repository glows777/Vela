/**
 * Structural equality and reference-stabilization helpers for parsed Herdr
 * transcript messages so unchanged historical messages preserve object identity
 * across incremental `tail()` and `loadEarlier()` updates.
 */

import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'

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
    if (x.input !== y.input) {
      if (
        typeof x.input !== 'object' ||
        typeof y.input !== 'object' ||
        x.input === null ||
        y.input === null ||
        JSON.stringify(x.input) !== JSON.stringify(y.input)
      ) {
        return false
      }
    }
    if (x.resultBlocks !== y.resultBlocks) {
      if (
        !x.resultBlocks ||
        !y.resultBlocks ||
        x.resultBlocks.length !== y.resultBlocks.length ||
        JSON.stringify(x.resultBlocks) !== JSON.stringify(y.resultBlocks)
      ) {
        return false
      }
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

function messagesStructurallyEqual(a: Message, b: Message): boolean {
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
    toolsEqual(a.tools, b.tools) &&
    blocksEqual(a.blocks, b.blocks) &&
    (a.images === b.images ||
      JSON.stringify(a.images) === JSON.stringify(b.images))
  )
}

/** Reuses prior `Message` object references for structurally unchanged messages. */
export function stabilizeParsedMessages(
  prev: readonly Message[],
  next: Message[],
): Message[] {
  if (prev.length === 0 || next.length === 0) return next
  const prevById = new Map<string, Message>()
  for (const msg of prev) prevById.set(msg.id, msg)
  let changed = prev.length !== next.length
  const out = new Array<Message>(next.length)
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i]!
    const existing = prevById.get(candidate.id)
    if (existing && messagesStructurallyEqual(existing, candidate)) {
      out[i] = existing
      if (prev[i] !== existing) changed = true
    } else {
      out[i] = candidate
      changed = true
    }
  }
  return changed ? out : (prev as Message[])
}
