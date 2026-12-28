/**
 * Typed RPC wrappers for Projects v2 resources:
 * Library (`listTree`, `upload`, `createFolder`, `linkFolder`, `unlinkFolder`,
 * `readFile`, `removeEntry`), Routines (`list`, `upsert`, `delete`, `runNow`),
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
import { getProjectsBridge, loadProjectDetail } from './projects-store.ts'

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
  projectSlug: string,
  options?: {
    type?: LibraryFileTypeFilter
    sortBy?: LibrarySortField
    sortDir?: LibrarySortDirection
  },
): Promise<LibraryTreeResult> {
  const bridge = requireProjectsBridge()
  return (await bridge.library({
    action: 'listTree',
    projectSlug,
    ...options,
  })) as LibraryTreeResult
}

export async function uploadProjectLibraryFile(
  projectSlug: string,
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
  return (await bridge.library({
    action: 'upload',
    projectSlug,
    ...input,
  })) as LibraryNode
}

export async function createProjectLibraryFolder(
  projectSlug: string,
  relativePath: string,
): Promise<LibraryNode> {
  const bridge = requireProjectsBridge()
  return (await bridge.library({
    action: 'createFolder',
    projectSlug,
    relativePath,
  })) as LibraryNode
}

export async function linkProjectLibraryFolder(
  projectSlug: string,
  hostPath: string,
  name?: string,
): Promise<LibraryLinkedFolder> {
  const bridge = requireProjectsBridge()
  return (await bridge.library({
    action: 'linkFolder',
    projectSlug,
    hostPath,
    ...(name ? { name } : {}),
  })) as LibraryLinkedFolder
}

export async function readProjectLibraryFile(
  projectSlug: string,
  targetPath: string,
  options?: { offset?: number; maxBytes?: number; linkedFolderId?: string },
): Promise<LibraryReadFileResult> {
  const bridge = requireProjectsBridge()
  return (await bridge.library({
    action: 'readFile',
    projectSlug,
    targetPath,
    ...options,
  })) as LibraryReadFileResult
}

export async function removeProjectLibraryEntry(
  projectSlug: string,
  targetPath: string,
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.library({
    action: 'removeEntry',
    projectSlug,
    targetPath,
  })) as { removed?: boolean } | undefined
  return res?.removed === true
}

// ---------------------------------------------------------------------------
// Routines
// ---------------------------------------------------------------------------

export async function listProjectRoutines(projectSlug: string): Promise<{
  routines: ProjectRoutine[]
  recentRuns: ProjectRoutineRunRecord[]
}> {
  const bridge = requireProjectsBridge()
  const raw = await bridge.routines({
    action: 'list',
    projectSlug,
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
  projectSlug: string,
  routine: {
    id?: string
    name: string
    prompt: string
    enabled: boolean
    trigger: ProjectRoutineTrigger
    engine?: ProjectEngineTarget
    target?: ProjectRoutineTarget
    notifyMain?: boolean
  },
): Promise<ProjectRoutine> {
  const bridge = requireProjectsBridge()
  return (await bridge.routines({
    action: 'upsert',
    projectSlug,
    routine,
  })) as ProjectRoutine
}

export function toggleProjectRoutineEnabled(
  projectSlug: string,
  routine: ProjectRoutine,
  enabled: boolean,
): Promise<ProjectRoutine> {
  return upsertProjectRoutine(projectSlug, {
    id: routine.id,
    name: routine.name,
    prompt: routine.prompt,
    enabled,
    trigger: routine.trigger,
    ...(routine.engine ? { engine: routine.engine } : {}),
    ...(routine.target ? { target: routine.target } : {}),
    ...(routine.notifyMain !== undefined && routine.target !== 'main'
      ? { notifyMain: routine.notifyMain }
      : {}),
  })
}

export async function deleteProjectRoutine(
  projectSlug: string,
  routineId: string,
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.routines({
    action: 'delete',
    projectSlug,
    routineId,
  })) as { deleted?: boolean } | undefined
  return res?.deleted === true
}

export async function runProjectRoutineNow(
  projectSlug: string,
  routineId: string,
): Promise<ProjectRoutineRunRecord> {
  const bridge = requireProjectsBridge()
  return (await bridge.routines({
    action: 'runNow',
    projectSlug,
    routineId,
  })) as ProjectRoutineRunRecord
}

// ---------------------------------------------------------------------------
// Instructions, Memory & P2P Grants
// ---------------------------------------------------------------------------

export async function readProjectInstructions(
  projectSlug: string,
): Promise<string> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.instructions({
    action: 'read',
    projectSlug,
  })) as { content?: string } | undefined
  return typeof res?.content === 'string' ? res.content : ''
}

export async function writeProjectInstructions(
  projectSlug: string,
  content: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  await bridge.instructions({ action: 'write', projectSlug, content })
  await loadProjectDetail(projectSlug)
}

export async function listProjectMemoryFiles(options: {
  layer: ProjectMemoryLayer
  projectSlug?: string
  includeAccount?: boolean
}): Promise<ProjectMemoryFileSummary[]> {
  const bridge = requireProjectsBridge()
  const res = await bridge.memory({
    action: 'list',
    layer: options.layer,
    ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
    ...(options.includeAccount !== undefined
      ? { includeAccount: options.includeAccount }
      : {}),
  })
  return Array.isArray(res) ? (res as ProjectMemoryFileSummary[]) : []
}

export async function readProjectMemoryFile(options: {
  layer: ProjectMemoryLayer
  projectSlug?: string
  filename: string
}): Promise<ProjectMemoryFileDetail | null> {
  const bridge = requireProjectsBridge()
  const res = await bridge.memory({
    action: 'read',
    layer: options.layer,
    ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
    filename: options.filename,
  })
  return (res as ProjectMemoryFileDetail | null) ?? null
}

export async function saveProjectMemoryEntry(options: {
  layer: ProjectMemoryLayer
  projectSlug?: string
  name: string
  description?: string
  type: ProjectMemoryType
  content: string
  filename?: string
}): Promise<ProjectMemoryEntry> {
  const bridge = requireProjectsBridge()
  return (await bridge.memory({
    action: 'save',
    layer: options.layer,
    ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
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
  projectSlug?: string
  text: string
  type?: ProjectMemoryType
}): Promise<ProjectMemoryEntry> {
  const bridge = requireProjectsBridge()
  return (await bridge.memory({
    action: 'quickAdd',
    layer: options.layer,
    ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
    text: options.text,
    ...(options.type ? { type: options.type } : {}),
  })) as ProjectMemoryEntry
}

export async function deleteProjectMemoryEntry(options: {
  layer: ProjectMemoryLayer
  projectSlug?: string
  filename: string
}): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.memory({
    action: 'delete',
    layer: options.layer,
    ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
    filename: options.filename,
  })) as { deleted?: boolean } | undefined
  return res?.deleted === true
}

export async function lintProjectMemory(options: {
  layer: ProjectMemoryLayer
  projectSlug?: string
  includeAccount?: boolean
}): Promise<ProjectMemoryLintReport[]> {
  const bridge = requireProjectsBridge()
  const res = await bridge.memory({
    action: 'lint',
    layer: options.layer,
    ...(options.projectSlug ? { projectSlug: options.projectSlug } : {}),
    ...(options.includeAccount !== undefined
      ? { includeAccount: options.includeAccount }
      : {}),
  })
  return Array.isArray(res) ? (res as ProjectMemoryLintReport[]) : []
}

export async function revokeProjectP2PGrant(
  projectSlugA: string,
  projectSlugB: string,
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.message({
    action: 'revokeGrant',
    projectSlugA,
    projectSlugB,
  })) as { revoked?: boolean } | undefined
  await Promise.all([
    loadProjectDetail(projectSlugA).catch(() => null),
    loadProjectDetail(projectSlugB).catch(() => null),
  ])
  return res?.revoked === true
}
