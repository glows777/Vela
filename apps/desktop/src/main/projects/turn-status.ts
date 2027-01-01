/**
 * Per-target Projects v3 Turn Phase FSM, Turn Watchdog (Unstarted-Wake &
 * Unclosed-Turn Idle Guard), locked `turn-state.json`, and stalled-thread persistence.
 */

import { existsSync } from 'node:fs'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectTurnStatus,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../shared/projects.ts'
import type { ManagedTerminalLifecycle } from '../herdr/terminal-lifecycle/index.ts'
import { mutateProjectTurnState } from './mcp-tools.ts'
import type { ProjectWakeReason } from './presence.ts'
import { projectTurnStateLocation } from './session-bundle.ts'
import type { ProjectStore } from './store.ts'
import { mutateProjectThreadById } from './thread-status.ts'
import {
  type ActiveWakeState,
  buildWakePacket,
  COORDINATOR_TARGET,
  clearUnstartedWakeTimer,
  type DeliveredWakeInfo,
  type InspectedWakeTerminal,
  type ProjectHoldState,
  type ProjectTurnCloseEvent,
  type ProjectWakeTarget,
  type QueuedWakeItem,
  type ResolvedWakeConfig,
  type SessionIdleGuardResult,
  type SessionWakeSlot,
  sessionSlotKey,
  type UnrecoverableTurnFailure,
  wakeTargetId,
} from './wake-fsm.ts'

type ActiveTurnRef = Pick<ActiveWakeState, 'wakeId' | 'reason' | 'sentAt'>

export type TurnStatusTransition =
  | { kind: 'waking' | 'working'; active: ActiveTurnRef }
  | { kind: 'nudging'; active: ActiveTurnRef; attempt: number }
  | {
      kind: 'closed'
      active: ActiveTurnRef | null
      event: ProjectTurnCloseEvent
    }
  | { kind: 'stopped'; active: ActiveTurnRef | null }
  | {
      kind: 'error'
      active: (ActiveTurnRef & Pick<ActiveWakeState, 'nudgeCount'>) | null
      error: string
      reasonOverride?: string
    }

function resolveTurnErrorReason(cause: unknown): string | undefined {
  if (!cause || typeof cause !== 'object') return undefined
  const t = cause as { turnErrorReason?: unknown; autoRecovering?: unknown }
  if (typeof t.turnErrorReason === 'string' && t.turnErrorReason.trim()) {
    return t.turnErrorReason.trim()
  }
  return t.autoRecovering === true
    ? STARTUP_BLOCKED_RECOVERING_REASON
    : undefined
}

/** Declarative single-source FSM tracker for per-target Projects v3 turn phases. */
export class ProjectTurnStatusFsm {
  private readonly statuses = new Map<string, ProjectTurnStatus>()

  constructor(
    private readonly onStatus:
      | ((status: ProjectTurnStatus) => void)
      | undefined,
    private readonly now: () => number,
  ) {}

  get(slug: string, target: ProjectWakeTarget): ProjectTurnStatus | null {
    return this.statuses.get(sessionSlotKey(slug, target)) ?? null
  }

  transition(
    projectSlug: string,
    target: ProjectWakeTarget,
    t: TurnStatusTransition,
  ): ProjectTurnStatus {
    const nowMs = this.now()
    const a = t.active
    const startedAt = a?.sentAt
    const phase: ProjectTurnStatus['phase'] =
      t.kind === 'closed'
        ? t.event.kind === 'post_message'
          ? 'completed'
          : t.event.reason === 'holding_updates'
            ? 'holding'
            : 'silent'
        : t.kind
    const reason =
      t.kind === 'stopped'
        ? 'user_stopped'
        : t.kind === 'closed' && t.event.kind === 'no_reply_needed'
          ? t.event.reason
          : t.kind === 'error' && t.reasonOverride !== undefined
            ? t.reasonOverride
            : a?.reason
    const terminal =
      t.kind === 'closed' || t.kind === 'stopped' || t.kind === 'error'
    const nudgeCount =
      t.kind === 'nudging'
        ? t.attempt
        : t.kind === 'error' && t.active && t.active.nudgeCount > 0
          ? t.active.nudgeCount
          : undefined
    const status: ProjectTurnStatus = {
      projectSlug,
      target: wakeTargetId(target),
      phase,
      ...(a?.wakeId ? { wakeId: a.wakeId } : {}),
      ...(reason ? { reason } : {}),
      ...(nudgeCount !== undefined ? { nudgeCount } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      updatedAt: t.kind === 'waking' ? t.active.sentAt : nowMs,
      ...(terminal && startedAt !== undefined
        ? { durationMs: Math.max(0, nowMs - startedAt) }
        : {}),
      ...(t.kind === 'error'
        ? { error: t.error.trim() || 'Turn failed.' }
        : {}),
    }
    this.statuses.set(sessionSlotKey(projectSlug, target), status)
    this.onStatus?.(status)
    return status
  }

  recordCaughtError(
    slug: string,
    target: ProjectWakeTarget,
    active: (ActiveTurnRef & Pick<ActiveWakeState, 'nudgeCount'>) | null,
    cause: unknown,
  ): ProjectTurnStatus {
    return this.transition(slug, target, {
      kind: 'error',
      active,
      error: cause instanceof Error ? cause.message : String(cause),
      reasonOverride: resolveTurnErrorReason(cause),
    })
  }

  recordRecoveryFallbackError(
    slug: string,
    target: ProjectWakeTarget,
    error: string,
    reason: ProjectWakeReason,
  ): boolean {
    const cur = this.get(slug, target)
    if (
      cur?.phase !== 'error' ||
      cur.reason !== STARTUP_BLOCKED_RECOVERING_REASON
    ) {
      return false
    }
    this.transition(slug, target, {
      kind: 'error',
      active: {
        wakeId: cur.wakeId ?? '',
        reason,
        sentAt: cur.startedAt ?? cur.updatedAt,
        nudgeCount: cur.nudgeCount ?? 0,
      },
      error,
      reasonOverride: reason,
    })
    return true
  }

  clearTarget = (slug: string, target: ProjectWakeTarget) =>
    this.statuses.delete(sessionSlotKey(slug, target))
  clearProject(slug: string): void {
    const prefix = `${slug}::`
    for (const k of [...this.statuses.keys()]) {
      if (k.startsWith(prefix)) this.statuses.delete(k)
    }
  }
  clearAll = () => this.statuses.clear()
}

export type WakeWatchdogHost = {
  readonly cfg: ResolvedWakeConfig
  readonly turnFsm: ProjectTurnStatusFsm
  getHold(slug: string): ProjectHoldState | undefined
  rearmHoldIfIdle(slug: string): Promise<void>
  isDisposed(): boolean
  isSlotAlive(slot: SessionWakeSlot): boolean
  isActiveInSlot(slot: SessionWakeSlot, active: ActiveWakeState): boolean
  enqueueWake(
    slug: string,
    target: ProjectWakeTarget,
    item: QueuedWakeItem,
  ): Promise<void>
  drainSlot(slot: SessionWakeSlot): Promise<void>
  reportError(cause: unknown, slug?: string): void
}

export class ProjectWakeWatchdog {
  constructor(private readonly host: WakeWatchdogHost) {}

  applyDeliveredState(
    slot: SessionWakeSlot,
    active: ActiveWakeState,
    delivered?: DeliveredWakeInfo,
  ): boolean {
    const { cfg } = this.host
    active.delivered = true
    active.deliveredAt = cfg.now()
    if (delivered?.terminalAddress)
      active.terminalAddress = delivered.terminalAddress
    const insp = active.terminalAddress
      ? cfg.inspectDeliveredTerminal?.(
          slot.projectSlug,
          slot.target,
          active.terminalAddress,
        )
      : undefined
    if (typeof delivered?.baselineTurn === 'number')
      active.deliveredTurn = delivered.baselineTurn
    else if (insp) active.deliveredTurn = insp.turn
    if (delivered?.startedWorking || insp?.statusState === 'working')
      active.sawWorking = true
    const replayIdle =
      insp?.statusState !== 'working' &&
      insp?.statusState !== 'blocked' &&
      active.sawWorking &&
      active.pendingIdleAfterDeliver
    active.pendingIdleAfterDeliver = false
    if (active.sawWorking) clearUnstartedWakeTimer(cfg.timers, active)
    else this.armUnstartedTimer(slot, active)
    return replayIdle
  }

  scheduleIdleReplay(slot: SessionWakeSlot, expected: ActiveWakeState): void {
    void Promise.resolve().then(() => {
      if (!this.host.isActiveInSlot(slot, expected)) return
      const cur = expected.terminalAddress
        ? this.host.cfg.inspectDeliveredTerminal?.(
            slot.projectSlug,
            slot.target,
            expected.terminalAddress,
          )
        : undefined
      if (cur?.statusState === 'working' || cur?.statusState === 'blocked')
        return
      if (!expected.delivered || expected.nudging) {
        expected.sawWorking = true
        expected.pendingIdleAfterDeliver = true
        return
      }
      void this.runSessionIdleGuard(slot, expected).catch((cause) =>
        this.host.reportError(cause, slot.projectSlug),
      )
    })
  }

  armUnstartedTimer(slot: SessionWakeSlot, active: ActiveWakeState): void {
    const { cfg } = this.host
    clearUnstartedWakeTimer(cfg.timers, active)
    if (
      this.host.isDisposed() ||
      active.turnClosed ||
      active.sawWorking ||
      !active.terminalAddress ||
      !cfg.inspectDeliveredTerminal ||
      cfg.unstartedWakeGraceMs <= 0
    )
      return
    active.unstartedTimer = cfg.timers.setTimeout(() => {
      active.unstartedTimer = null
      void this.handleUnstartedTimeout(slot, active).catch((cause) =>
        this.host.reportError(cause, slot.projectSlug),
      )
    }, cfg.unstartedWakeGraceMs)
  }

  private buildAndEmitFailure(
    slot: SessionWakeSlot,
    active: ActiveWakeState,
    failedAt: number,
    errorMsg: string,
    failureKind?: 'unclosed_turn' | 'never_started',
  ): {
    failure: UnrecoverableTurnFailure
    notifyPromise: Promise<void> | undefined
  } {
    const failure: UnrecoverableTurnFailure = {
      projectSlug: slot.projectSlug,
      target: slot.target,
      wakeId: active.wakeId,
      reason: active.reason,
      nudgeCount: active.nudgeCount,
      failedAt,
      ...(failureKind ? { failureKind } : {}),
    }
    this.host.turnFsm.transition(slot.projectSlug, slot.target, {
      kind: 'error',
      active,
      error: errorMsg,
    })
    let notifyPromise: Promise<void> | undefined
    try {
      const res = this.host.cfg.onUnrecoverableTurnFailure?.(failure)
      if (res) {
        notifyPromise = res.catch((cause) =>
          this.host.reportError(cause, slot.projectSlug),
        )
      }
    } catch (cause) {
      this.host.reportError(cause, slot.projectSlug)
    }
    return { failure, notifyPromise }
  }

  private async postFailureResume(
    slot: SessionWakeSlot,
    nowMs: number,
    coordErrorMsg: string,
    threadNotifyContent?: string,
  ): Promise<void> {
    if (!this.host.isSlotAlive(slot)) return
    if (slot.target.role === 'thread' && threadNotifyContent) {
      await this.host.enqueueWake(slot.projectSlug, COORDINATOR_TARGET, {
        reason: 'thread_message',
        timestamp: nowMs,
        threadId: slot.target.threadId,
        content: threadNotifyContent,
      })
    } else if (slot.target.role === 'coordinator') {
      this.host.reportError(new Error(coordErrorMsg), slot.projectSlug)
    }
    if (
      slot.inFlight === null &&
      !slot.paused &&
      slot.pending.length > 0 &&
      this.host.isSlotAlive(slot)
    ) {
      await this.host.drainSlot(slot)
    }
    if (slot.target.role === 'coordinator') {
      await this.host.rearmHoldIfIdle(slot.projectSlug)
    }
  }

  private async handleUnstartedTimeout(
    slot: SessionWakeSlot,
    active: ActiveWakeState,
  ): Promise<void> {
    if (
      !this.host.isActiveInSlot(slot, active) ||
      !active.delivered ||
      active.sawWorking ||
      active.nudging ||
      !active.terminalAddress
    )
      return
    if (slot.draining) return this.armUnstartedTimer(slot, active)
    const insp = this.host.cfg.inspectDeliveredTerminal?.(
      slot.projectSlug,
      slot.target,
      active.terminalAddress,
    )
    if (insp === null) return this.armUnstartedTimer(slot, active)
    if (insp?.state !== 'live') return
    if (
      insp.statusState === 'working' ||
      insp.statusState === 'blocked' ||
      (active.deliveredTurn !== null && insp.turn > active.deliveredTurn)
    ) {
      active.sawWorking = true
      return
    }
    const nowMs = this.host.cfg.now()
    const errorMsg = `${slot.target.role === 'coordinator' ? `Coordinator for project "${slot.projectSlug}"` : `Thread "${slot.target.threadId}"`} remained idle after wake "${active.wakeId}" was delivered without starting a turn.`
    let completed = false
    slot.draining = true
    try {
      slot.inFlight = null
      await Promise.resolve(
        this.host.cfg.onRollbackUnstartedTurnState?.(
          slot.projectSlug,
          slot.target,
          active.wakeId,
          active.terminalAddress,
        ),
      ).catch((cause) => this.host.reportError(cause, slot.projectSlug))
      if (!this.host.isSlotAlive(slot)) return
      const { notifyPromise } = this.buildAndEmitFailure(
        slot,
        active,
        nowMs,
        errorMsg,
        'never_started',
      )
      if (notifyPromise) await notifyPromise
      completed = this.host.isSlotAlive(slot)
    } finally {
      slot.draining = false
    }
    if (completed) {
      await this.postFailureResume(
        slot,
        nowMs,
        errorMsg,
        slot.target.role === 'thread'
          ? `${errorMsg} Inspect the session or retry.`
          : undefined,
      )
    }
  }

  onSessionIdle(
    slot: SessionWakeSlot | undefined,
    options?: {
      terminalTurn?: number
      prevWasWorking?: boolean
      isDone?: boolean
    },
  ): Promise<SessionIdleGuardResult> {
    const active = slot?.inFlight
    if (!slot || !active || active.turnClosed) {
      return Promise.resolve({ action: 'noop' })
    }
    if (!active.delivered || active.nudging) {
      if (active.sawWorking || options?.prevWasWorking || options?.isDone) {
        active.sawWorking = true
        active.pendingIdleAfterDeliver = true
      }
      return Promise.resolve({ action: 'noop' })
    }
    if (
      options &&
      !active.sawWorking &&
      !options.prevWasWorking &&
      active.deliveredTurn !== null &&
      typeof options.terminalTurn === 'number' &&
      options.terminalTurn <= active.deliveredTurn
    ) {
      return Promise.resolve({ action: 'noop' })
    }
    return this.runSessionIdleGuard(slot, active)
  }

  private async runSessionIdleGuard(
    slot: SessionWakeSlot,
    active: ActiveWakeState,
  ): Promise<SessionIdleGuardResult> {
    const { cfg, turnFsm } = this.host
    const { projectSlug, target } = slot
    clearUnstartedWakeTimer(cfg.timers, active)
    const nowMs = cfg.now()
    let replayAfterNudge = false
    active.nudging = true
    try {
      if (active.nudgeCount < cfg.maxUnclosedTurnNudges) {
        const attempt = ++active.nudgeCount
        const presence = await cfg.presence.getPresenceSnapshot(projectSlug, {
          nowMs,
        })
        if (!this.host.isActiveInSlot(slot, active)) return { action: 'noop' }
        const hold =
          target.role === 'coordinator'
            ? this.host.getHold(projectSlug)
            : undefined
        const packet = buildWakePacket({
          wakeId: active.wakeId,
          projectSlug,
          target,
          reason: 'turn_unclosed_nudge',
          nowMs,
          presence,
          items: [],
          heldSinceMs: hold?.heldSince ?? null,
          heldUpdateCount: hold?.heldUpdateCount,
          nudgeAttempt: attempt,
          maxNudges: cfg.maxUnclosedTurnNudges,
        })
        packet.isCancelled = () => !this.host.isActiveInSlot(slot, active)
        turnFsm.transition(projectSlug, target, {
          kind: 'nudging',
          active,
          attempt,
        })
        try {
          active.sawWorking = false
          active.pendingIdleAfterDeliver = false
          const delivered = await cfg.deliverWake(packet)
          if (this.host.isActiveInSlot(slot, active)) {
            replayAfterNudge = this.applyDeliveredState(
              slot,
              active,
              delivered ?? undefined,
            )
          }
        } catch (cause) {
          const wasActive = this.host.isActiveInSlot(slot, active)
          if (slot.inFlight === active) slot.inFlight = null
          const err = cause instanceof Error ? cause : new Error(String(cause))
          if (wasActive) {
            const { notifyPromise } = this.buildAndEmitFailure(
              slot,
              active,
              nowMs,
              err.message,
            )
            if (notifyPromise) await notifyPromise
          }
          this.host.reportError(err, projectSlug)
          if (this.host.isSlotAlive(slot)) {
            if (!slot.paused && slot.pending.length > 0)
              await this.host.drainSlot(slot)
            else if (target.role === 'coordinator')
              await this.host.rearmHoldIfIdle(projectSlug)
          }
        }
        return { action: 'nudged', wakeId: active.wakeId, attempt }
      }

      slot.inFlight = null
      const coordMsg = `Coordinator for project "${projectSlug}" failed to close wake "${active.wakeId}" after ${active.nudgeCount} reminders.`
      const { failure, notifyPromise } = this.buildAndEmitFailure(
        slot,
        active,
        nowMs,
        target.role === 'coordinator'
          ? coordMsg
          : `Thread "${target.threadId}" became idle without closing its turn after ${active.nudgeCount} reminders.`,
      )
      if (notifyPromise) await notifyPromise
      await this.postFailureResume(
        slot,
        nowMs,
        coordMsg,
        target.role === 'thread'
          ? `Thread "${target.threadId}" became idle without closing wake "${active.wakeId}" after ${active.nudgeCount} unclosed-turn reminders and appears failed/stalled.`
          : undefined,
      )
      return { action: 'failed', failure }
    } finally {
      active.nudging = false
      if (replayAfterNudge && this.host.isActiveInSlot(slot, active)) {
        this.scheduleIdleReplay(slot, active)
      }
    }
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
  await mutateProjectTurnState(loc.filePath, loc.rootBoundary, (cur) =>
    params.matchWakeId !== undefined && cur?.wakeId !== params.matchWakeId
      ? null
      : {
          wakeId: null,
          closed: true,
          terminated: false,
          reason: params.reason,
          updatedAt: params.now(),
        },
  ).catch(() => {})
}

export const disarmProjectTurnStateLocked = (params: {
  agentDir: string
  projectSlug: string
  sessionThreadId: string
  reason?: string
  now: () => number
}) =>
  closeProjectTurnStateLocked({
    ...params,
    reason: params.reason ?? 'user_stopped',
  })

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
  if (!existsSync(loc.rootBoundary)) return { rollback: async () => {} }
  await mutateProjectTurnState(loc.filePath, loc.rootBoundary, () => ({
    wakeId: params.wakeId,
    closed: false,
    terminated: false,
    reason: null,
    updatedAt: params.now(),
  }))
  return {
    rollback: () =>
      closeProjectTurnStateLocked({
        ...params,
        matchWakeId: params.wakeId,
        reason: null,
      }),
  }
}

export function createV3WakeWatchdogHooks(params: {
  agentDir: string
  getSnapshot: () => Pick<HerdrSnapshot, 'connection' | 'terminals'>
  terminalLifecycle?: ManagedTerminalLifecycle | null
  now: () => number
}) {
  return {
    inspectDeliveredTerminal: (
      _slug: string,
      _target: ProjectWakeTarget,
      terminalAddress: string,
    ): InspectedWakeTerminal | null => {
      const snap = params.getSnapshot()
      if (snap.connection !== 'connected') return null
      const rec = params.terminalLifecycle?.getTerminal?.(terminalAddress)
      if (rec?.raw) {
        return {
          state:
            rec.phase === 'exited' || rec.raw.state !== 'live'
              ? 'finished'
              : 'live',
          statusState: rec.effectiveStatusState,
          turn: rec.turn,
        }
      }
      const term = snap.terminals.find((t) => t.address === terminalAddress)
      return term
        ? {
            state: term.state === 'live' ? 'live' : 'finished',
            statusState: term.status?.state ?? null,
            turn: term.turn,
          }
        : { state: 'missing', statusState: null, turn: 0 }
    },
    onRollbackUnstartedTurnState: (
      projectSlug: string,
      target: ProjectWakeTarget,
      wakeId: string,
      terminalAddress: string,
    ) =>
      closeProjectTurnStateLocked({
        agentDir: params.agentDir,
        projectSlug,
        sessionThreadId:
          target.role === 'thread'
            ? target.threadId
            : params
                .getSnapshot()
                .terminals.find((t) => t.address === terminalAddress)
                ?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main',
        matchWakeId: wakeId,
        reason: null,
        now: params.now,
      }),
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
  ).catch((cause) => params.onError?.(cause))
}
