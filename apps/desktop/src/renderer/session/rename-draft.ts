/**
 * The rename in progress, kept per session instead of inside the view that shows it.
 *
 * The project and Quick chat pages mount `SessionView` under `key={sessionId}`, so a session-list
 * refresh that resolves another session for the page — or none of them for a moment — destroys the
 * view. A draft held in that view's state went with it: the field disappeared and the typed name
 * was lost (#631). One form is open at a time, so a single entry carries the session it belongs to
 * and its text; submitting renames that session, not whichever one the page shows when it lands.
 */
export type RenameDraft = { sessionId: string; name: string }

let open: RenameDraft | undefined

/** The draft to show for this session, or undefined while its form is closed. */
export function renameDraftFor(sessionId: string): RenameDraft | undefined {
  return open?.sessionId === sessionId ? open : undefined
}

/** Opens the form on a session, discarding a draft left open on another one. */
export function openRenameDraft(sessionId: string, name: string) {
  open = { sessionId, name }
}

/** Keeps the text as it is typed, so a remount shows what was there. */
export function editRenameDraft(sessionId: string, name: string) {
  if (open?.sessionId === sessionId) open = { ...open, name }
}

/** Closes the form and hands back what it held: the session it was opened on, and its text. */
export function takeRenameDraft(): RenameDraft | undefined {
  const draft = open
  open = undefined
  return draft
}
