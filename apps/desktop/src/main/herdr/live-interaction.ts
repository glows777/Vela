/**
 * Single Electron-free Host live interaction push service (`HerdrLiveInteractionService`).
 *
 * Consolidates Desktop, Projects, and iOS 26 live approval polling, G1 false-`blocked`
 * arbitration (`boxShows + ChatBusy + screenAsk`), scroll-window merging, post-`resolveApproval`
 * `[150, 350, 700, 1500]ms` / `[150, 350]ms` follow-up scheduling, `1500ms` unreported-dialog
 * probing, and watched subagent detail live updates into one demand-driven push stream.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrInteractionState,
  HerdrParsedApproval,
  HerdrResolveApprovalInput,
  HerdrSnapshot,
  HerdrSubagentDetailState,
  HerdrTerminal,
  HerdrTranscriptState,
  HerdrWatchSubagentInput,
} from '../../shared/herdr.ts'
import {
  APPROVAL_FOLLOW_UP_DELAYS_MS,
  APPROVAL_IN_PLACE_FOLLOW_UP_DELAYS_MS,
  chatBusyForMs,
  clearClientApprovalScroll,
} from '../../shared/herdr-approval-scroll.ts'
import { engineOfTerminal } from './approval-live-screen.ts'
import { decodePromptKey } from './approval-prompt-align.ts'
import {
  getHerdrApproval,
  type HerdrApprovalClient,
} from './approval-service.ts'
import {
  type ApprovalTranscriptLookup,
  readPendingApprovalToolCalls,
} from './approval-subagent-calls.ts'
import {
  runApprovalFollowUpBurst,
  runBlockedApprovalPoll,
  runUnreportedApprovalPoll,
} from './live-interaction-poll.ts'
import {
  blockedWatermarkOf,
  buildEmptyInteractionState,
  cancelSlotFollowUp,
  clearSlotChatBusyTimer,
  clearSlotPollTimer,
  computeArbitratedBlockedState,
  createTerminalInteractionSlot,
  interactionStateSemanticallyEqual,
  readOneShotInteractionState,
  resetSlotApprovalTimers,
  type TerminalInteractionSlot,
  unreportedWatermarkOf,
} from './live-interaction-state.ts'
import { LiveSubagentWatcher } from './live-interaction-subagent.ts'
import { normalizeEngine } from './parsers/normalize.ts'
import type { HerdrSubagentTranscriptServiceLike } from './subagent-transcript.ts'
import type {
  ManagedTerminalLifecycle,
  TerminalLifecycleEvent,
} from './terminal-lifecycle/index.ts'

const DEFAULT_POLL_INTERVAL_MS = 1_500
const MAX_TIMEOUT_MS = 2_147_483_647

export type HerdrLiveInteractionTranscriptService = ApprovalTranscriptLookup & {
  onUpdate?: (
    listener: (state: HerdrTranscriptState<Message>) => void,
  ) => () => void
}

export type HerdrLiveInteractionServiceOptions = {
  client: HerdrApprovalClient
  lifecycle?: Pick<ManagedTerminalLifecycle, 'subscribe' | 'getTerminal'>
  transcriptService?: HerdrLiveInteractionTranscriptService
  subagentTranscriptService?: HerdrSubagentTranscriptServiceLike
  readApproval?: (
    address: string,
    opts?: { probeUnreported?: boolean },
  ) => Promise<HerdrApprovalSnapshot | null>
  pollIntervalMs?: number
  subagentPollIntervalMs?: number
  followUpDelaysMs?: readonly number[]
  inPlaceFollowUpDelaysMs?: readonly number[]
  now?: () => number
}

export class HerdrLiveInteractionService {
  private readonly opts: HerdrLiveInteractionServiceOptions
  private readonly pollIntervalMs: number
  private readonly followUpDelaysMs: readonly number[]
  private readonly inPlaceFollowUpDelaysMs: readonly number[]
  private readonly now: () => number
  private readonly slots = new Map<string, TerminalInteractionSlot>()
  private readonly listeners = new Set<
    (state: HerdrInteractionState<Message>) => void
  >()
  private readonly subagents: LiveSubagentWatcher
  private readonly unsubLifecycle?: () => void
  private readonly unsubTranscript?: () => void
  private paused = false
  private disposed = false

  constructor(options: HerdrLiveInteractionServiceOptions) {
    this.opts = options
    this.pollIntervalMs = Math.max(
      25,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    )
    this.followUpDelaysMs =
      options.followUpDelaysMs ?? APPROVAL_FOLLOW_UP_DELAYS_MS
    this.inPlaceFollowUpDelaysMs =
      options.inPlaceFollowUpDelaysMs ?? APPROVAL_IN_PLACE_FOLLOW_UP_DELAYS_MS
    this.now = options.now ?? (() => Date.now())

    this.subagents = new LiveSubagentWatcher({
      getSnapshot: () => this.opts.client.getSnapshot(),
      readScreen: (addr) => this.opts.client.readScreen(addr),
      subagentTranscriptService: options.subagentTranscriptService,
      onDetailChanged: (terminal) => this.emitForAddress(terminal, false),
      onRefreshParentTranscript: (terminal) => {
        if (!this.opts.transcriptService) return
        void this.opts.transcriptService
          .getTranscript(terminal, false, true)
          .catch(() => {})
      },
      pollIntervalMs: options.subagentPollIntervalMs,
      now: this.now,
    })

    this.unsubLifecycle = options.lifecycle?.subscribe(
      (event) => this.observeLifecycleEvent(event),
      'broadcast',
    )
    this.unsubTranscript = options.transcriptService?.onUpdate?.((state) => {
      this.observeTranscriptUpdate(state)
    })
  }

  subscribe(
    listener: (state: HerdrInteractionState<Message>) => void,
  ): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async watchInteraction(
    clientId: number,
    address: string,
    opts?: { probeUnreported?: boolean },
  ): Promise<HerdrInteractionState<Message>> {
    if (this.disposed) return this.emptyState(address)
    const slot = this.getOrCreateSlot(address)
    slot.watchers.set(clientId, {
      probeUnreported: opts?.probeUnreported === true,
    })
    this.hydrateTranscriptIfNeeded(slot)
    this.syncSlot(slot)
    return this.buildState(slot)
  }

  unwatchInteraction(clientId: number, address: string): void {
    const slot = this.slots.get(address)
    if (!slot?.watchers.delete(clientId)) return
    if (slot.watchers.size === 0) {
      resetSlotApprovalTimers(slot)
      clearSlotChatBusyTimer(slot)
      slot.blockedWatermark = null
      slot.unreportedWatermark = null
      slot.approvalChecked = false
      slot.approvalLoading = false
      slot.approvalSnapshot = null
      slot.approvalError = null
      slot.unreportedSnapshot = null
      slot.lastPublished = null
      if (!this.subagents.hasWatchersForTerminal(address)) {
        this.slots.delete(address)
      }
      return
    }
    this.syncSlot(slot)
  }

  async refreshInteraction(
    address: string,
  ): Promise<HerdrInteractionState<Message>> {
    if (this.disposed) return this.emptyState(address)
    const slot = this.slots.get(address)
    if (!slot || slot.watchers.size === 0) {
      return await this.readOneShotState(address)
    }
    clearSlotPollTimer(slot)
    const terminal = this.findTerminal(address)
    if (terminal?.state === 'live' && terminal.status?.state === 'blocked') {
      await this.runBlockedPoll(slot, false, true)
    } else if (
      terminal?.state === 'live' &&
      normalizeEngine(engineOfTerminal(terminal)) !== 'shell'
    ) {
      await this.runUnreportedPoll(slot, true)
    } else {
      this.syncSlot(slot)
    }
    const fresh = this.buildState(slot)
    this.emitState(slot, fresh, true)
    return fresh
  }

  async watchSubagent(
    clientId: number,
    input: HerdrWatchSubagentInput,
  ): Promise<HerdrSubagentDetailState<Message>> {
    const detail = await this.subagents.watch(clientId, input)
    if (!this.disposed) this.emitForAddress(input.terminal, false)
    return detail
  }

  unwatchSubagent(
    clientId: number,
    terminal: string,
    subagentId?: string,
  ): void {
    const changed = this.subagents.unwatch(clientId, terminal, subagentId)
    const slot = this.slots.get(terminal)
    if (!slot) return
    if (
      slot.watchers.size === 0 &&
      !this.subagents.hasWatchersForTerminal(terminal)
    ) {
      this.destroySlot(slot)
    } else if (changed) {
      this.emitForAddress(terminal, false)
    }
  }

  notifyApprovalResolved(input: HerdrResolveApprovalInput): void {
    if (this.disposed || this.paused) return
    const slot = this.slots.get(input.terminal)
    if (!slot || slot.watchers.size === 0) return

    const resolving =
      input.action.kind !== 'toggle' &&
      input.action.kind !== 'cycle' &&
      input.action.kind !== 'scroll'
    const wasUnreported =
      input.allowUnreported === true ||
      (slot.unreportedSnapshot !== null && slot.approvalSnapshot === null)
    const answeredParsed: HerdrParsedApproval | null =
      (wasUnreported
        ? slot.unreportedSnapshot?.parsed
        : slot.approvalSnapshot?.parsed) ??
      (input.expectedPromptKey
        ? decodePromptKey(input.expectedPromptKey)
        : null)

    cancelSlotFollowUp(slot)
    clearSlotPollTimer(slot)
    const gen = ++slot.followUpGen
    slot.followUpActive = true
    const delays = resolving
      ? this.followUpDelaysMs
      : this.inPlaceFollowUpDelaysMs

    void runApprovalFollowUpBurst({
      slot,
      gen,
      delays,
      resolving,
      wasUnreported,
      answeredParsed,
      isActive: () => !this.disposed && !this.paused,
      findTerminal: (addr) => this.findTerminal(addr),
      readApproval: (addr, opts) => this.readApproval(addr, opts),
      onTerminalNotLive: () => this.syncSlot(slot),
      onEmit: () => this.emitForSlot(slot, false),
      onComplete: () => {
        if (!this.disposed && !this.paused && slot.watchers.size > 0) {
          this.scheduleSteadyPoll(slot)
        }
      },
    })
  }

  observeLifecycleEvent(event: TerminalLifecycleEvent): void {
    if (this.disposed) return
    if (event.type === 'terminal_removed') {
      this.forgetTerminal(event.address)
    } else if (event.type === 'terminal_migrated') {
      this.forgetTerminal(event.oldAddress)
    } else if (event.type === 'snapshot_reconciled') {
      this.observeSnapshot(event.snapshot)
    }
  }

  observeSnapshot(_snapshot?: HerdrSnapshot): void {
    if (this.disposed) return
    this.subagents.observeSnapshot()
    if (this.paused) return
    for (const slot of [...this.slots.values()]) {
      if (slot.watchers.size > 0) this.syncSlot(slot)
    }
  }

  observeTranscriptUpdate(state: HerdrTranscriptState<Message>): void {
    if (this.disposed) return
    const slot = this.slots.get(state.terminal)
    if (!slot || slot.watchers.size === 0) return
    slot.messages = state.messages
    this.syncChatBusyTimer(slot)
    this.emitForSlot(slot, false)
  }

  disconnectClient(clientId: number): void {
    for (const slot of [...this.slots.values()]) {
      this.unwatchInteraction(clientId, slot.address)
    }
    for (const terminal of this.subagents.disconnectClient(clientId)) {
      const slot = this.slots.get(terminal)
      if (!slot) continue
      if (
        slot.watchers.size === 0 &&
        !this.subagents.hasWatchersForTerminal(terminal)
      ) {
        this.destroySlot(slot)
      } else {
        this.emitForSlot(slot, false)
      }
    }
  }

  forgetTerminal(address: string): void {
    clearClientApprovalScroll(this.opts.client, address)
    this.subagents.forgetTerminal(address)
    const slot = this.slots.get(address)
    if (slot) this.destroySlot(slot)
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    this.subagents.setPaused(paused)
    if (paused) {
      for (const slot of this.slots.values()) {
        clearSlotPollTimer(slot)
        cancelSlotFollowUp(slot)
        clearSlotChatBusyTimer(slot)
      }
      return
    }
    if (this.disposed) return
    for (const slot of [...this.slots.values()]) {
      if (slot.watchers.size > 0) {
        this.syncChatBusyTimer(slot)
        this.syncSlot(slot)
      }
    }
  }

  getWatchedTerminalCount(): number {
    let count = 0
    for (const slot of this.slots.values()) {
      if (slot.watchers.size > 0) count += 1
    }
    return count
  }

  getActiveTimerCount(): number {
    let count = this.subagents.getActiveTimerCount()
    for (const slot of this.slots.values()) {
      if (slot.pollTimer !== null) count += 1
      if (slot.followUpTimer !== null) count += 1
      if (slot.chatBusyTimer !== null) count += 1
    }
    return count
  }

  getActiveSubagentTimerCount(): number {
    return this.subagents.getActiveTimerCount()
  }

  isFollowUpActive(address: string): boolean {
    return this.slots.get(address)?.followUpActive === true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubLifecycle?.()
    this.unsubTranscript?.()
    this.subagents.dispose()
    for (const slot of this.slots.values()) {
      resetSlotApprovalTimers(slot)
      clearSlotChatBusyTimer(slot)
      slot.watchers.clear()
    }
    this.slots.clear()
    this.listeners.clear()
  }

  private getOrCreateSlot(address: string): TerminalInteractionSlot {
    let slot = this.slots.get(address)
    if (!slot) {
      slot = createTerminalInteractionSlot(address)
      this.slots.set(address, slot)
    }
    return slot
  }

  private findTerminal(address: string): HerdrTerminal | undefined {
    return this.opts.client
      .getSnapshot()
      .terminals.find((t) => t.address === address)
  }

  private anyWatcherProbesUnreported(slot: TerminalInteractionSlot): boolean {
    for (const cfg of slot.watchers.values()) {
      if (cfg.probeUnreported) return true
    }
    return false
  }

  private hydrateTranscriptIfNeeded(slot: TerminalInteractionSlot): void {
    if (
      slot.messages !== undefined ||
      slot.transcriptHydrating ||
      !this.opts.transcriptService
    ) {
      return
    }
    slot.transcriptHydrating = true
    void this.opts.transcriptService
      .getTranscript(slot.address, false, false)
      .then(
        (state) => {
          slot.transcriptHydrating = false
          if (
            this.disposed ||
            this.slots.get(slot.address) !== slot ||
            slot.watchers.size === 0
          ) {
            return
          }
          slot.messages = state.messages
          this.syncChatBusyTimer(slot)
          this.emitForSlot(slot, false)
        },
        () => {
          slot.transcriptHydrating = false
        },
      )
  }

  private syncSlot(slot: TerminalInteractionSlot): void {
    if (this.disposed || slot.watchers.size === 0) return
    const terminal = this.findTerminal(slot.address)
    const isLive = terminal?.state === 'live'
    const rawBlocked = isLive && terminal.status?.state === 'blocked'

    if (!isLive) {
      resetSlotApprovalTimers(slot)
      slot.blockedWatermark = null
      slot.unreportedWatermark = null
      slot.approvalChecked = false
      slot.approvalLoading = false
      slot.approvalSnapshot = null
      slot.approvalError = null
      slot.unreportedSnapshot = null
      this.emitForSlot(slot, false)
      return
    }

    if (rawBlocked) {
      const wasBlocked = slot.blockedWatermark !== null
      const nextWm = blockedWatermarkOf(terminal)
      slot.unreportedWatermark = null
      slot.unreportedSnapshot = null
      if (!wasBlocked || slot.blockedWatermark !== nextWm) {
        slot.blockedWatermark = nextWm
        if (!slot.followUpActive) {
          slot.approvalChecked = false
          slot.approvalError = null
          if (!wasBlocked) slot.approvalSnapshot = null
          clearSlotPollTimer(slot)
          if (!this.paused) void this.runBlockedPoll(slot, !wasBlocked, true)
        }
      } else if (
        !this.paused &&
        !slot.followUpActive &&
        !slot.inFlightBlocked
      ) {
        this.scheduleSteadyPoll(slot)
      }
      this.emitForSlot(slot, false)
      return
    }

    if (slot.blockedWatermark !== null) {
      slot.pollGen += 1
    }
    slot.blockedWatermark = null
    slot.approvalChecked = false
    slot.approvalLoading = false
    slot.approvalSnapshot = null
    slot.approvalError = null

    const shouldProbe =
      this.anyWatcherProbesUnreported(slot) &&
      normalizeEngine(engineOfTerminal(terminal)) !== 'shell'

    if (!shouldProbe) {
      slot.unreportedWatermark = null
      slot.unreportedSnapshot = null
      clearSlotPollTimer(slot)
      this.emitForSlot(slot, false)
      return
    }

    const nextUnreportedWm = unreportedWatermarkOf(terminal)
    if (slot.unreportedWatermark !== nextUnreportedWm) {
      slot.unreportedWatermark = nextUnreportedWm
      clearSlotPollTimer(slot)
      if (!this.paused && !slot.followUpActive) {
        void this.runUnreportedPoll(slot, true)
      }
    } else if (
      !this.paused &&
      !slot.followUpActive &&
      !slot.inFlightUnreported
    ) {
      this.scheduleSteadyPoll(slot)
    }
    this.emitForSlot(slot, false)
  }

  private buildPollInput(slot: TerminalInteractionSlot, force: boolean) {
    return {
      slot,
      force,
      isDisposed: () => this.disposed,
      isPaused: () => this.paused,
      readApproval: (addr: string, opts?: { probeUnreported?: boolean }) =>
        this.readApproval(addr, opts),
      onEmit: () => this.emitForSlot(slot, false),
      onScheduleNext: () => this.scheduleSteadyPoll(slot),
    }
  }

  private runBlockedPoll(
    slot: TerminalInteractionSlot,
    isInitialTransition: boolean,
    force: boolean,
  ): Promise<void> {
    return runBlockedApprovalPoll({
      ...this.buildPollInput(slot, force),
      isInitialTransition,
    })
  }

  private runUnreportedPoll(
    slot: TerminalInteractionSlot,
    force: boolean,
  ): Promise<void> {
    return runUnreportedApprovalPoll(this.buildPollInput(slot, force))
  }

  private scheduleSteadyPoll(slot: TerminalInteractionSlot): void {
    if (
      this.disposed ||
      this.paused ||
      slot.followUpActive ||
      slot.pollTimer !== null ||
      slot.watchers.size === 0
    ) {
      return
    }
    const terminal = this.findTerminal(slot.address)
    if (terminal?.state !== 'live') return
    const rawBlocked = terminal.status?.state === 'blocked'
    const shouldUnreported =
      !rawBlocked &&
      this.anyWatcherProbesUnreported(slot) &&
      normalizeEngine(engineOfTerminal(terminal)) !== 'shell'
    if (!rawBlocked && !shouldUnreported) return

    const expectedGen = slot.pollGen
    slot.pollTimer = setTimeout(() => {
      slot.pollTimer = null
      if (
        this.disposed ||
        this.paused ||
        slot.followUpActive ||
        slot.pollGen !== expectedGen ||
        slot.watchers.size === 0
      ) {
        return
      }
      const cur = this.findTerminal(slot.address)
      if (cur?.state !== 'live') return
      if (cur.status?.state === 'blocked') {
        void this.runBlockedPoll(slot, false, false)
      } else if (
        this.anyWatcherProbesUnreported(slot) &&
        normalizeEngine(engineOfTerminal(cur)) !== 'shell'
      ) {
        void this.runUnreportedPoll(slot, false)
      }
    }, this.pollIntervalMs)
    slot.pollTimer.unref?.()
  }

  private readApproval(
    address: string,
    opts?: { probeUnreported?: boolean },
  ): Promise<HerdrApprovalSnapshot | null> {
    if (this.opts.readApproval) {
      return this.opts.readApproval(address, opts)
    }
    const transcriptService = this.opts.transcriptService
    return getHerdrApproval(this.opts.client, address, {
      ...(opts?.probeUnreported ? { probeUnreported: true } : {}),
      ...(transcriptService
        ? {
            readPendingCalls: (addr) =>
              readPendingApprovalToolCalls(transcriptService, addr),
          }
        : {}),
    })
  }

  private readOneShotState(
    address: string,
  ): Promise<HerdrInteractionState<Message>> {
    const transcriptService = this.opts.transcriptService
    return readOneShotInteractionState({
      address,
      getSnapshot: () => this.opts.client.getSnapshot(),
      readApproval: (addr, opts) => this.readApproval(addr, opts),
      readMessages: transcriptService
        ? async (addr) =>
            (await transcriptService.getTranscript(addr, false, false)).messages
        : undefined,
      subagentDetails: this.subagents.getDetailsForTerminal(address),
      nowMs: this.now(),
    })
  }

  private buildState(
    slot: TerminalInteractionSlot,
  ): HerdrInteractionState<Message> {
    const terminal = this.findTerminal(slot.address)
    const isLive = terminal?.state === 'live'
    const rawBlocked = isLive && terminal.status?.state === 'blocked'
    const nowMs = this.now()
    const arbitratedState = computeArbitratedBlockedState({
      snapshot: this.opts.client.getSnapshot(),
      address: slot.address,
      rawBlocked,
      approvalChecked: slot.approvalChecked,
      approvalSnapshot: slot.approvalSnapshot,
      approvalError: slot.approvalError,
      messages: slot.messages,
      nowMs,
    })
    const subagentDetails = this.subagents.getDetailsForTerminal(slot.address)
    return {
      terminal: slot.address,
      arbitratedState,
      approvalChecked: rawBlocked ? slot.approvalChecked : false,
      approvalSnapshot: rawBlocked ? slot.approvalSnapshot : null,
      approvalLoading: rawBlocked ? slot.approvalLoading : false,
      approvalError: rawBlocked ? slot.approvalError : null,
      unreportedSnapshot:
        isLive && !rawBlocked ? slot.unreportedSnapshot : null,
      ...(subagentDetails ? { subagentDetails } : {}),
      updatedAtMs: nowMs,
    }
  }

  private emptyState(address: string): HerdrInteractionState<Message> {
    return buildEmptyInteractionState(
      address,
      this.now(),
      this.subagents.getDetailsForTerminal(address),
    )
  }

  private emitForAddress(address: string, force: boolean): void {
    const slot = this.slots.get(address)
    if (slot) {
      this.emitForSlot(slot, force)
      return
    }
    this.broadcast(this.emptyState(address))
  }

  private emitForSlot(slot: TerminalInteractionSlot, force: boolean): void {
    if (this.disposed) return
    this.emitState(slot, this.buildState(slot), force)
  }

  private emitState(
    slot: TerminalInteractionSlot,
    next: HerdrInteractionState<Message>,
    force: boolean,
  ): void {
    if (this.disposed) return
    if (!force && interactionStateSemanticallyEqual(slot.lastPublished, next)) {
      return
    }
    slot.lastPublished = next
    this.broadcast(next)
  }

  private broadcast(state: HerdrInteractionState<Message>): void {
    if (this.disposed || this.listeners.size === 0) return
    for (const listener of [...this.listeners]) listener(state)
  }

  private syncChatBusyTimer(slot: TerminalInteractionSlot): void {
    clearSlotChatBusyTimer(slot)
    if (this.disposed || this.paused || slot.watchers.size === 0) return
    const waitMs = chatBusyForMs(slot.messages, this.now())
    if (waitMs <= 0) return
    slot.chatBusyTimer = setTimeout(
      () => {
        slot.chatBusyTimer = null
        if (this.disposed || this.paused || slot.watchers.size === 0) return
        this.syncChatBusyTimer(slot)
        this.emitForSlot(slot, false)
      },
      Math.min(waitMs, MAX_TIMEOUT_MS),
    )
    slot.chatBusyTimer.unref?.()
  }

  private destroySlot(slot: TerminalInteractionSlot): void {
    resetSlotApprovalTimers(slot)
    clearSlotChatBusyTimer(slot)
    slot.watchers.clear()
    this.slots.delete(slot.address)
  }
}
