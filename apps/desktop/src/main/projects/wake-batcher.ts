/**
 * All-state Main wake-up batcher (`waiting_human`, `completed`, `failed`, and
 * non-silent routines) with Head 1/3 + Tail 2/3 tail-preserving truncation and
 * 8-second concurrency coalescing per project referencing `[[thread:<id>]]`.
 */

import type { Message } from '../../shared/bridge-messages.ts'
import type { HerdrSnapshot, HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  PROJECT_DEFAULT_WAKE_BATCH_MS,
  PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS,
  type ProjectEngineId,
  type ProjectWakeState,
} from '../../shared/projects.ts'
import type { ProjectApprovalLockManager } from './approval-lock.ts'
import type { ProjectHandoffService } from './handoff.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import {
  DEFAULT_HERDR_SEND_RETRY_DELAYS_MS,
  sendWithSettlingRetry,
} from './send-retry.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { extractThreadOutputExcerpt, truncateHeadTail } from './truncation.ts'

const DEFAULT_WAKE_MAX_REQUEUE_ATTEMPTS = 2
const MIN_DEFAULT_WAKE_REQUEUE_DELAY_MS = 2_000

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
  requeueCount: number
  deferredOnDisconnect: boolean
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

function mapSendFailureReason(
  kind: 'unavailable' | 'blocked' | 'not_found' | 'disconnected' | 'failed',
): string {
  if (kind === 'unavailable') return 'main_unavailable'
  if (kind === 'blocked') return 'main_blocked'
  if (kind === 'not_found') return 'main_not_live'
  if (kind === 'disconnected') return 'herdr_disconnected'
  return 'send_failed'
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
  private readonly sleepPolicy: ProjectSleepPolicy | null
  private readonly wakeBatchWindowMs: number
  private readonly wakeExcerptMaxChars: number
  private readonly sendRetryDelaysMs: readonly number[]
  private readonly requeueDelayMs: number
  private readonly maxRequeueAttempts: number
  private readonly onDispatched?: (result: MainWakeDispatchResult) => void
  private readonly onError?: (error: Error) => void

  private readonly pending = new Map<string, PendingWakeBucket>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly inFlightByProject = new Map<
    string,
    Set<Promise<MainWakeDispatchResult | null>>
  >()
  private readonly activeSleepCancels = new Set<() => void>()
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
    sleepPolicy?: ProjectSleepPolicy | null
    wakeBatchWindowMs?: number
    wakeExcerptMaxChars?: number
    sendRetryDelaysMs?: readonly number[]
    requeueDelayMs?: number
    maxRequeueAttempts?: number
    onDispatched?: (result: MainWakeDispatchResult) => void
    onError?: (error: Error) => void
  }) {
    this.store = deps.store
    this.handoff = deps.handoff
    this.herdrClient = deps.herdrClient
    this.approvalLock = deps.approvalLock
    this.transcriptService = deps.transcriptService
    this.sleepPolicy = deps.sleepPolicy ?? null
    this.wakeBatchWindowMs = Math.max(
      0,
      deps.wakeBatchWindowMs ?? PROJECT_DEFAULT_WAKE_BATCH_MS,
    )
    this.wakeExcerptMaxChars = Math.max(
      64,
      deps.wakeExcerptMaxChars ?? PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS,
    )
    this.sendRetryDelaysMs =
      deps.sendRetryDelaysMs ?? DEFAULT_HERDR_SEND_RETRY_DELAYS_MS
    this.requeueDelayMs = Math.max(
      0,
      deps.requeueDelayMs ??
        Math.max(this.wakeBatchWindowMs, MIN_DEFAULT_WAKE_REQUEUE_DELAY_MS),
    )
    this.maxRequeueAttempts = Math.max(
      0,
      deps.maxRequeueAttempts ?? DEFAULT_WAKE_MAX_REQUEUE_ATTEMPTS,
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
    for (const cancel of [...this.activeSleepCancels]) {
      cancel()
    }
    this.activeSleepCancels.clear()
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
        bucket = {
          projectSlug: item.projectSlug,
          items: [],
          timer: null,
          requeueCount: 0,
          deferredOnDisconnect: false,
        }
        this.pending.set(item.projectSlug, bucket)
      } else {
        bucket.requeueCount = 0
        bucket.deferredOnDisconnect = false
      }
      const existingIdx = item.threadId
        ? bucket.items.findIndex((cur) => cur.threadId === item.threadId)
        : -1
      if (existingIdx >= 0) bucket.items[existingIdx] = item
      else bucket.items.push(item)
    }

    for (const slug of touchedProjects) {
      const bucket = this.pending.get(slug)
      if (bucket) this.armBatchTimer(slug, bucket)
    }
  }

  /** Schedules deferred wake batches once `herdr-core` reconnects. */
  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || snapshot.connection !== 'connected') return
    for (const [slug, bucket] of this.pending) {
      if (!bucket.deferredOnDisconnect || bucket.items.length === 0) continue
      bucket.deferredOnDisconnect = false
      this.armBatchTimer(slug, bucket)
    }
  }

  private armBatchTimer(slug: string, bucket: PendingWakeBucket): void {
    if (this.wakeBatchWindowMs === 0) {
      this.scheduleFlush(slug)
    } else if (!bucket.timer) {
      bucket.timer = setTimeout(() => {
        this.scheduleFlush(slug)
      }, this.wakeBatchWindowMs)
      bucket.timer.unref?.()
    }
  }

  async flushPendingWakes(
    projectSlug?: string,
  ): Promise<MainWakeDispatchResult[]> {
    const results: MainWakeDispatchResult[] = []
    if (projectSlug !== undefined) {
      const existing = this.inFlightByProject.get(projectSlug)
      if (existing && existing.size > 0) {
        for (const settled of await Promise.allSettled([...existing])) {
          if (settled.status === 'fulfilled' && settled.value) {
            results.push(settled.value)
          }
        }
      }
      const res = await this.flushProject(projectSlug)
      if (res) results.push(res)
      return results
    }
    const inFlightSlugs = [...this.inFlightByProject.keys()]
    for (const slug of inFlightSlugs) {
      const existing = this.inFlightByProject.get(slug)
      if (!existing || existing.size === 0) continue
      for (const settled of await Promise.allSettled([...existing])) {
        if (settled.status === 'fulfilled' && settled.value) {
          results.push(settled.value)
        }
      }
    }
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
      return null
    })
    this.inFlight.add(task)
    let projectSet = this.inFlightByProject.get(projectSlug)
    if (!projectSet) {
      projectSet = new Set()
      this.inFlightByProject.set(projectSlug, projectSet)
    }
    projectSet.add(task)
    void task.finally(() => {
      this.inFlight.delete(task)
      projectSet?.delete(task)
      if (projectSet?.size === 0) {
        this.inFlightByProject.delete(projectSlug)
      }
    })
  }

  /** Dispatches a batch immediately to Main without requeuing on failure. */
  async dispatchImmediate(
    projectSlug: string,
    items: readonly ProjectWakeBatchItem[],
  ): Promise<MainWakeDispatchResult | null> {
    if (this.disposed || items.length === 0) return null
    return await this.deliverBatch(projectSlug, [...items], {
      allowRequeue: false,
      priorRequeues: 0,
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
    const rawItems = [...bucket.items]
    const priorRequeues = bucket.requeueCount
    if (rawItems.length === 0 || this.disposed) return null
    return await this.deliverBatch(projectSlug, rawItems, {
      allowRequeue: true,
      priorRequeues,
    })
  }

  private async deliverBatch(
    projectSlug: string,
    rawItems: ProjectWakeBatchItem[],
    opts: { allowRequeue: boolean; priorRequeues: number },
  ): Promise<MainWakeDispatchResult | null> {
    const enriched = await Promise.all(
      rawItems.map((item) => this.enrichItem(item)),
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
      const sendFn = this.herdrClient.send.bind(this.herdrClient)
      const outcome = await sendWithSettlingRetry({
        send: sendFn,
        address: mainAddr,
        text: message,
        retryDelaysMs: this.sendRetryDelaysMs,
        isAborted: () => this.disposed,
        wait: (ms) => this.sleepWhileActive(ms),
        beforeAttempt: async (attempt) => {
          let activeAddr = mainAddr
          if (attempt > 0) {
            const latest = await this.store
              .getProject(projectSlug)
              .catch(() => null)
            if (!latest?.mainTerminalAddress) {
              return { ok: false, kind: 'not_found' }
            }
            activeAddr = latest.mainTerminalAddress
            mainAddr = activeAddr
          }
          const snap = this.herdrClient.getSnapshot()
          if (snap.connection !== 'connected') {
            return { ok: false, kind: 'disconnected' }
          }
          const mainTerm = snap.terminals.find((t) => t.address === activeAddr)
          if (mainTerm?.state !== 'live') {
            return { ok: false, kind: 'not_found' }
          }
          return { ok: true, address: activeAddr ?? undefined }
        },
      })
      if (this.disposed || (!outcome.ok && outcome.aborted)) return null

      if (outcome.ok) {
        delivered = true
      } else {
        reason = mapSendFailureReason(outcome.kind)
        if (opts.allowRequeue && outcome.kind === 'disconnected') {
          this.requeueItems(projectSlug, rawItems, opts.priorRequeues, {
            scheduleTimer: false,
            deferredOnDisconnect: true,
          })
        } else if (opts.allowRequeue && outcome.retryable) {
          if (opts.priorRequeues < this.maxRequeueAttempts) {
            this.requeueItems(projectSlug, rawItems, opts.priorRequeues + 1, {
              scheduleTimer: true,
              deferredOnDisconnect: false,
            })
          } else {
            this.onError?.(outcome.error)
          }
        } else if (outcome.kind === 'failed') {
          this.onError?.(outcome.error)
        }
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

  private sleepWhileActive(ms: number): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    if (ms <= 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const cancel = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.activeSleepCancels.delete(cancel)
        resolve(false)
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.activeSleepCancels.delete(cancel)
        resolve(!this.disposed)
      }, ms)
      timer.unref?.()
      this.activeSleepCancels.add(cancel)
    })
  }

  private requeueItems(
    projectSlug: string,
    items: readonly ProjectWakeBatchItem[],
    nextRequeueCount: number,
    opts: { scheduleTimer: boolean; deferredOnDisconnect: boolean },
  ): void {
    if (this.disposed || items.length === 0) return
    let bucket = this.pending.get(projectSlug)
    if (!bucket) {
      bucket = {
        projectSlug,
        items: [],
        timer: null,
        requeueCount: nextRequeueCount,
        deferredOnDisconnect: opts.deferredOnDisconnect,
      }
      this.pending.set(projectSlug, bucket)
    } else {
      bucket.requeueCount = Math.max(bucket.requeueCount, nextRequeueCount)
      if (opts.deferredOnDisconnect) {
        bucket.deferredOnDisconnect = true
      }
    }

    const newerThreadIds = new Set(
      bucket.items
        .map((cur) => cur.threadId)
        .filter((id): id is string => Boolean(id)),
    )
    const preserved = items.filter(
      (item) => !item.threadId || !newerThreadIds.has(item.threadId),
    )
    if (preserved.length > 0) {
      bucket.items = [...preserved, ...bucket.items]
    }

    if (opts.scheduleTimer && !bucket.timer && this.requeueDelayMs > 0) {
      bucket.timer = setTimeout(() => {
        this.scheduleFlush(projectSlug)
      }, this.requeueDelayMs)
      bucket.timer.unref?.()
    }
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
}
