import type { Session } from '../../shared/bridge.ts'
import type { SessionBranchInfo } from '../../shared/session-branching.ts'
import {
  cancelPendingSend,
  composerDraft,
  discardComposerDraft,
  hasComposerDraft,
  seedComposerDraft,
} from '../components/composer-drafts.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

interface BranchEdit {
  key: string
  oldLeaf: string
  expectedLeaf: string | null
}

const edits = new Map<string, BranchEdit>()

export { edits as branchEdits }

const listeners = new Set<() => void>()
export function subscribeBranchEdits(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const pendingEdits = new Map<string, Promise<void>>()
const remembered = new Map<string, Map<string, string>>()
const MAX_REMEMBERED_SESSIONS = 12
const MAX_REMEMBERED_TIPS = 256

export function hasSessionDraft(sessionId: string) {
  return (
    hasComposerDraft(`session:${sessionId}`) ||
    edits.has(sessionId) ||
    pendingEdits.has(sessionId)
  )
}

export function branchEditFor(sessionId: string): BranchEdit | undefined {
  return edits.get(sessionId)
}

export async function startBranchEdit(
  sessionId: string,
  oldLeaf: string,
  navigate: () => Promise<{ text: string; leaf: string | null }>,
) {
  const pending = navigate().then(({ text, leaf }) => {
    if (pendingEdits.get(sessionId) !== pending) return
    discardBranchEdit(sessionId)
    const key = `edit:${sessionId}:${crypto.randomUUID()}`
    seedComposerDraft(key, text)
    edits.set(sessionId, { key, oldLeaf, expectedLeaf: leaf })
    for (const listener of listeners) listener()
  })
  pendingEdits.set(sessionId, pending)
  try {
    await pending
  } finally {
    if (pendingEdits.get(sessionId) === pending) pendingEdits.delete(sessionId)
  }
}

export async function restoreBranchEdit(sessionId: string, edit: BranchEdit) {
  cancelPendingSend(edit.key)
  const result = await vela.branchAction(sessionId, {
    kind: 'navigate',
    entryId: edit.oldLeaf,
    exact: true,
    expectedLeafId: edit.expectedLeaf,
  })
  if (result.cancelled) throw Error('Navigation cancelled.')
}

export async function restoreBranchBeforeArchive(sessionId: string) {
  // A pending edit may already have moved the leaf before its reply reaches the renderer.
  try {
    await pendingEdits.get(sessionId)
    const edit = edits.get(sessionId)
    if (edit) await restoreBranchEdit(sessionId, edit)
  } catch (cause) {
    // A newer branch already replaced the edit's leaf. Keep that branch.
    if (
      errorMessage(cause) ===
      'The active branch changed. Refresh and try again.'
    )
      return
    throw cause
  }
}

export function acceptBranchEdit(sessionId: string, key: string) {
  if (edits.get(sessionId)?.key !== key) return
  composerDraft(key).moveInputTo(`session:${sessionId}`)
  discardBranchEdit(sessionId)
}

export function discardBranchEdit(sessionId: string) {
  const edit = edits.get(sessionId)
  if (!edit) return
  edits.delete(sessionId)
  discardComposerDraft(edit.key)
  for (const listener of listeners) listener()
}

export function cancelSessionSend(sessionId: string) {
  cancelPendingSend(`session:${sessionId}`)
  const edit = edits.get(sessionId)
  if (edit) cancelPendingSend(edit.key)
}

export function discardSessionDrafts(sessionId: string) {
  discardComposerDraft(`session:${sessionId}`)
  clearSessionBranchDrafts(sessionId)
}

export function clearSessionBranchDrafts(sessionId: string) {
  pendingEdits.delete(sessionId)
  discardBranchEdit(sessionId)
  remembered.delete(sessionId)
}

export function reconcileSessionBranchDrafts(
  sessions: Record<string, Session>,
) {
  for (const id of [
    ...pendingEdits.keys(),
    ...edits.keys(),
    ...remembered.keys(),
  ]) {
    const session = sessions[id]
    if (!session || session.archived) clearSessionBranchDrafts(id)
  }
}

export function rememberBranchPath(
  sessionId: string,
  entries: readonly Pick<
    SessionBranchInfo['entries'][number],
    'id' | 'active'
  >[],
  leafId: string | null,
) {
  if (leafId === null) return
  const tips = remembered.get(sessionId) ?? new Map<string, string>()
  // Keep actively used paths and sessions at the end of each map for eviction.
  for (const entry of entries) {
    if (!entry.active) continue
    tips.delete(entry.id)
    tips.set(entry.id, leafId)
    if (tips.size > MAX_REMEMBERED_TIPS) tips.delete(tips.keys().next().value!)
  }
  remembered.delete(sessionId)
  remembered.set(sessionId, tips)
  if (remembered.size > MAX_REMEMBERED_SESSIONS)
    remembered.delete(remembered.keys().next().value!)
}

export function rememberedBranchTip(sessionId: string, entryId: string) {
  return remembered.get(sessionId)?.get(entryId)
}
