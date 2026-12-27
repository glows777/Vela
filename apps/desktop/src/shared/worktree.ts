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
