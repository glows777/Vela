/** The block id of the in-flight turn's reasoning, whose state the committed answer takes over. */
export const LIVE_THINKING_BLOCK = 'live'

/** Open state per block: a conversation's message id, or `LIVE_THINKING_BLOCK`. */
const openByBlock = new Map<string, boolean>()
/** Open state a block left behind for the block that replaces it, per conversation. */
const handoffs = new Map<
  string,
  { open: boolean; seq: number; epoch: number }
>()
/** The pending "the reader was on the reasoning toggle" claim of each conversation. */
const focusClaims = new Map<string, { seq: number; epoch: number }>()
/** Monotonic live reasoning epoch per conversation so older committed turns ignore later live handoffs. */
const liveEpochBySession = new Map<string, number>()
const listeners = new Set<() => void>()

/** How many blocks keep a reasoning state; the oldest is dropped first. */
const MAX_BLOCKS = 2000

let claimSeq = 0
let handoffSeq = 0

export function thinkingLiveEpoch(sessionId: string): number {
  return liveEpochBySession.get(sessionId) ?? 0
}

/**
 * Starts a new live reasoning epoch for `sessionId` and clears any unspent handoff/focus claim
 * left behind by a previous run.
 */
export function beginLiveThinkingEpoch(sessionId: string): number {
  const next = thinkingLiveEpoch(sessionId) + 1
  liveEpochBySession.delete(sessionId)
  liveEpochBySession.set(sessionId, next)
  if (liveEpochBySession.size > MAX_BLOCKS) {
    const oldest = liveEpochBySession.keys().next().value
    if (oldest !== undefined) liveEpochBySession.delete(oldest)
  }
  const dropped = handoffs.delete(sessionId) || focusClaims.delete(sessionId)
  if (dropped) notify()
  return next
}

const blockKey = (sessionId: string, blockId: string) =>
  `${sessionId}\u0000${blockId}`

function rememberOpen(sessionId: string, blockId: string, open: boolean): void {
  const key = blockKey(sessionId, blockId)
  openByBlock.delete(key)
  openByBlock.set(key, open)
  if (openByBlock.size <= MAX_BLOCKS) return
  const oldest = openByBlock.keys().next().value
  if (oldest !== undefined) openByBlock.delete(oldest)
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * Whether one reasoning block is open.
 *
 * One block, not one conversation: every turn draws its own reasoning, and a reader who opens a
 * turn's reasoning means that turn's. The state still outlives the block, because committing a
 * streamed answer replaces the live turn's block with the committed message's — the committed
 * block reads its own key, and takes the live block's state when that block goes away
 * (`handOffThinkingOpen` / `takeThinkingHandoff`), so an answer the reader opened does not collapse
 * under them and the keyboard focus is not dropped with the removed toggle.
 */
export function thinkingOpen(sessionId: string, blockId: string): boolean {
  return openByBlock.get(blockKey(sessionId, blockId)) ?? false
}

export function setThinkingOpen(
  sessionId: string,
  blockId: string,
  open: boolean,
): void {
  if (thinkingOpen(sessionId, blockId) === open) return
  // The reader is choosing again, so anything a removed block left for this conversation is stale.
  handoffs.delete(sessionId)
  rememberOpen(sessionId, blockId, open)
  notify()
}

export function subscribeThinkingOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Hands a block's open state to the block that replaces it: the live turn's reasoning goes away as
 * its answer commits, and the message is what the reader should still see open. Publishing only an
 * open block keeps a collapsed one from reopening anything, and the block's own state is forgotten
 * so the next run's reasoning starts collapsed, like every other turn.
 */
export function handOffThinkingOpen(
  sessionId: string,
  blockId: string,
  open: boolean,
): void {
  openByBlock.delete(blockKey(sessionId, blockId))
  if (!open) {
    if (handoffs.delete(sessionId)) notify()
    return
  }
  handoffSeq += 1
  handoffs.set(sessionId, {
    open,
    seq: handoffSeq,
    epoch: thinkingLiveEpoch(sessionId),
  })
  notify()
}

/**
 * Drops a handoff a conversation never spent: a run that failed or was interrupted can leave one
 * behind, and a later, unrelated turn must not adopt it. A new live reasoning block is the moment
 * that handoff can no longer belong to anything on screen.
 */
export function clearThinkingHandoff(sessionId: string): void {
  if (!handoffs.delete(sessionId)) return
  notify()
}

/** The pending handoff of a conversation as a number to watch, or `0` when there is none. */
export function thinkingHandoff(sessionId: string): number {
  return handoffs.get(sessionId)?.seq ?? 0
}

/** The live epoch that produced the pending handoff, or `-1` when none is pending. */
export function thinkingHandoffEpoch(sessionId: string): number {
  return handoffs.get(sessionId)?.epoch ?? -1
}

/**
 * Takes the pending handoff for this block, at most once, so a conversation's other turns stay as
 * they were and only the one that replaced the live reasoning adopts its state.
 */
export function takeThinkingHandoff(
  sessionId: string,
  blockId: string,
): boolean {
  const handoff = handoffs.get(sessionId)
  if (!handoff) return false
  handoffs.delete(sessionId)
  rememberOpen(sessionId, blockId, handoff.open)
  notify()
  return true
}

/**
 * Records that the reader was on a conversation's reasoning toggle, so the block that replaces it
 * can put the keyboard focus back instead of dropping it to the window. Recorded as soon as the
 * toggle is focused, because the block that replaces it may mount before this one is removed.
 */
export function claimThinkingFocus(sessionId: string): void {
  claimSeq += 1
  focusClaims.set(sessionId, {
    seq: claimSeq,
    epoch: thinkingLiveEpoch(sessionId),
  })
  if (focusClaims.size > MAX_BLOCKS) {
    const oldest = focusClaims.keys().next().value
    if (oldest !== undefined) focusClaims.delete(oldest)
  }
  notify()
}

/** Drops a claim the reader moved away from before any block replaced theirs. */
export function releaseThinkingFocus(sessionId: string): void {
  if (!focusClaims.delete(sessionId)) return
  notify()
}

/** The claim a block re-checks whenever it changes; `0` when there is nothing to take. */
export function thinkingFocusClaim(sessionId: string): number {
  return focusClaims.get(sessionId)?.seq ?? 0
}

/** The live epoch that produced the pending focus claim, or `-1` when none is pending. */
export function thinkingFocusEpoch(sessionId: string): number {
  return focusClaims.get(sessionId)?.epoch ?? -1
}

/** Takes the claim for a conversation, at most once, so focus is restored only to its own block. */
export function takeThinkingFocus(sessionId: string): boolean {
  if (!focusClaims.delete(sessionId)) return false
  notify()
  return true
}

/** Forgets every reasoning block's state (tests start from the collapsed default). */
export function resetThinkingState(): void {
  openByBlock.clear()
  handoffs.clear()
  focusClaims.clear()
  liveEpochBySession.clear()
}
