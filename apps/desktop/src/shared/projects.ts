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
export const LIBRARY_ARTIFACTS_DIR = 'Artifacts'
export const LIBRARY_MANIFEST_FILE = '.manifest.json'
export const LIBRARY_LINKED_PATH_PREFIX = '@linked'
export const LIBRARY_MAX_FILE_BYTES = 50 * 1024 * 1024
export const LIBRARY_MIN_READ_CHUNK_BYTES = 4
export const LIBRARY_DEFAULT_READ_CHUNK_BYTES = 256 * 1024
export const LIBRARY_MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024

export const PROJECT_LABEL_KEY = 'vela.project'
export const PROJECT_ROLE_LABEL_KEY = 'vela.role'
export const PROJECT_THREAD_LABEL_KEY = 'vela.thread'
export const PROJECT_ID_LABEL_KEY = 'vela.project.id'
export const PROJECT_GIT_BRANCH_LABEL_KEY = 'git.branch'

export type ProjectRole = 'main' | 'thread'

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

export type ProjectThreadTodoStatus = 'pending' | 'in_progress' | 'completed'

export type ProjectThreadTodoItem = {
  id?: string
  text: string
  status: ProjectThreadTodoStatus
  activeForm?: string
}

export type ProjectThreadTodoSummary = {
  completed: number
  total: number
  items: ProjectThreadTodoItem[]
}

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

export type LibraryFileCategory =
  | 'markdown'
  | 'json'
  | 'code'
  | 'image'
  | 'other'

export type LibraryFileTypeFilter = 'all' | 'folders' | LibraryFileCategory

export type LibrarySortField = 'name' | 'modifiedAt' | 'size'

export type LibrarySortDirection = 'asc' | 'desc'

export type LibraryNode = {
  /** Relative POSIX path inside `library/` (e.g. `Artifacts/report.md` or `@linked/<id>/spec.md`). */
  path: string
  name: string
  kind: LibraryNodeKind
  sizeBytes: number
  updatedAt: number
  mimeType?: string
  fileCategory?: LibraryFileCategory
  linkedHostPath?: string
  linkedFolderId?: string
  readOnly?: boolean
  broken?: boolean
  brokenReason?: string
  sourceThreadId?: string
  sourceThreadTitle?: string
  description?: string
  createdAt?: number
  children?: LibraryNode[]
}

export type LibraryLinkedFolder = {
  id: string
  name: string
  hostPath: string
  addedAt: number
}

export type LibraryLinkedFolderStatus = LibraryLinkedFolder & {
  exists: boolean
  brokenReason?: string
}

export type LibraryArtifactProvenance = {
  relativePath: string
  sourceThreadId: string
  sourceThreadTitle?: string
  description?: string
  createdAt: number
}

export type LibraryManifest = {
  schemaVersion: 1
  updatedAt: number
  linkedFolders: LibraryLinkedFolder[]
  artifacts: Record<string, LibraryArtifactProvenance>
}

export type LibraryTreeOptions = {
  type?: LibraryFileTypeFilter
  sortBy?: LibrarySortField
  sortDir?: LibrarySortDirection
  /** When false, returns linked folder root metadata without expanding nested entries (default `true`). */
  includeLinkedContents?: boolean
  /** Maximum recursion depth for directory traversal (default `10`). */
  maxDepth?: number
}

export type LibraryTreeResult = {
  rootPath: string
  totalFiles: number
  totalFolders: number
  linkedFolderCount: number
  brokenLinkedFolders: number
  nodes: LibraryNode[]
}

export type LibraryReadFileResult = {
  path: string
  name: string
  source: 'managed' | 'linked'
  linkedFolderId?: string
  mimeType: string
  isBinary: boolean
  encoding: 'utf8' | 'base64'
  content: string
  offset: number
  bytesRead: number
  totalBytes: number
  nextOffset: number
  hasMore: boolean
  truncated: boolean
  updatedAt: number
  sourceThreadId?: string
  sourceThreadTitle?: string
  description?: string
  createdAt?: number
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
