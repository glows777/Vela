/**
 * Controlled exponential-backoff transport auto-retry service for Herdr turns.
 *
 * Detects transient network / 5xx / stream-drop stops when a `working` Herdr turn
 * ends unexpectedly and retries automatically on `[2s, 5s, 15s, 30s, 60s]`
 * (bounded max `5` attempts), while:
 * - Strictly NEVER retrying rate limits (`429`), auth/login (`/login`, `401`, `403`),
 *   client `4xx` (`400`, `402`, `404`, `413`, `422`), billing/credits, or context-length errors.
 * - Cancelling immediately on user Stop/Interrupt/Esc/manual send/close/disconnect.
 * - Escalating cleanly to user-visible `transportRetries` state after cap exhaustion.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTransportRetryState,
} from '../../shared/herdr.ts'
import {
  classifyTransportError,
  MAX_TRANSPORT_RETRIES,
  TRANSPORT_RETRY_DELAYS_MS,
} from '../../shared/herdr-ops.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'

export type TransportRetryDeps = {
  getSnapshot(): HerdrSnapshot
  setTransportRetries?: (
    next: Readonly<Record<string, HerdrTransportRetryState>>,
  ) => void
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  readLatestAssistantText(address: string): Promise<string | null>
  deliverRetryPrompt(address: string, prompt: string): Promise<void>
  isEnabled?: () => boolean
  delaysMs?: readonly number[]
  now?: () => number
  retryPrompt?: string
}

type RetrySlot = {
  attempts: number
  timer?: ReturnType<typeof setTimeout>
  scheduledTurn?: number
  state?: HerdrTransportRetryState
  epoch: number
}

const DEFAULT_RETRY_PROMPT = 'Continue'

export function extractLatestAssistantErrorCandidate(
  messages: readonly Message[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'user') return null
    if (msg.role === 'assistant') {
      const text = msg.text.trim()
      return text || null
    }
  }
  return null
}

export class HerdrTransportRetryService {
  private readonly deps: TransportRetryDeps
  private readonly delaysMs: readonly number[]
  private readonly now: () => number
  private readonly retryPrompt: string
  private readonly prevStatus = new Map<string, string | null>()
  private readonly slots = new Map<string, RetrySlot>()
  private readonly cancelEpoch = new Map<string, number>()
  private readonly evaluating = new Set<string>()
  private disposed = false

  constructor(deps: TransportRetryDeps) {
    this.deps = deps
    this.delaysMs =
      deps.delaysMs && deps.delaysMs.length > 0
        ? deps.delaysMs
        : TRANSPORT_RETRY_DELAYS_MS
    this.now = deps.now ?? (() => Date.now())
    this.retryPrompt = deps.retryPrompt ?? DEFAULT_RETRY_PROMPT
  }

  getStateSnapshot(): Record<string, HerdrTransportRetryState> {
    const out: Record<string, HerdrTransportRetryState> = {}
    for (const [address, slot] of this.slots) {
      if (slot.state) out[address] = { ...slot.state }
    }
    return out
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    if (snapshot.connection !== 'connected') {
      this.cancelAll()
      this.prevStatus.clear()
      return
    }

    const liveByAddr = new Map<string, HerdrTerminal>()
    for (const terminal of snapshot.terminals) {
      liveByAddr.set(terminal.address, terminal)
    }

    for (const address of [...this.prevStatus.keys()]) {
      const term = liveByAddr.get(address)
      if (term?.state !== 'live') {
        this.prevStatus.delete(address)
        this.cancel(address)
      }
    }

    for (const terminal of snapshot.terminals) {
      const address = terminal.address
      if (terminal.state !== 'live') {
        this.prevStatus.delete(address)
        this.cancel(address)
        continue
      }
      const prev = this.prevStatus.get(address) ?? null
      const next = terminal.status?.state ?? null
      this.prevStatus.set(address, next)

      if (next === 'working' || next === 'blocked') {
        // Turn resumed or entered user approval: cancel any pending retry timer,
        // keeping attempt count while working until the turn settles cleanly.
        const slot = this.slots.get(address)
        if (slot?.timer) {
          clearTimeout(slot.timer)
          slot.timer = undefined
          slot.scheduledTurn = undefined
          if (slot.state) {
            slot.state = undefined
            this.publish()
          }
        }
        if (next === 'blocked' && slot) {
          this.resetSlot(address)
        }
        continue
      }

      const stoppedFromWorking =
        prev === 'working' &&
        (next === 'done' || next === 'idle' || next === 'error')
      const enteredError = prev !== 'error' && next === 'error'
      if (stoppedFromWorking || enteredError) {
        void this.evaluateStop(terminal)
      }
    }
  }

  /** Immediately cancels any pending retry timer & clears retry state for `address`. */
  cancel(address: string): void {
    this.cancelEpoch.set(address, (this.cancelEpoch.get(address) ?? 0) + 1)
    const slot = this.slots.get(address)
    if (!slot) return
    slot.epoch += 1
    if (slot.timer) {
      clearTimeout(slot.timer)
      slot.timer = undefined
    }
    const hadState = Boolean(slot.state)
    this.slots.delete(address)
    if (hadState) this.publish()
  }

  cancelAll(): void {
    for (const address of new Set([
      ...this.slots.keys(),
      ...this.evaluating.keys(),
    ])) {
      this.cancelEpoch.set(address, (this.cancelEpoch.get(address) ?? 0) + 1)
    }
    let hadState = false
    for (const slot of this.slots.values()) {
      slot.epoch += 1
      if (slot.timer) clearTimeout(slot.timer)
      if (slot.state) hadState = true
    }
    this.slots.clear()
    if (hadState) this.publish()
  }

  forgetTerminal(address: string): void {
    this.prevStatus.delete(address)
    this.cancel(address)
    if (!this.evaluating.has(address)) {
      this.cancelEpoch.delete(address)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const slot of this.slots.values()) {
      slot.epoch += 1
      if (slot.timer) clearTimeout(slot.timer)
    }
    this.slots.clear()
    this.cancelEpoch.clear()
    this.prevStatus.clear()
    this.evaluating.clear()
  }

  private getOrCreateSlot(address: string): RetrySlot {
    let slot = this.slots.get(address)
    if (!slot) {
      slot = { attempts: 0, epoch: 0 }
      this.slots.set(address, slot)
    }
    return slot
  }

  private resetSlot(address: string): void {
    const slot = this.slots.get(address)
    if (!slot) return
    if (slot.timer) {
      clearTimeout(slot.timer)
      slot.timer = undefined
    }
    const hadState = Boolean(slot.state)
    this.slots.delete(address)
    if (hadState) this.publish()
  }

  private async evaluateStop(terminal: HerdrTerminal): Promise<void> {
    if (this.disposed) return
    if (this.deps.isEnabled?.() === false) return
    const address = terminal.address
    if (this.evaluating.has(address)) return
    this.evaluating.add(address)
    const startEpoch = this.slots.get(address)?.epoch ?? 0
    const startCancelEpoch = this.cancelEpoch.get(address) ?? 0

    try {
      const fromStatusError = terminal.status?.state === 'error'
      const statusMsg = terminal.status?.msg?.trim() || null
      let candidateText: string | null = fromStatusError ? statusMsg : null
      let classified = candidateText
        ? classifyTransportError(candidateText, { fromStatusError: true })
        : ({ retryable: false, reason: 'empty' } as const)

      const strictlyExcluded =
        !classified.retryable &&
        classified.reason !== 'empty' &&
        classified.reason !== 'not_transport_error' &&
        classified.reason !== 'too_long'

      if (!classified.retryable && !strictlyExcluded) {
        const replyText = await this.deps
          .readLatestAssistantText(address)
          .catch(() => null)
        if (this.disposed) return
        if (replyText) {
          candidateText = replyText
          classified = classifyTransportError(replyText, { fromStatusError })
        }
      }

      // Abort if cancelled or terminal moved on while reading transcript.
      const currentSlotEpoch = this.slots.get(address)?.epoch ?? 0
      const currentCancelEpoch = this.cancelEpoch.get(address) ?? 0
      if (
        this.disposed ||
        currentSlotEpoch !== startEpoch ||
        currentCancelEpoch !== startCancelEpoch
      ) {
        return
      }
      const latest = this.deps
        .getSnapshot()
        .terminals.find((item) => item.address === address)
      if (
        latest?.state !== 'live' ||
        latest.turn !== terminal.turn ||
        latest.status?.state === 'working' ||
        latest.status?.state === 'blocked'
      ) {
        return
      }

      if (!classified.retryable) {
        // Ordinary completion or strictly excluded non-retryable error -> reset cleanly.
        this.resetSlot(address)
        return
      }

      const maxAttempts = Math.min(this.delaysMs.length, MAX_TRANSPORT_RETRIES)
      const slot = this.getOrCreateSlot(address)
      if (slot.timer) {
        clearTimeout(slot.timer)
        slot.timer = undefined
      }

      if (slot.attempts >= maxAttempts) {
        slot.state = {
          attempt: maxAttempts,
          maxAttempts,
          nextRetryAtMs: null,
          error: classified.errorText,
          exhausted: true,
        }
        this.publish()
        return
      }

      const delayMs = this.delaysMs[slot.attempts]!
      slot.attempts += 1
      const attempt = slot.attempts
      const epoch = ++slot.epoch
      slot.scheduledTurn = latest.turn
      slot.state = {
        attempt,
        maxAttempts,
        nextRetryAtMs: this.now() + delayMs,
        error: classified.errorText,
        exhausted: false,
      }
      this.publish()

      slot.timer = setTimeout(() => {
        slot.timer = undefined
        void this.executeScheduledRetry(address, epoch, latest.turn)
      }, delayMs)
      slot.timer.unref?.()
    } finally {
      this.evaluating.delete(address)
      if (!this.slots.has(address) && !this.prevStatus.has(address)) {
        this.cancelEpoch.delete(address)
      }
    }
  }

  private async executeScheduledRetry(
    address: string,
    expectedEpoch: number,
    expectedTurn: number,
  ): Promise<void> {
    if (this.disposed) return
    const slot = this.slots.get(address)
    if (!slot || slot.epoch !== expectedEpoch) return
    const latest = this.deps
      .getSnapshot()
      .terminals.find((item) => item.address === address)
    if (
      latest?.state !== 'live' ||
      latest.turn !== expectedTurn ||
      latest.status?.state === 'working' ||
      latest.status?.state === 'blocked'
    ) {
      this.resetSlot(address)
      return
    }
    try {
      await this.deps.deliverRetryPrompt(address, this.retryPrompt)
      if (this.disposed) return
      const after = this.slots.get(address)
      if (after && after.epoch === expectedEpoch && after.state) {
        after.state = undefined
        this.publish()
      }
    } catch (error) {
      if (this.disposed) return
      const after = this.slots.get(address)
      if (!after || after.epoch !== expectedEpoch) return
      const detail = error instanceof Error ? error.message : String(error)
      after.state = {
        attempt: after.attempts,
        maxAttempts: Math.min(this.delaysMs.length, MAX_TRANSPORT_RETRIES),
        nextRetryAtMs: null,
        error: detail,
        exhausted: true,
      }
      this.publish()
    }
  }

  private publish(): void {
    if (this.disposed) return
    publishTerminalFacet('transportRetry', this.getStateSnapshot(), {
      lifecycle: this.deps.lifecycle,
      legacySetter: this.deps.setTransportRetries,
    })
  }
}
