/**
 * Electron-free main-process follow-up queue and native mid-turn steer manager
 * for Herdr terminals (`agy`, `claude`, `codex`, `pi`, `vela`).
 *
 * Design invariants:
 * - Queued messages live solely in memory per terminal address; `HerdrSnapshot.queues`
 *   exposes lightweight summaries only (never raw base64 or internal context prefixes).
 * - Enqueuing while `working` writes zero bytes to the PTY.
 * - Auto-drain fires only on `live` terminals in `idle`/`done` state when unpaused,
 *   serialized by a per-terminal single-flight lock and guarded against double-firing
 *   before the newly dispatched turn starts.
 * - Clicking Stop (`interrupt`) or entering `blocked`/`error` pauses queued items cleanly.
 * - Mid-turn Steer dispatches each engine's native trigger only while still `working`.
 */

import {
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
  type HerdrEnqueueMessageInput,
  type HerdrQueuedItemSummary,
  type HerdrQueueItemInput,
  type HerdrSendQueuedNowInput,
  type HerdrSendQueuedNowResult,
  type HerdrSendResult,
  type HerdrSnapshot,
  type HerdrSteerMessageInput,
  type HerdrSteerMessageResult,
  type HerdrTakenQueuedItem,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrOverlayPatch } from './client-snapshot.ts'
import {
  type HerdrNativeQueueBindings,
  HerdrNativeQueueController,
  isNativeQueueItemId,
} from './native-queue.ts'
import {
  type AwaitingTurnGuard,
  buildMergedQueuesSnapshot,
  dispatchHerdrQueuePayload,
  isReadyForAutoDrain,
  locateStoredQueueItem,
  prepareQueueMessageInput,
  queueErrorText,
  readLiveHerdrTerminal,
  reconcileObservedQueueEntries,
  removeStoredQueueItem,
  type StoredQueueItem,
  shouldClearNextTurnGuard,
  summarizeQueueItem,
  type TerminalQueueEntry,
  takeStoredQueueItem,
  upsertRestoredQueueItem,
} from './queue-dispatch.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'

export type HerdrQueueClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'put' | 'attach'
> & {
  readScreen?: HerdrClient['readScreen']
  fileRead?: HerdrClient['fileRead']
  machineExec?: HerdrClient['machineExec']
  setOverlays?: (patch: HerdrOverlayPatch) => void
  setQueues?: (next: Readonly<Record<string, HerdrTerminalQueueState>>) => void
}

export type HerdrQueueServiceOptions = {
  client: HerdrQueueClient
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  bindings?: HerdrNativeQueueBindings
  notifySent?: (address: string) => void
  homeDir?: string
  env?: Record<string, string | undefined>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  nativePollIntervalMs?: number
  maxItemsPerTerminal?: number
  maxAttachmentsPerItem?: number
}

export type HerdrQueueServiceLike = Pick<
  HerdrQueueService,
  | 'enqueueMessage'
  | 'steerMessage'
  | 'sendQueuedNow'
  | 'takeQueuedMessage'
  | 'removeQueuedMessage'
  | 'clearQueue'
  | 'pauseOnInterrupt'
> & {
  takeQueuedMessageAsync?: HerdrQueueService['takeQueuedMessageAsync']
  withPromptSend?: HerdrQueueService['withPromptSend']
}

type ActiveSendTracker = {
  sawWorking: boolean
}

export class HerdrQueueService {
  private readonly client: HerdrQueueClient
  private readonly lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  private readonly notifySent?: (address: string) => void
  private readonly now: () => number
  private readonly maxItemsPerTerminal: number
  private readonly maxAttachmentsPerItem: number
  private readonly nativeQueue: HerdrNativeQueueController

  private readonly queues = new Map<string, TerminalQueueEntry>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly drainRequested = new Set<string>()
  private readonly awaitingNextTurn = new Map<string, AwaitingTurnGuard>()
  private readonly activeSendTrackers = new Map<string, ActiveSendTracker>()
  private readonly generations = new Map<string, number>()
  private readonly interruptEpochs = new Map<string, number>()

  private nextItemSeq = 0
  private publishing = false
  private disposed = false

  constructor(options: HerdrQueueServiceOptions) {
    this.client = options.client
    this.lifecycle = options.lifecycle
    this.notifySent = options.notifySent
    this.now = options.now ?? (() => Date.now())
    this.maxItemsPerTerminal = Math.max(
      1,
      options.maxItemsPerTerminal ?? HERDR_MAX_QUEUE_ITEMS,
    )
    this.maxAttachmentsPerItem = Math.max(
      1,
      options.maxAttachmentsPerItem ?? HERDR_MAX_QUEUE_ATTACHMENTS,
    )
    this.nativeQueue = new HerdrNativeQueueController({
      client: this.client,
      bindings: options.bindings,
      notifySent: this.notifySent,
      onChanged: () => this.publishQueues(),
      homeDir: options.homeDir,
      env: options.env,
      now: this.now,
      sleep: options.sleep,
      pollIntervalMs: options.nativePollIntervalMs,
    })
  }

  getQueuesSnapshot(): Record<string, HerdrTerminalQueueState> {
    return buildMergedQueuesSnapshot(
      this.queues,
      this.nativeQueue.nativeAddresses(),
      (address) => this.nativeQueue.getNativeItems(address),
    )
  }

  withPromptSend<T>(
    address: string,
    text: string,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.nativeQueue.withPromptSend(address, text, task)
  }

  recordPrompted(address: string, text: string): void {
    this.nativeQueue.recordPrompted(address, text)
  }

  setPaused(paused: boolean): void {
    this.nativeQueue.setPaused(paused)
  }

  forgetTerminal(address: string): void {
    this.clearQueue(address)
    this.nativeQueue.forgetTerminal(address)
    this.generations.delete(address)
    this.interruptEpochs.delete(address)
  }

  enqueueMessage(input: HerdrEnqueueMessageInput): HerdrQueuedItemSummary {
    if (this.disposed) throw new Error('Herdr queue service is disposed')
    const { address, text, wireText, contextPrefix, attachments } =
      prepareQueueMessageInput(input, this.maxAttachmentsPerItem)
    const terminal = this.findTerminal(address)
    if (terminal && terminal.state !== 'live') {
      throw new Error('Cannot queue a message for a finished terminal')
    }

    let entry = this.queues.get(address)
    if (entry && entry.items.length >= this.maxItemsPerTerminal) {
      throw new RangeError(
        `Queue is full (maximum ${this.maxItemsPerTerminal} messages per terminal)`,
      )
    }
    if (!entry) {
      entry = { items: [], paused: false }
      this.queues.set(address, entry)
    }
    const item: StoredQueueItem = {
      id: `hq-${++this.nextItemSeq}`,
      text,
      ...(wireText ? { wireText } : {}),
      ...(contextPrefix ? { contextPrefix } : {}),
      attachments,
      createdAt: this.now(),
    }
    entry.items.push(item)
    this.publishQueues()

    // If the terminal already became idle/done just before the enqueue arrived, drain cleanly.
    if (
      !entry.paused &&
      isReadyForAutoDrain(terminal) &&
      !this.awaitingNextTurn.has(address)
    ) {
      queueMicrotask(() => this.tryAutoDrain(address))
    }

    return summarizeQueueItem(item)
  }

  async steerMessage(
    input: HerdrSteerMessageInput,
  ): Promise<HerdrSteerMessageResult> {
    if (this.disposed) throw new Error('Herdr queue service is disposed')
    const { address, text, wireText, contextPrefix, attachments } =
      prepareQueueMessageInput(input, this.maxAttachmentsPerItem)
    const gen = this.getGeneration(address)
    const interruptEpoch = this.getInterruptEpoch(address)

    return this.runExclusive(address, () =>
      this.trackActiveSend(address, async (tracker) => {
        if (!this.isCurrentEpoch(address, gen, interruptEpoch)) {
          return {
            dispatched: false,
            steered: false,
            engine: null,
            uploadedPaths: [],
          }
        }
        const outcome = await dispatchHerdrQueuePayload(
          this.client,
          address,
          { text, wireText, contextPrefix, attachments },
          {
            steerIfWorking: true,
            notifySent: this.notifySent,
            withPromptSend: (addr, wire, fn) =>
              this.withPromptSend(addr, wire, fn),
            onBeforeSend: () =>
              this.isCurrentEpoch(address, gen, interruptEpoch),
          },
        )
        if (
          outcome.dispatched &&
          !outcome.wasWorking &&
          outcome.beforeTerminal
        ) {
          this.reconcilePostSendTurn(
            address,
            outcome.beforeTerminal,
            outcome.sendResult,
            tracker.sawWorking,
          )
        }
        return {
          dispatched: outcome.dispatched,
          steered: outcome.steered,
          engine: outcome.engine,
          uploadedPaths: outcome.uploadedPaths,
        }
      }),
    )
  }

  async sendQueuedNow(
    input: HerdrSendQueuedNowInput,
  ): Promise<HerdrSendQueuedNowResult> {
    if (this.disposed) throw new Error('Herdr queue service is disposed')
    const address = input.terminal
    const notDispatched = (): HerdrSendQueuedNowResult => ({
      dispatched: false,
      steered: false,
      uploadedPaths: [],
    })
    return this.runExclusive(address, async () => {
      if (isNativeQueueItemId(input.id)) {
        return this.nativeQueue.sendNativeQueuedNow(address, input.id)
      }
      const hasNative = this.nativeQueue.hasNativeItem(address)
      const hasApp = Boolean(this.locateQueuedItem(address, input.id))
      if (!hasApp && !(input.id === undefined && hasNative)) {
        return notDispatched()
      }

      const gen = this.getGeneration(address)
      const interruptEpoch = this.getInterruptEpoch(address)
      const live = await readLiveHerdrTerminal(this.client, address)
      if (!this.isCurrentEpoch(address, gen, interruptEpoch)) {
        return notDispatched()
      }

      if (
        input.id === undefined &&
        this.nativeQueue.hasNativeItem(address) &&
        (!this.locateQueuedItem(address) || live?.status?.state === 'working')
      ) {
        return this.nativeQueue.sendNativeQueuedNow(address, undefined)
      }

      const located = this.locateQueuedItem(address, input.id)
      if (!located) return notDispatched()
      if (live?.state !== 'live') throw new Error('Terminal is not live')
      if (live.status?.state === 'blocked') {
        throw new Error(
          'Resolve the pending approval before sending queued messages',
        )
      }

      const { entry, idx } = located
      const [item] = entry.items.splice(idx, 1)
      if (!item) return notDispatched()
      const wasWorking = live.status?.state === 'working'
      if (!wasWorking) {
        entry.paused = false
        entry.pausedReason = undefined
        entry.lastError = undefined
      }
      if (entry.items.length === 0) {
        this.queues.delete(address)
      }
      this.publishQueues()

      return this.trackActiveSend(address, async (tracker) => {
        let sentToPty = false
        try {
          const outcome = await dispatchHerdrQueuePayload(
            this.client,
            address,
            item,
            {
              steerIfWorking: wasWorking,
              beforeTerminal: live,
              notifySent: this.notifySent,
              withPromptSend: (addr, wire, fn) =>
                this.withPromptSend(addr, wire, fn),
              onBeforeSend: () =>
                this.canRestoreTerminal(address, gen) &&
                this.getInterruptEpoch(address) === interruptEpoch,
              onSentToPty: () => {
                sentToPty = true
              },
            },
          )
          if (!outcome.dispatched) {
            this.restoreAbortedItem(address, gen, item, idx, interruptEpoch)
            return {
              dispatched: false,
              steered: false,
              uploadedPaths: outcome.uploadedPaths,
            }
          }
          if (!wasWorking) {
            this.reconcilePostSendTurn(
              address,
              live,
              outcome.sendResult,
              tracker.sawWorking,
            )
          }
          return {
            dispatched: outcome.dispatched,
            steered: outcome.steered,
            item: summarizeQueueItem(item),
            uploadedPaths: outcome.uploadedPaths,
          }
        } catch (cause) {
          if (!sentToPty && this.canRestoreTerminal(address, gen)) {
            this.restoreFailedItem(address, item, idx, cause)
          }
          throw cause
        }
      })
    })
  }

  takeQueuedMessage(input: HerdrQueueItemInput): HerdrTakenQueuedItem | null {
    const item = takeStoredQueueItem(this.queues, input.terminal, input.id)
    if (!item) return null
    this.publishQueues()
    return {
      id: item.id,
      text: item.text,
      createdAt: item.createdAt,
      attachments: item.attachments.map((att) => ({ ...att })),
    }
  }

  async takeQueuedMessageAsync(
    input: HerdrQueueItemInput,
  ): Promise<HerdrTakenQueuedItem | null> {
    if (!isNativeQueueItemId(input.id)) {
      return this.takeQueuedMessage(input)
    }
    return this.runExclusive(input.terminal, () =>
      this.nativeQueue.takeNativeQueuedMessage(input.terminal, input.id),
    )
  }

  removeQueuedMessage(input: HerdrQueueItemInput): boolean {
    const removed = removeStoredQueueItem(
      this.queues,
      this.drainRequested,
      input.terminal,
      input.id,
    )
    if (removed) this.publishQueues()
    return removed
  }

  clearQueue(terminal: string): void {
    this.bumpGeneration(terminal)
    this.awaitingNextTurn.delete(terminal)
    this.drainRequested.delete(terminal)
    if (this.queues.delete(terminal)) {
      this.publishQueues()
    }
  }

  /** Pauses queued follow-ups before `terminal.interrupt` runs so auto-drain cannot race stop. */
  pauseOnInterrupt(terminal: string): void {
    this.interruptEpochs.set(
      terminal,
      (this.interruptEpochs.get(terminal) ?? 0) + 1,
    )
    this.awaitingNextTurn.delete(terminal)
    this.drainRequested.delete(terminal)
    const entry = this.queues.get(terminal)
    if (!entry || entry.items.length === 0) return
    if (
      entry.paused &&
      entry.pausedReason === 'interrupted' &&
      entry.lastError === undefined
    ) {
      return
    }
    entry.paused = true
    entry.pausedReason = 'interrupted'
    entry.lastError = undefined
    this.publishQueues()
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.publishing) return
    if (snapshot.connection !== 'connected') {
      this.nativeQueue.observeSnapshot(snapshot)
      const hadQueues = this.queues.size > 0
      for (const address of new Set([
        ...this.queues.keys(),
        ...this.inFlight.keys(),
      ])) {
        this.bumpGeneration(address)
      }
      this.queues.clear()
      this.awaitingNextTurn.clear()
      this.drainRequested.clear()
      if (hadQueues) this.publishQueues()
      return
    }

    const byAddress = new Map<string, HerdrTerminal>()
    for (const terminal of snapshot.terminals) {
      byAddress.set(terminal.address, terminal)
    }

    for (const [address, tracker] of this.activeSendTrackers) {
      const state = byAddress.get(address)?.status?.state
      if (state === 'working' || state === 'blocked' || state === 'error') {
        tracker.sawWorking = true
      }
    }

    const { changed, drainCandidates } = reconcileObservedQueueEntries(
      this.queues,
      this.awaitingNextTurn,
      this.drainRequested,
      byAddress,
      (address) => {
        this.bumpGeneration(address)
      },
    )

    for (const address of [...this.inFlight.keys()]) {
      if (byAddress.get(address)?.state !== 'live') {
        this.bumpGeneration(address)
        this.awaitingNextTurn.delete(address)
        this.drainRequested.delete(address)
      }
    }

    for (const address of [...this.awaitingNextTurn.keys()]) {
      const terminal = byAddress.get(address)
      if (terminal?.state !== 'live') {
        this.awaitingNextTurn.delete(address)
      } else {
        this.updateNextTurnGuard(address, terminal)
      }
    }

    if (changed) this.publishQueues()
    this.nativeQueue.observeSnapshot(snapshot)
    for (const address of drainCandidates) {
      this.tryAutoDrain(address)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.nativeQueue.dispose()
    for (const address of new Set([
      ...this.queues.keys(),
      ...this.inFlight.keys(),
    ])) {
      this.bumpGeneration(address)
    }
    this.queues.clear()
    this.awaitingNextTurn.clear()
    this.activeSendTrackers.clear()
    this.drainRequested.clear()
    this.inFlight.clear()
    this.generations.clear()
    this.interruptEpochs.clear()
  }

  private getGeneration(address: string): number {
    return this.generations.get(address) ?? 0
  }

  private getInterruptEpoch(address: string): number {
    return this.interruptEpochs.get(address) ?? 0
  }

  private isCurrentEpoch(
    address: string,
    gen: number,
    interruptEpoch: number,
  ): boolean {
    return (
      !this.disposed &&
      this.getGeneration(address) === gen &&
      this.getInterruptEpoch(address) === interruptEpoch
    )
  }

  private bumpGeneration(address: string): number {
    const next = this.getGeneration(address) + 1
    this.generations.set(address, next)
    return next
  }

  private locateQueuedItem(
    address: string,
    id?: string,
  ): { entry: TerminalQueueEntry; idx: number } | null {
    return locateStoredQueueItem(this.queues, address, id)
  }

  private findTerminal(address: string): HerdrTerminal | undefined {
    return this.client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
  }

  private publishQueues(): void {
    if (this.disposed) return
    this.publishing = true
    try {
      publishTerminalFacet('queue', this.getQueuesSnapshot(), {
        lifecycle: this.lifecycle,
        setOverlays: this.client.setOverlays?.bind(this.client),
        legacySetter: this.client.setQueues?.bind(this.client),
      })
    } finally {
      this.publishing = false
    }
  }

  private canRestoreTerminal(address: string, gen: number): boolean {
    return (
      !this.disposed &&
      this.getGeneration(address) === gen &&
      this.client.getSnapshot().connection === 'connected' &&
      this.findTerminal(address)?.state === 'live'
    )
  }

  private reconcilePostSendTurn(
    address: string,
    before: HerdrTerminal,
    sendResult: HerdrSendResult | undefined,
    sawWorkingDuringSend: boolean,
  ): void {
    const baseTurn = Math.max(before.turn, sendResult?.turn ?? before.turn)
    const latest = this.findTerminal(address)
    if (latest?.state !== 'live') return
    const latestState = latest.status?.state

    if (
      latestState === 'working' ||
      latestState === 'blocked' ||
      latestState === 'error'
    ) {
      this.awaitingNextTurn.delete(address)
      return
    }

    if (
      isReadyForAutoDrain(latest) &&
      (latest.turn > baseTurn || sawWorkingDuringSend)
    ) {
      this.awaitingNextTurn.delete(address)
      const entry = this.queues.get(address)
      if (entry && !entry.paused && entry.items.length > 0) {
        this.drainRequested.add(address)
      }
      return
    }

    this.awaitingNextTurn.set(address, { sentAtTurn: baseTurn })
  }

  private updateNextTurnGuard(address: string, terminal: HerdrTerminal): void {
    const guard = this.awaitingNextTurn.get(address)
    if (guard && shouldClearNextTurnGuard(terminal, guard)) {
      this.awaitingNextTurn.delete(address)
    }
  }

  private restoreAbortedItem(
    address: string,
    gen: number,
    item: StoredQueueItem,
    index: number,
    interruptEpoch: number,
  ): void {
    if (!this.canRestoreTerminal(address, gen)) return
    const interrupted = this.getInterruptEpoch(address) !== interruptEpoch
    const latestStatus = this.findTerminal(address)?.status?.state
    const pauseState = interrupted
      ? {
          paused: true,
          pausedReason: 'interrupted' as const,
          lastError: null,
        }
      : latestStatus === 'blocked'
        ? { paused: true, pausedReason: 'blocked' as const }
        : latestStatus === 'error'
          ? { paused: true, pausedReason: 'error' as const }
          : undefined
    upsertRestoredQueueItem(this.queues, address, item, index, pauseState)
    this.publishQueues()
  }

  private restoreFailedItem(
    address: string,
    item: StoredQueueItem,
    index: number,
    cause: unknown,
  ): void {
    upsertRestoredQueueItem(this.queues, address, item, index, {
      paused: true,
      pausedReason: 'error',
      lastError: queueErrorText(cause),
    })
    this.publishQueues()
  }

  private async trackActiveSend<T>(
    address: string,
    task: (tracker: ActiveSendTracker) => Promise<T>,
  ): Promise<T> {
    const tracker: ActiveSendTracker = { sawWorking: false }
    this.activeSendTrackers.set(address, tracker)
    try {
      return await task(tracker)
    } finally {
      if (this.activeSendTrackers.get(address) === tracker) {
        this.activeSendTrackers.delete(address)
      }
    }
  }

  private async runExclusive<T>(
    address: string,
    task: () => Promise<T>,
  ): Promise<T> {
    while (this.inFlight.has(address)) {
      await this.inFlight.get(address)
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    this.inFlight.set(address, gate)
    try {
      return await task()
    } finally {
      if (this.inFlight.get(address) === gate) {
        this.inFlight.delete(address)
      }
      release()
      if (!this.disposed && this.drainRequested.delete(address)) {
        queueMicrotask(() => this.tryAutoDrain(address))
      }
    }
  }

  private tryAutoDrain(address: string): void {
    if (this.disposed) return
    const entry = this.queues.get(address)
    if (!entry || entry.paused || entry.items.length === 0) return
    if (this.awaitingNextTurn.has(address)) return
    const terminal = this.findTerminal(address)
    if (!isReadyForAutoDrain(terminal)) return
    if (this.inFlight.has(address)) {
      this.drainRequested.add(address)
      return
    }
    void this.runExclusive(address, () => this.autoDrainLocked(address))
  }

  private async autoDrainLocked(address: string): Promise<void> {
    if (this.disposed) return
    const entry = this.queues.get(address)
    if (!entry || entry.paused || entry.items.length === 0) return
    if (this.awaitingNextTurn.has(address)) return
    const snapshotTerminal = this.findTerminal(address)
    if (!isReadyForAutoDrain(snapshotTerminal) || !snapshotTerminal) return

    const gen = this.getGeneration(address)
    const interruptEpoch = this.getInterruptEpoch(address)
    const item = entry.items.shift()
    if (!item) return
    if (entry.items.length === 0) {
      this.queues.delete(address)
    }
    this.publishQueues()

    await this.trackActiveSend(address, async (tracker) => {
      let sentToPty = false
      try {
        const outcome = await dispatchHerdrQueuePayload(
          this.client,
          address,
          item,
          {
            steerIfWorking: false,
            beforeTerminal: snapshotTerminal,
            notifySent: this.notifySent,
            withPromptSend: (addr, wire, fn) =>
              this.withPromptSend(addr, wire, fn),
            onBeforeSend: () => {
              if (
                !this.canRestoreTerminal(address, gen) ||
                this.getInterruptEpoch(address) !== interruptEpoch
              ) {
                return false
              }
              const currentEntry = this.queues.get(address)
              if (currentEntry?.paused) return false
              return isReadyForAutoDrain(this.findTerminal(address))
            },
            onSentToPty: () => {
              sentToPty = true
            },
          },
        )
        if (!outcome.dispatched) {
          this.restoreAbortedItem(address, gen, item, 0, interruptEpoch)
          return
        }
        this.reconcilePostSendTurn(
          address,
          snapshotTerminal,
          outcome.sendResult,
          tracker.sawWorking,
        )
      } catch (cause) {
        if (!sentToPty && this.canRestoreTerminal(address, gen)) {
          this.restoreFailedItem(address, item, 0, cause)
        }
      }
    })
  }
}
