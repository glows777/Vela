/**
 * Auto-recovery manager for Project Main & Thread wakes blocked by a startup
 * confirmation dialog (`HerdrAgentStartupBlockedError` / `code: 'agent_blocked'`).
 *
 * When initial or regular Project wake delivery fails closed because a CLI is
 * waiting on a blocking prompt (e.g., folder trust, Codex sign-in, untrusted PR
 * checkout), this manager stashes the undelivered wake items and watches the
 * terminal read-only via `evaluateDeliveryGate` (`phase: 'startup'`). Never
 * sends keys to dismiss or accept confirmation dialogs: only once the user
 * completes confirmation in Terminal and the composer box is ready and empty
 * does it atomically pop the entry, clear the stale `Turn failed` status, and
 * idempotently re-deliver the stashed wake at most once.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../shared/projects.ts'
import {
  type BlockingDialogKind,
  evaluateDeliveryGate,
  formatStartupBlockedMessage,
  HerdrAgentStartupBlockedError,
  normalizeBlockingDialogKind,
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  type ScreenEngine,
} from '../herdr/screen-state/index.ts'
import {
  isTerminalNotFoundError,
  type ManagedTerminalDeliverTextResult,
} from '../herdr/terminal-lifecycle/index.ts'
import type { ProjectHerdrClient } from './launcher.ts'
import type { ProjectMcpTurnCloseEvent } from './mcp-tools.ts'
import type { ProjectWakeReason } from './presence.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import type { ProjectWakeScheduler } from './wake-scheduler.ts'
import type {
  ProjectWakePacket,
  ProjectWakeTarget,
  QueuedWakeItem,
  WakeTimerDriver,
  WakeTimerHandle,
} from './wake-scheduler-helpers.ts'
import {
  pickPrimaryWakeReason,
  sessionSlotKey,
} from './wake-scheduler-helpers.ts'

const DEFAULT_BLOCKED_WAKE_RECOVERY_POLL_MS = 1_000
const DEFAULT_BLOCKED_WAKE_RECOVERY_TIMEOUT_MS = 10 * 60_000

type BlockedWakeHerdrHost = {
  readonly client: Pick<ProjectHerdrClient, 'getSnapshot' | 'readScreen'>
}

const DEFAULT_RECOVERY_TIMERS: WakeTimerDriver = {
  setTimeout(fn, delayMs) {
    const handle = setTimeout(fn, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle)
  },
}

const STARTUP_BLOCKING_DIALOG_KINDS = new Set([
  'folder_trust',
  'sign_in',
  'credential',
])

export type BlockedWakeRecoveryOptions = {
  pollIntervalMs?: number
  timeoutMs?: number
  timers?: WakeTimerDriver
}

export type StartupBlockedWakeInfo = {
  packet: ProjectWakePacket
  terminalAddress: string
  error: Error
  manualFallbackMessage?: string
  originalReason?: ProjectWakeReason
  uploadedPathsByItem?: ReadonlyMap<QueuedWakeItem, readonly string[]>
}

export type RecordedStartupBlockedWake = {
  engine: ScreenEngine
  dialogKind: BlockingDialogKind
  reason: string
  manualFallbackMessage: string
}

type BlockedWakeRecoveryTimeoutInfo = {
  projectSlug: string
  target: ProjectWakeTarget
  terminalAddress: string
  manualFallbackMessage: string
  originalReason: ProjectWakeReason
}

export function buildAutoRecoveringStartupBlockedError(
  recorded: RecordedStartupBlockedWake,
): HerdrAgentStartupBlockedError {
  return new HerdrAgentStartupBlockedError({
    engine: recorded.engine,
    dialogKind: recorded.dialogKind,
    reason: recorded.reason,
    autoRecovering: true,
    turnErrorReason: STARTUP_BLOCKED_RECOVERING_REASON,
  })
}

function isStartupBlockedWakeError(cause: unknown): boolean {
  if (cause instanceof HerdrAgentStartupBlockedError) return true
  const rawCode = (cause as { code?: unknown })?.code
  return (
    typeof rawCode === 'string' &&
    rawCode.trim().toLowerCase() === 'agent_blocked'
  )
}

function mcpTarget(input: {
  role: 'main' | 'thread'
  threadId: string
}): ProjectWakeTarget {
  return input.role === 'main'
    ? { role: 'coordinator' }
    : { role: 'thread', threadId: input.threadId }
}

function extractStartupBlockedDetails(
  cause: unknown,
  err: Error,
  snapTerm: HerdrTerminal | undefined,
): RecordedStartupBlockedWake {
  const fallbackEngine = snapTerm
    ? resolveTerminalScreenEngine(snapTerm)
    : 'unknown'
  if (cause instanceof HerdrAgentStartupBlockedError) {
    return {
      engine: cause.engine !== 'unknown' ? cause.engine : fallbackEngine,
      dialogKind: cause.dialogKind,
      reason: cause.reason,
      manualFallbackMessage: cause.message,
    }
  }
  const raw = cause as Record<string, unknown> | null
  const engine =
    typeof raw?.engine === 'string' && raw.engine.trim()
      ? normalizeScreenEngine(raw.engine)
      : fallbackEngine
  const dialogKind = normalizeBlockingDialogKind(raw?.dialogKind)
  const reason =
    typeof raw?.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim()
      : dialogKind
  return {
    engine,
    dialogKind,
    reason,
    manualFallbackMessage:
      err.message.trim() || formatStartupBlockedMessage(engine, dialogKind),
  }
}

/**
 * Stashes a failed Project wake packet when delivery failed due to a startup
 * confirmation dialog:
 * - Immediate fast-path for `HerdrAgentStartupBlockedError` / `code: 'agent_blocked'`.
 * - Read-only screen verification fallback when a regular (non-fresh-start) wake
 *   received `kind: 'blocked'` while a startup dialog (`folder_trust`, `sign_in`,
 *   `credential`) is still open on screen.
 */
export async function maybeRecordStartupBlockedWake(params: {
  recovery?: BlockedWakeRecoveryManager
  herdr: BlockedWakeHerdrHost
  packet: ProjectWakePacket
  terminalAddress: string
  targetTerminal?: HerdrTerminal
  cause: unknown
  deliveryResult?: Exclude<ManagedTerminalDeliverTextResult, { ok: true }>
  uploadedPathsByItem?: ReadonlyMap<QueuedWakeItem, readonly string[]>
  now: () => number
}): Promise<RecordedStartupBlockedWake | null> {
  if (!params.recovery?.isWakeStillActive(params.packet)) return null
  const err =
    params.cause instanceof Error
      ? params.cause
      : new Error(String(params.cause))
  const snapTerm =
    params.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === params.terminalAddress) ??
    params.targetTerminal
  let recorded: RecordedStartupBlockedWake | null = null
  if (isStartupBlockedWakeError(params.cause)) {
    recorded = extractStartupBlockedDetails(params.cause, err, snapTerm)
  } else if (
    params.deliveryResult?.kind === 'blocked' &&
    params.herdr.client.readScreen
  ) {
    try {
      const screen = (
        await params.herdr.client.readScreen(params.terminalAddress)
      ).text
      const decision = evaluateDeliveryGate({
        address: params.terminalAddress,
        screen,
        terminal: snapTerm,
        phase: 'startup',
        nowMs: params.now(),
      })
      if (
        decision.action === 'block' &&
        STARTUP_BLOCKING_DIALOG_KINDS.has(decision.dialogKind)
      ) {
        recorded = {
          engine: decision.engine,
          dialogKind: decision.dialogKind,
          reason: decision.reason,
          manualFallbackMessage: decision.message,
        }
      }
    } catch {
      return null
    }
  }
  if (!recorded) return null
  const stashed = params.recovery.recordBlockedWake({
    packet: params.packet,
    terminalAddress: params.terminalAddress,
    error: err,
    manualFallbackMessage: recorded.manualFallbackMessage,
    originalReason: params.packet.reason,
    uploadedPathsByItem: params.uploadedPathsByItem,
  })
  return stashed ? recorded : null
}

type PendingBlockedWakeEntry = {
  readonly key: string
  readonly projectSlug: string
  readonly target: ProjectWakeTarget
  readonly terminalAddress: string
  readonly blockedAt: number
  manualFallbackMessage: string
  originalReason: ProjectWakeReason
  sawLiveInSnapshot: boolean
  lastSawBlockedStatus: boolean
  items: QueuedWakeItem[]
  timer: WakeTimerHandle | null
  checking: boolean
}

function cloneRecoverableItem(
  item: QueuedWakeItem,
  uploadedPaths: readonly string[] | undefined,
): QueuedWakeItem {
  const {
    onDispatchStart: _ds,
    onBeforeSend: _bs,
    onSendFailed: _sf,
    onDispatched: _d,
    onDeliveryError: _de,
    beforeDeliver: _bd,
    attachments,
    content,
    ...rest
  } = item
  let nextContent = content
  if (uploadedPaths && uploadedPaths.length > 0) {
    const block = `attached_files:\n${uploadedPaths.join('\n')}`
    nextContent = nextContent?.trim() ? `${nextContent}\n\n${block}` : block
  }
  return {
    ...rest,
    ...(nextContent !== undefined ? { content: nextContent } : {}),
    ...(attachments && !uploadedPaths?.length ? { attachments } : {}),
    skipBlockedRecovery: true,
  }
}

function terminalMatchesTarget(
  term: HerdrTerminal,
  projectSlug: string,
  target: ProjectWakeTarget,
): boolean {
  if (term.labels[PROJECT_LABEL_KEY]?.trim() !== projectSlug) return false
  const role = term.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
  if (target.role === 'coordinator') return role === 'main'
  return (
    role === 'thread' &&
    term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() === target.threadId
  )
}

export type BlockedWakeRecoveryDeps = {
  herdr: BlockedWakeHerdrHost
  store: ProjectStore
  sleepPolicy: ProjectSleepPolicy
  isTargetBusy: (projectSlug: string, target: ProjectWakeTarget) => boolean
  isWakeStillInFlight: (
    projectSlug: string,
    target: ProjectWakeTarget,
    wakeId: string,
  ) => boolean
  requeueRecoveredWake: (
    projectSlug: string,
    target: ProjectWakeTarget,
    items: readonly QueuedWakeItem[],
  ) => Promise<void>
  onRecoveryTimeout?: (info: BlockedWakeRecoveryTimeoutInfo) => void
  reportError: (cause: unknown) => void
  isDisposed: () => boolean
  now: () => number
  options?: BlockedWakeRecoveryOptions
}

export class BlockedWakeRecoveryManager {
  private readonly deps: BlockedWakeRecoveryDeps
  private readonly pollIntervalMs: number
  private readonly timeoutMs: number
  private readonly timers: WakeTimerDriver
  private readonly entries = new Map<string, PendingBlockedWakeEntry>()
  private disposed = false

  constructor(deps: BlockedWakeRecoveryDeps) {
    this.deps = deps
    this.pollIntervalMs = Math.max(
      1,
      deps.options?.pollIntervalMs ?? DEFAULT_BLOCKED_WAKE_RECOVERY_POLL_MS,
    )
    this.timeoutMs = Math.max(
      1,
      deps.options?.timeoutMs ?? DEFAULT_BLOCKED_WAKE_RECOVERY_TIMEOUT_MS,
    )
    this.timers = deps.options?.timers ?? DEFAULT_RECOVERY_TIMERS
  }

  pendingCount(): number {
    return this.entries.size
  }

  pendingTimerCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) count++
    }
    return count
  }

  isWakeStillActive(packet: ProjectWakePacket): boolean {
    return (
      !this.disposed &&
      !this.deps.isDisposed() &&
      this.deps.isWakeStillInFlight(
        packet.projectSlug,
        packet.target,
        packet.wakeId,
      )
    )
  }

  recordBlockedWake(info: StartupBlockedWakeInfo): boolean {
    if (this.disposed || this.deps.isDisposed()) return false
    const { packet, terminalAddress, uploadedPathsByItem } = info
    if (
      packet.reason === 'turn_unclosed_nudge' ||
      packet.items.length === 0 ||
      !terminalAddress.trim() ||
      !this.isWakeStillActive(packet)
    ) {
      return false
    }
    const recoverable = packet.items
      .filter(
        (it) =>
          !it.skipBlockedRecovery &&
          !it.routineRunId &&
          it.reason !== 'p2p_message',
      )
      .map((it) => cloneRecoverableItem(it, uploadedPathsByItem?.get(it)))
    if (recoverable.length === 0) return false

    const key = sessionSlotKey(packet.projectSlug, packet.target)
    const nowMs = this.deps.now()
    const existing = this.entries.get(key)
    const snapTerm = this.deps.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === terminalAddress)
    const isLiveNow = snapTerm?.state === 'live'
    const isCurrentlyBlocked = isLiveNow && snapTerm.status?.state === 'blocked'

    const manualFallbackMessage =
      info.manualFallbackMessage?.trim() || info.error.message
    const originalReason =
      info.originalReason ?? pickPrimaryWakeReason(recoverable)

    if (
      existing &&
      existing.terminalAddress === terminalAddress &&
      nowMs - existing.blockedAt < this.timeoutMs
    ) {
      const seenMsgIds = new Set(
        existing.items
          .map((it) => it.messageId)
          .filter((id): id is string => Boolean(id)),
      )
      for (const item of recoverable) {
        if (item.messageId && seenMsgIds.has(item.messageId)) continue
        if (item.messageId) seenMsgIds.add(item.messageId)
        existing.items.push(item)
      }
      existing.manualFallbackMessage = manualFallbackMessage
      existing.originalReason =
        existing.originalReason === 'user_message' ||
        originalReason === 'user_message'
          ? 'user_message'
          : pickPrimaryWakeReason(existing.items)
      existing.sawLiveInSnapshot = existing.sawLiveInSnapshot || isLiveNow
      existing.lastSawBlockedStatus =
        existing.lastSawBlockedStatus || isCurrentlyBlocked
      if (!existing.checking) this.armTimer(existing)
      return true
    }

    if (existing) this.cancelKey(key)

    const entry: PendingBlockedWakeEntry = {
      key,
      projectSlug: packet.projectSlug,
      target: packet.target,
      terminalAddress,
      blockedAt: nowMs,
      manualFallbackMessage,
      originalReason,
      sawLiveInSnapshot: isLiveNow,
      lastSawBlockedStatus: isCurrentlyBlocked,
      items: recoverable,
      timer: null,
      checking: false,
    }
    this.entries.set(key, entry)
    this.armTimer(entry)
    return true
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.deps.isDisposed() || this.entries.size === 0) {
      return
    }
    if (snapshot.connection !== 'connected') return
    for (const [key, entry] of [...this.entries.entries()]) {
      if (
        this.deps.sleepPolicy.isTerminalSleeping(entry.terminalAddress) ||
        snapshot.sleeping?.[entry.terminalAddress]
      ) {
        this.cancelKey(key)
        continue
      }
      const term = snapshot.terminals.find(
        (t) => t.address === entry.terminalAddress,
      )
      if (!term) {
        if (entry.sawLiveInSnapshot) this.cancelKey(key)
        continue
      }
      if (
        term.state !== 'live' ||
        !terminalMatchesTarget(term, entry.projectSlug, entry.target)
      ) {
        this.cancelKey(key)
        continue
      }
      entry.sawLiveInSnapshot = true
      const isBlockedNow = term.status?.state === 'blocked'
      if (isBlockedNow) {
        entry.lastSawBlockedStatus = true
        continue
      }
      if (entry.lastSawBlockedStatus && !entry.checking) {
        entry.lastSawBlockedStatus = false
        void this.checkEntry(key, entry)
      }
    }
  }

  cancelTarget(projectSlug: string, target: ProjectWakeTarget): void {
    this.cancelKey(sessionSlotKey(projectSlug, target))
  }

  cancelTerminal(
    projectSlug: string,
    target: ProjectWakeTarget,
    terminalAddress: string,
  ): void {
    const key = sessionSlotKey(projectSlug, target)
    const entry = this.entries.get(key)
    if (entry && entry.terminalAddress === terminalAddress) {
      this.cancelKey(key)
    }
  }

  cancelForMcpTurnClose(event: ProjectMcpTurnCloseEvent): void {
    this.cancelTarget(event.projectSlug, mcpTarget(event))
  }

  cancelForMcpMessage(claims: ProjectScopedTokenClaims): void {
    this.cancelTarget(claims.projectSlug, mcpTarget(claims))
  }

  cancelProject(projectSlug: string): void {
    const prefix = `${projectSlug}::`
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.cancelKey(key)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const key of [...this.entries.keys()]) {
      this.cancelKey(key)
    }
  }

  private clearTimer(entry: PendingBlockedWakeEntry): void {
    if (entry.timer !== null) {
      this.timers.clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  private cancelKey(key: string): PendingBlockedWakeEntry | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    this.clearTimer(entry)
    this.entries.delete(key)
    return entry
  }

  private cancelEntry(
    entry: PendingBlockedWakeEntry,
  ): PendingBlockedWakeEntry | null {
    if (this.entries.get(entry.key) !== entry) return null
    return this.cancelKey(entry.key)
  }

  private expireEntry(entry: PendingBlockedWakeEntry): void {
    const popped = this.cancelEntry(entry)
    if (!popped || this.disposed || this.deps.isDisposed()) return
    try {
      this.deps.onRecoveryTimeout?.({
        projectSlug: popped.projectSlug,
        target: popped.target,
        terminalAddress: popped.terminalAddress,
        manualFallbackMessage: popped.manualFallbackMessage,
        originalReason: popped.originalReason,
      })
    } catch (cause) {
      this.deps.reportError(cause)
    }
  }

  private armTimer(entry: PendingBlockedWakeEntry): void {
    if (this.disposed || this.deps.isDisposed()) return
    if (this.entries.get(entry.key) !== entry) return
    this.clearTimer(entry)
    const remaining = entry.blockedAt + this.timeoutMs - this.deps.now()
    if (remaining <= 0) {
      this.expireEntry(entry)
      return
    }
    const delay = Math.min(this.pollIntervalMs, remaining)
    entry.timer = this.timers.setTimeout(() => {
      entry.timer = null
      void this.checkEntry(entry.key, entry)
    }, delay)
  }

  private async isStoreTargetStillBound(
    entry: PendingBlockedWakeEntry,
  ): Promise<boolean> {
    const project = await this.deps.store
      .getProject(entry.projectSlug)
      .catch(() => null)
    if (!project || project.archived) return false
    const target = entry.target
    if (target.role === 'coordinator') {
      return project.mainTerminalAddress === entry.terminalAddress
    }
    const threads = await this.deps.store
      .listThreads(entry.projectSlug)
      .catch(() => [])
    const thread = threads.find((t) => t.id === target.threadId)
    return Boolean(
      thread &&
        thread.status !== 'done' &&
        thread.terminalAddress === entry.terminalAddress,
    )
  }

  private isEntryCurrent(key: string, entry: PendingBlockedWakeEntry): boolean {
    return (
      !this.disposed &&
      !this.deps.isDisposed() &&
      this.entries.get(key) === entry
    )
  }

  private isTerminalSleeping(
    snap: HerdrSnapshot,
    terminalAddress: string,
  ): boolean {
    return Boolean(
      this.deps.sleepPolicy.isTerminalSleeping(terminalAddress) ||
        snap.sleeping?.[terminalAddress],
    )
  }

  private isTerminalActiveForEntry(
    term: HerdrTerminal | undefined,
    snap: HerdrSnapshot,
    entry: PendingBlockedWakeEntry,
  ): term is HerdrTerminal {
    return Boolean(
      term?.state === 'live' &&
        !this.isTerminalSleeping(snap, entry.terminalAddress) &&
        terminalMatchesTarget(term, entry.projectSlug, entry.target),
    )
  }

  private async checkEntry(
    key: string,
    entry: PendingBlockedWakeEntry,
  ): Promise<void> {
    if (!this.isEntryCurrent(key, entry) || entry.checking) return
    if (this.deps.now() - entry.blockedAt >= this.timeoutMs) {
      this.expireEntry(entry)
      return
    }

    const snap = this.deps.herdr.client.getSnapshot()
    if (snap.connection !== 'connected') {
      this.armTimer(entry)
      return
    }
    if (this.isTerminalSleeping(snap, entry.terminalAddress)) {
      this.cancelEntry(entry)
      return
    }
    const term = snap.terminals.find((t) => t.address === entry.terminalAddress)
    if (!term && !entry.sawLiveInSnapshot) {
      this.armTimer(entry)
      return
    }
    if (!this.isTerminalActiveForEntry(term, snap, entry)) {
      this.cancelEntry(entry)
      return
    }
    entry.sawLiveInSnapshot = true
    if (
      this.deps.isTargetBusy(entry.projectSlug, entry.target) ||
      term.status?.state === 'working'
    ) {
      this.armTimer(entry)
      return
    }
    if (!this.deps.herdr.client.readScreen) {
      this.cancelEntry(entry)
      return
    }

    this.clearTimer(entry)
    entry.checking = true
    try {
      const bound = await this.isStoreTargetStillBound(entry)
      if (!this.isEntryCurrent(key, entry)) return
      if (!bound) {
        this.cancelEntry(entry)
        return
      }
      let screenText: string
      try {
        const res = await this.deps.herdr.client.readScreen(
          entry.terminalAddress,
        )
        screenText = res.text
      } catch (err) {
        if (!this.isEntryCurrent(key, entry)) return
        if (isTerminalNotFoundError(err)) {
          this.cancelEntry(entry)
          return
        }
        this.armTimer(entry)
        return
      }
      if (!this.isEntryCurrent(key, entry)) return
      const latestSnap = this.deps.herdr.client.getSnapshot()
      const latestTerm = latestSnap.terminals.find(
        (t) => t.address === entry.terminalAddress,
      )
      if (!this.isTerminalActiveForEntry(latestTerm, latestSnap, entry)) {
        this.cancelEntry(entry)
        return
      }
      if (
        this.deps.isTargetBusy(entry.projectSlug, entry.target) ||
        latestTerm.status?.state === 'working'
      ) {
        this.armTimer(entry)
        return
      }
      const decision = evaluateDeliveryGate({
        address: entry.terminalAddress,
        screen: screenText,
        terminal: latestTerm,
        phase: 'startup',
        nowMs: this.deps.now(),
      })
      if (
        decision.action !== 'allow' ||
        decision.state.kind !== 'ready_for_input' ||
        decision.clearDraft.trim().length > 0
      ) {
        this.armTimer(entry)
        return
      }

      // Atomically remove & disarm before re-enqueuing so recovery fires at most once.
      const popped = this.cancelEntry(entry)
      if (!popped) return
      try {
        await this.deps.requeueRecoveredWake(
          entry.projectSlug,
          entry.target,
          entry.items,
        )
      } catch (cause) {
        if (!this.disposed && !this.deps.isDisposed()) {
          this.deps.reportError(cause)
        }
      }
    } catch (cause) {
      if (!this.disposed && !this.deps.isDisposed()) {
        this.deps.reportError(cause)
        if (this.entries.get(key) === entry) this.armTimer(entry)
      }
    } finally {
      entry.checking = false
    }
  }
}

export function createV3BlockedWakeRecovery(
  deps: {
    herdr: BlockedWakeHerdrHost
    store: ProjectStore
    sleepPolicy: ProjectSleepPolicy
    reportBackgroundError: (cause: unknown) => void
    isDisposed: () => boolean
    now: () => number
    v3Options?: { blockedWakeRecovery?: BlockedWakeRecoveryOptions }
  },
  wakeScheduler: ProjectWakeScheduler,
): BlockedWakeRecoveryManager {
  return new BlockedWakeRecoveryManager({
    herdr: deps.herdr,
    store: deps.store,
    sleepPolicy: deps.sleepPolicy,
    isTargetBusy: (slug, target) => wakeScheduler.isTargetBusy(slug, target),
    isWakeStillInFlight: (slug, target, wakeId) =>
      wakeScheduler.getInFlightWake(slug, target)?.wakeId === wakeId,
    requeueRecoveredWake: (slug, target, items) =>
      wakeScheduler.enqueueWake(slug, target, items),
    onRecoveryTimeout: (info) =>
      wakeScheduler.recordRecoveryTimeoutError(
        info.projectSlug,
        info.target,
        info.manualFallbackMessage,
        info.originalReason,
      ),
    reportError: deps.reportBackgroundError,
    isDisposed: deps.isDisposed,
    now: deps.now,
    options: deps.v3Options?.blockedWakeRecovery,
  })
}
