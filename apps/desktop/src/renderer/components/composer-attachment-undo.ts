/**
 * Bounded per-draft attachment removal undo stack (`Cmd+Z` / `Ctrl+Z` in Composer).
 * Strictly restores a removed attachment only while the Composer text matches the exact
 * text present at removal time, so native text undo always runs first when text was edited.
 */

import type { DraftFile } from './draft-files.ts'

export const MAX_ATTACHMENT_UNDO = 20

export type RemovedAttachmentEntry = {
  file: DraftFile
  index: number
  textAtRemoval: string
}

const undoStacks = new Map<string, RemovedAttachmentEntry[]>()

export function recordRemovedAttachment(
  draftKey: string,
  file: DraftFile,
  index: number,
  textAtRemoval: string,
): void {
  if (!file.ready || index < 0) return
  let stack = undoStacks.get(draftKey)
  if (!stack) {
    stack = []
    undoStacks.set(draftKey, stack)
  }
  stack.push({ file, index, textAtRemoval })
  if (stack.length > MAX_ATTACHMENT_UNDO) {
    stack.splice(0, stack.length - MAX_ATTACHMENT_UNDO)
  }
}

/**
 * Pops the latest removed attachment for `draftKey` ONLY when `currentText` still
 * matches `textAtRemoval`. Returns `null` when nothing is eligible so native text undo runs.
 */
export function popUndoableAttachment(
  draftKey: string,
  currentText: string,
): RemovedAttachmentEntry | null {
  const stack = undoStacks.get(draftKey)
  if (!stack || stack.length === 0) return null
  const top = stack[stack.length - 1]!
  if (top.textAtRemoval !== currentText) return null
  stack.pop()
  if (stack.length === 0) undoStacks.delete(draftKey)
  return top
}

export function clearAttachmentUndo(draftKey: string): void {
  undoStacks.delete(draftKey)
}

export function transferAttachmentUndo(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return
  const stack = undoStacks.get(fromKey)
  if (!stack?.length) return
  undoStacks.delete(fromKey)
  const target = undoStacks.get(toKey) ?? []
  const merged = [...target, ...stack]
  undoStacks.set(
    toKey,
    merged.length > MAX_ATTACHMENT_UNDO
      ? merged.slice(merged.length - MAX_ATTACHMENT_UNDO)
      : merged,
  )
}
