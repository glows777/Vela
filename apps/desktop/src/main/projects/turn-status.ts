/**
 * Per-target (`channel` or `<threadId>`) Projects v3 Turn Lifecycle Tracker.
 * Emits sanitized `ProjectTurnStatus` transitions so Desktop, Remote Hosts,
 * and iOS 26 render live working/nudging/holding/silent/completed/error states
 * instead of treating background wakes as a black box.
 */

import type { ProjectTurnStatus } from '../../shared/projects.ts'
import type {
  ActiveWakeState,
  ProjectTurnCloseEvent,
  ProjectWakeTarget,
} from './wake-scheduler-helpers.ts'
import { sessionSlotKey } from './wake-scheduler-helpers.ts'

function projectWakeTargetId(target: ProjectWakeTarget): string {
  return target.role === 'coordinator' ? 'channel' : target.threadId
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

  recordError(
    projectSlug: string,
    target: ProjectWakeTarget,
    active: Pick<
      ActiveWakeState,
      'wakeId' | 'reason' | 'sentAt' | 'nudgeCount'
    > | null,
    error: string,
  ): void {
    const nowMs = this.now()
    const startedAt = active?.sentAt
    const durationMs =
      startedAt !== undefined ? Math.max(0, nowMs - startedAt) : undefined
    this.emit(projectSlug, target, {
      projectSlug,
      target: projectWakeTargetId(target),
      phase: 'error',
      ...(active?.wakeId ? { wakeId: active.wakeId } : {}),
      ...(active?.reason ? { reason: active.reason } : {}),
      ...(active && active.nudgeCount > 0
        ? { nudgeCount: active.nudgeCount }
        : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      updatedAt: nowMs,
      ...(durationMs !== undefined ? { durationMs } : {}),
      error: error.trim() || 'Turn failed.',
    })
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
