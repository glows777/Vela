/**
 * Direct local `vela daemon` live stream bridge for Herdr `vela-rpc` terminals.
 *
 * Pipes `StreamDeltaEvent` (`thinking_delta`, `text_delta`, `commentary_delta`, `toolcall_end`)
 * directly into `HERDR_LIVE_PREVIEW` with zero polling and zero PTY scraping, handing off
 * cleanly to persisted transcript commits on `notifyVelaSessionChanged` / `emitIfChanged`.
 */

import type { StreamDeltaEvent } from '@glows777/vela'
import type {
  HerdrLivePreview,
  HerdrLivePreviewPhase,
} from '../../shared/herdr.ts'
import {
  previewMatchesCommittedMessage,
  truncatePreviewUtf8,
} from '../../shared/herdr-live-match.ts'
import { LIVE_PREVIEW_STREAM_MAX_BYTES } from './live-preview-screen.ts'

const DEFAULT_VELA_SETTLING_TTL_MS = 1200

export type LocalVelaStreamTarget = {
  address: string
  sessionId: string
  totalLines: number
  lastMessageId: string | null
  turn: number
}

/** Collects watched local `vela-rpc` terminals currently bound to `sessionId`. */
export function collectLocalVelaStreamTargets(input: {
  sessionId: string
  watchedAddresses: Iterable<string>
  getCached: (address: string) =>
    | {
        binding: { kind: string; sessionId?: string }
        state: {
          totalLines: number
          messages: readonly { id: string }[]
        }
      }
    | undefined
  findTerminal: (
    address: string,
  ) => { state: string; machine: string | null; turn: number } | undefined
  isLocal: (machine: string | null) => boolean
}): LocalVelaStreamTarget[] {
  const targets: LocalVelaStreamTarget[] = []
  for (const address of input.watchedAddresses) {
    const cached = input.getCached(address)
    if (
      cached?.binding.kind !== 'vela-rpc' ||
      cached.binding.sessionId !== input.sessionId
    ) {
      continue
    }
    const terminal = input.findTerminal(address)
    if (terminal?.state !== 'live' || !input.isLocal(terminal.machine)) {
      continue
    }
    targets.push({
      address,
      sessionId: input.sessionId,
      totalLines: cached.state.totalLines,
      lastMessageId: cached.state.messages.at(-1)?.id ?? null,
      turn: terminal.turn,
    })
  }
  return targets
}

/** Pipes a local `vela daemon` delta to matching watched `vela-rpc` terminals. */
export function dispatchLocalVelaStreamDelta(input: {
  delta: StreamDeltaEvent
  watchedAddresses: Iterable<string>
  getCached: Parameters<typeof collectLocalVelaStreamTargets>[0]['getCached']
  findTerminal: Parameters<
    typeof collectLocalVelaStreamTargets
  >[0]['findTerminal']
  isLocal: (machine: string | null) => boolean
  bridge: LocalVelaLivePreviewBridge
}): void {
  if (!input.delta.sessionId) return
  const targets = collectLocalVelaStreamTargets({
    sessionId: input.delta.sessionId,
    watchedAddresses: input.watchedAddresses,
    getCached: input.getCached,
    findTerminal: input.findTerminal,
    isLocal: input.isLocal,
  })
  if (targets.length > 0) input.bridge.handleDelta(input.delta, targets)
}

/** Notifies watched local `vela-rpc` terminals for `sessionId` of a persisted transcript change. */
export function dispatchLocalVelaSessionChanged(input: {
  sessionId: string
  watchedAddresses: Iterable<string>
  getCached: (
    address: string,
  ) => { binding: { kind: string; sessionId?: string } } | undefined
  findTerminal: (
    address: string,
  ) =>
    | { machine: string | null; status?: { state?: string } | null }
    | undefined
  isLocal: (machine: string | null) => boolean
  bridge: LocalVelaLivePreviewBridge
  onRefresh: (address: string) => void
}): void {
  for (const address of input.watchedAddresses) {
    const cached = input.getCached(address)
    if (
      cached?.binding.kind !== 'vela-rpc' ||
      cached.binding.sessionId !== input.sessionId
    ) {
      continue
    }
    const terminal = input.findTerminal(address)
    if (!terminal || !input.isLocal(terminal.machine)) continue
    if (terminal.status?.state !== 'working') {
      input.bridge.notifySessionChanged(input.sessionId, address)
    }
    input.onRefresh(address)
  }
}

export type LocalVelaLivePreviewBridgeOptions = {
  onPreview: (preview: HerdrLivePreview) => void
  onSettlingRefresh?: (address: string) => void
  settlingTtlMs?: number
  maxBytes?: number
  now?: () => number
}

type LocalVelaEntry = {
  address: string
  sessionId: string
  runId: string
  text: string
  thinking: string
  phase: HerdrLivePreviewPhase | null
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  lastSeq: number
  resetOnNextDelta: boolean
  settlingTimer?: ReturnType<typeof setTimeout>
}

function hasContent(entry: LocalVelaEntry): boolean {
  return entry.text.length > 0 || entry.thinking.length > 0
}

export class LocalVelaLivePreviewBridge {
  private readonly entries = new Map<string, LocalVelaEntry>()
  private paused = false
  private disposed = false

  constructor(private readonly opts: LocalVelaLivePreviewBridgeOptions) {}

  get activeCount(): number {
    return this.entries.size
  }

  handleDelta(
    delta: StreamDeltaEvent,
    targets: readonly LocalVelaStreamTarget[],
  ): void {
    if (this.disposed || this.paused || targets.length === 0) return
    const runId = 'runId' in delta && delta.runId ? delta.runId : ''
    if (!runId) return

    for (const target of targets) {
      let entry = this.entries.get(target.address)
      if (
        !entry ||
        entry.sessionId !== target.sessionId ||
        entry.runId !== runId
      ) {
        if (entry) this.clearTimer(entry)
        entry = {
          address: target.address,
          sessionId: target.sessionId,
          runId,
          text: '',
          thinking: '',
          phase: null,
          baseTotalLines: target.totalLines,
          baseLastMessageId: target.lastMessageId,
          turn: target.turn,
          lastSeq: -1,
          resetOnNextDelta: false,
        }
        this.entries.set(target.address, entry)
      }

      if (typeof delta.seq === 'number') {
        if (delta.seq <= entry.lastSeq) continue
        entry.lastSeq = delta.seq
      }

      const maxBytes = this.opts.maxBytes ?? LIVE_PREVIEW_STREAM_MAX_BYTES
      if (delta.type === 'thinking_delta') {
        if (!delta.delta) continue
        this.clearTimer(entry)
        if (entry.resetOnNextDelta) {
          entry.text = ''
          entry.thinking = ''
          entry.baseTotalLines = target.totalLines
          entry.baseLastMessageId = target.lastMessageId
          entry.resetOnNextDelta = false
        }
        const nextThinking = truncatePreviewUtf8(
          entry.thinking + delta.delta,
          maxBytes,
        )
        if (nextThinking !== entry.thinking || entry.phase !== 'streaming') {
          entry.thinking = nextThinking
          entry.phase = 'streaming'
          this.emitUpdate(entry, entry.text, entry.thinking, 'streaming')
        }
        continue
      }

      if (delta.type === 'text_delta' || delta.type === 'commentary_delta') {
        if (!delta.delta) continue
        this.clearTimer(entry)
        if (entry.resetOnNextDelta) {
          entry.text = ''
          entry.thinking = ''
          entry.baseTotalLines = target.totalLines
          entry.baseLastMessageId = target.lastMessageId
          entry.resetOnNextDelta = false
        }
        const nextText = truncatePreviewUtf8(entry.text + delta.delta, maxBytes)
        if (nextText !== entry.text || entry.phase !== 'streaming') {
          entry.text = nextText
          entry.phase = 'streaming'
          this.emitUpdate(
            entry,
            entry.text,
            entry.thinking || null,
            'streaming',
          )
        }
        continue
      }

      if (delta.type === 'toolcall_end') {
        entry.resetOnNextDelta = true
        if (hasContent(entry)) {
          this.enterSettling(entry, true)
        } else {
          this.opts.onSettlingRefresh?.(entry.address)
        }
      }
    }
  }

  notifySessionChanged(sessionId: string, address?: string): void {
    if (this.disposed || this.paused || !sessionId) return
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue
      if (address !== undefined && entry.address !== address) continue
      if (hasContent(entry)) {
        this.enterSettling(entry, false)
      }
    }
  }

  notifyTranscriptCommitted(
    address: string,
    state: {
      totalLines: number
      lastMessageId: string | null
      awaitingReply: boolean
      lastAssistantText?: string | null
    },
  ): void {
    const entry = this.entries.get(address)
    if (!entry || !hasContent(entry)) return
    const matchedCommittedText =
      entry.text.length > 0 &&
      previewMatchesCommittedMessage(entry.text, state.lastAssistantText)
    if (
      entry.phase === 'streaming' &&
      state.awaitingReply &&
      !matchedCommittedText
    ) {
      entry.baseLastMessageId = state.lastMessageId
      entry.baseTotalLines = state.totalLines
      return
    }
    const committed =
      !state.awaitingReply ||
      matchedCommittedText ||
      (entry.phase === 'settling' &&
        ((state.lastMessageId !== null &&
          state.lastMessageId !== entry.baseLastMessageId) ||
          state.totalLines > entry.baseTotalLines))
    if (committed) this.clear(address)
  }

  syncTerminal(
    address: string,
    state: string,
    statusState: string | null,
  ): void {
    if (this.disposed || this.paused) return
    const entry = this.entries.get(address)
    if (!entry) return
    if (state !== 'live') {
      this.clear(address)
      return
    }
    if (statusState !== 'working' && hasContent(entry)) {
      this.enterSettling(entry, true)
    }
  }

  clear(address: string): void {
    const entry = this.entries.get(address)
    if (!entry) return
    this.clearTimer(entry)
    this.entries.delete(address)
    if (!this.disposed && entry.phase !== null && hasContent(entry)) {
      this.emitClear(entry)
    }
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      for (const address of [...this.entries.keys()]) {
        this.clear(address)
      }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.entries.values()) {
      this.clearTimer(entry)
    }
    this.entries.clear()
  }

  private get settlingTtlMs(): number {
    return Math.max(0, this.opts.settlingTtlMs ?? DEFAULT_VELA_SETTLING_TTL_MS)
  }

  private enterSettling(entry: LocalVelaEntry, triggerRefresh: boolean): void {
    const ttl = this.settlingTtlMs
    if (ttl <= 0) {
      this.clear(entry.address)
      return
    }
    if (entry.phase !== 'settling') {
      entry.phase = 'settling'
      this.emitUpdate(entry, entry.text, entry.thinking || null, 'settling')
      if (triggerRefresh) {
        this.opts.onSettlingRefresh?.(entry.address)
      }
    }
    if (!entry.settlingTimer) {
      entry.settlingTimer = setTimeout(() => {
        entry.settlingTimer = undefined
        if (this.entries.get(entry.address) === entry) {
          this.clear(entry.address)
        }
      }, ttl)
      entry.settlingTimer.unref?.()
    }
  }

  private clearTimer(entry: LocalVelaEntry): void {
    if (entry.settlingTimer) {
      clearTimeout(entry.settlingTimer)
      entry.settlingTimer = undefined
    }
  }

  private emitClear(entry: LocalVelaEntry): void {
    entry.text = ''
    entry.thinking = ''
    entry.phase = null
    this.opts.onPreview({
      terminal: entry.address,
      engine: 'vela',
      text: null,
      thinking: null,
      phase: 'settling',
      baseTotalLines: entry.baseTotalLines,
      baseLastMessageId: entry.baseLastMessageId,
      turn: entry.turn,
      updatedAt: (this.opts.now ?? Date.now)(),
    })
  }

  private emitUpdate(
    entry: LocalVelaEntry,
    text: string,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): void {
    this.opts.onPreview({
      terminal: entry.address,
      engine: 'vela',
      text,
      ...(thinking !== null ? { thinking } : {}),
      phase,
      baseTotalLines: entry.baseTotalLines,
      baseLastMessageId: entry.baseLastMessageId,
      turn: entry.turn,
      updatedAt: (this.opts.now ?? Date.now)(),
    })
  }
}
