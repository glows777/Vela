/**
 * Pure wake-item builders, proposal Batch Barrier evaluation, summary
 * extraction, and routine target resolution extracted from `wake-router.ts`
 * so Projects runtime modules stay cleanly under the 800-line ceiling.
 */

import type { Message } from '../../shared/bridge-messages.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
  type ProjectPendingMainUpdate,
  type ProjectRecord,
  type ProjectRoutine,
  type ProjectRoutineRunRecord,
  type ProjectRoutineTarget,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import type { ProjectNotificationCoalescer } from './notifications.ts'
import type { ProjectPendingMainUpdatesTracker } from './pending-updates.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectStore } from './store.ts'
import { extractThreadOutputExcerpt, truncateHeadTail } from './truncation.ts'
import type {
  MainWakeDispatchResult,
  ProjectWakeBatchItem,
} from './wake-batcher.ts'

export type ReportThreadToMainResult =
  | { accepted: true }
  | { accepted: false; reason: 'rate_limited'; retryAfterMs: number }

export type SyncPendingMainUpdatesResult = {
  projectSlug: string
  syncedCount: number
  delivered: boolean
  mainTerminalAddress: string | null
  reason?: string
}

export type PreparedMainSend = {
  wireText: string
  onDelivered: () => void
}

export type WakeBatcherPort = {
  enqueueWakeItems(items: readonly ProjectWakeBatchItem[]): void
  dispatchImmediate(
    projectSlug: string,
    items: readonly ProjectWakeBatchItem[],
  ): Promise<MainWakeDispatchResult | null>
}

export type ProposalBarrierEventEntry = {
  ev: ReconcileWakeEvent
  summary: string
}

/** Backward-compatible routine execution target (`thread` when repos exist, else `main`). */
export function resolveProjectRoutineTarget(
  routine: Pick<ProjectRoutine, 'target'>,
  project: Pick<ProjectRecord, 'repos'>,
): ProjectRoutineTarget {
  return routine.target ?? (project.repos.length > 0 ? 'thread' : 'main')
}

export function toWakeItemFromEvent(
  ev: ReconcileWakeEvent,
): ProjectWakeBatchItem {
  return {
    projectSlug: ev.projectSlug,
    projectId: ev.projectId,
    threadId: ev.threadId,
    threadTitle: ev.threadTitle,
    terminalAddress: ev.terminalAddress,
    engine: ev.engine,
    state:
      ev.kind === 'waiting_human'
        ? 'waiting_human'
        : ev.kind === 'completed'
          ? 'completed'
          : 'failed',
    kind: ev.kind,
    exitCode: ev.exitCode,
    signal: ev.signal,
    reason: ev.reason,
    statusMessage: ev.statusMessage,
    observedAt: ev.observedAt,
  }
}

function toWakeItemFromStoredThread(
  project: Pick<ProjectRecord, 'slug' | 'id'>,
  thread: ProjectThreadRef,
  terminal: HerdrTerminal | undefined,
  observedAt: number,
): ProjectWakeBatchItem {
  return {
    projectSlug: project.slug,
    projectId: project.id,
    threadId: thread.id,
    threadTitle: thread.title,
    terminalAddress: thread.terminalAddress,
    engine: thread.engine,
    state: 'completed',
    kind: 'completed',
    ...(terminal?.exit_code !== undefined && terminal.exit_code !== null
      ? { exitCode: terminal.exit_code }
      : {}),
    ...(terminal?.signal !== undefined && terminal.signal !== null
      ? { signal: terminal.signal }
      : {}),
    ...(terminal?.status?.msg?.trim()
      ? { statusMessage: terminal.status.msg.trim() }
      : {}),
    observedAt,
  }
}

function buildPendingSyncWakeItems(
  project: Pick<ProjectRecord, 'slug' | 'id'>,
  entries: readonly ProjectPendingMainUpdate[],
  threads: readonly ProjectThreadRef[],
): ProjectWakeBatchItem[] {
  const threadById = new Map(threads.map((t) => [t.id, t]))
  return entries.map((entry) => {
    const thread = threadById.get(entry.threadId)
    return {
      projectSlug: project.slug,
      projectId: project.id,
      ...(entry.kind === 'routine' && !thread
        ? { routineId: entry.threadId, routineName: entry.threadTitle }
        : { threadId: entry.threadId, threadTitle: entry.threadTitle }),
      ...(thread ? { terminalAddress: thread.terminalAddress } : {}),
      ...(thread ? { engine: thread.engine } : {}),
      state: 'completed',
      kind: entry.kind === 'routine' ? 'routine' : 'completed',
      ...(entry.summary
        ? { outputExcerpt: entry.summary }
        : entry.kind === 'resolved'
          ? { statusMessage: 'Marked done' }
          : {}),
      observedAt: entry.updatedAt,
    }
  })
}

export async function clearThreadArmedFlag(
  store: ProjectStore,
  slug: string,
  threadId: string,
  timestamp: number,
): Promise<boolean> {
  return await store.mutateThreads(slug, (existing) => {
    const idx = existing.findIndex((t) => t.id === threadId)
    if (idx < 0) return { result: false }
    const cur = existing[idx]!
    if (cur.notifyMainOnComplete !== true) return { result: false }
    const next = [...existing]
    next[idx] = {
      ...cur,
      notifyMainOnComplete: false,
      updatedAt: Math.max(timestamp, cur.updatedAt + 1),
    }
    return { next, result: true }
  })
}

export async function evaluateProposalBatchBarrier(ctx: {
  store: ProjectStore
  pendingUpdates: ProjectPendingMainUpdatesTracker
  wakeBatcher: WakeBatcherPort
  project: ProjectRecord
  proposalId: string
  snapshot: HerdrSnapshot
  timestamp: number
  lastWokenTurnByThread: Map<string, number>
  eventByThreadId?: ReadonlyMap<string, ProposalBarrierEventEntry>
}): Promise<void> {
  const {
    store,
    pendingUpdates,
    wakeBatcher,
    project,
    proposalId,
    snapshot,
    timestamp,
    lastWokenTurnByThread,
    eventByThreadId,
  } = ctx

  const released = await store.mutateThreads(project.slug, (existing) => {
    const armed = existing.filter(
      (t) => t.proposalId === proposalId && t.notifyMainOnComplete === true,
    )
    if (armed.length === 0) return { result: [] as ProjectThreadRef[] }
    if (
      armed.some((t) => t.status === 'working' || t.status === 'waiting_human')
    ) {
      return { result: [] as ProjectThreadRef[] }
    }
    const armedIds = new Set(armed.map((t) => t.id))
    const next = existing.map((t) =>
      armedIds.has(t.id)
        ? {
            ...t,
            notifyMainOnComplete: false,
            updatedAt: Math.max(timestamp, t.updatedAt + 1),
          }
        : t,
    )
    return { next, result: armed }
  })

  if (released.length === 0) {
    if (eventByThreadId) {
      for (const { ev, summary } of eventByThreadId.values()) {
        pendingUpdates.record({
          projectSlug: project.slug,
          threadId: ev.threadId,
          threadTitle: ev.threadTitle,
          status: ev.nextStatus,
          kind: 'completed',
          summary,
          updatedAt: ev.observedAt,
        })
      }
    }
    return
  }

  pendingUpdates.removeThreads(
    project.slug,
    released.map((t) => t.id),
  )

  const terminalByAddr = new Map(
    snapshot.terminals.map((term) => [term.address, term]),
  )
  const wakeItems: ProjectWakeBatchItem[] = []
  for (const thread of released) {
    const terminal = terminalByAddr.get(thread.terminalAddress)
    lastWokenTurnByThread.set(
      `${project.slug}:${thread.id}`,
      terminal?.turn ?? 0,
    )
    if (thread.status !== 'ready_for_review') continue
    const freshEntry = eventByThreadId?.get(thread.id)
    wakeItems.push(
      freshEntry
        ? toWakeItemFromEvent(freshEntry.ev)
        : toWakeItemFromStoredThread(project, thread, terminal, timestamp),
    )
  }
  if (wakeItems.length > 0) {
    wakeBatcher.enqueueWakeItems(wakeItems)
  }
}

export async function extractCompactWakeSummary(
  ev: ReconcileWakeEvent,
  terminal: HerdrTerminal | undefined,
  transcriptService?: {
    getTranscript(
      address: string,
      watch?: boolean,
      fresh?: boolean,
    ): Promise<HerdrTranscriptState<Message>>
  },
): Promise<string> {
  if (ev.statusMessage?.trim()) {
    return truncateHeadTail(
      ev.statusMessage.replace(/\s+/g, ' ').trim(),
      PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
    ).text
  }
  if (ev.terminalAddress && transcriptService) {
    const transcript = await transcriptService
      .getTranscript(ev.terminalAddress, false, false)
      .catch(() => null)
    const extracted = extractThreadOutputExcerpt({
      messages: transcript?.messages,
      statusMessage: ev.statusMessage,
      terminal,
      maxChars: PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
    })
    if (extracted?.text) return extracted.text.replace(/\s+/g, ' ').trim()
  }
  const fallback = terminal?.status?.msg?.trim() || ev.reason?.trim() || ''
  return fallback
    ? truncateHeadTail(
        fallback.replace(/\s+/g, ' '),
        PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
      ).text
    : ''
}

export function routeRoutineNonSilentRun(ctx: {
  project: ProjectRecord
  routine: ProjectRoutine
  record: ProjectRoutineRunRecord
  currentTurn: number
  alreadyUrgentlyWoken: boolean
  notifications: ProjectNotificationCoalescer
  pendingUpdates: ProjectPendingMainUpdatesTracker
  wakeBatcher: WakeBatcherPort
  onUrgentErrorWoken: (threadKey: string, turn: number) => void
  onThreadWoken: (threadKey: string, turn: number) => void
}): void {
  const {
    project,
    routine,
    record,
    currentTurn,
    alreadyUrgentlyWoken,
    notifications,
    pendingUpdates,
    wakeBatcher,
  } = ctx
  const target = resolveProjectRoutineTarget(routine, project)
  const rawSummary =
    record.status === 'error'
      ? record.error || 'Routine failed'
      : record.output || 'Routine completed'
  const compact = truncateHeadTail(
    rawSummary.replace(/\s+/g, ' ').trim(),
    PROJECT_PENDING_UPDATE_SUMMARY_MAX_CHARS,
  ).text
  const threadKey = record.threadId
    ? `${project.slug}:${record.threadId}`
    : null

  if (!alreadyUrgentlyWoken) {
    notifications.enqueue({
      projectSlug: project.slug,
      projectId: project.id,
      projectName: project.name,
      item: {
        ...(record.threadId ? { threadId: record.threadId } : {}),
        ...(record.terminalAddress
          ? { terminalAddress: record.terminalAddress }
          : {}),
        routineId: routine.id,
        routineName: routine.name,
        ...(routine.engine ? { engine: routine.engine.engine } : {}),
        kind: record.status === 'error' ? 'failed' : 'routine',
        summary: compact,
        observedAt: record.finishedAt,
      },
    })
  }

  // `target: 'main'` already ran inside Main — NEVER re-enqueue a self-wake!
  if (target === 'main') return

  const routineWakeItem: ProjectWakeBatchItem = {
    projectSlug: project.slug,
    projectId: project.id,
    routineId: routine.id,
    routineName: routine.name,
    ...(record.threadId ? { threadId: record.threadId } : {}),
    ...(record.terminalAddress
      ? { terminalAddress: record.terminalAddress }
      : {}),
    state: record.status === 'error' ? 'failed' : 'completed',
    kind: 'routine',
    outputExcerpt: record.status === 'error' ? record.error : record.output,
    observedAt: record.finishedAt,
  }

  if (record.status === 'error') {
    if (alreadyUrgentlyWoken) return
    if (threadKey) ctx.onUrgentErrorWoken(threadKey, currentTurn)
    if (record.threadId)
      pendingUpdates.removeThreads(project.slug, [record.threadId])
    wakeBatcher.enqueueWakeItems([routineWakeItem])
    return
  }

  if (routine.notifyMain === true) {
    if (record.threadId && threadKey) {
      pendingUpdates.removeThreads(project.slug, [record.threadId])
      ctx.onThreadWoken(threadKey, currentTurn)
    }
    wakeBatcher.enqueueWakeItems([routineWakeItem])
    return
  }

  pendingUpdates.record({
    projectSlug: project.slug,
    threadId: record.threadId ?? `routine:${routine.id}`,
    threadTitle: routine.name,
    status: 'ready_for_review',
    kind: 'routine',
    summary: compact,
    updatedAt: record.finishedAt,
  })
}

export async function syncPendingUpdatesImmediate(ctx: {
  store: ProjectStore
  pendingUpdates: ProjectPendingMainUpdatesTracker
  wakeBatcher: WakeBatcherPort
  slug: string
}): Promise<SyncPendingMainUpdatesResult> {
  const project = await ctx.store.getProject(ctx.slug)
  if (!project) throw new Error(`Project "${ctx.slug}" does not exist.`)
  if (project.archived) {
    throw new Error(
      `Project "${project.slug}" is archived. Unarchive it before syncing updates to Main.`,
    )
  }
  const peeked = ctx.pendingUpdates.peek(project.slug)
  if (peeked.entries.length === 0) {
    return {
      projectSlug: project.slug,
      syncedCount: 0,
      delivered: false,
      mainTerminalAddress: project.mainTerminalAddress,
      reason: 'no_pending_updates',
    }
  }
  const threads = await ctx.store.listThreads(project.slug)
  const items = buildPendingSyncWakeItems(project, peeked.entries, threads)
  const dispatched = await ctx.wakeBatcher.dispatchImmediate(
    project.slug,
    items,
  )
  if (dispatched?.delivered) {
    ctx.pendingUpdates.consume(project.slug, peeked.watermark)
    return {
      projectSlug: project.slug,
      syncedCount: peeked.entries.length,
      delivered: true,
      mainTerminalAddress: dispatched.mainTerminalAddress,
    }
  }
  return {
    projectSlug: project.slug,
    syncedCount: 0,
    delivered: false,
    mainTerminalAddress:
      dispatched?.mainTerminalAddress ?? project.mainTerminalAddress,
    ...(dispatched?.reason ? { reason: dispatched.reason } : {}),
  }
}
