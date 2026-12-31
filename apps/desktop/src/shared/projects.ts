/**
 * Shared serializable domain types and hard limits for Vela Projects.
 *
 * Strictly free of Node, Electron, Bun, and SDK imports so main, bridge,
 * preload, and renderer share a single clean type boundary.
 */

import type { CanonicalDisplaySegment } from './display-projection/types.ts'

export const PROJECT_GOAL_MAX_CHARS = 8_000
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 16_000
export const PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS = 280
export const PROJECT_MEMORY_INDEX_FILE = 'MEMORY.md'
export const PROJECT_MEMORY_MAX_INDEX_LINES = 200
export const PROJECT_MEMORY_MAX_NOTE_CHARS = 16_000
export const PROJECT_MEMORY_MAX_TOPIC_BYTES = 4_096
export const PROJECT_MEMORY_MAX_DESCRIPTION_CHARS = 80
export const DEFAULT_WORKTREE_SETUP_SCRIPT = '.vela/worktree-setup.sh'
export const LIBRARY_ARTIFACTS_DIR = 'Artifacts'
export const LIBRARY_MANIFEST_FILE = '.manifest.json'
export const LIBRARY_LINKED_PATH_PREFIX = '@linked'
export const LIBRARY_MAX_FILE_BYTES = 50 * 1024 * 1024
export const LIBRARY_MIN_READ_CHUNK_BYTES = 4
export const LIBRARY_DEFAULT_READ_CHUNK_BYTES = 256 * 1024
export const LIBRARY_MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0 and DEL control chars in Library relative paths
const LIBRARY_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

/**
 * Accepts ONLY safe relative Library paths (with optional leading `./` or
 * `library/` prefix), rejecting absolute paths, home-relative paths (`~`),
 * Windows drive letters, URLs (`://`), backslashes, C0/DEL control bytes,
 * `.`, `..`, and empty segments (`//`).
 */
export function normalizeSafeLibraryRelativePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    LIBRARY_CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    return null
  }
  let rel = trimmed
  if (rel.startsWith('./')) rel = rel.slice(2)
  if (rel.startsWith('library/')) rel = rel.slice('library/'.length)
  if (!rel || rel.startsWith('/')) return null
  const segments = rel.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  return segments.join('/')
}

export const PROJECT_LABEL_KEY = 'vela.project'
export const PROJECT_ROLE_LABEL_KEY = 'vela.role'
export const PROJECT_THREAD_LABEL_KEY = 'vela.thread'
export const PROJECT_ID_LABEL_KEY = 'vela.project.id'
export const PROJECT_GIT_BRANCH_LABEL_KEY = 'git.branch'
export const PROJECT_READONLY_LABEL_KEY = 'vela.readonly'
export const PROJECT_MAIN_ARCHIVE_ROLE = 'main_archive'

export const PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS = 1_200

export const P2P_MAX_HOPS = 3
export const P2P_DEFAULT_ASK_TIMEOUT_MS = 120_000
export const P2P_MAX_BODY_CHARS = 32_000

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

export type ProjectMainSessionRecord = {
  id: string
  terminalAddress: string
  engine: ProjectEngineId
  model?: string
  effort?: string
  startedAt: number
  handedOffAt: number
  reason?: string
  readOnly: true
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
  previousMainSessions?: ProjectMainSessionRecord[]
  /** Owning host ID (`'local'` or remote host ID); omitted on legacy single-host responses. */
  hostId?: string
  /** Display name of the owning remote host when aggregated across hosts. */
  hostName?: string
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

export type ProjectThreadOrigin =
  | 'main_spawn'
  | 'main_propose'
  | 'manual'
  | 'adopted'
  | 'routine'

export type ProjectAttachedOutput = {
  kind: 'artifact' | 'file' | 'url'
  label: string
  pathOrUrl: string
  description?: string
}

export type ProjectMessageAuthor =
  | { kind: 'human' }
  | { kind: 'coordinator'; threadId?: string }
  | { kind: 'thread'; threadId: string; threadTitle?: string }
  | { kind: 'system' }

/**
 * Returns true when a Project message represents Main <-> Thread inter-agent
 * communication (Coordinator -> Thread relay in a thread stream, or Thread ->
 * Main traffic in the channel stream) so UIs can collapse it by default.
 */
export function isProjectInterAgentMessage(
  target: 'channel' | string,
  author: ProjectMessageAuthor,
): boolean {
  if (target !== 'channel' && author.kind === 'coordinator') return true
  if (target === 'channel' && author.kind === 'thread') return true
  return false
}

/** `ProjectTurnStatus.reason` marker emitted while `BlockedWakeRecoveryManager` holds a stashed wake for automatic delivery. */
export const STARTUP_BLOCKED_RECOVERING_REASON = 'startup_blocked_recovering'

export type ProjectMessage = {
  id: string
  projectSlug: string
  target: 'channel' | string
  author: ProjectMessageAuthor
  content: string
  timestamp: number
  quotedMessageId?: string
  quotedMessage?: {
    id: string
    authorKind: 'human' | 'coordinator' | 'thread' | 'system'
    content: string
    timestamp: number
  }
  attachedOutputs?: ProjectAttachedOutput[]
  notify?: boolean
  /** Chronological thread proposal anchor (`prop_...`) hydrated into inline `displaySegments` at read/emit time. */
  proposalId?: string
  /** Host-projected canonical display segments (populated on read/emit for non-human, non-system messages; never persisted to JSONL). */
  displaySegments?: CanonicalDisplaySegment[]
}

export type ProjectThreadRef = {
  id: string
  title: string
  /** Root channel message id (`msg_...`) that originated this thread. */
  rootMessageId?: string
  /** Canonical Herdr terminal address (`<pane>` for local, `<machine>/<pane>` for remote). */
  terminalAddress: string
  machine: string | null
  engine: ProjectEngineId
  /** Persisted canonical H2 `vela.session` label (e.g. `claude:id:<uuid>`) for O(1) 0-PTY recovery. */
  sessionLabel?: string
  repoId?: string
  worktreePath?: string
  /** Original checkout working directory when adopted without a dedicated git worktree. */
  cwd?: string
  branch?: string
  baseRef?: string
  origin?: ProjectThreadOrigin
  proposalId?: string
  status: ProjectThreadStatus
  pinned: boolean
  createdAt: number
  updatedAt: number
  archivedAt?: number
  /** Timestamp when this thread's managed worktree was removed on disk while preserving history. */
  worktreeCleanedAt?: number
}

export type ProjectPresenceView = 'channel' | 'thread' | 'none'

export type ProjectSubscriptionSummary =
  | {
      id: string
      kind: 'pr'
      projectSlug: string
      threadId: string
      repo: string
      prNumber: number
      events: Array<
        | 'ci_status'
        | 'review_comment'
        | 'issue_comment'
        | 'review_state'
        | 'merged'
        | 'closed'
      >
      intervalSec: number
      createdAt: number
      lastPolledAt: number | null
      state: string
      merged: boolean
      title: string
      ciStatus: string | null
      reviewState: string | null
    }
  | {
      id: string
      kind: 'url'
      projectSlug: string
      threadId: string
      url: string
      intervalSec: number
      matchHint?: string
      createdAt: number
      lastPolledAt: number | null
      lastStatus: number
      lastHash: string
    }

export type ProjectThreadProposalItemStatus =
  | 'pending'
  | 'started'
  | 'dismissed'
  | 'failed'

export type ProjectThreadProposalItem = {
  id: string
  title: string
  /** Optional 1-line human-facing plain-text summary shown on proposal cards. */
  description?: string
  prompt?: string
  quoteMessageId?: string
  repoId?: string
  repoPath?: string
  machine?: string | null
  branchName?: string
  baseRef?: string
  engine?: ProjectEngineTarget
  status: ProjectThreadProposalItemStatus
  threadId?: string
  error?: string
  startedAt?: number
  dismissedAt?: number
}

const FENCED_CODE_RE = /```[\s\S]*?```/g
const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\([^)\n]+\)/g
const INLINE_CODE_RE = /`([^`\n]+)`/g
const BOLD_STAR_RE = /\*\*([^*\n]+)\*\*/g
const BOLD_UNDER_RE = /__([^_\n]+)__/g
const HEADING_PREFIX_RE = /^(?:#{1,6}\s+)+/
const LIST_OR_QUOTE_PREFIX_RE = /^(?:>\s+|[-*+]\s+|\d+[.)]\s+)+/
const SECTION_BREAK_RE = /(?:^|\s)#{2,6}\s+/

/**
 * Collapses Markdown-heavy worker instructions or descriptions into a clean
 * single-line plain-text excerpt for compact proposal cards.
 */
export function stripMarkdownToPlainExcerpt(
  raw: string,
  maxChars = 200,
): string {
  const withoutFences = raw.replace(FENCED_CODE_RE, ' ').trim()
  if (!withoutFences) return ''

  // Stop before inline/subsequent Markdown subheadings (`## Scope & Rules`, etc.)
  // when there is already meaningful lead text before them.
  let lead = withoutFences
  const sectionMatch = SECTION_BREAK_RE.exec(withoutFences)
  if (sectionMatch && sectionMatch.index >= 12) {
    lead = withoutFences.slice(0, sectionMatch.index)
  }

  const lines = lead
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(HEADING_PREFIX_RE, '')
        .replace(LIST_OR_QUOTE_PREFIX_RE, '')
        .trim(),
    )
    .filter(Boolean)

  let text = lines
    .join(' ')
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(INLINE_CODE_RE, '$1')
    .replace(BOLD_STAR_RE, '$1')
    .replace(BOLD_UNDER_RE, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (!text) return ''

  // Prefer the opening sentence when the raw text is long.
  if (text.length > maxChars) {
    const sentenceEnd = text.search(/[。！？]|(?:\.\s+(?=[A-Z0-9#]))/)
    if (sentenceEnd >= 24 && sentenceEnd < maxChars) {
      text = text.slice(0, sentenceEnd + 1).trim()
    }
  }

  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Resolves the human-facing single-line summary for a thread proposal item:
 * prefers explicit `description`, falling back to a cleaned excerpt of `prompt`.
 */
export function formatProposalItemSummary(
  item: Pick<ProjectThreadProposalItem, 'description' | 'prompt'>,
  maxChars = 200,
): string | null {
  const explicit = item.description?.trim()
  if (explicit) {
    const cleaned = stripMarkdownToPlainExcerpt(
      explicit,
      PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS,
    )
    if (cleaned) return cleaned
  }
  const prompt = item.prompt?.trim()
  if (!prompt) return null
  const excerpt = stripMarkdownToPlainExcerpt(prompt, maxChars)
  return excerpt || null
}

export type ProjectThreadProposalStatus = 'pending' | 'resolved' | 'dismissed'

export type ProjectThreadProposal = {
  id: string
  projectSlug: string
  summary?: string
  createdByThreadId?: string
  quoteMessageId?: string
  status: ProjectThreadProposalStatus
  items: ProjectThreadProposalItem[]
  createdAt: number
  updatedAt: number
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

export type ProjectMemoryConflictDetail = {
  path: string
  expectedVersion: string
  currentVersion: string
  currentContent: string
}

export type ProjectMemoryVirtualEntry = {
  path: string
  name: string
  description: string
  version: string
  sizeBytes: number
  readOnly: boolean
  preview?: string
}

export type ProjectMemoryReadResult = {
  path: string
  content: string
  version: string
  sizeBytes: number
  readOnly: boolean
}

type ProjectMemoryLintIssueKind =
  | 'stale_path'
  | 'duplicate_name'
  | 'orphan_index'
  | 'missing_index'
  | 'oversized_index'
  | 'oversized_note'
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

type ProjectRoutineRunStatus = 'ok' | 'no_output' | 'error'

export type ProjectRoutineTarget = 'main' | 'thread'

export type ProjectRoutine = {
  id: string
  name: string
  prompt: string
  enabled: boolean
  trigger: ProjectRoutineTrigger
  engine?: ProjectEngineTarget
  target?: ProjectRoutineTarget
  lastRunAt?: number
  lastRunStatus?: ProjectRoutineRunStatus
  lastRunSummary?: string
  createdAt: number
  updatedAt: number
}

export type ProjectRoutineRunRecord = {
  id: string
  projectSlug: string
  routineId: string
  routineName: string
  triggerKind: 'cron' | 'webhook' | 'manual'
  startedAt: number
  finishedAt: number
  status: ProjectRoutineRunStatus
  silent: boolean
  output?: string
  error?: string
  threadId?: string
  terminalAddress?: string
}

export type ProjectGitHubWebhookEvent = {
  event: string
  action?: string
  repo?: string
  ref?: string
  labels?: string[]
  deliveryId?: string
  payload?: Record<string, unknown>
}

type ProjectNotificationKind =
  | 'waiting_human'
  | 'completed'
  | 'failed'
  | 'routine'

type ProjectNotificationItem = {
  threadId?: string
  threadTitle?: string
  terminalAddress?: string
  routineId?: string
  routineName?: string
  engine?: ProjectEngineId
  kind: ProjectNotificationKind
  summary: string
  observedAt: number
}

export type ProjectNotificationEvent = {
  id: string
  projectSlug: string
  projectId: string
  projectName: string
  kind: ProjectNotificationKind
  title: string
  body: string
  count: number
  waitingCount: number
  completedCount: number
  failedCount: number
  items: ProjectNotificationItem[]
  createdAt: number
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

export type P2PMessageMode = 'notify' | 'ask'

export type P2PApprovalDecision = 'allow_once' | 'always_allow' | 'deny'

export type P2PApprovalStatus =
  | 'pending'
  | 'allowed_once'
  | 'always_allowed'
  | 'denied'
  | 'revoked'
  | 'expired'

export type P2PApprovalRequest = {
  id: string
  fromProjectSlug: string
  toProjectSlug: string
  fromThreadId?: string
  mode: P2PMessageMode
  body: string
  correlationId: string
  hop: number
  createdAt: number
  resolvedAt?: number
  decision?: P2PApprovalDecision
  status: P2PApprovalStatus
}

export type P2PDeliveryReceipt = {
  status: 'delivered' | 'pending_approval' | 'denied' | 'replied'
  mode: P2PMessageMode
  fromProjectSlug: string
  toProjectSlug: string
  correlationId: string
  hop: number
  deliveredAt?: number
  targetMainTerminalAddress?: string
  wokeTargetMain?: boolean
  launchedTargetMain?: boolean
  approvalRequest?: P2PApprovalRequest
  reply?: string
  repliedAt?: number
  repliedByThreadId?: string
}

import type { ProjectPromoteQueuedResult as GenericProjectPromoteQueuedResult } from './projects-turn-controls.ts'

export type ProjectPromoteQueuedResult =
  GenericProjectPromoteQueuedResult<ProjectMessage>

export type {
  ProjectCancelQueuedResult,
  ProjectMessageDeliveryMode,
  ProjectMessageDeliveryOutcome,
  ProjectQueuedMessageSummary,
  ProjectRewindInfo,
  ProjectRewindPoint,
  ProjectRewindResult,
  ProjectStopTurnResult,
  ProjectTargetQueuePauseReason,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from './projects-turn-controls.ts'

export type P2PReplyResult = {
  correlationId: string
  fromProjectSlug: string
  toProjectSlug: string
  repliedAt: number
  matchedPendingAsk: boolean
}
