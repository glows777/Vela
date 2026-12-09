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
