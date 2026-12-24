/**
 * Pure terminal-context and local `vela-rpc` dispatch helpers shared by
 * `HerdrLiveStreamHub`, `HerdrTranscriptService`, and `transcript-load.ts`.
 */

import type { StreamDeltaEvent } from '@glows777/vela'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import type { HerdrStructuredDelta } from './osc-7599.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'

export type LivePreviewTerminalContext = {
  address: string
  engine: string | null
  machine: string | null
  state: string
  statusState: string | null
  turn: number
  watched: boolean
  bound: boolean
  awaitingReply: boolean
  totalLines: number
  lastMessageId: string | null
  lastUserPrompt?: string | null
  lastAssistantText?: string | null
  /** True when awaiting post-tool continuation (the turn's user prompt may have scrolled off). */
  afterToolStep?: boolean
}

export type LocalVelaStreamTarget = {
  address: string
  sessionId: string
  totalLines: number
  lastMessageId: string | null
  turn: number
}

export type LocalVelaStreamSink = {
  handleVelaDaemonDelta(
    delta: StreamDeltaEvent,
    targets: readonly LocalVelaStreamTarget[],
  ): void
  notifyVelaSessionChanged(sessionId: string, address?: string): void
}

/** Maps a local `vela daemon` `StreamDeltaEvent` onto the internal `HerdrStructuredDelta` union. */
export function mapVelaDaemonDelta(
  delta: StreamDeltaEvent,
): HerdrStructuredDelta | null {
  switch (delta.type) {
    case 'thinking_delta':
      return { type: 'thinking_delta', delta: delta.delta, seq: delta.seq }
    case 'text_delta':
      return { type: 'text_delta', delta: delta.delta, seq: delta.seq }
    case 'commentary_delta':
      return { type: 'commentary_delta', delta: delta.delta, seq: delta.seq }
    case 'toolcall_end':
      return {
        type: 'tool_start',
        toolId: delta.toolCall.toolCallId,
        seq: delta.seq,
      }
    default:
      return null
  }
}

/** True when a bound transcript awaits an assistant prose reply (initial, post-user, or post-tool). */
export function isTranscriptAwaitingReply(
  state: HerdrTranscriptState<Message> | undefined,
): boolean {
  if (!state || state.messages.length === 0) return true
  const last = state.messages.at(-1)!
  if (last.role !== 'assistant') return true
  if (last.blocks?.length) {
    const tail = last.blocks.at(-1)!
    if (tail.type === 'tool' || tail.type === 'thinking') return true
    if (tail.type === 'text')
      return Boolean(tail.commentary) || !tail.text.trim()
    return false
  }
  if (
    last.tools?.some((t) => t.status === 'running' || t.status === 'pending')
  ) {
    return true
  }
  return !last.text.trim()
}

/** Extracts the active turn's last user prompt and trailing post-tool assistant text (if any). */
export function extractLastTurnPrompts(
  messages: readonly Message[] | undefined,
): { lastUserPrompt: string | null; lastAssistantText: string | null } {
  if (!messages?.length) {
    return { lastUserPrompt: null, lastAssistantText: null }
  }
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      lastUserIdx = i
      break
    }
  }
  const lastUserPrompt =
    lastUserIdx >= 0 ? messages[lastUserIdx]!.text.trim() || null : null
  const tail = messages.at(-1)
  if (tail?.role !== 'assistant' || messages.length - 1 <= lastUserIdx) {
    return { lastUserPrompt, lastAssistantText: null }
  }
  if (tail.blocks?.length) {
    const lastBlock = tail.blocks.at(-1)!
    if (
      lastBlock.type === 'text' &&
      !lastBlock.commentary &&
      lastBlock.text.trim()
    ) {
      return { lastUserPrompt, lastAssistantText: lastBlock.text }
    }
    return { lastUserPrompt, lastAssistantText: null }
  }
  if (
    tail.tools?.some((t) => t.status === 'running' || t.status === 'pending')
  ) {
    return { lastUserPrompt, lastAssistantText: null }
  }
  return {
    lastUserPrompt,
    lastAssistantText: tail.text.trim() ? tail.text : null,
  }
}

/** Builds a `LivePreviewTerminalContext` snapshot for `HerdrLiveStreamHub`. */
export function buildLivePreviewContext(input: {
  terminal: HerdrTerminal | undefined
  binding: SessionBinding | undefined
  state: HerdrTranscriptState<Message> | undefined
  watched: boolean
}): LivePreviewTerminalContext | null {
  const { terminal, binding, state, watched } = input
  if (!terminal) return null
  const engine =
    binding?.kind === 'file' ||
    binding?.kind === 'vela-rpc' ||
    binding?.kind === 'pending'
      ? binding.engine
      : detectTerminalEngine({
          address: terminal.address,
          machine: terminal.machine,
          cwd: terminal.cwd,
          argv: terminal.argv,
          state: terminal.state,
          pid: terminal.pid,
          foreground: terminal.foreground,
          labels: terminal.labels,
          status: terminal.status,
          turn: terminal.turn,
        })
  const { lastUserPrompt, lastAssistantText } = extractLastTurnPrompts(
    state?.messages,
  )
  const awaitingReply = isTranscriptAwaitingReply(state)
  const lastMsg = state?.messages.at(-1)
  return {
    address: terminal.address,
    engine,
    machine: terminal.machine,
    state: terminal.state,
    statusState: terminal.status?.state ?? null,
    turn: terminal.turn,
    watched,
    bound: binding ? binding.kind !== 'unbound' : false,
    awaitingReply,
    totalLines: state?.totalLines ?? 0,
    lastMessageId: lastMsg?.id ?? null,
    lastUserPrompt,
    lastAssistantText,
    afterToolStep: Boolean(awaitingReply && lastMsg?.role === 'assistant'),
  }
}

/** Collects watched local `vela-rpc` terminals currently bound to `sessionId`. */
function collectLocalVelaStreamTargets(input: {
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

/** Pipes a local `vela daemon` delta to matching watched `vela-rpc` terminals on `hub`. */
export function dispatchLocalVelaStreamDelta(input: {
  delta: StreamDeltaEvent
  watchedAddresses: Iterable<string>
  getCached: Parameters<typeof collectLocalVelaStreamTargets>[0]['getCached']
  findTerminal: Parameters<
    typeof collectLocalVelaStreamTargets
  >[0]['findTerminal']
  isLocal: (machine: string | null) => boolean
  hub: LocalVelaStreamSink
}): void {
  if (!input.delta.sessionId) return
  const targets = collectLocalVelaStreamTargets({
    sessionId: input.delta.sessionId,
    watchedAddresses: input.watchedAddresses,
    getCached: input.getCached,
    findTerminal: input.findTerminal,
    isLocal: input.isLocal,
  })
  if (targets.length > 0) input.hub.handleVelaDaemonDelta(input.delta, targets)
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
  hub: LocalVelaStreamSink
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
      input.hub.notifyVelaSessionChanged(input.sessionId, address)
    }
    input.onRefresh(address)
  }
}
