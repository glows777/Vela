export interface ForkOptions {
  /** `before` (default): the new session ends before this user message; `at`: it includes the entry */
  position?: 'before' | 'at'
  /** Id of the new session; default a new time-based id like the CLI's */
  sessionId?: string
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
