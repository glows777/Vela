/**
 * Typed host-aware RPC wrappers for Projects resources:
 * Library (`listTree`, `upload`, `createFolder`, `linkFolder`, `readFile`,
 * `removeEntry`), Routines (`list`, `upsert`, `delete`, `runNow`),
 * Instructions (`read`, `write`), Memory (`list`, `read`, `save`, `quickAdd`,
 * `delete`, `lint`), and P2P grant revocation.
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
import type { ProjectsBridge } from '../../shared/projects-bridge.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import {
  getProjectsBridge,
  loadProjectDetail,
  splitProjectKey,
  syncProjectLibraryScope,
} from './projects-store.ts'

function requireProjectsBridge(): ProjectsBridge {
  const bridge = getProjectsBridge()
  if (!bridge) throw new Error('Projects runtime is unavailable.')
  return bridge
}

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
  const bits = [`Webhook`, trigger.event]
  if (trigger.repo) bits.push(trigger.repo)
  if (trigger.filter) bits.push(trigger.filter)
  return bits.join(' · ')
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
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const tree = (await bridge.library({
    action: 'listTree',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    ...options,
  })) as LibraryTreeResult
  // Filtered trees prune linked folders with no matching children; only sync
  // authoritative linked-folder scope from unfiltered trees.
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
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, isRemote } = splitProjectKey(projectKey)
  if (isRemote && 'sourcePath' in input) {
    throw new Error(
      'Uploading by local filesystem path is not allowed for remote host projects; use inline content upload.',
    )
  }
  return (await bridge.library({
    action: 'upload',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    ...input,
  })) as LibraryNode
}

export async function createProjectLibraryFolder(
  projectKey: ProjectKey,
  relativePath: string,
): Promise<LibraryNode> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return (await bridge.library({
    action: 'createFolder',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    relativePath,
  })) as LibraryNode
}

export async function linkProjectLibraryFolder(
  projectKey: ProjectKey,
  hostPath: string,
  name?: string,
): Promise<LibraryLinkedFolder> {
  const bridge = requireProjectsBridge()
  const { projectSlug, isRemote } = splitProjectKey(projectKey)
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
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return (await bridge.library({
    action: 'readFile',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    targetPath,
    ...options,
  })) as LibraryReadFileResult
}

export async function removeProjectLibraryEntry(
  projectKey: ProjectKey,
  targetPath: string,
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const res = (await bridge.library({
    action: 'removeEntry',
    projectSlug,
    ...(hostId ? { hostId } : {}),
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
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const raw = await bridge.routines({
    action: 'list',
    projectSlug,
    ...(hostId ? { hostId } : {}),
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
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return (await bridge.routines({
    action: 'upsert',
    projectSlug,
    ...(hostId ? { hostId } : {}),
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
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const res = (await bridge.routines({
    action: 'delete',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    routineId,
  })) as { deleted?: boolean } | undefined
  return res?.deleted === true
}

export async function runProjectRoutineNow(
  projectKey: ProjectKey,
  routineId: string,
): Promise<ProjectRoutineRunRecord> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return (await bridge.routines({
    action: 'runNow',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    routineId,
  })) as ProjectRoutineRunRecord
}

// ---------------------------------------------------------------------------
// Instructions, Memory & P2P Grants
// ---------------------------------------------------------------------------

export async function readProjectInstructions(
  projectKey: ProjectKey,
): Promise<string> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const res = (await bridge.instructions({
    action: 'read',
    projectSlug,
    ...(hostId ? { hostId } : {}),
  })) as { content?: string } | undefined
  return typeof res?.content === 'string' ? res.content : ''
}

export async function writeProjectInstructions(
  projectKey: ProjectKey,
  content: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  await bridge.instructions({
    action: 'write',
    projectSlug,
    ...(hostId ? { hostId } : {}),
    content,
  })
  await loadProjectDetail(key)
}

function resolveMemoryTarget(projectKey?: ProjectKey): {
  hostId?: string
  projectSlug?: string
} {
  if (!projectKey) return {}
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return { projectSlug, ...(hostId ? { hostId } : {}) }
}

export async function listProjectMemoryFiles(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  includeAccount?: boolean
}): Promise<ProjectMemoryFileSummary[]> {
  const bridge = requireProjectsBridge()
  const target = resolveMemoryTarget(options.projectSlug)
  const res = await bridge.memory({
    action: 'list',
    layer: options.layer,
    ...target,
    ...(options.includeAccount !== undefined
      ? { includeAccount: options.includeAccount }
      : {}),
  })
  return Array.isArray(res) ? (res as ProjectMemoryFileSummary[]) : []
}

export async function readProjectMemoryFile(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  filename: string
}): Promise<ProjectMemoryFileDetail | null> {
  const bridge = requireProjectsBridge()
  const target = resolveMemoryTarget(options.projectSlug)
  const res = await bridge.memory({
    action: 'read',
    layer: options.layer,
    ...target,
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
  const bridge = requireProjectsBridge()
  const target = resolveMemoryTarget(options.projectSlug)
  return (await bridge.memory({
    action: 'save',
    layer: options.layer,
    ...target,
    name: options.name,
    ...(options.description !== undefined
      ? { description: options.description }
      : {}),
    type: options.type,
    content: options.content,
    ...(options.filename ? { filename: options.filename } : {}),
  })) as ProjectMemoryEntry
}

export async function quickAddProjectMemoryNote(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  text: string
  type?: ProjectMemoryType
}): Promise<ProjectMemoryEntry> {
  const bridge = requireProjectsBridge()
  const target = resolveMemoryTarget(options.projectSlug)
  return (await bridge.memory({
    action: 'quickAdd',
    layer: options.layer,
    ...target,
    text: options.text,
    ...(options.type ? { type: options.type } : {}),
  })) as ProjectMemoryEntry
}

export async function deleteProjectMemoryEntry(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  filename: string
}): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const target = resolveMemoryTarget(options.projectSlug)
  const res = (await bridge.memory({
    action: 'delete',
    layer: options.layer,
    ...target,
    filename: options.filename,
  })) as { deleted?: boolean } | undefined
  return res?.deleted === true
}

export async function lintProjectMemory(options: {
  layer: ProjectMemoryLayer
  projectSlug?: ProjectKey
  includeAccount?: boolean
}): Promise<ProjectMemoryLintReport[]> {
  const bridge = requireProjectsBridge()
  const target = resolveMemoryTarget(options.projectSlug)
  const res = await bridge.memory({
    action: 'lint',
    layer: options.layer,
    ...target,
    ...(options.includeAccount !== undefined
      ? { includeAccount: options.includeAccount }
      : {}),
  })
  return Array.isArray(res) ? (res as ProjectMemoryLintReport[]) : []
}

export async function revokeProjectP2PGrant(
  projectKeyA: ProjectKey,
  projectKeyB: ProjectKey,
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const a = splitProjectKey(projectKeyA)
  const b = splitProjectKey(projectKeyB)
  if ((a.hostId ?? undefined) !== (b.hostId ?? undefined)) {
    throw new Error(
      'Cross-host P2P grant revocation is not supported: both projects must belong to the same host.',
    )
  }
  const res = (await bridge.message({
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
