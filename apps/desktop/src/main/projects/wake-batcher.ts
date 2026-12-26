/**
 * All-state Main wake-up batcher (`waiting_human`, `completed`, `failed`, and
 * non-silent routines) with Head 1/3 + Tail 2/3 tail-preserving truncation and
 * 8-second concurrency coalescing per project referencing `[[thread:<id>]]`.
 */

import type { Message } from '../../shared/bridge-messages.ts'
import type { HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  PROJECT_DEFAULT_WAKE_BATCH_MS,
  PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS,
  type ProjectEngineId,
  type ProjectWakeState,
} from '../../shared/projects.ts'
import type { ProjectApprovalLockManager } from './approval-lock.ts'
import type { ProjectHandoffService } from './handoff.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ProjectNotificationCoalescer } from './notifications.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { extractThreadOutputExcerpt, truncateHeadTail } from './truncation.ts'

export type ProjectWakeBatchItem = {
  projectSlug: string
  projectId: string
  threadId?: string
  threadTitle?: string
  routineId?: string
  routineName?: string
  terminalAddress?: string
  engine?: ProjectEngineId
  state: ProjectWakeState
  kind: ReconcileWakeEvent['kind'] | 'routine'
  exitCode?: number | null
  signal?: number | null
  reason?: string | null
  statusMessage?: string
  outputExcerpt?: string
  approvalSummary?: string
  observedAt: number
}

export type MainWakeDispatchResult = {
  projectSlug: string
  mainTerminalAddress: string | null
  message: string
  events: ProjectWakeBatchItem[]
  delivered: boolean
  reason?: string
}

type PendingWakeBucket = {
  projectSlug: string
  items: ProjectWakeBatchItem[]
  timer: ReturnType<typeof setTimeout> | null
}

function normalizeWakeState(
  kind: ReconcileWakeEvent['kind'],
): ProjectWakeState {
  if (kind === 'waiting_human') return 'waiting_human'
  if (kind === 'completed') return 'completed'
  return 'failed'
}

function stateBadgeOf(state: ProjectWakeState): string {
  if (state === 'waiting_human') return 'waiting for human input'
  if (state === 'completed') return 'completed'
  return 'failed'
}

export class ProjectWakeBatcher {
  private readonly store: ProjectStore
  private readonly handoff: ProjectHandoffService
  private readonly herdrClient: ProjectHerdrClient
  private readonly approvalLock: ProjectApprovalLockManager
  private readonly transcriptService?: {
    getTranscript(
      address: string,
      watch?: boolean,
      fresh?: boolean,
    ): Promise<HerdrTranscriptState<Message>>
  }
  private readonly notifications: ProjectNotificationCoalescer | null
  private readonly sleepPolicy: ProjectSleepPolicy | null
  private readonly wakeBatchWindowMs: number
  private readonly wakeExcerptMaxChars: number
  private readonly onDispatched?: (result: MainWakeDispatchResult) => void
  private readonly onError?: (error: Error) => void

  private readonly pending = new Map<string, PendingWakeBucket>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private disposed = false

  constructor(deps: {
    store: ProjectStore
    handoff: ProjectHandoffService
    herdrClient: ProjectHerdrClient
    approvalLock: ProjectApprovalLockManager
    transcriptService?: {
      getTranscript(
        address: string,
        watch?: boolean,
        fresh?: boolean,
      ): Promise<HerdrTranscriptState<Message>>
    }
    notifications?: ProjectNotificationCoalescer | null
    sleepPolicy?: ProjectSleepPolicy | null
    wakeBatchWindowMs?: number
    wakeExcerptMaxChars?: number
    onDispatched?: (result: MainWakeDispatchResult) => void
    onError?: (error: Error) => void
  }) {
    this.store = deps.store
    this.handoff = deps.handoff
    this.herdrClient = deps.herdrClient
    this.approvalLock = deps.approvalLock
    this.transcriptService = deps.transcriptService
    this.notifications = deps.notifications ?? null
    this.sleepPolicy = deps.sleepPolicy ?? null
    this.wakeBatchWindowMs = Math.max(
      0,
      deps.wakeBatchWindowMs ?? PROJECT_DEFAULT_WAKE_BATCH_MS,
    )
    this.wakeExcerptMaxChars = Math.max(
      64,
      deps.wakeExcerptMaxChars ?? PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS,
    )
    this.onDispatched = deps.onDispatched
    this.onError = deps.onError
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const bucket of this.pending.values()) {
      if (bucket.timer) clearTimeout(bucket.timer)
    }
    this.pending.clear()
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight])
    }
  }

  enqueueReconcileWakeEvents(events: readonly ReconcileWakeEvent[]): void {
    if (this.disposed || events.length === 0) return
    this.enqueueWakeItems(
      events.map((ev) => ({
        projectSlug: ev.projectSlug,
        projectId: ev.projectId,
        threadId: ev.threadId,
        threadTitle: ev.threadTitle,
        terminalAddress: ev.terminalAddress,
        engine: ev.engine,
        state: normalizeWakeState(ev.kind),
        kind: ev.kind,
        exitCode: ev.exitCode,
        signal: ev.signal,
        reason: ev.reason,
        statusMessage: ev.statusMessage,
        observedAt: ev.observedAt,
      })),
    )
  }

  enqueueRoutineWake(input: {
    projectSlug: string
    projectId: string
    routineId: string
    routineName: string
    status: 'ok' | 'error'
    output?: string
    error?: string
    threadId?: string
    terminalAddress?: string
    observedAt: number
  }): void {
    if (this.disposed) return
    this.enqueueWakeItems([
      {
        projectSlug: input.projectSlug,
        projectId: input.projectId,
        routineId: input.routineId,
        routineName: input.routineName,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.terminalAddress
          ? { terminalAddress: input.terminalAddress }
          : {}),
        state: input.status === 'error' ? 'failed' : 'completed',
        kind: 'routine',
        outputExcerpt: input.status === 'error' ? input.error : input.output,
        observedAt: input.observedAt,
      },
    ])
  }

  enqueueWakeItems(items: readonly ProjectWakeBatchItem[]): void {
    if (this.disposed || items.length === 0) return
    const touchedProjects = new Set<string>()
    for (const item of items) {
      touchedProjects.add(item.projectSlug)
      let bucket = this.pending.get(item.projectSlug)
      if (!bucket) {
        bucket = { projectSlug: item.projectSlug, items: [], timer: null }
        this.pending.set(item.projectSlug, bucket)
      }
      const existingIdx = item.threadId
        ? bucket.items.findIndex((cur) => cur.threadId === item.threadId)
        : -1
      if (existingIdx >= 0) bucket.items[existingIdx] = item
      else bucket.items.push(item)
    }

    if (this.notifications) {
      void this.forwardToNotifications(items).catch(() => {})
    }

    for (const slug of touchedProjects) {
      const bucket = this.pending.get(slug)
      if (!bucket) continue
      if (this.wakeBatchWindowMs === 0) {
        this.scheduleFlush(slug)
      } else if (!bucket.timer) {
        bucket.timer = setTimeout(() => {
          this.scheduleFlush(slug)
        }, this.wakeBatchWindowMs)
        bucket.timer.unref?.()
      }
    }
  }

  async flushPendingWakes(
    projectSlug?: string,
  ): Promise<MainWakeDispatchResult[]> {
    if (projectSlug !== undefined) {
      const res = await this.flushProject(projectSlug)
      return res ? [res] : []
    }
    const results: MainWakeDispatchResult[] = []
    for (const slug of [...this.pending.keys()]) {
      const res = await this.flushProject(slug)
      if (res) results.push(res)
    }
    return results
  }

  private scheduleFlush(projectSlug: string): void {
    const task = this.flushProject(projectSlug).catch((cause) => {
      const err = cause instanceof Error ? cause : new Error(String(cause))
      this.onError?.(err)
    })
    this.inFlight.add(task)
    void task.finally(() => {
      this.inFlight.delete(task)
    })
  }

  private async flushProject(
    projectSlug: string,
  ): Promise<MainWakeDispatchResult | null> {
    const bucket = this.pending.get(projectSlug)
    if (!bucket) return null
    if (bucket.timer) {
      clearTimeout(bucket.timer)
      bucket.timer = null
    }
    this.pending.delete(projectSlug)
    if (bucket.items.length === 0 || this.disposed) return null

    const enriched = await Promise.all(
      bucket.items.map((item) => this.enrichItem(item)),
    )
    if (this.disposed) return null
    const message = this.formatCoalescedMessage(enriched)

    await this.handoff.syncActiveWork(projectSlug).catch(() => {})
    if (this.disposed) return null

    const project = await this.store.getProject(projectSlug)
    if (this.disposed) return null
    let mainAddr = project?.mainTerminalAddress ?? null
    if (mainAddr && this.sleepPolicy) {
      mainAddr =
        (await this.sleepPolicy.ensureMainAwake(projectSlug)) ?? mainAddr
    }
    if (this.disposed) return null

    let delivered = false
    let reason: string | undefined
    if (!mainAddr) {
      reason = 'no_main_terminal'
    } else if (!this.herdrClient.send) {
      reason = 'send_unavailable'
    } else {
      const snap = this.herdrClient.getSnapshot()
      const mainTerm = snap.terminals.find((t) => t.address === mainAddr)
      if (snap.connection !== 'connected') {
        reason = 'herdr_disconnected'
      } else if (mainTerm?.state !== 'live') {
        reason = 'main_not_live'
      } else {
        await this.herdrClient.send(mainAddr, message)
        if (this.disposed) return null
        delivered = true
      }
    }

    const result: MainWakeDispatchResult = {
      projectSlug,
      mainTerminalAddress: mainAddr,
      message,
      events: enriched,
      delivered,
      ...(reason ? { reason } : {}),
    }
    this.onDispatched?.(result)
    return result
  }

  private async enrichItem(
    item: ProjectWakeBatchItem,
  ): Promise<ProjectWakeBatchItem> {
    const terminal = item.terminalAddress
      ? this.herdrClient
          .getSnapshot()
          .terminals.find((t) => t.address === item.terminalAddress)
      : undefined

    let outputExcerpt = item.outputExcerpt
    if (outputExcerpt) {
      outputExcerpt = truncateHeadTail(
        outputExcerpt,
        this.wakeExcerptMaxChars,
      ).text
    } else if (item.terminalAddress) {
      const transcript = this.transcriptService
        ? await this.transcriptService
            .getTranscript(item.terminalAddress, false, false)
            .catch(() => null)
        : null
      const extracted = extractThreadOutputExcerpt({
        messages: transcript?.messages,
        statusMessage: item.statusMessage,
        terminal,
        maxChars: this.wakeExcerptMaxChars,
      })
      if (extracted) outputExcerpt = extracted.text
    } else if (item.statusMessage) {
      outputExcerpt = truncateHeadTail(
        item.statusMessage,
        this.wakeExcerptMaxChars,
      ).text
    }

    let approvalSummary = item.approvalSummary
    if (
      !approvalSummary &&
      item.state === 'waiting_human' &&
      item.threadId &&
      this.approvalLock.hasAdapter
    ) {
      const approval = await this.approvalLock
        .getThreadApproval(item.projectSlug, item.threadId)
        .catch(() => null)
      if (approval) {
        const cmd = approval.snapshot.parsed.context?.command
        approvalSummary = `${approval.snapshot.parsed.title}${cmd ? ` (\`${truncateHeadTail(cmd, 120).text}\`)` : ''} [version=${approval.version}, fingerprint=${approval.promptFingerprint}]`
      }
    }

    return {
      ...item,
      ...(outputExcerpt ? { outputExcerpt } : {}),
      ...(approvalSummary ? { approvalSummary } : {}),
    }
  }

  private formatCoalescedMessage(
    events: readonly ProjectWakeBatchItem[],
  ): string {
    const header =
      events.length === 1
        ? '[Project Thread Update]'
        : `[Project Thread Update · ${events.length} updates coalesced]`

    const blocks: string[] = [header]
    for (const ev of events) {
      const ref = ev.threadId
        ? `[[thread:${ev.threadId}]]${ev.threadTitle ? ` (${ev.threadTitle})` : ''}`
        : `Routine \`${ev.routineName ?? ev.routineId ?? 'unknown'}\``
      const meta: string[] = [stateBadgeOf(ev.state)]
      if (ev.engine) meta.push(ev.engine)
      if (ev.exitCode !== undefined && ev.exitCode !== null) {
        meta.push(`exit ${ev.exitCode}`)
      }
      if (ev.signal !== undefined && ev.signal !== null) {
        meta.push(`signal ${ev.signal}`)
      }
      if (ev.reason) meta.push(ev.reason)

      const lines = [`- ${ref} — ${meta.join(' · ')}`]
      if (ev.approvalSummary) {
        lines.push(`  Approval required: ${ev.approvalSummary}`)
      }
      if (ev.outputExcerpt) {
        const indented = ev.outputExcerpt
          .split('\n')
          .map((line) => `  ${line}`)
          .join('\n')
        lines.push(`  Output (head 1/3 + tail 2/3):\n${indented}`)
      }
      blocks.push(lines.join('\n'))
    }

    blocks.push(
      'Inspect full details on demand via `vela project read <threadId>` (active-work.md updated).',
    )
    return blocks.join('\n\n')
  }

  private async forwardToNotifications(
    items: readonly ProjectWakeBatchItem[],
  ): Promise<void> {
    if (!this.notifications) return
    const nameCache = new Map<string, string>()
    for (const item of items) {
      let projectName = nameCache.get(item.projectSlug)
      if (!projectName) {
        const proj = await this.store
          .getProject(item.projectSlug)
          .catch(() => null)
        projectName = proj?.name ?? item.projectSlug
        nameCache.set(item.projectSlug, projectName)
      }
      const summary =
        item.statusMessage ||
        item.outputExcerpt ||
        (item.state === 'waiting_human'
          ? 'Waiting on your input'
          : item.state === 'failed'
            ? item.reason || 'Thread failed'
            : 'Ready for review')
      this.notifications.enqueue({
        projectSlug: item.projectSlug,
        projectId: item.projectId,
        projectName,
        item: {
          ...(item.threadId ? { threadId: item.threadId } : {}),
          ...(item.threadTitle ? { threadTitle: item.threadTitle } : {}),
          ...(item.terminalAddress
            ? { terminalAddress: item.terminalAddress }
            : {}),
          ...(item.routineId ? { routineId: item.routineId } : {}),
          ...(item.routineName ? { routineName: item.routineName } : {}),
          ...(item.engine ? { engine: item.engine } : {}),
          kind: item.kind === 'routine' ? 'routine' : item.state,
          summary: truncateHeadTail(summary, 240).text,
          observedAt: item.observedAt,
        },
      })
    }
  }
}
