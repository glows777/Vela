/**
 * Shared empty-Composer keyboard control and `1500ms` typing/mount guard (`ux1TypingGuard`)
 * for both `HerdrApprovalCard` and `ApprovalCard`.
 */

import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'

export const APPROVAL_TYPING_GUARD_MS = 1_500

const lastTypedByDraftKey = new Map<string, number>()

/** Records the timestamp of user typing/editing in the Composer for `draftKey`. */
export function recordComposerTyped(draftKey: string, now = Date.now()): void {
  if (!draftKey) return
  lastTypedByDraftKey.set(draftKey, now)
}

/** Returns the last recorded typing timestamp for `draftKey`, or `0` if never typed. */
export function getComposerLastTypedAt(draftKey: string | undefined): number {
  if (!draftKey) return 0
  return lastTypedByDraftKey.get(draftKey) ?? 0
}

/** Clears stored typing timestamps (intended for tests). */
export function resetComposerTypedAt(draftKey?: string): void {
  if (draftKey) {
    lastTypedByDraftKey.delete(draftKey)
  } else {
    lastTypedByDraftKey.clear()
  }
}

/**
 * True when shortcuts must be suppressed because the user typed in Composer or the
 * approval prompt appeared within the last `guardMs` (`1500ms`).
 */
export function isApprovalShortcutGuarded(params: {
  now: number
  lastTypedAt: number
  shownAt: number
  guardMs?: number
}): boolean {
  const guardMs = params.guardMs ?? APPROVAL_TYPING_GUARD_MS
  if (params.lastTypedAt > 0 && params.now - params.lastTypedAt < guardMs) {
    return true
  }
  if (params.shownAt > 0 && params.now - params.shownAt < guardMs) {
    return true
  }
  return false
}

export type ApprovalKeyEventLike = {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  defaultPrevented: boolean
  isComposing: boolean
  keyCode?: number
}

export type ApprovalKeyMatchContext = {
  inEmptyComposer: boolean
  slashMenuOpen: boolean
  hasReplyQuote?: boolean
  hasOpenModal: boolean
  inlineEditing: boolean
  guarded: boolean
  busy: boolean
  kbMoved: boolean
  activeOptionIsCheckbox: boolean
  canCancel: boolean
}

export type ApprovalKeyAction =
  | { type: 'digit'; digit: number }
  | { type: 'move'; step: -1 | 1 }
  | { type: 'confirm' }
  | { type: 'toggle' }
  | { type: 'cancel' }

/**
 * Pure keyboard shortcut classifier for approval/question cards when the Composer is empty:
 * - `1-9`: select numbered choice
 * - `ArrowUp` / `ArrowDown`: move option highlight
 * - `Enter`: confirm ONLY after `ArrowUp`/`ArrowDown` moved selection (`kbMoved === true`)
 * - `Space`: toggle checkbox ONLY after `ArrowUp`/`ArrowDown` moved selection onto a checkbox
 * - `Escape`: cancel/dismiss when cancelable
 */
export function matchApprovalKeyAction(
  event: ApprovalKeyEventLike,
  ctx: ApprovalKeyMatchContext,
): ApprovalKeyAction | null {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.key === 'Process' ||
    event.keyCode === 229 ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    ctx.hasOpenModal ||
    ctx.slashMenuOpen ||
    ctx.inlineEditing ||
    ctx.busy ||
    ctx.guarded ||
    !ctx.inEmptyComposer
  ) {
    return null
  }

  if (event.key === 'ArrowUp') return { type: 'move', step: -1 }
  if (event.key === 'ArrowDown') return { type: 'move', step: 1 }
  if (event.key === 'Enter') {
    return ctx.kbMoved ? { type: 'confirm' } : null
  }
  if (event.key === ' ') {
    return ctx.kbMoved && ctx.activeOptionIsCheckbox ? { type: 'toggle' } : null
  }
  if (event.key === 'Escape') {
    return ctx.canCancel && !ctx.hasReplyQuote ? { type: 'cancel' } : null
  }
  if (event.key.length === 1 && event.key >= '1' && event.key <= '9') {
    return { type: 'digit', digit: Number.parseInt(event.key, 10) }
  }
  return null
}

/** Inspects DOM focus target to check if the user is inside an empty scoped Composer. */
export function inspectComposerKeyTarget(
  target: EventTarget | null,
  draftKey?: string,
): {
  inEmptyComposer: boolean
  slashMenuOpen: boolean
  hasReplyQuote: boolean
  activeDraftKey?: string
} {
  if (!(target instanceof HTMLTextAreaElement)) {
    return {
      inEmptyComposer: false,
      slashMenuOpen: false,
      hasReplyQuote: false,
    }
  }
  const targetDraft = target.dataset.draft
  if (!targetDraft) {
    return {
      inEmptyComposer: false,
      slashMenuOpen: false,
      hasReplyQuote: false,
    }
  }
  if (draftKey && targetDraft !== draftKey) {
    return {
      inEmptyComposer: false,
      slashMenuOpen: false,
      hasReplyQuote: false,
    }
  }
  const slashMenuOpen = Boolean(
    target.closest(
      '[data-slash-open="true"], [data-mention-open="true"], [data-stash-open="true"]',
    ),
  )
  const hasReplyQuote = Boolean(
    target.closest('[data-reply-quote="true"]') ||
      target.form?.querySelector('[data-reply-quote="true"]'),
  )
  return {
    inEmptyComposer: target.value.trim() === '',
    slashMenuOpen,
    hasReplyQuote,
    activeDraftKey: targetDraft,
  }
}

/** True when any modal dialog, sheet, or native popover blocks approval shortcuts. */
export function hasOpenApprovalModal(): boolean {
  if (overlayStack.isBlocked() || hasUnmanagedOpenDialog()) return true
  if (typeof document === 'undefined') return false
  return Boolean(document.querySelector('[popover]:popover-open'))
}
