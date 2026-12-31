/**
 * Pure structural equality and reference-stabilization helpers for desktop
 * transcript messages (`Message` and merged `DisplayMessage` rows). Shared across
 * main-process tail parsing and renderer transcript caching/turn merging so
 * unchanged historical turns preserve object identity for `React.memo`.
 */

import type { Message } from './bridge.ts'
import type { CanonicalTurn } from './herdr-canonical.ts'
import { isEqualJson, reconcileKeyedArray } from './structural-reconcile.ts'

export type ComparableMessage = Message & {
  mergedMessageIds?: readonly string[]
}

/** Deep structural equality check across all persisted and merged message fields. */
export function messagesStructurallyEqual(
  a: ComparableMessage,
  b: ComparableMessage,
): boolean {
  return isEqualJson(a, b)
}

const messageIdOf = (m: ComparableMessage) => m.id
const turnIdOf = (t: { id: string }) => t.id

/**
 * Reuses prior message object references by `id` whenever structurally unchanged,
 * and returns `prev` itself if every element and position matches identically.
 */
export function reconcileMessagesById<T extends ComparableMessage>(
  prev: readonly T[],
  next: T[],
): T[] {
  if (prev.length === 0 || next.length === 0) return next
  return reconcileKeyedArray(prev, next, messageIdOf)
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
  if (prev.length === 0 || next.length === 0) return next
  return reconcileKeyedArray(prev, next, turnIdOf)
}
