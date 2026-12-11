import type { Session } from '../../shared/bridge.ts'
import type { SessionBranchInfo } from '../../shared/session-branching.ts'
import {
  discardComposerDraft,
  seedComposerDraft,
} from '../components/composer-drafts.ts'

interface BranchEdit {
  key: string
  oldLeaf: string
  expectedLeaf: string | null
}

const edits = new Map<string, BranchEdit>()
const pendingEdits = new Map<string, symbol>()
const remembered = new Map<string, Map<string, string>>()
const MAX_REMEMBERED_SESSIONS = 12
const MAX_REMEMBERED_TIPS = 256

export function branchEditFor(sessionId: string): BranchEdit | undefined {
  return edits.get(sessionId)
}

export async function startBranchEdit(
  sessionId: string,
  oldLeaf: string,
  navigate: () => Promise<{ text: string; leaf: string | null }>,
) {
  const pending = Symbol()
  pendingEdits.set(sessionId, pending)
  try {
    const { text, leaf } = await navigate()
    if (pendingEdits.get(sessionId) !== pending) return
    discardBranchEdit(sessionId)
    const key = `edit:${sessionId}:${crypto.randomUUID()}`
    seedComposerDraft(key, text)
    edits.set(sessionId, { key, oldLeaf, expectedLeaf: leaf })
  } finally {
    if (pendingEdits.get(sessionId) === pending) pendingEdits.delete(sessionId)
  }
}

export function discardBranchEdit(sessionId: string) {
  const edit = edits.get(sessionId)
  if (edit) discardComposerDraft(edit.key)
  edits.delete(sessionId)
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
