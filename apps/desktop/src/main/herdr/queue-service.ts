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
  type HerdrQueueAttachmentInput,
  type HerdrQueuedItemSummary,
  type HerdrQueueItemInput,
  type HerdrQueuePauseReason,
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
import { validatePutPayload } from './commands.ts'
import {
  dispatchHerdrQueuePayload,
  readLiveHerdrTerminal,
} from './queue-dispatch.ts'

export type HerdrQueueClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'put' | 'attach' | 'setQueues'
>

export type HerdrQueueServiceOptions = {
  client: HerdrQueueClient
  notifySent?: (address: string) => void
  now?: () => number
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
>

type StoredQueueItem = {
  id: string
  text: string
  contextPrefix?: string
  attachments: HerdrQueueAttachmentInput[]
  createdAt: number
}

type TerminalQueueEntry = {
  items: StoredQueueItem[]
  paused: boolean
  pausedReason?: HerdrQueuePauseReason
  lastError?: string
}

type AwaitingTurnGuard = {
  sentAtTurn: number
  resultTurn: number
  sentStatusMs: number | null
}

function errorText(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message
  return String(cause)
}

function summarizeItem(item: StoredQueueItem): HerdrQueuedItemSummary {
  return {
    id: item.id,
    text: item.text,
    createdAt: item.createdAt,
    attachments: item.attachments.map(({ name, isImage, size }) => ({
      name,
      isImage,
      size,
    })),
  }
}

function isReadyForAutoDrain(terminal: HerdrTerminal | undefined): boolean {
  if (terminal?.state !== 'live') return false
  const state = terminal.status?.state
  return state === 'idle' || state === 'done'
}

function copyAttachments(
  raw: readonly HerdrQueueAttachmentInput[] | undefined,
  maxAttachments: number,
): HerdrQueueAttachmentInput[] {
  if (!raw || raw.length === 0) return []
  if (raw.length > maxAttachments) {
    throw new RangeError(
      `At most ${maxAttachments} attachments per queued message are allowed`,
    )
  }
  return raw.map((att) => {
    const bytes = validatePutPayload(att.dataBase64)
    return {
      name: att.name,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      isImage: Boolean(att.isImage),
      size:
        typeof att.size === 'number' && Number.isFinite(att.size)
          ? att.size
          : bytes,
      dataBase64: att.dataBase64,
    }
  })
}

export class HerdrQueueService {
  private readonly client: HerdrQueueClient
  private readonly notifySent?: (address: string) => void
  private readonly now: () => number
  private readonly maxItemsPerTerminal: number
  private readonly maxAttachmentsPerItem: number

  private readonly queues = new Map<string, TerminalQueueEntry>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly drainRequested = new Set<string>()
  private readonly awaitingNextTurn = new Map<string, AwaitingTurnGuard>()
  private readonly generations = new Map<string, number>()
  private readonly interruptEpochs = new Map<string, number>()

  private nextItemSeq = 0
  private publishing = false
  private disposed = false

  constructor(options: HerdrQueueServiceOptions) {
    this.client = options.client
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
  }

  getQueuesSnapshot(): Record<string, HerdrTerminalQueueState> {
    const out: Record<string, HerdrTerminalQueueState> = {}
    for (const [address, entry] of this.queues) {
      if (entry.items.length === 0) continue
      out[address] = {
        items: entry.items.map(summarizeItem),
        paused: entry.paused,
        ...(entry.pausedReason ? { pausedReason: entry.pausedReason } : {}),
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
      }
    }
    return out
  }

  private prepareMessageInput(
    input: HerdrEnqueueMessageInput | HerdrSteerMessageInput,
  ): {
    address: string
    text: string
    contextPrefix?: string
    attachments: HerdrQueueAttachmentInput[]
  } {
    if (this.disposed) {
      throw new Error('Herdr queue service is disposed')
    }
    const attachments = copyAttachments(
      input.attachments,
      this.maxAttachmentsPerItem,
    )
    const text = input.text.trim()
    if (!text && attachments.length === 0) {
      throw new TypeError('Message requires text or at least one file')
    }
    const contextPrefix = input.contextPrefix?.trim() || undefined
    return {
      address: input.terminal,
      text,
      ...(contextPrefix ? { contextPrefix } : {}),
      attachments,
    }
  }

  enqueueMessage(input: HerdrEnqueueMessageInput): HerdrQueuedItemSummary {
    const { address, text, contextPrefix, attachments } =
      this.prepareMessageInput(input)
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

    return summarizeItem(item)
  }

  async steerMessage(
    input: HerdrSteerMessageInput,
  ): Promise<HerdrSteerMessageResult> {
    const { address, text, contextPrefix, attachments } =
      this.prepareMessageInput(input)

    return this.runExclusive(address, async () => {
      const outcome = await dispatchHerdrQueuePayload(
        this.client,
        address,
        { text, contextPrefix, attachments },
        { steerIfWorking: true, notifySent: this.notifySent },
      )
      return {
        dispatched: outcome.dispatched,
        steered: outcome.steered,
        engine: outcome.engine,
        uploadedPaths: outcome.uploadedPaths,
      }
    })
  }

  async sendQueuedNow(
    input: HerdrSendQueuedNowInput,
  ): Promise<HerdrSendQueuedNowResult> {
    if (this.disposed) {
      throw new Error('Herdr queue service is disposed')
    }
    const address = input.terminal
    return this.runExclusive(address, async () => {
      const entry = this.queues.get(address)
      if (!entry || entry.items.length === 0) {
        return { dispatched: false, steered: false, uploadedPaths: [] }
      }
      const idx =
        input.id !== undefined
          ? entry.items.findIndex((item) => item.id === input.id)
          : 0
      if (idx < 0) {
        return { dispatched: false, steered: false, uploadedPaths: [] }
      }

      const live = await readLiveHerdrTerminal(this.client, address)
      if (live?.state !== 'live') {
        throw new Error('Terminal is not live')
      }
      if (live.status?.state === 'blocked') {
        throw new Error(
          'Resolve the pending approval before sending queued messages',
        )
      }

      const gen = this.getGeneration(address)
      const [item] = entry.items.splice(idx, 1)
      if (!item) {
        return { dispatched: false, steered: false, uploadedPaths: [] }
      }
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
            onSentToPty: () => {
              sentToPty = true
            },
          },
        )
        if (!wasWorking && outcome.dispatched) {
          this.armNextTurnGuard(address, live, outcome.sendResult)
        }
        return {
          dispatched: outcome.dispatched,
          steered: outcome.steered,
          item: summarizeItem(item),
          uploadedPaths: outcome.uploadedPaths,
        }
      } catch (cause) {
        if (
          !sentToPty &&
          !this.disposed &&
          this.getGeneration(address) === gen
        ) {
          this.restoreFailedItem(address, item, idx, cause)
        }
        throw cause
      }
    })
  }

  takeQueuedMessage(input: HerdrQueueItemInput): HerdrTakenQueuedItem | null {
    const entry = this.queues.get(input.terminal)
    if (!entry) return null
    const idx = entry.items.findIndex((item) => item.id === input.id)
    if (idx < 0) return null
    const [item] = entry.items.splice(idx, 1)
    if (!item) return null
    if (entry.items.length === 0) {
      this.queues.delete(input.terminal)
    }
    this.publishQueues()
    return {
      id: item.id,
      text: item.text,
      createdAt: item.createdAt,
      attachments: item.attachments.map((att) => ({ ...att })),
    }
  }

  removeQueuedMessage(input: HerdrQueueItemInput): boolean {
    const entry = this.queues.get(input.terminal)
    if (!entry) return false
    const idx = entry.items.findIndex((item) => item.id === input.id)
    if (idx < 0) return false
    entry.items.splice(idx, 1)
    if (entry.items.length === 0) {
      this.queues.delete(input.terminal)
      this.awaitingNextTurn.delete(input.terminal)
      this.drainRequested.delete(input.terminal)
    }
    this.publishQueues()
    return true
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
      const hadQueues = this.queues.size > 0
      for (const address of this.queues.keys()) {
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

    let changed = false
    const drainCandidates: string[] = []

    for (const [address, entry] of [...this.queues]) {
      const terminal = byAddress.get(address)
      if (terminal?.state !== 'live') {
        this.bumpGeneration(address)
        this.queues.delete(address)
        this.awaitingNextTurn.delete(address)
        this.drainRequested.delete(address)
        changed = true
        continue
      }

      if (entry.items.length === 0) {
        this.queues.delete(address)
        this.awaitingNextTurn.delete(address)
        this.drainRequested.delete(address)
        changed = true
        continue
      }

      const statusState = terminal.status?.state
      this.updateNextTurnGuard(address, terminal)

      if (statusState === 'blocked' || statusState === 'error') {
        const reason: HerdrQueuePauseReason = statusState
        if (!entry.paused || entry.pausedReason !== reason) {
          entry.paused = true
          entry.pausedReason = reason
          if (reason === 'blocked') entry.lastError = undefined
          changed = true
        }
        continue
      }

      if (
        !entry.paused &&
        isReadyForAutoDrain(terminal) &&
        !this.awaitingNextTurn.has(address)
      ) {
        drainCandidates.push(address)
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
    for (const address of drainCandidates) {
      this.tryAutoDrain(address)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const address of this.queues.keys()) {
      this.bumpGeneration(address)
    }
    this.queues.clear()
    this.awaitingNextTurn.clear()
    this.drainRequested.clear()
    this.inFlight.clear()
    this.generations.clear()
    this.interruptEpochs.clear()
  }

  private getGeneration(address: string): number {
    return this.generations.get(address) ?? 0
  }

  private bumpGeneration(address: string): number {
    const next = this.getGeneration(address) + 1
    this.generations.set(address, next)
    return next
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
      this.client.setQueues(this.getQueuesSnapshot())
    } finally {
      this.publishing = false
    }
  }

  private armNextTurnGuard(
    address: string,
    before: HerdrTerminal,
    sendResult?: HerdrSendResult,
  ): void {
    this.awaitingNextTurn.set(address, {
      sentAtTurn: before.turn,
      resultTurn: sendResult?.turn ?? before.turn,
      sentStatusMs: before.status_ms ?? null,
    })
  }

  private updateNextTurnGuard(address: string, terminal: HerdrTerminal): void {
    const guard = this.awaitingNextTurn.get(address)
    if (!guard) return
    const state = terminal.status?.state
    if (state === 'working' || state === 'blocked' || state === 'error') {
      this.awaitingNextTurn.delete(address)
      return
    }
    if (
      state === 'done' &&
      guard.resultTurn > guard.sentAtTurn &&
      terminal.turn >= guard.resultTurn &&
      terminal.status_ms !== null &&
      terminal.status_ms !== guard.sentStatusMs
    ) {
      this.awaitingNextTurn.delete(address)
    }
  }

  private restoreFailedItem(
    address: string,
    item: StoredQueueItem,
    index: number,
    cause: unknown,
  ): void {
    let entry = this.queues.get(address)
    if (!entry) {
      entry = { items: [], paused: true }
      this.queues.set(address, entry)
    }
    const insertAt = Math.max(0, Math.min(index, entry.items.length))
    entry.items.splice(insertAt, 0, item)
    entry.paused = true
    entry.pausedReason = 'error'
    entry.lastError = errorText(cause)
    this.publishQueues()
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
    const interruptEpoch = this.interruptEpochs.get(address) ?? 0
    const item = entry.items.shift()
    if (!item) return
    if (entry.items.length === 0) {
      this.queues.delete(address)
    }
    this.publishQueues()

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
          onBeforeSend: () => {
            if (this.disposed || this.getGeneration(address) !== gen) {
              return false
            }
            if ((this.interruptEpochs.get(address) ?? 0) !== interruptEpoch) {
              return false
            }
            const currentEntry = this.queues.get(address)
            if (currentEntry?.paused) return false
            const latest = this.findTerminal(address)
            return isReadyForAutoDrain(latest)
          },
          onSentToPty: () => {
            sentToPty = true
          },
        },
      )
      if (!outcome.dispatched) {
        if (!this.disposed && this.getGeneration(address) === gen) {
          const interrupted =
            (this.interruptEpochs.get(address) ?? 0) !== interruptEpoch
          const latestStatus = this.findTerminal(address)?.status?.state
          let restored = this.queues.get(address)
          if (!restored) {
            restored = { items: [], paused: false }
            this.queues.set(address, restored)
          }
          restored.items.unshift(item)
          if (interrupted) {
            restored.paused = true
            restored.pausedReason = 'interrupted'
            restored.lastError = undefined
          } else if (latestStatus === 'blocked' || latestStatus === 'error') {
            restored.paused = true
            restored.pausedReason = latestStatus
          }
          this.publishQueues()
        }
        return
      }
      this.armNextTurnGuard(address, snapshotTerminal, outcome.sendResult)
    } catch (cause) {
      if (!sentToPty && !this.disposed && this.getGeneration(address) === gen) {
        this.restoreFailedItem(address, item, 0, cause)
      }
    }
  }
}
