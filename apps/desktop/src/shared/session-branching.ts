/** A checkout snapshot Desktop can confirm before a fork. SDK callers may omit it. */
export interface ForkCheckout {
  worktreeId: string
  head: string
  changedPaths: string[]
  statusKey: string
}

export interface BranchEntrySummary {
  id: string
  parentId: string | null
  tipId: string
  role: string
  text: string
  label?: string
  active: boolean
  forkPosition?: 'before' | 'at'
}

export interface SessionBranchInfo {
  native: boolean
  leafId: string | null
  canClone: boolean
  busy: boolean
  entries: BranchEntrySummary[]
}

type SessionInput = { sessionId: string }
export type BranchAction =
  | {
      kind: 'navigate'
      entryId: string
      exact: boolean
      expectedLeafId: string | null
    }
  | { kind: 'label'; entryId: string; label?: string }
  | {
      kind: 'fork'
      entryId?: string
      position?: 'at' | 'before'
      expectedCheckout: ForkCheckout | null
    }
export type BranchRequest =
  | ({ method: 'branchInfo' | 'forkPreview' } & SessionInput)
  | ({ method: 'branchAction'; action: BranchAction } & SessionInput)

export interface BranchBridge {
  branchInfo(sessionId: string): Promise<SessionBranchInfo>
  forkPreview(sessionId: string): Promise<ForkCheckout | null>
  branchAction(
    sessionId: string,
    action: BranchAction,
  ): Promise<{
    cancelled?: boolean
    sessionId?: string
    selectedText?: string
    editorText?: string
    leafId?: string | null
  }>
}
