/**
 * Transcript-first `ChatBusy` arbitration and host-level Antigravity (`agy`)
 * false-`blocked` status normalizer (`AgyBoxOnScreen` + `AgyTurnOf` parity).
 *
 * When `herdr-core` reports `status.state === 'blocked'` on an `agy` terminal
 * (e.g. an answer ending in a numbered `1..4` summary or a completed Artifact turn)
 * while `0` tool calls are pending and `inputBoxShows(screen)` is `true`:
 * 1. Host snapshots normalize the terminal's effective status to `'done'` (or `'working'`
 *    when `chatBusy` is `true` with `0` pending interactive asks), clearing false sidebar
 *    red dots, Inbox `Needs You` rows, and sleep/ReplyChip blocks across Desktop & iOS.
 * 2. `HerdrNotificationController` suppresses false `Needs input` HUD alerts and treats
 *    `working -> false-blocked` transitions as `'done'` (`Finished`) turn completions.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrReadResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  CHAT_BUSY_STALE_MS,
  chatBusyForMs,
  isTranscriptChatBusy,
} from '../../shared/herdr-approval-scroll.ts'
import { engineOfTerminal } from './approval-live-screen.ts'
import {
  extractPendingToolCalls,
  hasUnansweredAskUserQuestion,
} from './approval-prompt-align.ts'
import type {
  HerdrArbitratedStatusOverride,
  HerdrOverlayPatch,
} from './client-snapshot.ts'
import { normalizeEngine } from './parsers/normalize.ts'
import { inspectTerminalScreen } from './screen-state/index.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'

export {
  CHAT_BUSY_STALE_MS,
  chatBusyForMs,
  isTranscriptChatBusy,
  isTranscriptChatBusy as chatBusy,
}

export type BlockedAlertClassification =
  | 'blocked'
  | 'false-blocked-busy'
  | 'false-blocked-done'

const DEFAULT_AGY_BOX_RECHECK_MS = 2_000

type HerdrAgyStatusArbitratorClient = {
  getRawTerminals: () => Iterable<HerdrTerminal>
  readScreen: (terminal: string) => Promise<HerdrReadResult>
  setOverlays?: (patch: HerdrOverlayPatch) => void
  setStatusOverrides?: (
    next: Readonly<Record<string, HerdrArbitratedStatusOverride>>,
  ) => void
}

type HerdrAgyStatusArbitratorTranscriptReader = {
  getTranscript: (
    address: string,
    watch?: boolean,
    fresh?: boolean,
  ) => Promise<HerdrTranscriptState<Message>>
}

export type HerdrAgyStatusArbitratorOptions = {
  client: HerdrAgyStatusArbitratorClient
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  transcriptService?: HerdrAgyStatusArbitratorTranscriptReader
  recheckMs?: number
  now?: () => number
}

function isRawAgyBlocked(terminal: HerdrTerminal): boolean {
  return (
    terminal.state === 'live' &&
    terminal.status?.state === 'blocked' &&
    normalizeEngine(engineOfTerminal(terminal)) === 'agy'
  )
}

function watermarkKeyOf(terminal: HerdrTerminal): string {
  return `${terminal.turn}:${terminal.status_ms ?? ''}`
}

export class HerdrAgyStatusArbitrator {
  private readonly opts: HerdrAgyStatusArbitratorOptions
  private readonly now: () => number
  private readonly recheckMs: number
  private readonly overrides = new Map<string, HerdrArbitratedStatusOverride>()
  private readonly lastCheckedAt = new Map<
    string,
    { wm: string; atMs: number }
  >()
  private readonly inFlight = new Map<
    string,
    { wm: string; promise: Promise<BlockedAlertClassification> }
  >()
  private recheckTimer: ReturnType<typeof setTimeout> | undefined
  private paused = false
  private disposed = false

  constructor(options: HerdrAgyStatusArbitratorOptions) {
    this.opts = options
    this.now = options.now ?? (() => Date.now())
    this.recheckMs = Math.max(
      250,
      options.recheckMs ?? DEFAULT_AGY_BOX_RECHECK_MS,
    )
  }

  /**
   * Authoritatively classifies a `'blocked'` terminal transition for HUD alerts
   * and updates the host status override map in lockstep (deduplicating concurrent
   * `readScreen` calls for the same terminal turn & status timestamp).
   */
  async classifyBlockedTerminal(
    terminal: HerdrTerminal,
    _snapshot?: HerdrSnapshot,
  ): Promise<BlockedAlertClassification> {
    if (this.disposed || !isRawAgyBlocked(terminal)) return 'blocked'
    return this.evaluateRawBlockedAgy(terminal, true)
  }

  observeSnapshot(_snapshot?: HerdrSnapshot): void {
    if (this.disposed || this.paused) return
    const nowMs = this.now()
    const rawBlockedAgy: HerdrTerminal[] = []
    const activeRawBlockedAddrs = new Set<string>()
    let changed = false

    for (const raw of this.opts.client.getRawTerminals()) {
      if (!isRawAgyBlocked(raw)) continue
      activeRawBlockedAddrs.add(raw.address)
      rawBlockedAgy.push(raw)
      const prev = this.overrides.get(raw.address)
      if (prev && (prev.turn !== raw.turn || prev.statusMs !== raw.status_ms)) {
        this.overrides.delete(raw.address)
        changed = true
      }
    }

    for (const addr of [...this.overrides.keys()]) {
      if (!activeRawBlockedAddrs.has(addr)) {
        this.overrides.delete(addr)
        this.lastCheckedAt.delete(addr)
        changed = true
      }
    }
    for (const addr of [...this.lastCheckedAt.keys()]) {
      if (!activeRawBlockedAddrs.has(addr)) {
        this.lastCheckedAt.delete(addr)
      }
    }

    if (changed) this.publish()

    for (const raw of rawBlockedAgy) {
      const wm = watermarkKeyOf(raw)
      const last = this.lastCheckedAt.get(raw.address)
      if (!last || last.wm !== wm || nowMs - last.atMs >= this.recheckMs) {
        void this.evaluateRawBlockedAgy(raw, false).catch(() => {})
      }
    }

    this.syncRecheckTimer(activeRawBlockedAddrs.size > 0)
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (paused) {
      this.clearRecheckTimer()
      return
    }
    if (!this.disposed) this.observeSnapshot()
  }

  forgetTerminal(address: string): void {
    this.lastCheckedAt.delete(address)
    this.inFlight.delete(address)
    if (this.overrides.delete(address)) {
      this.publish()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearRecheckTimer()
    this.overrides.clear()
    this.lastCheckedAt.clear()
    this.inFlight.clear()
  }

  private evaluateRawBlockedAgy(
    terminal: HerdrTerminal,
    forceFresh: boolean,
  ): Promise<BlockedAlertClassification> {
    const wm = watermarkKeyOf(terminal)
    const existing = this.inFlight.get(terminal.address)
    if (existing && existing.wm === wm) return existing.promise

    const promise = this.runEvaluation(terminal, wm, forceFresh).finally(() => {
      const cur = this.inFlight.get(terminal.address)
      if (cur?.promise === promise) this.inFlight.delete(terminal.address)
    })
    this.inFlight.set(terminal.address, { wm, promise })
    return promise
  }

  private async runEvaluation(
    terminal: HerdrTerminal,
    wm: string,
    forceFresh: boolean,
  ): Promise<BlockedAlertClassification> {
    const nowMs = this.now()
    this.lastCheckedAt.set(terminal.address, { wm, atMs: nowMs })

    let hasAsks = false
    let hasPending = false
    let busy = false

    if (this.opts.transcriptService) {
      try {
        const state = await this.opts.transcriptService.getTranscript(
          terminal.address,
          false,
          forceFresh,
        )
        const pendingCalls = extractPendingToolCalls(state.messages)
        hasAsks = hasUnansweredAskUserQuestion(pendingCalls)
        hasPending = pendingCalls.length > 0
        busy = isTranscriptChatBusy(state.messages, this.now())
      } catch {
        // Degrade safely to live screen verification when transcript is unbound/unreadable.
      }
    }

    if (this.disposed) return 'blocked'

    if (!hasAsks && (busy || !hasPending)) {
      // Only a verified live input box (no interactive dialog on screen) proves a
      // false `blocked`; an unreadable screen keeps the terminal `blocked`.
      const read = await this.opts.client
        .readScreen(terminal.address)
        .catch(() => null)
      if (this.disposed) return 'blocked'
      if (
        read &&
        inspectTerminalScreen({ screen: read.text, engine: 'agy', terminal })
          .facts.agyInputBoxVisible
      ) {
        this.applyOverride(terminal, busy ? 'working' : 'done')
        return busy ? 'false-blocked-busy' : 'false-blocked-done'
      }
    }

    this.applyOverride(terminal, null)
    return 'blocked'
  }

  private applyOverride(
    terminal: HerdrTerminal,
    nextState: 'working' | 'done' | null,
  ): void {
    if (this.disposed) return
    let latestRaw: HerdrTerminal | undefined
    for (const item of this.opts.client.getRawTerminals()) {
      if (item.address === terminal.address) {
        latestRaw = item
        break
      }
    }
    const prev = this.overrides.get(terminal.address)
    if (
      !latestRaw ||
      !isRawAgyBlocked(latestRaw) ||
      latestRaw.turn !== terminal.turn ||
      latestRaw.status_ms !== terminal.status_ms
    ) {
      // Stale evaluation: only drop an override carrying this evaluation's own watermark.
      if (
        prev &&
        prev.turn === terminal.turn &&
        prev.statusMs === terminal.status_ms
      ) {
        this.overrides.delete(terminal.address)
        this.publish()
      }
      return
    }

    if (nextState === null) {
      if (prev) {
        this.overrides.delete(terminal.address)
        this.publish()
      }
      return
    }

    if (
      prev &&
      prev.state === nextState &&
      prev.turn === terminal.turn &&
      prev.statusMs === terminal.status_ms
    ) {
      return
    }

    this.overrides.set(terminal.address, {
      state: nextState,
      turn: terminal.turn,
      statusMs: terminal.status_ms,
    })
    this.publish()
  }

  private publish(): void {
    if (this.disposed) return
    const next: Record<string, HerdrArbitratedStatusOverride> = {}
    for (const [addr, val] of this.overrides) next[addr] = val
    publishTerminalFacet('statusOverride', next, {
      lifecycle: this.opts.lifecycle,
      setOverlays: this.opts.client.setOverlays?.bind(this.opts.client),
      legacySetter: this.opts.client.setStatusOverrides?.bind(this.opts.client),
    })
  }

  private syncRecheckTimer(hasRawBlocked: boolean): void {
    if (this.disposed || this.paused || !hasRawBlocked) {
      this.clearRecheckTimer()
      return
    }
    if (this.recheckTimer !== undefined) return
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined
      if (!this.disposed && !this.paused) {
        this.observeSnapshot()
      }
    }, this.recheckMs)
    this.recheckTimer.unref?.()
  }

  private clearRecheckTimer(): void {
    if (this.recheckTimer !== undefined) {
      clearTimeout(this.recheckTimer)
      this.recheckTimer = undefined
    }
  }
}
