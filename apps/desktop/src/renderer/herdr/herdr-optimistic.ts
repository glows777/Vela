/** Optimistic launch/sent user message queue for Herdr structured transcripts. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrMessageAttachment } from '../conversation-chrome/attachment-chips.tsx'

export type OptimisticUserEntry = {
  id: string
  text: string
  attachments?: readonly HerdrMessageAttachment[]
  createdAt: string
  /** ID of the last persisted user message present when queued (`null` if empty). */
  anchorUserId: string | null
  /** 1-based ordinal among optimistic sends queued after `anchorUserId`. */
  expectedAfterAnchor: number
}

function makeLaunchOptimistic(
  address: string,
  text?: string | null,
): OptimisticUserEntry[] {
  const trimmed = text?.trim()
  if (!trimmed) return []
  return [
    {
      id: `pending:launch:${address}`,
      text: trimmed,
      createdAt: new Date().toISOString(),
      anchorUserId: null,
      expectedAfterAnchor: 1,
    },
  ]
}

function countUserMessagesAfter(
  userMessages: readonly Message[],
  anchorUserId: string | null,
): number {
  if (anchorUserId === null) return userMessages.length
  const anchorIdx = userMessages.findIndex((m) => m.id === anchorUserId)
  if (anchorIdx < 0) return userMessages.length
  return userMessages.length - 1 - anchorIdx
}

/** Filters out optimistic user entries once persisted user messages after their tail anchor catch up. */
export function filterPendingOptimisticEntries(
  entries: readonly OptimisticUserEntry[],
  boundMessages: readonly Message[] | undefined,
): OptimisticUserEntry[] {
  if (entries.length === 0) return []
  const userMessages = (boundMessages ?? []).filter((m) => m.role === 'user')
  return entries.filter(
    (entry) =>
      countUserMessagesAfter(userMessages, entry.anchorUserId) <
      entry.expectedAfterAnchor,
  )
}

/** Queues a new optimistic user message anchored to the current tail user message ID. */
export function enqueueOptimisticEntry(
  prev: readonly OptimisticUserEntry[],
  boundMessages: readonly Message[] | undefined,
  entry: {
    id: string
    text: string
    attachments?: readonly HerdrMessageAttachment[]
    createdAt: string
  },
): OptimisticUserEntry[] {
  const active = filterPendingOptimisticEntries(prev, boundMessages)
  const userMessages = (boundMessages ?? []).filter((m) => m.role === 'user')
  const anchorUserId = userMessages.at(-1)?.id ?? null
  const sameAnchorCount = active.filter(
    (item) => item.anchorUserId === anchorUserId,
  ).length
  return [
    ...active,
    {
      ...entry,
      anchorUserId,
      expectedAfterAnchor: sameAnchorCount + 1,
    },
  ]
}

/** Removes a failed optimistic entry and shifts later same-anchor concurrent entries down by 1. */
export function rollbackOptimisticEntry(
  prev: readonly OptimisticUserEntry[],
  id: string,
): OptimisticUserEntry[] {
  const idx = prev.findIndex((entry) => entry.id === id)
  if (idx < 0) return [...prev]
  const removed = prev[idx]!
  const out: OptimisticUserEntry[] = []
  for (let i = 0; i < prev.length; i++) {
    if (i === idx) continue
    const item = prev[i]!
    if (i > idx && item.anchorUserId === removed.anchorUserId) {
      out.push({
        ...item,
        expectedAfterAnchor: Math.max(1, item.expectedAfterAnchor - 1),
      })
    } else {
      out.push(item)
    }
  }
  return out
}

/** Tracks optimistic launch/sent user messages until the bound transcript catches up. */
export function useOptimisticHerdrMessages(
  address: string,
  boundMessages: readonly Message[] | undefined,
  initialPendingMessage?: string | null,
): {
  messages: Message[]
  attachmentsById: ReadonlyMap<string, readonly HerdrMessageAttachment[]>
  enqueue: (
    text: string,
    attachments?: readonly HerdrMessageAttachment[],
  ) => string
  rollback: (id: string) => void
} {
  const [entries, setEntries] = useState<OptimisticUserEntry[]>(() =>
    makeLaunchOptimistic(address, initialPendingMessage),
  )
  const [trackedAddress, setTrackedAddress] = useState(address)
  const seqRef = useRef(0)

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setEntries(makeLaunchOptimistic(address, initialPendingMessage))
  }

  const boundMessagesRef = useRef(boundMessages)
  boundMessagesRef.current = boundMessages

  const visible = useMemo(
    () => filterPendingOptimisticEntries(entries, boundMessages),
    [entries, boundMessages],
  )
  const messages = useMemo<Message[]>(
    () =>
      visible.map((entry) => ({
        id: entry.id,
        sessionId: address,
        role: 'user',
        text: entry.text,
        createdAt: entry.createdAt,
      })),
    [visible, address],
  )
  const attachmentsById = useMemo<
    ReadonlyMap<string, readonly HerdrMessageAttachment[]>
  >(() => {
    const map = new Map<string, readonly HerdrMessageAttachment[]>()
    for (const entry of visible) {
      if (entry.attachments?.length) map.set(entry.id, entry.attachments)
    }
    return map
  }, [visible])

  useEffect(() => {
    if (visible.length !== entries.length) {
      setEntries(visible)
    }
  }, [visible, entries.length])

  const enqueue = useCallback(
    (text: string, attachments?: readonly HerdrMessageAttachment[]): string => {
      const id = `pending:send:${address}:${++seqRef.current}`
      setEntries((prev) =>
        enqueueOptimisticEntry(prev, boundMessagesRef.current, {
          id,
          text,
          ...(attachments?.length ? { attachments } : {}),
          createdAt: new Date().toISOString(),
        }),
      )
      return id
    },
    [address],
  )

  const rollback = useCallback((id: string) => {
    setEntries((prev) => rollbackOptimisticEntry(prev, id))
  }, [])

  return { messages, attachmentsById, enqueue, rollback }
}
