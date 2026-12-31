/**
 * Per-target (`channel` or `<threadId>`) Projects v3 Turn Lifecycle Tracker.
 * Emits sanitized `ProjectTurnStatus` transitions so Desktop, Remote Hosts,
 * and iOS 26 render live working/nudging/holding/silent/completed/error states
 * instead of treating background wakes as a black box.
 */

import { existsSync } from 'node:fs'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectTurnStatus,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../shared/projects.ts'
import { mutateProjectTurnState } from './mcp-tools.ts'
import type { ProjectWakeReason } from './presence.ts'
import { projectTurnStateLocation } from './session-bundle.ts'
import type { ProjectStore } from './store.ts'
import { mutateProjectThreadById } from './thread-status.ts'
import type {
  ActiveWakeState,
  InspectedWakeTerminal,
  ProjectTurnCloseEvent,
  ProjectWakeTarget,
  UnrecoverableTurnFailure,
} from './wake-scheduler-helpers.ts'
import { sessionSlotKey } from './wake-scheduler-helpers.ts'

function projectWakeTargetId(target: ProjectWakeTarget): string {
  return target.role === 'coordinator' ? 'channel' : target.threadId
}

function resolveTurnErrorReason(cause: unknown): string | undefined {
  if (!cause || typeof cause !== 'object') return undefined
  const tagged = cause as {
    turnErrorReason?: unknown
    autoRecovering?: unknown
  }
  if (
    typeof tagged.turnErrorReason === 'string' &&
    tagged.turnErrorReason.trim()
  ) {
    return tagged.turnErrorReason.trim()
  }
  if (tagged.autoRecovering === true) {
    return STARTUP_BLOCKED_RECOVERING_REASON
  }
  return undefined
}

export class ProjectTurnStatusTracker {
  private readonly statuses = new Map<string, ProjectTurnStatus>()
  private readonly onStatus?: (status: ProjectTurnStatus) => void
  private readonly now: () => number

  constructor(opts: {
    onStatus?: (status: ProjectTurnStatus) => void
    now: () => number
  }) {
    this.onStatus = opts.onStatus
    this.now = opts.now
  }

  private emit(
    projectSlug: string,
    target: ProjectWakeTarget,
    status: ProjectTurnStatus,
  ): void {
    this.statuses.set(sessionSlotKey(projectSlug, target), status)
    this.onStatus?.(status)
  }

  get(
    projectSlug: string,
    target: ProjectWakeTarget,
  ): ProjectTurnStatus | null {
    return this.statuses.get(sessionSlotKey(projectSlug, target)) ?? null
  }

  recordWaking(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<ActiveWakeState, 'wakeId' | 'reason' | 'sentAt'>,
  ): void {
    this.emit(projectSlug, target, {
      projectSlug,
      target: projectWakeTargetId(target),
      phase: 'waking',
      wakeId: active.wakeId,
      reason: active.reason,
      startedAt: active.sentAt,
      updatedAt: active.sentAt,
    })
  }

  recordWorking(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<ActiveWakeState, 'wakeId' | 'reason' | 'sentAt'>,
  ): void {
    this.emit(projectSlug, target, {
      projectSlug,
      target: projectWakeTargetId(target),
      phase: 'working',
      wakeId: active.wakeId,
      reason: active.reason,
      startedAt: active.sentAt,
      updatedAt: this.now(),
    })
  }

  recordNudging(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<ActiveWakeState, 'wakeId' | 'reason' | 'sentAt'>,
    attempt: number,
  ): void {
    this.emit(projectSlug, target, {
      projectSlug,
      target: projectWakeTargetId(target),
      phase: 'nudging',
      wakeId: active.wakeId,
      reason: active.reason,
      nudgeCount: attempt,
      startedAt: active.sentAt,
      updatedAt: this.now(),
    })
  }

  recordClosed(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<ActiveWakeState, 'wakeId' | 'reason' | 'sentAt'> | null,
    event: ProjectTurnCloseEvent,
  ): void {
    const nowMs = this.now()
    const startedAt = active?.sentAt
    const durationMs =
      startedAt !== undefined ? Math.max(0, nowMs - startedAt) : undefined
    const phase =
      event.kind === 'post_message'
        ? 'completed'
        : event.reason === 'holding_updates'
          ? 'holding'
          : 'silent'
    const reason =
      event.kind === 'no_reply_needed' ? event.reason : active?.reason
    this.emit(projectSlug, target, {
      projectSlug,
      target: projectWakeTargetId(target),
      phase,
      ...(active?.wakeId ? { wakeId: active.wakeId } : {}),
      ...(reason ? { reason } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      updatedAt: nowMs,
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
  }

  recordStopped(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<ActiveWakeState, 'wakeId' | 'reason' | 'sentAt'> | null,
  ): ProjectTurnStatus {
    const nowMs = this.now()
    const startedAt = active?.sentAt
    const durationMs =
      startedAt !== undefined ? Math.max(0, nowMs - startedAt) : undefined
    const status: ProjectTurnStatus = {
      projectSlug,
      target: projectWakeTargetId(target),
      phase: 'stopped',
      ...(active?.wakeId ? { wakeId: active.wakeId } : {}),
      reason: 'user_stopped',
      ...(startedAt !== undefined ? { startedAt } : {}),
      updatedAt: nowMs,
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
    this.emit(projectSlug, target, status)
    return status
  }

  recordError(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<
      ActiveWakeState,
      'wakeId' | 'reason' | 'sentAt' | 'nudgeCount'
    > | null,
    error: string,
    reasonOverride?: string,
  ): void {
    const nowMs = this.now()
    const startedAt = active?.sentAt
    const durationMs =
      startedAt !== undefined ? Math.max(0, nowMs - startedAt) : undefined
    const reason = reasonOverride ?? active?.reason
    this.emit(projectSlug, target, {
      projectSlug,
      target: projectWakeTargetId(target),
      phase: 'error',
      ...(active?.wakeId ? { wakeId: active.wakeId } : {}),
      ...(reason ? { reason } : {}),
      ...(active && active.nudgeCount > 0
        ? { nudgeCount: active.nudgeCount }
        : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      updatedAt: nowMs,
      ...(durationMs !== undefined ? { durationMs } : {}),
      error: error.trim() || 'Turn failed.',
    })
  }

  recordCaughtError(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<
      ActiveWakeState,
      'wakeId' | 'reason' | 'sentAt' | 'nudgeCount'
    > | null,
    cause: unknown,
  ): void {
    const msg = cause instanceof Error ? cause.message : String(cause)
    this.recordError(
      projectSlug,
      target,
      active,
      msg,
      resolveTurnErrorReason(cause),
    )
  }

  recordRecoveryFallbackError(
    projectSlug: string,
    target: ProjectWakeTarget,
    error: string,
    reason: ProjectWakeReason,
  ): boolean {
    const current = this.get(projectSlug, target)
    if (
      current?.phase !== 'error' ||
      current.reason !== STARTUP_BLOCKED_RECOVERING_REASON
    ) {
      return false
    }
    this.recordError(
      projectSlug,
      target,
      {
        wakeId: current.wakeId ?? '',
        reason,
        sentAt: current.startedAt ?? current.updatedAt,
        nudgeCount: current.nudgeCount ?? 0,
      },
      error,
      reason,
    )
    return true
  }

  clearTarget(projectSlug: string, target: ProjectWakeTarget): void {
    this.statuses.delete(sessionSlotKey(projectSlug, target))
  }

  clearProject(projectSlug: string): void {
    const prefix = `${projectSlug}::`
    for (const key of [...this.statuses.keys()]) {
      if (key.startsWith(prefix)) this.statuses.delete(key)
    }
  }

  clearAll(): void {
    this.statuses.clear()
  }
}

async function closeProjectTurnStateLocked(params: {
  agentDir: string
  projectSlug: string
  sessionThreadId: string
  matchWakeId?: string
  reason: string | null
  now: () => number
}): Promise<void> {
  const loc = projectTurnStateLocation(
    params.agentDir,
    params.projectSlug,
    params.sessionThreadId,
  )
  if (!existsSync(loc.rootBoundary)) return
  await mutateProjectTurnState(loc.filePath, loc.rootBoundary, (cur) => {
    if (params.matchWakeId !== undefined && cur?.wakeId !== params.matchWakeId)
      return null
    return {
      wakeId: null,
      closed: true,
      terminated: false,
      reason: params.reason,
      updatedAt: params.now(),
    }
  }).catch(() => {})
}

async function rollbackWakeTurnStateLocked(params: {
  agentDir: string
  projectSlug: string
  sessionThreadId: string
  wakeId: string
  now: () => number
}): Promise<void> {
  await closeProjectTurnStateLocked({
    ...params,
    matchWakeId: params.wakeId,
    reason: null,
  })
}

export async function disarmProjectTurnStateLocked(params: {
  agentDir: string
  projectSlug: string
  sessionThreadId: string
  reason?: string
  now: () => number
}): Promise<void> {
  await closeProjectTurnStateLocked({
    ...params,
    reason: params.reason ?? 'user_stopped',
  })
}

export async function openWakeTurnStateLocked(params: {
  agentDir: string
  projectSlug: string
  sessionThreadId: string
  wakeId: string
  now: () => number
}): Promise<{ rollback: () => Promise<void> }> {
  const loc = projectTurnStateLocation(
    params.agentDir,
    params.projectSlug,
    params.sessionThreadId,
  )
  if (!existsSync(loc.rootBoundary)) {
    return { rollback: async () => {} }
  }
  await mutateProjectTurnState(loc.filePath, loc.rootBoundary, () => ({
    wakeId: params.wakeId,
    closed: false,
    terminated: false,
    reason: null,
    updatedAt: params.now(),
  }))
  return {
    rollback: () => rollbackWakeTurnStateLocked(params),
  }
}

export function createV3WakeWatchdogHooks(params: {
  agentDir: string
  getSnapshot: () => Pick<HerdrSnapshot, 'connection' | 'terminals'>
  now: () => number
}): {
  inspectDeliveredTerminal: (
    projectSlug: string,
    target: ProjectWakeTarget,
    terminalAddress: string,
  ) => InspectedWakeTerminal | null
  onRollbackUnstartedTurnState: (
    projectSlug: string,
    target: ProjectWakeTarget,
    wakeId: string,
    terminalAddress: string,
  ) => Promise<void>
} {
  return {
    inspectDeliveredTerminal: (_slug, _target, terminalAddress) => {
      const snap = params.getSnapshot()
      if (snap.connection !== 'connected') return null
      const term = snap.terminals.find((t) => t.address === terminalAddress)
      if (!term) return { state: 'missing', statusState: null, turn: 0 }
      return {
        state: term.state === 'live' ? 'live' : 'finished',
        statusState: term.status?.state ?? null,
        turn: term.turn,
      }
    },
    onRollbackUnstartedTurnState: async (
      projectSlug,
      target,
      wakeId,
      terminalAddress,
    ) => {
      let sessionThreadId = target.role === 'thread' ? target.threadId : 'main'
      if (target.role === 'coordinator') {
        const term = params
          .getSnapshot()
          .terminals.find((t) => t.address === terminalAddress)
        sessionThreadId =
          term?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
      }
      await rollbackWakeTurnStateLocked({
        agentDir: params.agentDir,
        projectSlug,
        sessionThreadId,
        wakeId,
        now: params.now,
      })
    },
  }
}

export async function recordStalledThreadFailure(params: {
  failure: UnrecoverableTurnFailure
  getSnapshot: () => Pick<HerdrSnapshot, 'terminals'>
  stalledThreads: Map<string, { terminalAddress: string; turn: number }>
  store: ProjectStore
  now: () => number
  onError?: (cause: unknown) => void
}): Promise<void> {
  if (params.failure.target.role !== 'thread') return
  const { projectSlug, target } = params.failure
  const liveTerm = params
    .getSnapshot()
    .terminals.find(
      (t) =>
        t.state === 'live' &&
        t.labels[PROJECT_LABEL_KEY]?.trim() === projectSlug &&
        t.labels[PROJECT_THREAD_LABEL_KEY]?.trim() === target.threadId,
    )
  if (liveTerm) {
    params.stalledThreads.set(`${projectSlug}:${target.threadId}`, {
      terminalAddress: liveTerm.address,
      turn: liveTerm.turn,
    })
  }
  const ts = params.now()
  await mutateProjectThreadById(
    params.store,
    projectSlug,
    target.threadId,
    (cur) => ({
      ...cur,
      status: 'waiting_human',
      updatedAt: Math.max(ts, cur.updatedAt + 1),
    }),
  ).catch((cause) => {
    params.onError?.(cause)
  })
}
