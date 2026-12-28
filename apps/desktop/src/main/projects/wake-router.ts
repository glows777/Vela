/**
 * Selective Main wake router, decoupled human notification driver, proposal
 * Batch Barrier coordinator, `reportThreadToMain` guard, Routine target router,
 * and Main piggyback send decorator for Vela Projects v2.
 */

import type { Message } from '../../shared/bridge-messages.ts'
import { hasProjectUpdatesTrailer } from '../../shared/display-projection/plain-preview.ts'
import type { HerdrSnapshot, HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_REPORT_SUMMARY_MAX_CHARS,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
  type ProjectRoutine,
  type ProjectRoutineRunRecord,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import { isSlashCommand } from '../herdr/submit-guard.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ProjectNotificationCoalescer } from './notifications.ts'
import type { ProjectPendingMainUpdatesTracker } from './pending-updates.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'
import { truncateHeadTail } from './truncation.ts'
import type { ProjectWakeBatchItem } from './wake-batcher.ts'
import {
  clearThreadArmedFlag,
  evaluateProposalBatchBarrier,
  extractCompactWakeSummary,
  type PreparedMainSend,
  type ProposalBarrierEventEntry,
  type ReportThreadToMainResult,
  resolveProjectRoutineTarget,
  routeRoutineNonSilentRun,
  type SyncPendingMainUpdatesResult,
  syncPendingUpdatesImmediate,
  toWakeItemFromEvent,
  type WakeBatcherPort,
} from './wake-router-helpers.ts'

export { resolveProjectRoutineTarget }

const PROJECT_REPORT_COOLDOWN_MS = 30_000
const ROUTINE_DEDUP_WINDOW_MS = 30_000

type ReportState = {
  turn: number | null
  wasWorking: boolean
  reportedAt: number
  suppressedCompletion: boolean
}

type UrgentWakeState = {
  kind: 'waiting_human' | 'error' | 'disappeared'
  turn: number
  at: number
}

export class ProjectWakeRouter {
  private readonly store: ProjectStore
  private readonly notifications: ProjectNotificationCoalescer
  private readonly pendingUpdates: ProjectPendingMainUpdatesTracker
  private readonly wakeBatcher: WakeBatcherPort
  private readonly herdrClient: ProjectHerdrClient
  private readonly transcriptService?: {
    getTranscript(
      address: string,
      watch?: boolean,
      fresh?: boolean,
    ): Promise<HerdrTranscriptState<Message>>
  }
  private readonly now: () => number

  private readonly routineActiveThreads = new Set<string>()
  private readonly routineSettledTurnByThread = new Map<
    string,
    { turn: number; settledAt: number }
  >()
  private readonly lastReportByThread = new Map<string, ReportState>()
  private readonly lastUrgentWakeByThread = new Map<string, UrgentWakeState>()
  private readonly lastWokenTurnByThread = new Map<string, number>()
  private readonly mainSlugByAddress = new Map<string, string>()

  constructor(deps: {
    store: ProjectStore
    notifications: ProjectNotificationCoalescer
    pendingUpdates: ProjectPendingMainUpdatesTracker
    wakeBatcher: WakeBatcherPort
    herdrClient: ProjectHerdrClient
    transcriptService?: {
      getTranscript(
        address: string,
        watch?: boolean,
        fresh?: boolean,
      ): Promise<HerdrTranscriptState<Message>>
    }
    now?: () => number
  }) {
    this.store = deps.store
    this.notifications = deps.notifications
    this.pendingUpdates = deps.pendingUpdates
    this.wakeBatcher = deps.wakeBatcher
    this.herdrClient = deps.herdrClient
    this.transcriptService = deps.transcriptService
    this.now = deps.now ?? Date.now
  }

  rememberMainTerminal(
    projectSlug: string,
    terminalAddress: string | null,
  ): void {
    for (const [addr, slug] of [...this.mainSlugByAddress.entries()]) {
      if (slug === projectSlug) this.mainSlugByAddress.delete(addr)
    }
    if (terminalAddress) {
      this.mainSlugByAddress.set(terminalAddress, projectSlug)
    }
  }

  markRoutineThreadStarted(projectSlug: string, threadId: string): void {
    this.routineActiveThreads.add(`${projectSlug}:${threadId}`)
  }

  onRoutineRunRecorded(record: ProjectRoutineRunRecord): void {
    if (!record.threadId) return
    const key = `${record.projectSlug}:${record.threadId}`
    this.routineActiveThreads.delete(key)
    const term = record.terminalAddress
      ? this.herdrClient
          .getSnapshot()
          .terminals.find((t) => t.address === record.terminalAddress)
      : undefined
    this.routineSettledTurnByThread.set(key, {
      turn: term?.turn ?? -1,
      settledAt: record.finishedAt,
    })
  }

  async handleRoutineNonSilentRun(
    project: ProjectRecord,
    routine: ProjectRoutine,
    record: ProjectRoutineRunRecord,
  ): Promise<void> {
    const threadKey = record.threadId
      ? `${project.slug}:${record.threadId}`
      : null
    const term = record.terminalAddress
      ? this.herdrClient
          .getSnapshot()
          .terminals.find((t) => t.address === record.terminalAddress)
      : undefined
    const currentTurn = term?.turn ?? -1
    const alreadyUrgentlyWoken =
      threadKey !== null &&
      record.status === 'error' &&
      this.wasRecentlyUrgentlyWoken(threadKey, currentTurn)

    routeRoutineNonSilentRun({
      project,
      routine,
      record,
      currentTurn,
      alreadyUrgentlyWoken,
      notifications: this.notifications,
      pendingUpdates: this.pendingUpdates,
      wakeBatcher: this.wakeBatcher,
      onUrgentErrorWoken: (key, turn) => {
        this.lastUrgentWakeByThread.set(key, {
          kind: 'error',
          turn,
          at: this.now(),
        })
        this.lastWokenTurnByThread.set(key, turn)
      },
      onThreadWoken: (key, turn) => {
        this.lastWokenTurnByThread.set(key, turn)
      },
    })
  }

  async handleReconcileWakeEvents(
    events: readonly ReconcileWakeEvent[],
    snapshot: HerdrSnapshot,
  ): Promise<void> {
    if (events.length === 0) return
    const terminalByAddr = new Map(
      snapshot.terminals.map((term) => [term.address, term]),
    )
    const byProject = new Map<string, ReconcileWakeEvent[]>()
    for (const ev of events) {
      const list = byProject.get(ev.projectSlug) ?? []
      list.push(ev)
      byProject.set(ev.projectSlug, list)
    }

    for (const [slug, projectEvents] of byProject.entries()) {
      const project = await this.store.getProject(slug).catch(() => null)
      if (!project) continue
      const threads = await this.store.listThreads(slug).catch(() => [])
      const threadById = new Map(threads.map((t) => [t.id, t]))
      const wakeItems: ProjectWakeBatchItem[] = []
      const barriersToCheck = new Map<
        string,
        Map<string, ProposalBarrierEventEntry>
      >()

      const registerBarrier = (
        proposalId: string,
        entry?: ProposalBarrierEventEntry,
      ) => {
        let map = barriersToCheck.get(proposalId)
        if (!map) {
          map = new Map()
          barriersToCheck.set(proposalId, map)
        }
        if (entry) map.set(entry.ev.threadId, entry)
      }

      for (const ev of projectEvents) {
        const thread = threadById.get(ev.threadId)
        const terminal = terminalByAddr.get(ev.terminalAddress)
        const currentTurn = terminal?.turn ?? 0
        const threadKey = `${slug}:${ev.threadId}`

        if (thread?.origin === 'routine') {
          if (
            ev.kind === 'completed' &&
            (this.routineActiveThreads.has(threadKey) ||
              this.isRoutineTurnSettled(threadKey, currentTurn))
          ) {
            continue
          }
          if (
            (ev.kind === 'error' || ev.kind === 'disappeared') &&
            this.wasRecentlyUrgentlyWoken(threadKey, currentTurn)
          ) {
            continue
          }
        }

        const summary = await extractCompactWakeSummary(
          ev,
          terminal,
          this.transcriptService,
        )

        const enqueueHumanNotification = (
          kind: 'waiting_human' | 'failed' | 'completed',
          fallbackSummary: string,
        ) => {
          this.notifications.enqueue({
            projectSlug: project.slug,
            projectId: project.id,
            projectName: project.name,
            item: {
              threadId: ev.threadId,
              threadTitle: ev.threadTitle,
              terminalAddress: ev.terminalAddress,
              engine: ev.engine,
              kind,
              summary: summary || fallbackSummary,
              observedAt: ev.observedAt,
            },
          })
        }

        if (
          ev.kind === 'waiting_human' ||
          ev.kind === 'error' ||
          ev.kind === 'disappeared'
        ) {
          enqueueHumanNotification(
            ev.kind === 'waiting_human' ? 'waiting_human' : 'failed',
            ev.kind === 'waiting_human'
              ? 'Waiting on your input'
              : ev.reason || 'Thread failed',
          )
          this.lastUrgentWakeByThread.set(threadKey, {
            kind: ev.kind,
            turn: currentTurn,
            at: this.now(),
          })
          this.lastWokenTurnByThread.set(threadKey, currentTurn)
          this.pendingUpdates.removeThreads(slug, [ev.threadId])
          wakeItems.push(toWakeItemFromEvent(ev))

          // Failed/disappeared threads already woke Main; clear armed bit so any
          // proposal Batch Barrier releases waiting siblings instead of deadlocking.
          if (
            (ev.kind === 'error' || ev.kind === 'disappeared') &&
            thread?.notifyMainOnComplete === true
          ) {
            await clearThreadArmedFlag(
              this.store,
              slug,
              ev.threadId,
              this.now(),
            )
            if (thread.proposalId) registerBarrier(thread.proposalId)
          }
          continue
        }

        // `completed`: ALWAYS notify human regardless of Main wake routing.
        enqueueHumanNotification('completed', 'Ready for review')

        if (this.consumeReportedTurnSuppression(threadKey, currentTurn)) {
          continue
        }

        if (thread?.notifyMainOnComplete !== true) {
          this.pendingUpdates.record({
            projectSlug: slug,
            threadId: ev.threadId,
            threadTitle: ev.threadTitle,
            status: ev.nextStatus,
            kind: 'completed',
            summary,
            updatedAt: ev.observedAt,
          })
          continue
        }

        if (!thread.proposalId) {
          const cleared = await clearThreadArmedFlag(
            this.store,
            slug,
            ev.threadId,
            this.now(),
          )
          if (cleared) {
            this.pendingUpdates.removeThreads(slug, [ev.threadId])
            this.lastWokenTurnByThread.set(threadKey, currentTurn)
            wakeItems.push(toWakeItemFromEvent(ev))
          }
          continue
        }

        registerBarrier(thread.proposalId, { ev, summary })
      }

      if (wakeItems.length > 0) {
        this.wakeBatcher.enqueueWakeItems(wakeItems)
      }
      for (const [proposalId, eventMap] of barriersToCheck.entries()) {
        await evaluateProposalBatchBarrier({
          store: this.store,
          pendingUpdates: this.pendingUpdates,
          wakeBatcher: this.wakeBatcher,
          project,
          proposalId,
          snapshot,
          timestamp: this.now(),
          lastWokenTurnByThread: this.lastWokenTurnByThread,
          eventByThreadId: eventMap,
        })
      }
    }
  }

  async handleThreadResolved(info: {
    projectSlug: string
    thread: ProjectThreadRef
    previousStatus: ProjectThreadStatus
    wasArmed: boolean
    skipPendingUpdate?: boolean
  }): Promise<void> {
    if (info.wasArmed && info.thread.proposalId) {
      await this.triggerProposalBarrier(
        info.projectSlug,
        info.thread.proposalId,
      )
    }
    if (info.skipPendingUpdate === true) {
      this.pendingUpdates.removeThreads(info.projectSlug, [info.thread.id])
      return
    }
    if (info.previousStatus === 'done') {
      return
    }
    const threadKey = `${info.projectSlug}:${info.thread.id}`
    const term = this.herdrClient
      .getSnapshot()
      .terminals.find((t) => t.address === info.thread.terminalAddress)
    const currentTurn = term?.turn ?? 0
    if (
      info.previousStatus === 'ready_for_review' &&
      this.lastWokenTurnByThread.get(threadKey) === currentTurn
    ) {
      return
    }
    this.pendingUpdates.record({
      projectSlug: info.projectSlug,
      threadId: info.thread.id,
      threadTitle: info.thread.title,
      status: 'done',
      kind: 'resolved',
      summary: '',
      updatedAt: info.thread.updatedAt,
    })
  }

  async handleThreadSteeredNotifyChanged(
    projectSlug: string,
    proposalId: string | undefined,
  ): Promise<void> {
    if (proposalId) await this.triggerProposalBarrier(projectSlug, proposalId)
  }

  async catchUpProposalBarriers(
    projectSlugs: readonly string[],
    snapshot: HerdrSnapshot,
  ): Promise<void> {
    for (const slug of projectSlugs) {
      const project = await this.store.getProject(slug).catch(() => null)
      if (!project || project.archived) continue
      const threads = await this.store.listThreads(slug).catch(() => [])
      const proposalIds = new Set<string>()
      for (const thread of threads) {
        if (thread.notifyMainOnComplete === true && thread.proposalId) {
          proposalIds.add(thread.proposalId)
        }
      }
      for (const proposalId of proposalIds) {
        await evaluateProposalBatchBarrier({
          store: this.store,
          pendingUpdates: this.pendingUpdates,
          wakeBatcher: this.wakeBatcher,
          project,
          proposalId,
          snapshot,
          timestamp: this.now(),
          lastWokenTurnByThread: this.lastWokenTurnByThread,
        })
      }
    }
  }

  async reportThreadToMain(
    slug: string,
    threadId: string,
    summary: string,
  ): Promise<ReportThreadToMainResult> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived. Unarchive it before reporting to Main.`,
      )
    }
    const cleanSummary = assertNonEmptyString(summary, 'report summary')
    const cappedSummary = truncateHeadTail(
      cleanSummary,
      PROJECT_REPORT_SUMMARY_MAX_CHARS,
    ).text

    const thread = (await this.store.listThreads(project.slug)).find(
      (t) => t.id === threadId,
    )
    if (!thread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${project.slug}".`,
      )
    }

    const snapshot = this.herdrClient.getSnapshot()
    const terminal = snapshot.terminals.find(
      (t) => t.address === thread.terminalAddress,
    )
    const currentTurn = terminal ? terminal.turn : null
    const isWorking =
      terminal?.state === 'live' && terminal.status?.state === 'working'
    const nowMs = this.now()
    const threadKey = `${project.slug}:${thread.id}`
    const prev = this.lastReportByThread.get(threadKey)

    if (prev) {
      const elapsed = Math.max(0, nowMs - prev.reportedAt)
      const sameSettledTurn =
        !isWorking &&
        !prev.wasWorking &&
        currentTurn !== null &&
        currentTurn > 0 &&
        prev.turn === currentTurn
      const sameWorkingTurn =
        prev.wasWorking && isWorking && prev.turn === currentTurn
      const sameReportedTurnJustFinished =
        prev.wasWorking &&
        !isWorking &&
        currentTurn !== null &&
        prev.turn !== null &&
        (currentTurn === prev.turn || currentTurn === prev.turn + 1)
      const withinFallbackCooldown =
        (currentTurn === null || currentTurn <= 0) &&
        elapsed < PROJECT_REPORT_COOLDOWN_MS
      if (
        sameSettledTurn ||
        sameWorkingTurn ||
        sameReportedTurnJustFinished ||
        withinFallbackCooldown
      ) {
        return {
          accepted: false,
          reason: 'rate_limited',
          retryAfterMs: Math.max(0, PROJECT_REPORT_COOLDOWN_MS - elapsed),
        }
      }
    }

    const wasArmed = await clearThreadArmedFlag(
      this.store,
      project.slug,
      thread.id,
      nowMs,
    )
    this.lastReportByThread.set(threadKey, {
      turn: currentTurn,
      wasWorking: isWorking,
      reportedAt: nowMs,
      suppressedCompletion: false,
    })
    this.lastWokenTurnByThread.set(threadKey, currentTurn ?? 0)
    this.pendingUpdates.removeThreads(project.slug, [thread.id])

    this.wakeBatcher.enqueueWakeItems([
      {
        projectSlug: project.slug,
        projectId: project.id,
        threadId: thread.id,
        threadTitle: thread.title,
        terminalAddress: thread.terminalAddress,
        engine: thread.engine,
        state: 'completed',
        kind: 'completed',
        outputExcerpt: cappedSummary,
        observedAt: nowMs,
      },
    ])

    if (wasArmed && thread.proposalId) {
      await evaluateProposalBatchBarrier({
        store: this.store,
        pendingUpdates: this.pendingUpdates,
        wakeBatcher: this.wakeBatcher,
        project,
        proposalId: thread.proposalId,
        snapshot,
        timestamp: nowMs,
        lastWokenTurnByThread: this.lastWokenTurnByThread,
      })
    }

    return { accepted: true }
  }

  async syncPendingMainUpdatesToMain(
    slug: string,
  ): Promise<SyncPendingMainUpdatesResult> {
    return await syncPendingUpdatesImmediate({
      store: this.store,
      pendingUpdates: this.pendingUpdates,
      wakeBatcher: this.wakeBatcher,
      slug,
    })
  }

  prepareMainSend(address: string, text: string): PreparedMainSend | null {
    if (
      !text.trim() ||
      isSlashCommand(text) ||
      hasProjectUpdatesTrailer(text)
    ) {
      return null
    }
    const terminal = this.herdrClient
      .getSnapshot()
      .terminals.find((t) => t.address === address)
    let slug: string | undefined
    if (terminal) {
      if (terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() !== 'main') {
        return null
      }
      slug = terminal.labels[PROJECT_LABEL_KEY]?.trim() || undefined
    } else {
      slug = this.mainSlugByAddress.get(address)
    }
    if (!slug) return null

    const peeked = this.pendingUpdates.peek(slug)
    if (peeked.entries.length === 0 || !peeked.trailer) return null
    const { watermark, trailer } = peeked
    const targetSlug = slug
    return {
      wireText: `${text.trimEnd()}\n\n${trailer}`,
      onDelivered: () => {
        this.pendingUpdates.consume(targetSlug, watermark)
      },
    }
  }

  clearProject(projectSlug: string): void {
    const prefix = `${projectSlug}:`
    for (const key of [...this.routineActiveThreads]) {
      if (key.startsWith(prefix)) this.routineActiveThreads.delete(key)
    }
    for (const map of [
      this.routineSettledTurnByThread,
      this.lastReportByThread,
      this.lastUrgentWakeByThread,
      this.lastWokenTurnByThread,
    ]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key)
      }
    }
    this.rememberMainTerminal(projectSlug, null)
    this.pendingUpdates.clearProject(projectSlug)
  }

  dispose(): void {
    this.routineActiveThreads.clear()
    this.routineSettledTurnByThread.clear()
    this.lastReportByThread.clear()
    this.lastUrgentWakeByThread.clear()
    this.lastWokenTurnByThread.clear()
    this.mainSlugByAddress.clear()
  }

  private async triggerProposalBarrier(
    projectSlug: string,
    proposalId: string,
  ): Promise<void> {
    const project = await this.store.getProject(projectSlug).catch(() => null)
    if (!project) return
    await evaluateProposalBatchBarrier({
      store: this.store,
      pendingUpdates: this.pendingUpdates,
      wakeBatcher: this.wakeBatcher,
      project,
      proposalId,
      snapshot: this.herdrClient.getSnapshot(),
      timestamp: this.now(),
      lastWokenTurnByThread: this.lastWokenTurnByThread,
    })
  }

  private isRoutineTurnSettled(
    threadKey: string,
    currentTurn: number,
  ): boolean {
    const settled = this.routineSettledTurnByThread.get(threadKey)
    if (!settled) return false
    if (settled.turn >= 0 && currentTurn >= 0) {
      return currentTurn === settled.turn
    }
    return this.now() - settled.settledAt < ROUTINE_DEDUP_WINDOW_MS
  }

  private wasRecentlyUrgentlyWoken(
    threadKey: string,
    currentTurn: number,
  ): boolean {
    const prev = this.lastUrgentWakeByThread.get(threadKey)
    if (!prev || prev.kind === 'waiting_human') return false
    if (prev.turn >= 0 && currentTurn >= 0 && prev.turn === currentTurn) {
      return true
    }
    return this.now() - prev.at < ROUTINE_DEDUP_WINDOW_MS
  }

  private consumeReportedTurnSuppression(
    threadKey: string,
    currentTurn: number,
  ): boolean {
    const state = this.lastReportByThread.get(threadKey)
    if (!state || state.suppressedCompletion) return false
    const matchesSameTurn =
      currentTurn > 0 && state.turn !== null && state.turn === currentTurn
    const matchesWorkingFinish =
      state.wasWorking &&
      (currentTurn === (state.turn ?? 0) ||
        currentTurn === (state.turn ?? 0) + 1)
    const matchesCooldown =
      currentTurn <= 0 &&
      this.now() - state.reportedAt < PROJECT_REPORT_COOLDOWN_MS
    if (!matchesSameTurn && !matchesWorkingFinish && !matchesCooldown) {
      return false
    }
    state.suppressedCompletion = true
    state.wasWorking = false
    if (currentTurn > 0) state.turn = currentTurn
    return true
  }
}
