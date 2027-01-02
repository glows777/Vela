/**
 * Projects v3 maintenance helpers:
 * - Strictly read-only `activeWork` projection from `/channel_private/` memory
 * - Deterministic `flushMemoryAndCompact` combining `runMemoryDream` under
 *   `withLayerLock` with state-aware per-turn Coordinator flush notification
 *   (ZERO edits to static `prompts.ts` — 0 Prompt Cache impact).
 */

import { lstat } from 'node:fs/promises'
import type {
  ProjectActiveWorkProjection,
  ProjectFlushCoordinatorAction,
  ProjectFlushMemoryCompactResult,
} from '../../shared/projects-bridge.ts'
import { runMemoryDream } from './memory-dream.ts'
import { parseMemoryFrontmatter } from './memory-format.ts'
import { readDirectoryMarkdownFiles } from './memory-layer-fs.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type { ProjectContext } from './project-context.ts'
import { requireProject } from './thread-status.ts'

const ACTIVE_WORK_PREVIEW_MAX_CHARS = 600

function normalizeActiveWorkKey(value: string): string {
  return value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ')
}

function isActiveWorkFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  if (lower === 'active-work.md' || lower === 'active_work.md') return true
  const stem = lower.replace(/\.md$/i, '')
  const normalized = normalizeActiveWorkKey(stem)
  return normalized === 'active work' || normalized === 'project active work'
}

function stripLeadingFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/.exec(normalized)
  return match ? normalized.slice(match[0].length) : normalized
}

function boundActiveWorkPreview(rawBody: string): {
  preview: string
  totalLines: number
} {
  const normalized = rawBody
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '')
  const totalLines =
    normalized.trim().length === 0 ? 0 : normalized.split('\n').length
  const trimmed = normalized.trim()
  if (trimmed.length <= ACTIVE_WORK_PREVIEW_MAX_CHARS) {
    return { preview: trimmed, totalLines }
  }
  let cut = ACTIVE_WORK_PREVIEW_MAX_CHARS - 1
  const lastCode = trimmed.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1
  }
  const sliced = trimmed.slice(0, cut).trimEnd()
  return { preview: `${sliced}…`, totalLines }
}

/**
 * Inspects a project's `/channel_private/` memory strictly read-only for an
 * `active-work.md` file or an entry whose normalized name is `active-work` /
 * `active work`. Returns `undefined` when absent (never creates directories or
 * files).
 */
export async function readProjectActiveWorkProjection(
  memoryService: ProjectMemoryService,
  slug: string,
): Promise<ProjectActiveWorkProjection | undefined> {
  const loc = memoryService.resolveLayerLocation({ layer: 'project', slug })
  const files = await readDirectoryMarkdownFiles({
    dirPath: loc.memoryDir,
    rootBoundary: loc.memoryDir,
    includeIndex: false,
  })
  if (files.length === 0) return undefined

  type Candidate = {
    exactFilename: boolean
    filename: string
    name: string
    description: string
    body: string
    updatedAt: number
  }
  const candidates: Candidate[] = []

  for (const file of files) {
    const exactFilename = file.filename.toLowerCase() === 'active-work.md'
    const parsed = parseMemoryFrontmatter(file.raw, { defaultType: 'project' })
    const nameMatches =
      parsed.ok && normalizeActiveWorkKey(parsed.entry.name) === 'active work'
    const fileMatches = isActiveWorkFilename(file.filename)
    if (!exactFilename && !nameMatches && !fileMatches) continue

    const stat = await lstat(file.filePath).catch(() => null)
    const fallbackMtime = Math.round(stat ? stat.mtimeMs : Date.now())
    if (parsed.ok) {
      candidates.push({
        exactFilename,
        filename: file.filename,
        name: parsed.entry.name.trim() || 'Active Work',
        description: parsed.entry.description.trim(),
        body: parsed.entry.content,
        updatedAt: Math.round(parsed.entry.lastWriteAt ?? fallbackMtime),
      })
    } else if (exactFilename || fileMatches) {
      candidates.push({
        exactFilename,
        filename: file.filename,
        name: 'Active Work',
        description: '',
        body: stripLeadingFrontmatter(file.raw),
        updatedAt: fallbackMtime,
      })
    }
  }

  if (candidates.length === 0) return undefined
  candidates.sort((a, b) => {
    if (a.exactFilename !== b.exactFilename) return a.exactFilename ? -1 : 1
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
    return a.filename.localeCompare(b.filename)
  })
  const winner = candidates[0]!
  const { preview, totalLines } = boundActiveWorkPreview(winner.body)
  return {
    filename: winner.filename,
    name: winner.name,
    description: winner.description,
    preview,
    updatedAt: winner.updatedAt,
    totalLines,
  }
}

function buildCoordinatorFlushPrompt(
  dreamReport: ProjectFlushMemoryCompactResult['dreamReport'],
): string {
  return [
    'Memory maintenance requested (Flush Memory & Compact).',
    `Deterministic consolidation completed (${dreamReport.scannedCount} notes scanned, ${dreamReport.mergedGroupCount} merged, MEMORY.md is ${dreamReport.indexLines} lines, ${dreamReport.remainingLintCount} lint items).`,
    'Flush any durable decisions, lessons, or active-work state from your current context into `/channel_private/` memory (keeping notes concise and `MEMORY.md` <= 200 lines), then conclude this turn explicitly with `post_message` or `no_reply_needed`.',
  ].join(' ')
}

export type ProjectFlushMemoryContext = Pick<
  ProjectContext,
  'store' | 'wakeScheduler' | 'resolveTarget' | 'now'
> & {
  readonly memoryService: ProjectMemoryService
}

/**
 * Runs deterministic `runMemoryDream` on `/channel_private/` under
 * `withLayerLock` and, unless `requestCoordinatorFlush === false`, safely
 * checks Coordinator live state to either notify immediately, queue cleanly
 * (with `deferDrain: true` when working without an in-flight wake), or skip
 * with an explicit structured status (`skipped_blocked`, `skipped_paused`,
 * `skipped_offline`).
 */
export async function flushProjectMemoryAndCompact(
  ctx: ProjectFlushMemoryContext,
  slug: string,
  options?: { requestCoordinatorFlush?: boolean },
): Promise<ProjectFlushMemoryCompactResult> {
  const project = await requireProject(ctx.store, slug, {
    action: 'flushing project memory',
    rpcError: true,
  })
  const dream = await runMemoryDream(ctx.memoryService, {
    layer: 'project',
    slug: project.slug,
  })
  const dreamReport: ProjectFlushMemoryCompactResult['dreamReport'] = {
    scannedCount: dream.scannedCount,
    mergedGroupCount: dream.mergedGroups.length,
    deletedFiles: dream.deletedFiles,
    updatedFiles: dream.updatedFiles,
    repairedIndex: dream.repairedIndex,
    indexLines: dream.indexLines,
    remainingLintCount: dream.remainingLint.length,
    durationMs: dream.durationMs,
  }

  if (options?.requestCoordinatorFlush === false) {
    return {
      projectSlug: project.slug,
      dreamReport,
      coordinatorAction: 'skipped',
    }
  }

  const resolved = await ctx.resolveTarget(project.slug, 'channel')
  const { wakeTarget } = resolved
  if (!resolved.isLiveAwake || !resolved.terminal) {
    return {
      projectSlug: project.slug,
      dreamReport,
      coordinatorAction: 'skipped_offline',
    }
  }
  if (resolved.terminal.status?.state === 'blocked') {
    return {
      projectSlug: project.slug,
      dreamReport,
      coordinatorAction: 'skipped_blocked',
    }
  }
  const queueState = ctx.wakeScheduler.getQueueState(project.slug, wakeTarget)
  if (queueState.paused) {
    return {
      projectSlug: project.slug,
      dreamReport,
      coordinatorAction: 'skipped_paused',
    }
  }

  const inFlight = ctx.wakeScheduler.getInFlightWake(project.slug, wakeTarget)
  const isWorking = resolved.terminal.status?.state === 'working'
  const deferDrain = inFlight === null && isWorking
  const expectedTerminalAddress = resolved.terminal.address

  const promptText = buildCoordinatorFlushPrompt(dreamReport)
  let dispatched = false
  let immediateSkipAction: ProjectFlushCoordinatorAction | null = null
  let deliveryError: Error | null = null

  await ctx.wakeScheduler.enqueueWake(
    project.slug,
    wakeTarget,
    {
      reason: 'event',
      eventKind: 'memory_flush_compact',
      timestamp: ctx.now(),
      content: promptText,
      skipBlockedRecovery: true,
      beforeDeliver: async () => {
        const latest = await ctx.resolveTarget(project.slug, 'channel')
        if (
          !latest.isLiveAwake ||
          !latest.terminal ||
          latest.terminal.address !== expectedTerminalAddress
        ) {
          if (!dispatched) immediateSkipAction = 'skipped_offline'
          return false
        }
        if (latest.terminal.status?.state === 'blocked') {
          if (!dispatched) immediateSkipAction = 'skipped_blocked'
          return false
        }
        return true
      },
      onDispatched: () => {
        dispatched = true
      },
      onDeliveryError: (error) => {
        deliveryError = error
      },
    },
    deferDrain ? { deferDrain: true } : undefined,
  )

  if (deliveryError) {
    throw deliveryError
  }

  const coordinatorAction: ProjectFlushCoordinatorAction = dispatched
    ? 'notified'
    : (immediateSkipAction ?? 'queued')

  return {
    projectSlug: project.slug,
    dreamReport,
    coordinatorAction,
  }
}
