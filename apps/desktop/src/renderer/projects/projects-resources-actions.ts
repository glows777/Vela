/**
 * Typed host-aware RPC wrappers for Projects resources:
 * Library, Routines, Instructions, Memory, and P2P grant revocation.
 */

import type {
  LibraryFileTypeFilter,
  LibraryLinkedFolder,
  LibraryNode,
  LibraryReadFileResult,
  LibrarySortDirection,
  LibrarySortField,
  LibraryTreeResult,
  ProjectEngineTarget,
  ProjectMemoryEntry,
  ProjectMemoryFileDetail,
  ProjectMemoryFileSummary,
  ProjectMemoryLayer,
  ProjectMemoryLintReport,
  ProjectMemoryType,
  ProjectRoutine,
  ProjectRoutineRunRecord,
  ProjectRoutineTarget,
  ProjectRoutineTrigger,
} from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import {
  getProjectsBridge,
  loadProjectDetail,
  requireProjectRpc,
  splitProjectKey,
  syncProjectLibraryScope,
} from './projects-store.ts'

export function formatLibraryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatShortTimestamp(
  timestampMs: number | undefined,
  locale: string,
): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000))
  if (diffSec < 60) return locale.startsWith('zh') ? '刚刚' : 'Just now'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h`
  return new Date(timestampMs).toLocaleDateString(
    locale.startsWith('zh') ? 'zh-CN' : 'en-US',
    { month: 'short', day: 'numeric' },
  )
}

export function formatRoutineTriggerSummary(
  trigger: ProjectRoutineTrigger,
): string {
  if (trigger.kind === 'cron') {
    return trigger.timezone
      ? `${trigger.expression} (${trigger.timezone})`
      : trigger.expression
  }
  const bits = ['Webhook', trigger.event]
  if (trigger.repo) bits.push(trigger.repo)
  if (trigger.filter) bits.push(trigger.filter)
  return bits.join(' · ')
}

function callMemory(
  action: 'list' | 'read' | 'save' | 'quickAdd' | 'delete' | 'lint',
  layer: ProjectMemoryLayer,
  projectKey: ProjectKey | undefined,
  extra: Record<string, unknown> = {},
) {
  const bridge = getProjectsBridge()
  if (!bridge) throw new Error('Projects runtime is unavailable.')
  const parsed = projectKey ? splitProjectKey(projectKey) : null
  return bridge.memory({
    action,
    layer,
    ...(parsed
      ? {
          projectSlug: parsed.projectSlug,
          ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
        }
      : {}),
    ...extra,
  } as Parameters<typeof bridge.memory>[0])
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

export async function listProjectLibraryTree(
  projectKey: ProjectKey,
  options?: {
    type?: LibraryFileTypeFilter
    sortBy?: LibrarySortField
    sortDir?: LibrarySortDirection
  },
): Promise<LibraryTreeResult> {
  const { bridge, target } = requireProjectRpc(projectKey)
  const tree = (await bridge.library({
    action: 'listTree',
    ...target,
    ...options,
  })) as LibraryTreeResult
  if (!options?.type || options.type === 'all') {
    syncProjectLibraryScope(projectKey, tree)
  }
  return tree
}

export async function uploadProjectLibraryFile(
  projectKey: ProjectKey,
  input:
    | {
        sourcePath: string
        relativePath?: string
        targetDir?: string
        overwrite?: boolean
      }
    | {
        relativePath: string
        content: string
        encoding?: 'utf8' | 'base64'
        overwrite?: boolean
      },
): Promise<LibraryNode> {
  const { bridge, isRemote, target } = requireProjectRpc(projectKey)
  if (isRemote && 'sourcePath' in input) {
    throw new Error(
      'Uploading by local filesystem path is not allowed for remote host projects; use inline content upload.',
    )
  }
  return (await bridge.library({
    action: 'upload',
    ...target,
    ...input,
  })) as LibraryNode
}

export async function createProjectLibraryFolder(
  projectKey: ProjectKey,
  relativePath: string,
): Promise<LibraryNode> {
  const { bridge, target } = requireProjectRpc(projectKey)
  return (await bridge.library({
    action: 'createFolder',
    ...target,
    relativePath,
  })) as LibraryNode
}

export async function linkProjectLibraryFolder(
  projectKey: ProjectKey,
  hostPath: string,
  name?: string,
): Promise<LibraryLinkedFolder> {
  const { bridge, projectSlug, isRemote } = requireProjectRpc(projectKey)
  if (isRemote) {
    throw new Error(
      'Linking local folders is only available for local projects.',
    )
  }
  const linked = (await bridge.library({
    action: 'linkFolder',
    projectSlug,
    hostPath,
    ...(name ? { name } : {}),
  })) as LibraryLinkedFolder
  void loadProjectDetail(projectKey, { force: true }).catch(() => null)
  return linked
}

export async function readProjectLibraryFile(
  projectKey: ProjectKey,
  targetPath: string,
  options?: { offset?: number; maxBytes?: number; linkedFolderId?: string },
): Promise<LibraryReadFileResult> {
  const { bridge, target } = requireProjectRpc(projectKey)
  return (await bridge.library({
    action: 'readFile',
    ...target,
    targetPath,
    ...options,
  })) as LibraryReadFileResult
}

export async function removeProjectLibraryEntry(
  projectKey: ProjectKey,
  targetPath: string,
): Promise<boolean> {
  const { bridge, target } = requireProjectRpc(projectKey)
  const res = (await bridge.library({
    action: 'removeEntry',
    ...target,
    targetPath,
  })) as { removed?: boolean } | undefined
  if (
    res?.removed === true &&
    (targetPath === '@linked' || targetPath.startsWith('@linked/'))
  ) {
    void loadProjectDetail(projectKey, { force: true }).catch(() => null)
  }
  return res?.removed === true
}

// ---------------------------------------------------------------------------
// Routines
// ---------------------------------------------------------------------------

export async function listProjectRoutines(projectKey: ProjectKey): Promise<{
  routines: ProjectRoutine[]
  recentRuns: ProjectRoutineRunRecord[]
}> {
  const { bridge, target } = requireProjectRpc(projectKey)
  const raw = await bridge.routines({
    action: 'list',
    ...target,
    includeRecentRuns: true,
  })
  if (Array.isArray(raw)) {
    return { routines: raw as ProjectRoutine[], recentRuns: [] }
  }
  const obj = raw as {
    routines?: ProjectRoutine[]
    recentRuns?: ProjectRoutineRunRecord[]
  }
  return {
    routines: Array.isArray(obj?.routines) ? obj.routines : [],
    recentRuns: Array.isArray(obj?.recentRuns) ? obj.recentRuns : [],
  }
}

export async function upsertProjectRoutine(
  projectKey: ProjectKey,
  routine: {
    id?: string
    name: string
    prompt: string
    enabled: boolean
    trigger: ProjectRoutineTrigger
    engine?: ProjectEngineTarget
    target?: ProjectRoutineTarget
  },
): Promise<ProjectRoutine> {
  const { bridge, target } = requireProjectRpc(projectKey)
  return (await bridge.routines({
    action: 'upsert',
    ...target,
    routine,
  })) as ProjectRoutine
}

export function toggleProjectRoutineEnabled(
  projectKey: ProjectKey,
  routine: ProjectRoutine,
  enabled: boolean,
): Promise<ProjectRoutine> {
  return upsertProjectRoutine(projectKey, {
    id: routine.id,
    name: routine.name,
    prompt: routine.prompt,
    enabled,
    trigger: routine.trigger,
    ...(routine.engine ? { engine: routine.engine } : {}),
    ...(routine.target ? { target: routine.target } : {}),
  })
}

export async function deleteProjectRoutine(
  projectKey: ProjectKey,
  routineId: string,
): Promise<boolean> {
  const { bridge, target } = requireProjectRpc(projectKey)
  const res = (await bridge.routines({
    action: 'delete',
    ...target,
    routineId,
  })) as { deleted?: boolean } | undefined
  return res?.deleted === true
}

export async function runProjectRoutineNow(
  projectKey: ProjectKey,
  routineId: string,
): Promise<ProjectRoutineRunRecord> {
  const { bridge, target } = requireProjectRpc(projectKey)
  return (await bridge.routines({
    action: 'runNow',
    ...target,
    routineId,
  })) as ProjectRoutineRunRecord
}

// ---------------------------------------------------------------------------
// Instructions, Memory & P2P Grants
// ---------------------------------------------------------------------------

export async function readProjectInstructions(
  projectKey: ProjectKey,
): Promise<string> {
  const { bridge, target } = requireProjectRpc(projectKey)
  const res = (await bridge.instructions({ action: 'read', ...target })) as
    | { content?: string }
    | undefined
  return typeof res?.content === 'string' ? res.content : ''
}

export async function writeProjectInstructions(
  projectKey: ProjectKey,
  content: string,
): Promise<void> {
  const { bridge, key, target } = requireProjectRpc(projectKey)
  await bridge.instructions({ action: 'write', ...target, content })
  await loadProjectDetail(key)
}

export async function listProjectMemoryFiles(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  includeAccount?: boolean
}): Promise<ProjectMemoryFileSummary[]> {
  const res = await callMemory(
    'list',
    options.layer,
    options.projectSlug,
    options.includeAccount !== undefined
      ? { includeAccount: options.includeAccount }
      : {},
  )
  return Array.isArray(res) ? (res as ProjectMemoryFileSummary[]) : []
}

export async function readProjectMemoryFile(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  filename: string
}): Promise<ProjectMemoryFileDetail | null> {
  const res = await callMemory('read', options.layer, options.projectSlug, {
    filename: options.filename,
  })
  return (res as ProjectMemoryFileDetail | null) ?? null
}

export async function saveProjectMemoryEntry(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  name: string
  description?: string
  type: ProjectMemoryType
  content: string
  filename?: string
}): Promise<ProjectMemoryEntry> {
  return (await callMemory('save', options.layer, options.projectSlug, {
    name: options.name,
    type: options.type,
    content: options.content,
    ...(options.description !== undefined
      ? { description: options.description }
      : {}),
    ...(options.filename ? { filename: options.filename } : {}),
  })) as ProjectMemoryEntry
}

export async function quickAddProjectMemoryNote(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  text: string
  type?: ProjectMemoryType
}): Promise<ProjectMemoryEntry> {
  return (await callMemory('quickAdd', options.layer, options.projectSlug, {
    text: options.text,
    ...(options.type ? { type: options.type } : {}),
  })) as ProjectMemoryEntry
}

export async function deleteProjectMemoryEntry(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  filename: string
}): Promise<boolean> {
  const res = (await callMemory('delete', options.layer, options.projectSlug, {
    filename: options.filename,
  })) as { deleted?: boolean } | undefined
  return res?.deleted === true
}

export async function lintProjectMemory(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  includeAccount?: boolean
}): Promise<ProjectMemoryLintReport[]> {
  const res = await callMemory(
    'lint',
    options.layer,
    options.projectSlug,
    options.includeAccount !== undefined
      ? { includeAccount: options.includeAccount }
      : {},
  )
  return Array.isArray(res) ? (res as ProjectMemoryLintReport[]) : []
}

export async function revokeProjectP2PGrant(
  projectKeyA: ProjectKey,
  projectKeyB: ProjectKey,
): Promise<boolean> {
  const a = requireProjectRpc(projectKeyA)
  const b = splitProjectKey(projectKeyB)
  if ((a.hostId ?? undefined) !== (b.hostId ?? undefined)) {
    throw new Error(
      'Cross-host P2P grant revocation is not supported: both projects must belong to the same host.',
    )
  }
  const res = (await a.bridge.message({
    action: 'revokeGrant',
    projectSlugA: a.projectSlug,
    projectSlugB: b.projectSlug,
    ...(a.hostId ? { hostId: a.hostId } : {}),
  })) as { revoked?: boolean } | undefined
  await Promise.all([
    loadProjectDetail(a.key).catch(() => null),
    loadProjectDetail(b.key).catch(() => null),
  ])
  return res?.revoked === true
}
