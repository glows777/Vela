const openBySession = new Map<string, boolean>()
/** The pending "the reader was on the reasoning toggle" claim of each conversation. */
const focusClaims = new Map<string, number>()
const listeners = new Set<() => void>()

/** How many conversations keep a reasoning state; the oldest is dropped first. */
const MAX_SESSIONS = 500

let claimSeq = 0

function rememberOpen(sessionId: string, open: boolean): void {
  openBySession.delete(sessionId)
  openBySession.set(sessionId, open)
  if (openBySession.size <= MAX_SESSIONS) return
  const oldest = openBySession.keys().next().value
  if (oldest !== undefined) openBySession.delete(oldest)
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * Whether a conversation's reasoning block is open.
 *
 * The state belongs to the conversation rather than to the block that draws it, because committing
 * a streamed answer unmounts the live turn and mounts the committed message: a block that kept
 * `open` in local state collapsed what the reader had opened, and the keyboard focus went with the
 * removed toggle. Sharing it per session carries the state across that handoff, keeps the live turn
 * and the message it became in step, and leaves every other conversation collapsed.
 */
export function thinkingOpen(sessionId: string): boolean {
  return openBySession.get(sessionId) ?? false
}

export function setThinkingOpen(sessionId: string, open: boolean): void {
  if (thinkingOpen(sessionId) === open) return
  rememberOpen(sessionId, open)
  notify()
}

export function subscribeThinkingOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Records that the reader was on a conversation's reasoning toggle, so the block that replaces it
 * can put the keyboard focus back instead of dropping it to the window. Recorded as soon as the
 * toggle is focused, because the block that replaces it may mount before this one is removed.
 */
export function claimThinkingFocus(sessionId: string): void {
  claimSeq += 1
  focusClaims.set(sessionId, claimSeq)
  if (focusClaims.size > MAX_SESSIONS) {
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
  return focusClaims.get(sessionId) ?? 0
}

/** Takes the claim for a conversation, at most once, so focus is restored only to its own block. */
export function takeThinkingFocus(sessionId: string): boolean {
  if (!focusClaims.delete(sessionId)) return false
  notify()
  return true
}

/** Forgets every conversation's reasoning state (tests start from the collapsed default). */
export function resetThinkingState(): void {
  openBySession.clear()
  focusClaims.clear()
}
