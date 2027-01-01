/**
 * Auto-recovery manager for Project Main & Thread wakes blocked by a startup
 * confirmation dialog (`HerdrAgentStartupBlockedError` / `code: 'agent_blocked'`),
 * including bare-shell abandonment detection when the agent exits inside a live pane.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { STARTUP_BLOCKED_RECOVERING_REASON } from '../../shared/projects.ts'
import {
  isBareShellScreen,
  isShellForegroundTerminal,
} from '../herdr/pane-disconnected.ts'
import {
  type BlockingDialogKind,
  type DeliveryGateDecision,
  evaluateDeliveryGate,
  formatStartupBlockedMessage,
  HerdrAgentStartupBlockedError,
  normalizeBlockingDialogKind,
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  type ScreenEngine,
} from '../herdr/screen-state/index.ts'
import { isRestingTerminal } from '../herdr/shell-rest.ts'
import {
  isTerminalNotFoundError,
  type ManagedTerminalDeliverTextResult,
  type TerminalLifecycleEvent,
} from '../herdr/terminal-lifecycle/index.ts'
import type { ProjectMcpTurnCloseEvent } from './mcp-tools.ts'
import type { ProjectWakeReason } from './presence.ts'
import type { ProjectContext } from './project-context.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import { parseProjectTerminalLabels } from './thread-status.ts'
import {
  type ProjectWakePacket,
  type ProjectWakeTarget,
  pickPrimaryWakeReason,
  type QueuedWakeItem,
  sessionSlotKey,
  type WakeTimerDriver,
  type WakeTimerHandle,
} from './wake-fsm.ts'

const DEFAULT_POLL_MS = 1_000
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const STARTUP_BLOCKING_DIALOG_KINDS = new Set([
  'folder_trust',
  'sign_in',
  'credential',
])
const ACTIVE_AGENT_SCREEN_KINDS = new Set([
  'modal_blocking',
  'dismissible_overlay',
  'ready_for_input',
  'working',
  'rate_limited',
])
const NON_INTERACTIVE_SHORT_RE = /^-[^-]*[ce]/
const NON_INTERACTIVE_LONG = new Set([
  '--command',
  '-c',
  '-command',
  '-encodedcommand',
  '-file',
  '/c',
  '/k',
])
const INTERACTIVE_VALUE_FLAGS = new Set([
  '--rcfile',
  '--init-file',
  '--config',
  '--env-config',
])

const DEFAULT_RECOVERY_TIMERS: WakeTimerDriver = {
  setTimeout(fn, delayMs) {
    const h = setTimeout(fn, delayMs)
    h.unref?.()
    return h
  },
  clearTimeout: (h) => clearTimeout(h),
}

export type RecordedStartupBlockedWake = {
  engine: ScreenEngine
  dialogKind: BlockingDialogKind
  reason: string
}

type BareShellCheckState = {
  consecutiveShellChecks: number
  lastShellCheckAt: number | null
}

type PendingBlockedWakeEntry = {
  readonly key: string
  readonly projectSlug: string
  readonly target: ProjectWakeTarget
  readonly terminalAddress: string
  readonly blockedAt: number
  engine: ScreenEngine
  dialogKind: BlockingDialogKind
  originalReason: ProjectWakeReason
  sawLiveInSnapshot: boolean
  lastSawBlockedStatus: boolean
  lastSawShellCandidate: boolean
  shellCheck: BareShellCheckState
  items: QueuedWakeItem[]
  timer: WakeTimerHandle | null
  checking: boolean
}

type BlockedWakeRecoveryCtx = Pick<
  ProjectContext,
  | 'herdr'
  | 'store'
  | 'wakeScheduler'
  | 'isTerminalSleeping'
  | 'reportBackgroundError'
  | 'isDisposed'
  | 'now'
  | 'v3Options'
>

const mcpTarget = (i: {
  role: 'main' | 'thread'
  threadId: string
}): ProjectWakeTarget =>
  i.role === 'main'
    ? { role: 'coordinator' }
    : { role: 'thread', threadId: i.threadId }

function isStartupBlockedWakeError(cause: unknown): boolean {
  if (cause instanceof HerdrAgentStartupBlockedError) return true
  const code = (cause as { code?: unknown })?.code
  return (
    typeof code === 'string' && code.trim().toLowerCase() === 'agent_blocked'
  )
}

function extractStartupBlockedDetails(
  cause: unknown,
  snapTerm: HerdrTerminal | undefined,
): RecordedStartupBlockedWake {
  const fallback = snapTerm ? resolveTerminalScreenEngine(snapTerm) : 'unknown'
  if (cause instanceof HerdrAgentStartupBlockedError) {
    return {
      engine: cause.engine !== 'unknown' ? cause.engine : fallback,
      dialogKind: cause.dialogKind,
      reason: cause.reason,
    }
  }
  const raw = cause as Record<string, unknown> | null
  const eng =
    typeof raw?.engine === 'string'
      ? normalizeScreenEngine(raw.engine)
      : 'unknown'
  const dialogKind = normalizeBlockingDialogKind(raw?.dialogKind)
  const reason =
    typeof raw?.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim()
      : dialogKind
  return { engine: eng !== 'unknown' ? eng : fallback, dialogKind, reason }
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
  if (uploadedPaths?.length) {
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
  slug: string,
  target: ProjectWakeTarget,
): boolean {
  const l = parseProjectTerminalLabels(term)
  if (l.projectSlug !== slug) return false
  return target.role === 'coordinator'
    ? l.role === 'main'
    : l.role === 'thread' && l.threadId === target.threadId
}

function hasNonInteractiveShellFlag(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue
    if (arg === '--') return i + 1 < argv.length
    const lower = arg.toLowerCase()
    if (INTERACTIVE_VALUE_FLAGS.has(lower)) {
      i += 1
      continue
    }
    if (
      !arg.startsWith('-') ||
      NON_INTERACTIVE_LONG.has(lower) ||
      NON_INTERACTIVE_SHORT_RE.test(arg)
    ) {
      return true
    }
  }
  return false
}

function isInteractiveHostShellForeground(term: HerdrTerminal): boolean {
  const fg = term.foreground
  if (
    term.state !== 'live' ||
    !fg ||
    typeof fg !== 'object' ||
    typeof fg.name !== 'string' ||
    !Array.isArray(fg.argv) ||
    isRestingTerminal(term)
  ) {
    return false
  }
  return (
    isShellForegroundTerminal({
      state: term.state,
      pid: typeof term.pid === 'number' ? term.pid : null,
      foreground: fg,
      argv: Array.isArray(term.argv) ? term.argv : [],
    }) && !hasNonInteractiveShellFlag(fg.argv)
  )
}

const isPureShellWithoutFg = (t: HerdrTerminal) =>
  t.state === 'live' &&
  t.foreground === null &&
  !isRestingTerminal(t) &&
  Array.isArray(t.argv) &&
  t.argv.length > 0 &&
  !hasNonInteractiveShellFlag(t.argv) &&
  resolveTerminalScreenEngine(t) === 'shell'

function resetShellCheck(s: BareShellCheckState): void {
  s.consecutiveShellChecks = 0
  s.lastShellCheckAt = null
}

function evaluateBareShellAbandonment(
  term: HerdrTerminal,
  screenText: string,
  decision: DeliveryGateDecision,
  state: BareShellCheckState,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  const agentActive = ACTIVE_AGENT_SCREEN_KINDS.has(decision.state.kind)
  const atHostFg = !agentActive && isInteractiveHostShellForeground(term)
  const atPureShell = !agentActive && !atHostFg && isPureShellWithoutFg(term)
  if (!atHostFg && !atPureShell) {
    resetShellCheck(state)
    return false
  }
  if (isBareShellScreen(screenText)) return true
  if (!atHostFg) {
    resetShellCheck(state)
    return false
  }
  if (state.lastShellCheckAt === null) {
    state.lastShellCheckAt = nowMs
    state.consecutiveShellChecks = 1
    return false
  }
  if (
    nowMs - state.lastShellCheckAt >=
    Math.max(1, Math.floor(pollIntervalMs * 0.8))
  ) {
    state.lastShellCheckAt = nowMs
    state.consecutiveShellChecks += 1
  }
  return state.consecutiveShellChecks >= (screenText.trim().length > 0 ? 2 : 3)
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

export async function maybeRecordStartupBlockedWake(params: {
  recovery?: BlockedWakeRecoveryManager
  herdr: Pick<ProjectContext['herdr'], 'client'>
  packet: ProjectWakePacket
  terminalAddress: string
  targetTerminal?: HerdrTerminal
  cause: unknown
  deliveryResult?: Exclude<ManagedTerminalDeliverTextResult, { ok: true }>
  uploadedPathsByItem?: ReadonlyMap<QueuedWakeItem, readonly string[]>
  now: () => number
}): Promise<RecordedStartupBlockedWake | null> {
  if (!params.recovery?.isWakeStillActive(params.packet)) return null
  const snapTerm =
    params.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === params.terminalAddress) ??
    params.targetTerminal
  let recorded: RecordedStartupBlockedWake | null = null
  if (isStartupBlockedWakeError(params.cause)) {
    recorded = extractStartupBlockedDetails(params.cause, snapTerm)
  } else if (
    params.deliveryResult?.kind === 'blocked' &&
    params.herdr.client.readScreen
  ) {
    try {
      const screen = (
        await params.herdr.client.readScreen(params.terminalAddress)
      ).text
      const d = evaluateDeliveryGate({
        address: params.terminalAddress,
        screen,
        terminal: snapTerm,
        phase: 'startup',
        nowMs: params.now(),
      })
      if (
        d.action === 'block' &&
        STARTUP_BLOCKING_DIALOG_KINDS.has(d.dialogKind)
      ) {
        recorded = {
          engine: d.engine,
          dialogKind: d.dialogKind,
          reason: d.reason,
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
    engine: recorded.engine,
    dialogKind: recorded.dialogKind,
    originalReason: params.packet.reason,
    uploadedPathsByItem: params.uploadedPathsByItem,
  })
  return stashed ? recorded : null
}

export class BlockedWakeRecoveryManager {
  private readonly pollIntervalMs: number
  private readonly timeoutMs: number
  private readonly timers: WakeTimerDriver
  private readonly entries = new Map<string, PendingBlockedWakeEntry>()
  private disposed = false

  constructor(private readonly ctx: BlockedWakeRecoveryCtx) {
    const opts = ctx.v3Options?.blockedWakeRecovery
    this.pollIntervalMs = Math.max(1, opts?.pollIntervalMs ?? DEFAULT_POLL_MS)
    this.timeoutMs = Math.max(1, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this.timers = opts?.timers ?? DEFAULT_RECOVERY_TIMERS
  }

  private get inactive(): boolean {
    return this.disposed || this.ctx.isDisposed()
  }
  pendingCount = () => this.entries.size
  pendingTimerCount(): number {
    let n = 0
    for (const e of this.entries.values()) if (e.timer !== null) n++
    return n
  }
  isWakeStillActive = (p: ProjectWakePacket) =>
    !this.inactive &&
    this.ctx.wakeScheduler.getInFlightWake(p.projectSlug, p.target)?.wakeId ===
      p.wakeId

  recordBlockedWake(info: {
    packet: ProjectWakePacket
    terminalAddress: string
    engine?: ScreenEngine
    dialogKind?: BlockingDialogKind
    originalReason?: ProjectWakeReason
    uploadedPathsByItem?: ReadonlyMap<QueuedWakeItem, readonly string[]>
  }): boolean {
    const { packet, terminalAddress, uploadedPathsByItem } = info
    if (
      this.inactive ||
      packet.reason === 'turn_unclosed_nudge' ||
      !packet.items.length ||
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
    if (!recoverable.length) return false

    const key = sessionSlotKey(packet.projectSlug, packet.target)
    const nowMs = this.ctx.now()
    const existing = this.entries.get(key)
    const snapTerm = this.ctx.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === terminalAddress)
    const isLiveNow = snapTerm?.state === 'live'
    const isBlockedNow = isLiveNow && snapTerm.status?.state === 'blocked'
    const engine =
      info.engine && info.engine !== 'unknown'
        ? info.engine
        : snapTerm
          ? resolveTerminalScreenEngine(snapTerm)
          : 'unknown'
    const dialogKind = info.dialogKind ?? 'generic_dialog'
    const orig = info.originalReason ?? pickPrimaryWakeReason(recoverable)

    if (
      existing &&
      existing.terminalAddress === terminalAddress &&
      nowMs - existing.blockedAt < this.timeoutMs
    ) {
      const seen = new Set(
        existing.items.map((it) => it.messageId).filter(Boolean),
      )
      for (const item of recoverable) {
        if (item.messageId && seen.has(item.messageId)) continue
        if (item.messageId) seen.add(item.messageId)
        existing.items.push(item)
      }
      existing.engine = engine
      existing.dialogKind = dialogKind
      existing.originalReason =
        existing.originalReason === 'user_message' || orig === 'user_message'
          ? 'user_message'
          : pickPrimaryWakeReason(existing.items)
      existing.sawLiveInSnapshot ||= isLiveNow
      existing.lastSawBlockedStatus ||= isBlockedNow
      existing.lastSawShellCandidate = false
      resetShellCheck(existing.shellCheck)
      this.ctx.herdr.terminalLifecycle?.markStartupBlocked?.(terminalAddress, {
        engine,
        dialogKind,
        reason: info.dialogKind ?? dialogKind,
        blockedAtMs: nowMs,
      })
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
      engine,
      dialogKind,
      originalReason: orig,
      sawLiveInSnapshot: isLiveNow,
      lastSawBlockedStatus: isBlockedNow,
      lastSawShellCandidate: false,
      shellCheck: { consecutiveShellChecks: 0, lastShellCheckAt: null },
      items: recoverable,
      timer: null,
      checking: false,
    }
    this.entries.set(key, entry)
    this.ctx.herdr.terminalLifecycle?.markStartupBlocked?.(terminalAddress, {
      engine,
      dialogKind,
      reason: info.dialogKind ?? dialogKind,
      blockedAtMs: nowMs,
    })
    this.armTimer(entry)
    return true
  }

  observeLifecycleEvent(event: TerminalLifecycleEvent): void {
    if (this.inactive || this.entries.size === 0) return
    if (event.type === 'phase_changed') {
      for (const [key, entry] of [...this.entries.entries()]) {
        if (entry.terminalAddress !== event.address) continue
        if (
          event.phase === 'sleeping' ||
          event.phase === 'exited' ||
          event.phase === 'bare_shell'
        ) {
          this.abandonEntry(entry)
          continue
        }
        if (
          (event.previousPhase === 'blocked_startup' ||
            event.previousPhase === 'awaiting_approval') &&
          event.phase === 'idle' &&
          !entry.checking
        ) {
          void this.checkEntry(key, entry)
        }
      }
      return
    }
    if (event.type === 'terminal_removed') {
      for (const entry of [...this.entries.values()]) {
        if (
          entry.terminalAddress === event.address &&
          entry.sawLiveInSnapshot
        ) {
          this.abandonEntry(entry)
        }
      }
      return
    }
    if (event.type === 'terminal_migrated') {
      for (const entry of [...this.entries.values()]) {
        if (entry.terminalAddress === event.oldAddress) {
          this.cancelEntry(entry)
        }
      }
      return
    }
    if (event.type === 'snapshot_reconciled') {
      this.observeSnapshot(event.snapshot)
    }
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (
      this.inactive ||
      this.entries.size === 0 ||
      snapshot.connection !== 'connected'
    )
      return
    for (const [key, entry] of [...this.entries.entries()]) {
      if (this.ctx.isTerminalSleeping(entry.terminalAddress, snapshot)) {
        this.abandonEntry(entry)
        continue
      }
      const term = snapshot.terminals.find(
        (t) => t.address === entry.terminalAddress,
      )
      if (!term) {
        if (entry.sawLiveInSnapshot) this.abandonEntry(entry)
        continue
      }
      if (!this.checkTerminalActive(term, snapshot, entry)) continue
      entry.sawLiveInSnapshot = true
      const isShellNow =
        isInteractiveHostShellForeground(term) || isPureShellWithoutFg(term)
      const enteredShell = isShellNow && !entry.lastSawShellCandidate
      entry.lastSawShellCandidate = isShellNow
      if (!isShellNow) resetShellCheck(entry.shellCheck)
      if (term.status?.state === 'blocked') {
        entry.lastSawBlockedStatus = true
        if (enteredShell && !entry.checking) void this.checkEntry(key, entry)
        continue
      }
      if ((entry.lastSawBlockedStatus || enteredShell) && !entry.checking) {
        entry.lastSawBlockedStatus = false
        void this.checkEntry(key, entry)
      }
    }
  }

  cancelTarget = (s: string, t: ProjectWakeTarget) =>
    this.cancelKey(sessionSlotKey(s, t))
  cancelTerminal = (s: string, t: ProjectWakeTarget, addr: string) => {
    const key = sessionSlotKey(s, t)
    if (this.entries.get(key)?.terminalAddress === addr) this.cancelKey(key)
  }
  cancelForMcpTurnClose = (e: ProjectMcpTurnCloseEvent) =>
    this.cancelTarget(e.projectSlug, mcpTarget(e))
  cancelForMcpMessage = (c: ProjectScopedTokenClaims) =>
    this.cancelTarget(c.projectSlug, mcpTarget(c))
  cancelProject(slug: string): void {
    const prefix = `${slug}::`
    for (const key of [...this.entries.keys()])
      if (key.startsWith(prefix)) this.cancelKey(key)
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const key of [...this.entries.keys()]) this.cancelKey(key)
  }

  private clearTimer(e: PendingBlockedWakeEntry): void {
    if (e.timer !== null) {
      this.timers.clearTimeout(e.timer)
      e.timer = null
    }
  }

  private cancelKey(key: string): PendingBlockedWakeEntry | null {
    const e = this.entries.get(key)
    if (!e) return null
    this.clearTimer(e)
    this.entries.delete(key)
    this.ctx.herdr.terminalLifecycle?.clearStartupBlocked?.(e.terminalAddress)
    return e
  }

  private cancelEntry = (e: PendingBlockedWakeEntry) =>
    this.entries.get(e.key) === e ? this.cancelKey(e.key) : null

  private abandonEntry(e: PendingBlockedWakeEntry): void {
    const popped = this.cancelEntry(e)
    if (!popped || this.inactive) return
    try {
      this.ctx.wakeScheduler.recordRecoveryFallbackError(
        popped.projectSlug,
        popped.target,
        formatStartupBlockedMessage(popped.engine, popped.dialogKind),
        popped.originalReason,
      )
    } catch (cause) {
      this.ctx.reportBackgroundError(cause)
    }
  }

  private armTimer(e: PendingBlockedWakeEntry): void {
    if (this.inactive || this.entries.get(e.key) !== e) return
    this.clearTimer(e)
    const remaining = e.blockedAt + this.timeoutMs - this.ctx.now()
    if (remaining <= 0) {
      this.abandonEntry(e)
      return
    }
    e.timer = this.timers.setTimeout(
      () => {
        e.timer = null
        void this.checkEntry(e.key, e)
      },
      Math.min(this.pollIntervalMs, remaining),
    )
  }

  private async isStoreTargetStillBound(
    e: PendingBlockedWakeEntry,
  ): Promise<boolean> {
    const project = await this.ctx.store
      .getProject(e.projectSlug)
      .catch(() => null)
    if (!project || project.archived) return false
    if (e.target.role === 'coordinator')
      return project.mainTerminalAddress === e.terminalAddress
    const tid = e.target.threadId
    const thread = (
      await this.ctx.store.listThreads(e.projectSlug).catch(() => [])
    ).find((t) => t.id === tid)
    return Boolean(
      thread &&
        thread.status !== 'done' &&
        thread.terminalAddress === e.terminalAddress,
    )
  }

  private checkTerminalActive(
    term: HerdrTerminal | undefined,
    snap: HerdrSnapshot,
    e: PendingBlockedWakeEntry,
  ): term is HerdrTerminal {
    if (
      this.ctx.isTerminalSleeping(e.terminalAddress, snap) ||
      snap.disconnected?.[e.terminalAddress] ||
      term?.state !== 'live'
    ) {
      this.abandonEntry(e)
      return false
    }
    if (!terminalMatchesTarget(term, e.projectSlug, e.target)) {
      this.cancelEntry(e)
      return false
    }
    return true
  }

  private isBusy = (e: PendingBlockedWakeEntry, term: HerdrTerminal) =>
    this.ctx.wakeScheduler.isTargetBusy(e.projectSlug, e.target) ||
    term.status?.state === 'working'

  private async checkEntry(
    key: string,
    e: PendingBlockedWakeEntry,
  ): Promise<void> {
    const isCurrent = () => !this.inactive && this.entries.get(key) === e
    if (!isCurrent() || e.checking) return
    if (this.ctx.now() - e.blockedAt >= this.timeoutMs)
      return this.abandonEntry(e)
    const snap = this.ctx.herdr.client.getSnapshot()
    if (snap.connection !== 'connected') return this.armTimer(e)
    if (this.ctx.isTerminalSleeping(e.terminalAddress, snap))
      return this.abandonEntry(e)
    const term = snap.terminals.find((t) => t.address === e.terminalAddress)
    if (!term && !e.sawLiveInSnapshot) return this.armTimer(e)
    if (!this.checkTerminalActive(term, snap, e)) return
    e.sawLiveInSnapshot = true
    if (this.isBusy(e, term)) return this.armTimer(e)
    if (!this.ctx.herdr.client.readScreen) return this.abandonEntry(e)

    this.clearTimer(e)
    e.checking = true
    try {
      if (!(await this.isStoreTargetStillBound(e))) {
        if (isCurrent()) this.cancelEntry(e)
        return
      }
      if (!isCurrent()) return
      let screenText: string
      try {
        screenText = (await this.ctx.herdr.client.readScreen(e.terminalAddress))
          .text
      } catch (err) {
        if (!isCurrent()) return
        return isTerminalNotFoundError(err)
          ? this.abandonEntry(e)
          : this.armTimer(e)
      }
      if (!isCurrent()) return
      const latestSnap = this.ctx.herdr.client.getSnapshot()
      const latestTerm = latestSnap.terminals.find(
        (t) => t.address === e.terminalAddress,
      )
      if (!this.checkTerminalActive(latestTerm, latestSnap, e)) return
      if (this.isBusy(e, latestTerm)) return this.armTimer(e)
      const nowMs = this.ctx.now()
      const decision = evaluateDeliveryGate({
        address: e.terminalAddress,
        screen: screenText,
        terminal: latestTerm,
        phase: 'startup',
        nowMs,
      })
      this.ctx.herdr.terminalLifecycle?.recordScreenState?.(
        e.terminalAddress,
        decision.state,
        nowMs,
      )
      if (
        evaluateBareShellAbandonment(
          latestTerm,
          screenText,
          decision,
          e.shellCheck,
          nowMs,
          this.pollIntervalMs,
        )
      ) {
        return this.abandonEntry(e)
      }
      if (
        decision.action !== 'allow' ||
        decision.state.kind !== 'ready_for_input' ||
        decision.clearDraft.trim().length > 0
      ) {
        return this.armTimer(e)
      }
      if (!this.cancelEntry(e)) return
      await this.ctx.wakeScheduler
        .enqueueWake(e.projectSlug, e.target, e.items)
        .catch((cause) => {
          if (!this.inactive) this.ctx.reportBackgroundError(cause)
        })
    } catch (cause) {
      if (!this.inactive) {
        this.ctx.reportBackgroundError(cause)
        if (this.entries.get(key) === e) this.armTimer(e)
      }
    } finally {
      e.checking = false
    }
  }
}
