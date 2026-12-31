/**
 * Pure structural equality and reference-stabilization helpers for desktop
 * transcript messages (`Message` and merged `DisplayMessage` rows). Shared across
 * main-process tail parsing and renderer transcript caching/turn merging so
 * unchanged historical turns preserve object identity for `React.memo`.
 */

import type { Message, MessageToolCall, ReplyBlock } from './bridge.ts'
import type { CanonicalTurn } from './herdr-canonical.ts'

export type ComparableMessage = Message & {
  mergedMessageIds?: readonly string[]
}

function isEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object'
  ) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    for (let i = 0; i < a.length; i++) {
      if (!isEqualJson(a[i], b[i])) return false
    }
    return true
  }
  const aRec = a as Record<string, unknown>
  const bRec = b as Record<string, unknown>
  const aKeys = Object.keys(aRec)
  const bKeys = Object.keys(bRec)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.hasOwn(bRec, key) || !isEqualJson(aRec[key], bRec[key])) {
      return false
    }
  }
  return true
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
      x.output !== y.output ||
      !isEqualJson(x.input, y.input) ||
      !isEqualJson(x.resultBlocks, y.resultBlocks) ||
      !isEqualJson(x.mcpApp, y.mcpApp)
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
      if (x.id !== y.id || x.index !== y.index) return false
    } else if (
      (x.type === 'text' || x.type === 'thinking') &&
      (y.type === 'text' || y.type === 'thinking')
    ) {
      if (
        x.text !== y.text ||
        x.index !== y.index ||
        x.commentary !== y.commentary
      ) {
        return false
      }
    } else if (x.type === 'image' && y.type === 'image') {
      if (x.index !== y.index || !isEqualJson(x.image, y.image)) {
        return false
      }
    }
  }
  return true
}

/** Deep structural equality check across all persisted and merged message fields. */
export function messagesStructurallyEqual(
  a: ComparableMessage,
  b: ComparableMessage,
): boolean {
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
    a.clientMessageId === b.clientMessageId &&
    a.sourceMessageId === b.sourceMessageId &&
    a.sourceRunId === b.sourceRunId &&
    stringArraysEqual(a.clientMessageIds, b.clientMessageIds) &&
    stringArraysEqual(a.mergedMessageIds, b.mergedMessageIds) &&
    toolsEqual(a.tools, b.tools) &&
    blocksEqual(a.blocks, b.blocks) &&
    isEqualJson(a.images, b.images) &&
    isEqualJson(a.nativePart, b.nativePart)
  )
}

function reconcileById<T>(
  prev: readonly T[],
  next: T[],
  getId: (item: T) => string,
  isEqual: (a: T, b: T) => boolean,
): T[] {
  if (prev.length === 0 || next.length === 0) return next
  const prevById = new Map<string, T>()
  for (const item of prev) prevById.set(getId(item), item)

  let identicalArray = prev.length === next.length
  let reusedAny = false
  const merged = new Array<T>(next.length)
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i]!
    const existing = prevById.get(getId(candidate))
    if (existing && isEqual(existing, candidate)) {
      merged[i] = existing
      reusedAny = true
      if (identicalArray && prev[i] !== existing) {
        identicalArray = false
      }
    } else {
      merged[i] = candidate
      identicalArray = false
    }
  }

  if (identicalArray) return prev as T[]
  return reusedAny ? merged : next
}

/**
 * Reuses prior message object references by `id` whenever structurally unchanged,
 * and returns `prev` itself if every element and position matches identically.
 */
export function reconcileMessagesById<T extends ComparableMessage>(
  prev: readonly T[],
  next: T[],
): T[] {
  return reconcileById(prev, next, (m) => m.id, messagesStructurallyEqual)
}

function canonicalTurnsStructurallyEqual<T extends ComparableMessage>(
  a: CanonicalTurn<T>,
  b: CanonicalTurn<T>,
): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.displayText === b.displayText &&
    a.plainPreview === b.plainPreview &&
    stringArraysEqual(a.mergedMessageIds, b.mergedMessageIds) &&
    messagesStructurallyEqual(a.message, b.message) &&
    isEqualJson(a.segments, b.segments) &&
    isEqualJson(a.displaySegments, b.displaySegments)
  )
}

/**
 * Reuses prior `CanonicalTurn` object references by `id` whenever structurally
 * unchanged so streaming transcript updates preserve O(1) immutable identity
 * across historical turns without `JSON.stringify`.
 */
export function reconcileCanonicalTurnsById<T extends ComparableMessage>(
  prev: readonly CanonicalTurn<T>[],
  next: CanonicalTurn<T>[],
): CanonicalTurn<T>[] {
  return reconcileById(prev, next, (t) => t.id, canonicalTurnsStructurallyEqual)
}
