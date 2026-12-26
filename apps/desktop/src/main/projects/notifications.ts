/**
 * Project-level notification coalescing for Vela Projects v2.
 *
 * Collapses burst thread completions, approvals (`waiting_human`), failures, and
 * non-silent routine completions per project into ONE structured
 * `ProjectNotificationEvent` ready for Desktop HUD and Mobile Bridge push.
 */

import { randomUUID } from 'node:crypto'
import {
  PROJECT_DEFAULT_NOTIFICATION_COALESCE_MS,
  type ProjectNotificationEvent,
  type ProjectNotificationItem,
  type ProjectNotificationKind,
} from '../../shared/projects.ts'

const KIND_PRIORITY: Readonly<Record<ProjectNotificationKind, number>> = {
  waiting_human: 4,
  failed: 3,
  completed: 2,
  routine: 1,
}

export type EnqueueProjectNotificationInput = {
  projectSlug: string
  projectId: string
  projectName: string
  item: ProjectNotificationItem
}

export type ProjectNotificationCoalescerOptions = {
  /** Coalescing window per project in milliseconds (default `2_500`). */
  coalesceWindowMs?: number
  now?: () => number
  idGenerator?: () => string
  onEmit?: (event: ProjectNotificationEvent) => void
}

type PendingProjectBucket = {
  projectSlug: string
  projectId: string
  projectName: string
  items: ProjectNotificationItem[]
  timer: ReturnType<typeof setTimeout> | null
}

function highestUrgencyKind(
  items: readonly ProjectNotificationItem[],
): ProjectNotificationKind {
  let best: ProjectNotificationKind = 'routine'
  for (const item of items) {
    if (KIND_PRIORITY[item.kind] > KIND_PRIORITY[best]) {
      best = item.kind
    }
  }
  return best
}

function buildNotificationCopy(
  projectName: string,
  items: readonly ProjectNotificationItem[],
  counts: {
    waitingCount: number
    completedCount: number
    failedCount: number
    routineCount: number
  },
): { title: string; body: string } {
  if (items.length === 1) {
    const only = items[0]!
    const subject = only.threadTitle || only.routineName || 'Update'
    return {
      title: `${projectName}: ${subject}`,
      body: only.summary,
    }
  }

  const parts: string[] = []
  if (counts.waitingCount > 0)
    parts.push(`${counts.waitingCount} waiting on you`)
  if (counts.failedCount > 0) parts.push(`${counts.failedCount} failed`)
  if (counts.completedCount > 0)
    parts.push(`${counts.completedCount} completed`)
  if (counts.routineCount > 0) parts.push(`${counts.routineCount} routine`)

  const names = items
    .map((item) => item.threadTitle || item.routineName || item.threadId || '')
    .filter(Boolean)
    .slice(0, 3)
  const suffix =
    names.length > 0
      ? ` — ${names.join(', ')}${items.length > names.length ? ` (+${items.length - names.length})` : ''}`
      : ''

  return {
    title: `${projectName}: ${items.length} updates`,
    body: `${parts.join(', ')}${suffix}`,
  }
}

/**
 * Per-project burst notification coalescer with `unref()`ed timers and clean disposal.
 */
export class ProjectNotificationCoalescer {
  private readonly coalesceWindowMs: number
  private readonly now: () => number
  private readonly idGenerator: () => string
  private readonly listeners = new Set<
    (event: ProjectNotificationEvent) => void
  >()
  private readonly buckets = new Map<string, PendingProjectBucket>()
  private disposed = false

  constructor(options: ProjectNotificationCoalescerOptions = {}) {
    this.coalesceWindowMs = Math.max(
      0,
      options.coalesceWindowMs ?? PROJECT_DEFAULT_NOTIFICATION_COALESCE_MS,
    )
    this.now = options.now ?? Date.now
    this.idGenerator =
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12))
    if (options.onEmit) {
      this.listeners.add(options.onEmit)
    }
  }

  subscribe(listener: (event: ProjectNotificationEvent) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getPendingCount(projectSlug?: string): number {
    if (projectSlug) {
      return this.buckets.get(projectSlug)?.items.length ?? 0
    }
    let total = 0
    for (const bucket of this.buckets.values()) total += bucket.items.length
    return total
  }

  enqueue(
    input: EnqueueProjectNotificationInput,
  ): ProjectNotificationEvent | null {
    if (this.disposed) return null
    let bucket = this.buckets.get(input.projectSlug)
    if (!bucket) {
      bucket = {
        projectSlug: input.projectSlug,
        projectId: input.projectId,
        projectName: input.projectName,
        items: [],
        timer: null,
      }
      this.buckets.set(input.projectSlug, bucket)
    } else {
      bucket.projectName = input.projectName
    }

    // Deduplicate same-thread updates within the burst window while retaining latest details
    // and never downgrading a `waiting_human` alert inside the same burst.
    const existingIdx = input.item.threadId
      ? bucket.items.findIndex((i) => i.threadId === input.item.threadId)
      : -1
    if (existingIdx >= 0) {
      const prev = bucket.items[existingIdx]!
      const kind =
        KIND_PRIORITY[input.item.kind] >= KIND_PRIORITY[prev.kind]
          ? input.item.kind
          : prev.kind
      bucket.items[existingIdx] = { ...input.item, kind }
    } else {
      bucket.items.push(input.item)
    }

    if (this.coalesceWindowMs === 0) {
      return this.flushProject(input.projectSlug)
    }

    if (!bucket.timer) {
      const slug = input.projectSlug
      bucket.timer = setTimeout(() => {
        this.flushProject(slug)
      }, this.coalesceWindowMs)
      bucket.timer.unref?.()
    }
    return null
  }

  /** Flushes pending notifications for one project (or all projects when omitted). */
  flush(projectSlug?: string): ProjectNotificationEvent[] {
    if (projectSlug !== undefined) {
      const emitted = this.flushProject(projectSlug)
      return emitted ? [emitted] : []
    }
    const emitted: ProjectNotificationEvent[] = []
    for (const slug of [...this.buckets.keys()]) {
      const ev = this.flushProject(slug)
      if (ev) emitted.push(ev)
    }
    return emitted
  }

  private flushProject(projectSlug: string): ProjectNotificationEvent | null {
    const bucket = this.buckets.get(projectSlug)
    if (!bucket) return null
    if (bucket.timer) {
      clearTimeout(bucket.timer)
      bucket.timer = null
    }
    this.buckets.delete(projectSlug)
    if (bucket.items.length === 0 || this.disposed) return null

    const items = [...bucket.items]
    let waitingCount = 0
    let completedCount = 0
    let failedCount = 0
    let routineCount = 0
    for (const item of items) {
      if (item.kind === 'waiting_human') waitingCount++
      else if (item.kind === 'completed') completedCount++
      else if (item.kind === 'failed') failedCount++
      else routineCount++
    }

    const kind = highestUrgencyKind(items)
    const { title, body } = buildNotificationCopy(bucket.projectName, items, {
      waitingCount,
      completedCount,
      failedCount,
      routineCount,
    })
    const event: ProjectNotificationEvent = {
      id: `notif_${this.idGenerator()}`,
      projectSlug: bucket.projectSlug,
      projectId: bucket.projectId,
      projectName: bucket.projectName,
      kind,
      title,
      body,
      count: items.length,
      waitingCount,
      completedCount,
      failedCount,
      items,
      createdAt: this.now(),
    }

    for (const listener of [...this.listeners]) {
      listener(event)
    }
    return event
  }

  dispose(): void {
    this.disposed = true
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer)
    }
    this.buckets.clear()
    this.listeners.clear()
  }
}
