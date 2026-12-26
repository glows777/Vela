/**
 * Shared serializable domain types and hard limits for Vela Projects v2.
 *
 * Strictly free of Node, Electron, Bun, and SDK imports so main, bridge,
 * preload, and renderer share a single clean type boundary.
 */

export const PROJECT_GOAL_MAX_CHARS = 8_000
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 16_000
export const PROJECT_MEMORY_INDEX_FILE = 'MEMORY.md'
export const PROJECT_MEMORY_MAX_INDEX_LINES = 200
export const PROJECT_MEMORY_MAX_NOTE_CHARS = 16_000
export const DEFAULT_WORKTREE_SETUP_SCRIPT = '.vela/worktree-setup.sh'

export type ProjectEngineId = 'claude' | 'codex' | 'agy' | 'pi' | 'vela'

export type ProjectEngineTarget = {
  engine: ProjectEngineId
  model?: string
  effort?: string
}

export type ProjectEngineDefaults = {
  coordinator: ProjectEngineTarget
  defaultThread: ProjectEngineTarget
}

export type ProjectRepo = {
  id: string
  path: string
  /** `null` for local repositories; Herdr machine name (e.g. `mbp`) for remote SSH repos. */
  machine: string | null
  defaultBranch: string
  label?: string
}

export type ProjectRecord = {
  schemaVersion: 1
  id: string
  slug: string
  name: string
  goal: string
  repos: ProjectRepo[]
  engineDefaults: ProjectEngineDefaults
  useAccountMemory: boolean
  p2pEnabled: boolean
  autoSleepIdleThreads: boolean
  worktreeSetupScript: string
  pinned: boolean
  archived: boolean
  mainTerminalAddress: string | null
  createdAt: number
  updatedAt: number
}

export type ProjectThreadStatus =
  | 'waiting_human'
  | 'working'
  | 'ready_for_review'
  | 'done'

export type ProjectThreadRef = {
  id: string
  title: string
  /** Canonical Herdr terminal address (`<pane>` for local, `<machine>/<pane>` for remote). */
  terminalAddress: string
  machine: string | null
  engine: ProjectEngineId
  repoId?: string
  worktreePath?: string
  branch?: string
  baseRef?: string
  status: ProjectThreadStatus
  pinned: boolean
  createdAt: number
  updatedAt: number
  archivedAt?: number
}

export type ProjectMemoryLayer = 'project' | 'account'

export type ProjectMemoryType = 'user' | 'feedback' | 'project' | 'reference'

export type ProjectMemoryEntry = {
  filename: string
  layer: ProjectMemoryLayer
  name: string
  description: string
  type: ProjectMemoryType
  content: string
  filePath: string
  lastWriteAt?: number
  lastReadAt?: number
  sourceThreadId?: string
  sources?: string[]
}

export type ProjectMemoryFileSummary = {
  filename: string
  layer: ProjectMemoryLayer
  kind: 'index' | 'topic'
  name: string
  description: string
  type?: ProjectMemoryType
  entryCount?: number
  sizeBytes: number
  updatedAt: number
  sourceThreadId?: string
}

export type ProjectMemoryFileDetail = {
  filename: string
  layer: ProjectMemoryLayer
  kind: 'index' | 'topic'
  filePath: string
  rawContent: string
  entry: ProjectMemoryEntry | null
  parseError?: string
  sizeBytes: number
  updatedAt: number
}

export type ProjectMemorySearchHit = {
  entry: ProjectMemoryEntry
  score: number
}

type ProjectMemoryLintIssueKind =
  | 'stale_path'
  | 'duplicate_name'
  | 'orphan_index'
  | 'missing_index'
  | 'oversized_index'
  | 'malformed_frontmatter'

export type ProjectMemoryLintIssue = {
  kind: ProjectMemoryLintIssueKind
  message: string
  filename?: string
}

export type ProjectMemoryLintReport = {
  layer: ProjectMemoryLayer
  filename: string
  name: string
  issues: ProjectMemoryLintIssue[]
}

export type LibraryNodeKind = 'directory' | 'file' | 'linked_folder'

export type LibraryNode = {
  /** Relative POSIX path inside `library/` (e.g. `Artifacts/report.md`). */
  path: string
  name: string
  kind: LibraryNodeKind
  sizeBytes: number
  updatedAt: number
  mimeType?: string
  linkedHostPath?: string
  sourceThreadId?: string
  sourceThreadTitle?: string
  children?: LibraryNode[]
}

export type LibraryLinkedFolder = {
  id: string
  name: string
  hostPath: string
  addedAt: number
}

export type LibraryArtifactProvenance = {
  relativePath: string
  sourceThreadId: string
  sourceThreadTitle?: string
  createdAt: number
}

export type LibraryManifest = {
  schemaVersion: 1
  updatedAt: number
  linkedFolders: LibraryLinkedFolder[]
  artifacts: Record<string, LibraryArtifactProvenance>
}

export type ProjectRoutineTrigger =
  | { kind: 'cron'; expression: string; timezone?: string }
  | { kind: 'webhook'; event: string; repo?: string; filter?: string }

export type ProjectRoutine = {
  id: string
  name: string
  prompt: string
  enabled: boolean
  trigger: ProjectRoutineTrigger
  engine?: ProjectEngineTarget
  lastRunAt?: number
  lastRunStatus?: 'ok' | 'no_output' | 'error'
  lastRunSummary?: string
  createdAt: number
  updatedAt: number
}

export type P2PGrant = {
  /** Canonical undirected pair key `min(slugA, slugB):max(slugA, slugB)`. */
  key: string
  projects: readonly [string, string]
  grantedAt: number
  grantedBy: 'user'
}

export type P2PGrantTable = {
  schemaVersion: 1
  updatedAt: number
  grants: Record<string, P2PGrant>
}
