/**
 * Per-project piggyback delta store (`pendingMainUpdates`) for Vela Projects v2.
 *
 * Records compact thread/routine/resolution updates that did NOT immediately
 * wake the Main Coordinator, deduplicated per `threadId` with a monotonically
 * increasing `seq` so Main send callers can safely `peek()` before sending and
 * `consume(watermark)` only after delivery succeeds without dropping concurrent
 * updates (`seq > watermark`).
 */

import { formatProjectUpdatesTrailer } from '../../shared/display-projection/plain-preview.ts'
import {
  PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
  type ProjectPendingMainUpdate,
} from '../../shared/projects.ts'
import { truncateHeadTail } from './truncation.ts'

export type RecordPendingMainUpdateInput = Omit<ProjectPendingMainUpdate, 'seq'>

export type PeekPendingMainUpdatesResult = {
  watermark: number
  entries: ProjectPendingMainUpdate[]
  trailer: string
}

export type ProjectPendingMainUpdatesTrackerOptions = {
  onChanged?: (projectSlug: string, updates: ProjectPendingMainUpdate[]) => void
}

function compactSummary(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return truncateHeadTail(
    collapsed,
    PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
  ).text.replace(/\s+/g, ' ')
}

export class ProjectPendingMainUpdatesTracker {
  private readonly entriesByProject = new Map<
    string,
    Map<string, ProjectPendingMainUpdate>
  >()
  private readonly onChanged?: (
    projectSlug: string,
    updates: ProjectPendingMainUpdate[],
  ) => void
  private nextSeq = 0

  constructor(options: ProjectPendingMainUpdatesTrackerOptions = {}) {
    this.onChanged = options.onChanged
  }

  record(input: RecordPendingMainUpdateInput): ProjectPendingMainUpdate {
    let byThread = this.entriesByProject.get(input.projectSlug)
    if (!byThread) {
      byThread = new Map()
      this.entriesByProject.set(input.projectSlug, byThread)
    }
    const entry: ProjectPendingMainUpdate = {
      seq: ++this.nextSeq,
      projectSlug: input.projectSlug,
      threadId: input.threadId,
      threadTitle: input.threadTitle.trim() || input.threadId,
      status: input.status,
      kind: input.kind,
      summary: compactSummary(input.summary),
      updatedAt: input.updatedAt,
    }
    byThread.set(entry.threadId, entry)
    this.onChanged?.(input.projectSlug, this.list(input.projectSlug))
    return { ...entry }
  }

  list(projectSlug: string): ProjectPendingMainUpdate[] {
    const byThread = this.entriesByProject.get(projectSlug)
    if (!byThread || byThread.size === 0) return []
    return [...byThread.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => ({ ...entry }))
  }

  peek(projectSlug: string): PeekPendingMainUpdatesResult {
    const entries = this.list(projectSlug)
    if (entries.length === 0) {
      return { watermark: 0, entries: [], trailer: '' }
    }
    const watermark = entries[entries.length - 1]!.seq
    return {
      watermark,
      entries,
      trailer: formatProjectUpdatesTrailer(entries),
    }
  }

  consume(projectSlug: string, watermark: number): number {
    if (watermark <= 0) return 0
    const byThread = this.entriesByProject.get(projectSlug)
    if (!byThread || byThread.size === 0) return 0
    let removed = 0
    for (const [threadId, entry] of [...byThread.entries()]) {
      if (entry.seq <= watermark) {
        byThread.delete(threadId)
        removed += 1
      }
    }
    if (byThread.size === 0) {
      this.entriesByProject.delete(projectSlug)
    }
    if (removed > 0) {
      this.onChanged?.(projectSlug, this.list(projectSlug))
    }
    return removed
  }

  removeThreads(projectSlug: string, threadIds: readonly string[]): number {
    if (threadIds.length === 0) return 0
    const byThread = this.entriesByProject.get(projectSlug)
    if (!byThread || byThread.size === 0) return 0
    let removed = 0
    for (const threadId of threadIds) {
      if (byThread.delete(threadId)) removed += 1
    }
    if (byThread.size === 0) {
      this.entriesByProject.delete(projectSlug)
    }
    if (removed > 0) {
      this.onChanged?.(projectSlug, this.list(projectSlug))
    }
    return removed
  }

  dismiss(projectSlug: string): number {
    const byThread = this.entriesByProject.get(projectSlug)
    if (!byThread || byThread.size === 0) return 0
    const count = byThread.size
    this.entriesByProject.delete(projectSlug)
    this.onChanged?.(projectSlug, [])
    return count
  }

  clearProject(projectSlug: string): void {
    this.dismiss(projectSlug)
  }

  dispose(): void {
    this.entriesByProject.clear()
  }
}
