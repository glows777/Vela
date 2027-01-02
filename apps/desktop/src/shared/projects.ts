/**
 * Shared serializable domain types and hard limits for Vela Projects.
 *
 * Single source of truth: wire DTOs are inferred via type-only imports from
 * `shared/protocol/` so main, bridge, preload, and renderer share one contract
 * with zero runtime `zod`, Node, Electron, or Bun imports.
 */

import type { ProjectPromoteQueuedResult as GenericProjectPromoteQueuedResult } from './projects-turn-controls.ts'
import type { InferModelMap } from './protocol/contract.ts'
import {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  P2P_MAX_BODY_CHARS,
  PROJECT_DECISION_ID_MAX_CHARS,
  PROJECT_DECISION_MAX_OPTIONS,
  PROJECT_DECISION_MAX_QUESTIONS,
  PROJECT_DECISION_MIN_OPTIONS,
  PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
  PROJECT_DECISION_OPTION_LABEL_MAX_CHARS,
  PROJECT_DECISION_QUESTION_MAX_CHARS,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_MEMORY_MAX_NOTE_CHARS,
} from './protocol/methods.ts'
import type { PROJECTS_RESOURCE_MODELS } from './protocol/projects-wire-resources.ts'
import type { PROJECTS_CORE_MODELS } from './protocol/projects-wire-schemas.ts'

export {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  P2P_MAX_BODY_CHARS,
  PROJECT_DECISION_ID_MAX_CHARS,
  PROJECT_DECISION_MAX_OPTIONS,
  PROJECT_DECISION_MAX_QUESTIONS,
  PROJECT_DECISION_MIN_OPTIONS,
  PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
  PROJECT_DECISION_OPTION_LABEL_MAX_CHARS,
  PROJECT_DECISION_QUESTION_MAX_CHARS,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_MEMORY_MAX_NOTE_CHARS,
}

export const PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS = 280
export const PROJECT_MEMORY_INDEX_FILE = 'MEMORY.md'
export const PROJECT_MEMORY_MAX_INDEX_LINES = 200
export const PROJECT_MEMORY_MAX_TOPIC_BYTES = 4_096
export const PROJECT_MEMORY_MAX_DESCRIPTION_CHARS = 80
export const DEFAULT_WORKTREE_SETUP_SCRIPT = '.vela/worktree-setup.sh'
export const LIBRARY_ARTIFACTS_DIR = 'Artifacts'
export const LIBRARY_MANIFEST_FILE = '.manifest.json'
export const LIBRARY_LINKED_PATH_PREFIX = '@linked'
export const LIBRARY_MAX_FILE_BYTES = 50 * 1024 * 1024
export const LIBRARY_DEFAULT_READ_CHUNK_BYTES = 256 * 1024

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

/** `ProjectTurnStatus.reason` marker emitted while `BlockedWakeRecoveryManager` holds a stashed wake for automatic delivery. */
export const STARTUP_BLOCKED_RECOVERING_REASON = 'startup_blocked_recovering'

type CoreM = InferModelMap<typeof PROJECTS_CORE_MODELS>
type ResourceM = InferModelMap<typeof PROJECTS_RESOURCE_MODELS>

export type ProjectRole = CoreM['ProjectRole']
export type ProjectEngineId = CoreM['ProjectEngineId']
export type ProjectEngineTarget = CoreM['ProjectEngineTarget']
export type ProjectEngineDefaults = CoreM['ProjectEngineDefaults']
export type ProjectRepo = CoreM['ProjectRepo']

export type ProjectMainSessionRecord = Omit<
  CoreM['ProjectMainSessionRecord'],
  'readOnly'
> & {
  readOnly: true
}

export type ProjectRecord = Omit<
  CoreM['ProjectRecord'],
  'schemaVersion' | 'previousMainSessions'
> & {
  schemaVersion: 1
  previousMainSessions?: ProjectMainSessionRecord[]
  /** Owning host ID (`'local'` or remote host ID); omitted on legacy single-host responses. */
  hostId?: string
  /** Display name of the owning remote host when aggregated across hosts. */
  hostName?: string
}

export type ProjectThreadStatus = CoreM['ProjectThreadStatus']
export type ProjectThreadTodoStatus = CoreM['ProjectThreadTodoStatus']
export type ProjectThreadTodoItem = CoreM['ProjectThreadTodoItem']
export type ProjectThreadTodoSummary = CoreM['ProjectThreadTodoSummary']
export type ProjectThreadOrigin = CoreM['ProjectThreadOrigin']
export type ProjectAttachedOutput = CoreM['ProjectAttachedOutput']
export type ProjectDecisionOption = CoreM['ProjectDecisionOption']
export type ProjectDecisionPrompt = CoreM['ProjectDecisionPrompt']
export type ProjectDecisionResolution = CoreM['ProjectDecisionResolution']
export type ProjectDecisionSelection = CoreM['ProjectDecisionSelection']
export type ProjectMessageAuthor = CoreM['ProjectMessageAuthor']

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

export type ProjectMessage = CoreM['ProjectMessage'] & {
  /** Chronological thread proposal anchor (`prop_...`) hydrated into inline `displaySegments` at read/emit time. */
  proposalId?: string
}

export type ProjectThreadRef = CoreM['ProjectThreadRef']
export type ProjectPresenceView = 'channel' | 'thread' | 'none'
export type ProjectSubscriptionSummary = CoreM['ProjectSubscriptionSummary']
export type ProjectThreadProposalItemStatus =
  CoreM['ProjectThreadProposalItemStatus']
export type ProjectThreadProposalItem = CoreM['ProjectThreadProposalItem']
export type ProjectThreadProposalStatus = CoreM['ProjectThreadProposalStatus']
export type ProjectThreadProposal = CoreM['ProjectThreadProposal']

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

export type ProjectMemoryLayer = ResourceM['ProjectMemoryLayer']
export type ProjectMemoryType = ResourceM['ProjectMemoryType']
export type ProjectMemoryEntry = ResourceM['ProjectMemoryEntry']
export type ProjectMemoryFileSummary = ResourceM['ProjectMemoryFileSummary']
export type ProjectMemoryFileDetail = ResourceM['ProjectMemoryFileDetail']
export type ProjectMemorySearchHit = ResourceM['ProjectMemorySearchHit']
export type ProjectMemoryLintIssue = ResourceM['ProjectMemoryLintIssue']
export type ProjectMemoryLintReport = ResourceM['ProjectMemoryLintReport']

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

export type LibraryNodeKind = ResourceM['ProjectLibraryNodeKind']
export type LibraryFileCategory = ResourceM['ProjectLibraryFileCategory']
export type LibraryFileTypeFilter = ResourceM['ProjectLibraryFileTypeFilter']
export type LibrarySortField = ResourceM['ProjectLibrarySortField']
export type LibrarySortDirection = ResourceM['ProjectLibrarySortDirection']
export type LibraryNode = ResourceM['ProjectLibraryNode']
export type LibraryTreeResult = ResourceM['ProjectLibraryTreeResult']
export type LibraryReadFileResult = ResourceM['ProjectLibraryReadFileResult']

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

export type ProjectRoutineTrigger = CoreM['ProjectRoutineTrigger']
export type ProjectRoutineTarget = CoreM['ProjectRoutineTarget']
export type ProjectRoutine = CoreM['ProjectRoutine']
export type ProjectRoutineRunRecord = CoreM['ProjectRoutineRunRecord']

export type ProjectGitHubWebhookEvent = {
  event: string
  action?: string
  repo?: string
  ref?: string
  labels?: string[]
  deliveryId?: string
  payload?: Record<string, unknown>
}

export type ProjectNotificationEvent = CoreM['ProjectNotificationEvent']

export type P2PGrant = Omit<
  CoreM['ProjectP2PGrant'],
  'projects' | 'grantedBy'
> & {
  projects: readonly [string, string]
  grantedBy: 'user'
}

export type P2PGrantTable = {
  schemaVersion: 1
  updatedAt: number
  grants: Record<string, P2PGrant>
}

export type P2PMessageMode = CoreM['ProjectP2PMessageMode']
export type P2PApprovalDecision = CoreM['ProjectP2PApprovalDecision']
export type P2PApprovalStatus = CoreM['ProjectP2PApprovalStatus']
export type P2PApprovalRequest = CoreM['ProjectP2PApprovalRequest']
export type P2PDeliveryReceipt = CoreM['ProjectP2PDeliveryReceipt']
export type P2PReplyResult = CoreM['ProjectP2PReplyResult']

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
