import type { ComposerAttachment } from '../../shared/bridge.ts'

/** Unsent text and attachments per conversation, so switching away and back keeps drafts. */
export const drafts = new Map<string, string>()
export const attachmentDrafts = new Map<string, ComposerAttachment[]>()

export function hasSessionDraft(id: string) {
  const key = `session:${id}`
  return Boolean(drafts.get(key)?.trim() || attachmentDrafts.get(key)?.length)
}

export function seedComposerDraft(key: string, text: string) {
  drafts.set(key, text)
}

export function discardComposerDraft(key: string) {
  drafts.delete(key)
  attachmentDrafts.delete(key)
}
