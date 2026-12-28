/**
 * Shared CLI types, enums, and validation constants for `vela project`.
 * Strictly self-contained (no imports from `apps/desktop/`).
 */

export const PROJECT_SUBCOMMANDS = [
  'info',
  'threads',
  'propose',
  'spawn',
  'read',
  'steer',
  'resolve',
  'report',
  'memory',
  'library',
  'message',
  'handoff',
] as const

export type ProjectSubcommand = (typeof PROJECT_SUBCOMMANDS)[number]

export const PROJECT_ENGINES = ['claude', 'codex', 'agy', 'pi', 'vela'] as const
export type ProjectEngineId = (typeof PROJECT_ENGINES)[number]

export const PROJECT_THREAD_STATUSES = [
  'waiting_human',
  'working',
  'ready_for_review',
  'done',
] as const
export type ProjectThreadStatus = (typeof PROJECT_THREAD_STATUSES)[number]

export const PROJECT_MEMORY_LAYERS = ['project', 'account'] as const
export type ProjectMemoryLayer = (typeof PROJECT_MEMORY_LAYERS)[number]

export const PROJECT_MEMORY_TYPES = [
  'user',
  'feedback',
  'project',
  'reference',
] as const
export type ProjectMemoryType = (typeof PROJECT_MEMORY_TYPES)[number]

export const PROJECT_LIBRARY_TYPES = [
  'all',
  'folders',
  'markdown',
  'json',
  'code',
  'image',
  'other',
] as const
export type ProjectLibraryTypeFilter = (typeof PROJECT_LIBRARY_TYPES)[number]

export const PROJECT_LIBRARY_SORTS = ['name', 'modifiedAt', 'size'] as const
export type ProjectLibrarySortField = (typeof PROJECT_LIBRARY_SORTS)[number]

export const PROJECT_LIBRARY_SORT_DIRS = ['asc', 'desc'] as const
export type ProjectLibrarySortDir = (typeof PROJECT_LIBRARY_SORT_DIRS)[number]

export const PROJECT_DELIVERY_MODES = ['initial_prompt', 'send'] as const
export type ProjectDeliveryMode = (typeof PROJECT_DELIVERY_MODES)[number]

export const PROJECT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export const LIBRARY_MIN_READ_CHUNK_BYTES = 4
export const LIBRARY_MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024
export const MAX_INLINE_ARTIFACT_BYTES = 8 * 1024 * 1024
export const PROJECT_REPORT_SUMMARY_MAX_CHARS = 2_000

interface ProjectCommandBase {
  project?: string
  json: boolean
}

export type ProjectMemoryCommand =
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'list'
      layer?: ProjectMemoryLayer
      includeAccount?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'read'
      filename: string
      layer?: ProjectMemoryLayer
      touchReadAt?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'search'
      query: string
      topK?: number
      layer?: ProjectMemoryLayer
      includeAccount?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'save'
      name: string
      type?: ProjectMemoryType
      content?: string
      file?: string
      description?: string
      filename?: string
      sourceThreadId?: string
      sources?: string[]
      layer?: ProjectMemoryLayer
    })
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'add'
      text?: string
      name?: string
      description?: string
      type?: ProjectMemoryType
      sourceThreadId?: string
      layer?: ProjectMemoryLayer
    })
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'delete'
      filename: string
      layer?: ProjectMemoryLayer
    })
  | (ProjectCommandBase & {
      subcommand: 'memory'
      action: 'lint'
      layer?: ProjectMemoryLayer
      includeAccount?: boolean
    })

export type ProjectLibraryCommand =
  | (ProjectCommandBase & {
      subcommand: 'library'
      action: 'list'
      type?: ProjectLibraryTypeFilter
      sortBy?: ProjectLibrarySortField
      sortDir?: ProjectLibrarySortDir
      includeLinkedContents?: boolean
      maxDepth?: number
    })
  | (ProjectCommandBase & {
      subcommand: 'library'
      action: 'read'
      targetPath: string
      offset?: number
      maxBytes?: number
      linkedFolderId?: string
    })
  | (ProjectCommandBase & {
      subcommand: 'library'
      action: 'register-artifact'
      targetPath: string
      title?: string
      description?: string
      sourceThreadTitle?: string
      content?: string
      file?: string
      sourcePath?: string
      relativePathOverride?: string
      base64?: boolean
      sourceThreadId?: string
      overwrite?: boolean
    })

export type ProjectMessageCommand =
  | (ProjectCommandBase & {
      subcommand: 'message'
      action: 'notify'
      targetSlug: string
      body?: string
      correlationId?: string
      hop?: number
    })
  | (ProjectCommandBase & {
      subcommand: 'message'
      action: 'ask'
      targetSlug: string
      body?: string
      timeoutMs?: number
      correlationId?: string
      hop?: number
    })
  | (ProjectCommandBase & {
      subcommand: 'message'
      action: 'reply'
      correlationId: string
      body?: string
    })
  | (ProjectCommandBase & {
      subcommand: 'message'
      action: 'pending'
    })
  | (ProjectCommandBase & {
      subcommand: 'message'
      action: 'grants'
    })

export type ProjectCommand =
  | (ProjectCommandBase & {
      subcommand: 'info'
    })
  | (ProjectCommandBase & {
      subcommand: 'threads'
      status?: ProjectThreadStatus
      includeProposals?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'propose'
      file?: string
      items: string[]
      summary?: string
      notifyMain?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'spawn'
      title: string
      prompt?: string
      promptFile?: string
      repoId?: string
      repoPath?: string
      engine?: ProjectEngineId
      model?: string
      effort?: string
      machine?: string
      branchName?: string
      baseRef?: string
      notifyMain?: boolean
      runSetupScript?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'read'
      threadId: string
      limit?: number
      includeScreen?: boolean
      fresh?: boolean
      probeApproval?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'steer'
      threadId: string
      text?: string
      force?: boolean
      wakeIfSleeping?: boolean
      notifyMain?: boolean
    })
  | (ProjectCommandBase & {
      subcommand: 'resolve'
      threadId: string
      summary?: string
    })
  | (ProjectCommandBase & {
      subcommand: 'report'
      summary?: string
      stdin?: boolean
      threadId?: string
    })
  | ProjectMemoryCommand
  | ProjectLibraryCommand
  | ProjectMessageCommand
  | (ProjectCommandBase & {
      subcommand: 'handoff'
      engine?: ProjectEngineId
      model?: string
      effort?: string
      reason?: string
      title?: string
      deliveryMode?: ProjectDeliveryMode
    })

export interface ProjectEnvContext {
  projectSlug?: string
  projectId?: string
  threadId?: string
  role?: 'main' | 'thread'
  sockPath?: string
  apiUrl?: string
  token?: string
  timeoutMs?: number
}

export interface ProjectRpcErrorPayload {
  code?: string
  message: string
  p2pCode?: string
  conflictCode?: string
  reason?: string
}

export type ProjectRpcResponseEnvelope =
  | { id?: string | null; ok: true; data: unknown }
  | {
      id?: string | null
      ok: false
      status?: number
      error?: ProjectRpcErrorPayload
    }
