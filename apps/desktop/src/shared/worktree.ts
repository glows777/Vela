export type SessionDiffOptions = { scope: 'working' | 'branch'; path?: string }
export type SessionDiff = {
  files: {
    path: string
    untracked: boolean
    additions: number | null
    deletions: number | null
    binary: boolean
  }[]
  patch?: { path: string; text: string; binary: boolean; truncated: boolean }
}

export type CheckoutPreview = {
  id: string
  branch: string
  baseRef: string
  head: string | null
  linkedPrUrl: string | null
  status: 'active' | 'archived' | 'removing'
  mergeState: 'merged' | 'unmerged' | 'unknown'
  changedPaths: string[]
  atRiskLocalFiles: string[]
}

export function hasCheckoutChanges(preview: CheckoutPreview) {
  return preview.changedPaths.length > 0 || preview.atRiskLocalFiles.length > 0
}
