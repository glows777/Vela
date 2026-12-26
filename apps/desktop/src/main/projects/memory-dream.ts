/**
 * Lightweight, Electron-free idle Dreaming consolidation & deduplication helper
 * for `ProjectMemoryService`.
 *
 * Operates exclusively under `ProjectMemoryService.withLayerLock` using atomic
 * temp-file renames so idle consolidation can never race live parallel threads.
 */

import { createHash } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PROJECT_MEMORY_MAX_NOTE_CHARS,
  type ProjectMemoryEntry,
  type ProjectMemoryLayer,
  type ProjectMemoryLintReport,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
} from './atomic-fs.ts'
import {
  buildMemoryIndexContent,
  type ProjectMemoryService,
  type ProjectMemoryTarget,
  serializeMemoryEntry,
} from './memory-service.ts'
import { assertContainedPath } from './paths.ts'

type MemoryDreamMergeGroup = {
  reason: 'duplicate_name' | 'duplicate_content'
  survivorFilename: string
  removedFilenames: string[]
  mergedName: string
}

export type MemoryDreamReport = {
  layer: ProjectMemoryLayer
  slug?: string
  dryRun: boolean
  scannedCount: number
  mergedGroups: MemoryDreamMergeGroup[]
  skippedOversizedGroups: number
  deletedFiles: string[]
  updatedFiles: string[]
  repairedIndex: boolean
  indexLines: number
  remainingLint: ProjectMemoryLintReport[]
  durationMs: number
}

export type MemoryDreamOptions = {
  dryRun?: boolean
  baseDir?: string
  pathExists?: (candidate: string) => Promise<boolean>
}

const MAX_READ_BYTES = 512 * 1024
const MAX_MERGED_SOURCES = 10

function normalizeNameKey(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
}

function normalizeContentKey(content: string): string {
  const collapsed = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
  return createHash('sha256').update(collapsed).digest('hex')
}

function mergeContentBlocks(contents: readonly string[]): string | null {
  const blocks: string[] = []
  const seen = new Set<string>()
  for (const raw of contents) {
    const paragraphs = raw
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((part) => part.trim())
      .filter(Boolean)
    for (const block of paragraphs) {
      const key = block.replace(/\s+/g, ' ').toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      blocks.push(block)
    }
  }
  const merged = blocks.join('\n\n')
  if (merged.length > PROJECT_MEMORY_MAX_NOTE_CHARS) return null
  return merged
}

function pickBestDescription(entries: readonly ProjectMemoryEntry[]): string {
  let best = ''
  for (const entry of entries) {
    const candidate = entry.description.trim()
    if (candidate.length > best.length) best = candidate
  }
  return best || entries[0]!.name
}

function mergeGroupSources(entries: readonly ProjectMemoryEntry[]): {
  sourceThreadId?: string
  sources?: string[]
} {
  const sources: string[] = []
  const seen = new Set<string>()
  let latestThreadId: string | undefined
  let latestWriteAt = -1

  for (const entry of entries) {
    for (const src of entry.sources ?? []) {
      const trimmed = src.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        sources.push(trimmed)
      }
    }
    if (entry.sourceThreadId?.trim()) {
      const trimmed = entry.sourceThreadId.trim()
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        sources.push(trimmed)
      }
      const writeAt = entry.lastWriteAt ?? 0
      if (writeAt >= latestWriteAt) {
        latestWriteAt = writeAt
        latestThreadId = trimmed
      }
    }
  }

  return {
    ...(latestThreadId ? { sourceThreadId: latestThreadId } : {}),
    ...(sources.length > 0
      ? { sources: sources.slice(-MAX_MERGED_SOURCES) }
      : {}),
  }
}

function sortGroupNewestFirst(
  entries: readonly ProjectMemoryEntry[],
): ProjectMemoryEntry[] {
  return [...entries].sort((a, b) => {
    const delta = (b.lastWriteAt ?? 0) - (a.lastWriteAt ?? 0)
    if (delta !== 0) return delta
    return a.filename.localeCompare(b.filename)
  })
}

/**
 * Runs deterministic consolidation & deduplication on one memory layer:
 * 1. Merges duplicate-name notes of the same type (preserving unique blocks & provenance)
 * 2. Deduplicates identical-content notes of the same type
 * 3. Repairs and compacts `MEMORY.md` to strictly <= 200 lines
 */
export async function runMemoryDream(
  service: ProjectMemoryService,
  target: ProjectMemoryTarget,
  options: MemoryDreamOptions = {},
): Promise<MemoryDreamReport> {
  const started = Date.now()
  const dryRun = options.dryRun ?? false

  const lockedResult = await service.withLayerLock(target, async (loc) => {
    const { entries: initialEntries } = await service.scanLayerTopicFiles(loc)
    const working = new Map(
      initialEntries.map((entry) => [entry.filename, entry]),
    )
    const mergedGroups: MemoryDreamMergeGroup[] = []
    let skippedOversizedGroups = 0
    const deletedFiles = new Set<string>()
    const updatedFiles = new Set<string>()

    const applyMergePass = (
      reason: 'duplicate_name' | 'duplicate_content',
      keyOf: (entry: ProjectMemoryEntry) => string,
    ) => {
      const buckets = new Map<string, ProjectMemoryEntry[]>()
      for (const entry of working.values()) {
        const key = keyOf(entry)
        const bucket = buckets.get(key)
        if (bucket) bucket.push(entry)
        else buckets.set(key, [entry])
      }
      for (const group of buckets.values()) {
        if (group.length <= 1) continue
        const ordered = sortGroupNewestFirst(group)
        const mergedContent = mergeContentBlocks(
          ordered.map((item) => item.content),
        )
        if (mergedContent === null) {
          // Never truncate and delete source notes when combined content exceeds the 16K note cap.
          skippedOversizedGroups++
          continue
        }
        const survivor = ordered[0]!
        const duplicates = ordered.slice(1)
        const mergedDescription = pickBestDescription(ordered)
        const provenance = mergeGroupSources(ordered)
        const maxWriteAt = Math.max(
          ...ordered.map((item) => item.lastWriteAt ?? 0),
        )
        const now = Math.max(Date.now(), maxWriteAt + 1)

        const updatedSurvivor: ProjectMemoryEntry = {
          ...survivor,
          description: mergedDescription,
          content: mergedContent,
          lastWriteAt: now,
          lastReadAt: Math.max(survivor.lastReadAt ?? 0, now),
          ...(provenance.sourceThreadId
            ? { sourceThreadId: provenance.sourceThreadId }
            : {}),
          ...(provenance.sources ? { sources: provenance.sources } : {}),
        }
        working.set(survivor.filename, updatedSurvivor)
        updatedFiles.add(survivor.filename)

        const removedNames: string[] = []
        for (const dup of duplicates) {
          working.delete(dup.filename)
          deletedFiles.add(dup.filename)
          updatedFiles.delete(dup.filename)
          removedNames.push(dup.filename)
        }
        mergedGroups.push({
          reason,
          survivorFilename: survivor.filename,
          removedFilenames: removedNames.sort(),
          mergedName: updatedSurvivor.name,
        })
      }
    }

    applyMergePass(
      'duplicate_name',
      (entry) => `${entry.type}:${normalizeNameKey(entry.name)}`,
    )
    applyMergePass(
      'duplicate_content',
      (entry) => `${entry.type}:${normalizeContentKey(entry.content)}`,
    )

    const finalEntries = Array.from(working.values())
    const expectedIndex = buildMemoryIndexContent(finalEntries)
    const currentIndex = await readFileNoFollow(loc.indexFile, {
      rootBoundary: loc.memoryDir,
      maxBytes: MAX_READ_BYTES,
    })
    const repairedIndex =
      currentIndex !== expectedIndex ||
      deletedFiles.size > 0 ||
      updatedFiles.size > 0

    if (!dryRun) {
      for (const filename of updatedFiles) {
        const entry = working.get(filename)
        if (!entry) continue
        const serialized = serializeMemoryEntry({
          name: entry.name,
          description: entry.description,
          type: entry.type,
          content: entry.content,
          lastWriteAt: entry.lastWriteAt ?? Date.now(),
          lastReadAt: entry.lastReadAt ?? Date.now(),
          sourceThreadId: entry.sourceThreadId,
          sources: entry.sources,
        })
        await writeFileAtomic(entry.filePath, serialized, {
          rootBoundary: loc.memoryDir,
          mode: PRIVATE_FILE_MODE,
        })
      }

      for (const filename of deletedFiles) {
        const filePath = assertContainedPath(
          loc.memoryDir,
          join(loc.memoryDir, filename),
        )
        await unlink(filePath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
        })
      }

      if (repairedIndex) {
        await writeFileAtomic(loc.indexFile, expectedIndex, {
          rootBoundary: loc.memoryDir,
          mode: PRIVATE_FILE_MODE,
        })
      }
    }

    return {
      scannedCount: initialEntries.length,
      mergedGroups,
      skippedOversizedGroups,
      deletedFiles: Array.from(deletedFiles).sort(),
      updatedFiles: Array.from(updatedFiles).sort(),
      repairedIndex,
      indexLines: expectedIndex.trimEnd().split('\n').length,
    }
  })

  const remainingLint = await service.lintLayer(target, {
    baseDir: options.baseDir,
    pathExists: options.pathExists,
  })

  return {
    layer: target.layer,
    ...(target.layer === 'project' ? { slug: target.slug } : {}),
    dryRun,
    ...lockedResult,
    remainingLint,
    durationMs: Math.max(0, Date.now() - started),
  }
}

export type ProjectMemoryDreamSchedulerOptions = {
  idleDelayMs?: number
  onReport?: (report: MemoryDreamReport) => void
  onError?: (target: ProjectMemoryTarget, error: unknown) => void
}

function targetKey(target: ProjectMemoryTarget): string {
  return target.layer === 'account' ? 'account' : `project:${target.slug}`
}

/**
 * Lightweight debounced idle scheduler for memory consolidation.
 * Timers are `unref()`ed and fully cleared on `dispose()` to guarantee zero leaks.
 */
export class ProjectMemoryDreamScheduler {
  private readonly idleDelayMs: number
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Map<string, Promise<MemoryDreamReport>>()
  private disposed = false

  constructor(
    private readonly service: ProjectMemoryService,
    private readonly options: ProjectMemoryDreamSchedulerOptions = {},
  ) {
    this.idleDelayMs = Math.max(10, options.idleDelayMs ?? 30_000)
  }

  schedule(target: ProjectMemoryTarget, options?: MemoryDreamOptions): void {
    if (this.disposed) return
    const key = targetKey(target)
    const existing = this.timers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      void this.runNow(target, options)
        .then((report) => this.options.onReport?.(report))
        .catch((error: unknown) => this.options.onError?.(target, error))
    }, this.idleDelayMs)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  cancel(target: ProjectMemoryTarget): void {
    const key = targetKey(target)
    const existing = this.timers.get(key)
    if (existing) {
      clearTimeout(existing)
      this.timers.delete(key)
    }
  }

  async runNow(
    target: ProjectMemoryTarget,
    options?: MemoryDreamOptions,
  ): Promise<MemoryDreamReport> {
    if (this.disposed) {
      throw new Error('ProjectMemoryDreamScheduler is disposed.')
    }
    this.cancel(target)
    const key = targetKey(target)
    const active = this.inFlight.get(key)
    if (active) return await active
    const task = runMemoryDream(this.service, target, options).finally(() => {
      if (this.inFlight.get(key) === task) {
        this.inFlight.delete(key)
      }
    })
    this.inFlight.set(key, task)
    return await task
  }

  pendingCount(): number {
    return this.timers.size
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
    await Promise.allSettled(this.inFlight.values())
    this.inFlight.clear()
  }
}
