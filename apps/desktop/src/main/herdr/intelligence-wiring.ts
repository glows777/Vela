/**
 * Subdomain wiring for Herdr background intelligence (direct `~/.vela` utility
 * model, all-engine ReplyChips, and settled collapsed step-group LLM summaries).
 * Keeps `runtime-services.ts` and `runtime.ts` concise and strictly Electron-free.
 */

import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import { extractClaudeSuggestion } from '../../shared/claude-suggestion.ts'
import {
  type HerdrReplySuggestionsState,
  type HerdrSnapshot,
  type HerdrStepSummariesResult,
  type HerdrStepSummaryUpdate,
  type HerdrTerminal,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { CanonicalTurn } from '../../shared/herdr-canonical.ts'
import { readStyledScreenSnapshot } from './attach-snapshot.ts'
import type { HerdrClient } from './client.ts'
import { HerdrReplySuggestionService } from './reply-suggestions.ts'
import {
  computeStepGroupKey,
  HerdrStepSummaryService,
  type SettledStepGroupJob,
} from './step-summary-service.ts'
import type { TerminalLifecycleEvent } from './terminal-lifecycle/index.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import {
  createDirectUtilityModelRunner,
  type UtilityModelRunner,
} from './utility-model.ts'

export type HerdrIntelligenceService = {
  readonly replySuggestionService: HerdrReplySuggestionService
  readonly stepSummaryService: HerdrStepSummaryService
  enrichTranscript(
    state: HerdrTranscriptState<Message>,
  ): HerdrTranscriptState<Message>
  getReplySuggestions(terminal: string): Promise<HerdrReplySuggestionsState>
  getStepSummaries(
    terminal: string,
    keys: readonly string[],
  ): HerdrStepSummariesResult
  observeSnapshot(snapshot: HerdrSnapshot): void
  observeLifecycleEvent(event: TerminalLifecycleEvent): void
  forgetTerminal(address: string): void
  subscribeReplySuggestions(
    listener: (state: HerdrReplySuggestionsState) => void,
  ): () => void
  subscribeStepSummary(
    listener: (update: HerdrStepSummaryUpdate) => void,
  ): () => void
  dispose(): void
}

function extractTrailingAssistantTurn(
  state: HerdrTranscriptState<Message>,
): { messageId: string; text: string } | null {
  const turns = state.canonicalTurns
  if (turns && turns.length > 0) {
    const last = turns[turns.length - 1]!
    if (last.message.role !== 'assistant') return null
    const text = last.message.text.trim()
    if (!text) return null
    return { messageId: last.id, text }
  }
  const lastMsg = state.messages[state.messages.length - 1]
  if (lastMsg?.role !== 'assistant') return null
  const text = lastMsg.text.trim()
  if (!text) return null
  return { messageId: lastMsg.id, text }
}

function collectSettledStepGroupJobs(
  terminal: string,
  turns: readonly CanonicalTurn<Message>[],
  terminalWorking: boolean,
): {
  keyByGroupId: Map<string, string>
  jobs: SettledStepGroupJob[]
} {
  const keyByGroupId = new Map<string, string>()
  const jobs: SettledStepGroupJob[] = []
  for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
    const turn = turns[turnIdx]!
    if (turn.message.role !== 'assistant') continue
    const isLiveTrailingTurn = terminalWorking && turnIdx === turns.length - 1
    if (isLiveTrailingTurn) continue
    const context = turn.message.text.trim()
    for (const seg of turn.segments) {
      if (seg.kind !== 'steps') continue
      const group = seg.group
      if (group.runningCount > 0 || group.commandCount === 0) continue
      const tools: MessageToolCall[] = []
      const thinking: string[] = []
      for (const item of group.items) {
        if (item.kind === 'tool') tools.push(item.tool)
        else if (item.text.trim()) thinking.push(item.text)
      }
      if (tools.length === 0) continue
      const normalizedTools = tools.map((tool) => ({
        name: tool.name,
        input: tool.input,
        isError: tool.status === 'error' || Boolean(tool.isError),
      }))
      const segmentKey = computeStepGroupKey(normalizedTools)
      if (!segmentKey) continue
      keyByGroupId.set(group.id, segmentKey)
      jobs.push({
        terminal,
        segmentKey,
        settled: true,
        tools: normalizedTools,
        thinking,
        context,
      })
    }
  }
  return { keyByGroupId, jobs }
}

export function createHerdrIntelligenceServices(params: {
  client: HerdrClient
  transcriptService: HerdrTranscriptService
  agentDir?: string
  userDataDir?: string
  utilityModel?: UtilityModelRunner
}): HerdrIntelligenceService {
  const { client, transcriptService } = params
  const replyListeners = new Set<(state: HerdrReplySuggestionsState) => void>()
  const summaryListeners = new Set<(update: HerdrStepSummaryUpdate) => void>()
  let disposed = false

  const utilityModel =
    params.utilityModel ??
    createDirectUtilityModelRunner({
      agentDir: params.agentDir,
      userDataDir: params.userDataDir,
    })

  const replySuggestionService = new HerdrReplySuggestionService({
    utilityModel,
    readClaudeDimSuggestion: async (address) => {
      try {
        const res = await readStyledScreenSnapshot(client, address)
        return extractClaudeSuggestion(res?.text ?? '')
      } catch {
        return null
      }
    },
    onUpdate: (state) => {
      if (disposed) return
      for (const listener of replyListeners) listener(state)
    },
  })

  const stepSummaryService = new HerdrStepSummaryService({
    userDataDir: params.userDataDir,
    utilityModel,
    onSummaryReady: (update) => {
      if (disposed) return
      for (const listener of summaryListeners) listener(update)
    },
  })

  const findTerminal = (address: string): HerdrTerminal | undefined =>
    client.getSnapshot().terminals.find((t) => t.address === address)

  const enrichTranscript = (
    state: HerdrTranscriptState<Message>,
  ): HerdrTranscriptState<Message> => {
    if (disposed || !state.canonicalTurns?.length) return state
    const terminal = findTerminal(state.terminal)
    const isWorking =
      terminal?.state === 'live' && terminal.status?.state === 'working'
    const { keyByGroupId, jobs } = collectSettledStepGroupJobs(
      state.terminal,
      state.canonicalTurns,
      isWorking,
    )
    if (keyByGroupId.size === 0) return state
    const { summaries } = stepSummaryService.resolveBatch(jobs, true)
    let changed = false
    const nextTurns = state.canonicalTurns.map((turn) => {
      let turnChanged = false
      const nextSegments = turn.segments.map((seg) => {
        if (seg.kind !== 'steps') return seg
        const segmentKey = keyByGroupId.get(seg.group.id)
        if (!segmentKey) return seg
        const localizedSummary = summaries[segmentKey]
        if (
          seg.group.segmentKey === segmentKey &&
          seg.group.localizedSummary?.en === localizedSummary?.en &&
          seg.group.localizedSummary?.zh === localizedSummary?.zh
        ) {
          return seg
        }
        turnChanged = true
        return {
          ...seg,
          group: {
            ...seg.group,
            segmentKey,
            ...(localizedSummary ? { localizedSummary } : {}),
          },
        }
      })
      if (!turnChanged) return turn
      changed = true
      return { ...turn, segments: nextSegments }
    })
    return changed ? { ...state, canonicalTurns: nextTurns } : state
  }

  const getReplySuggestions = async (
    terminalAddress: string,
  ): Promise<HerdrReplySuggestionsState> => {
    if (disposed) {
      return {
        terminal: terminalAddress,
        turnHash: '',
        chips: [],
        pending: false,
      }
    }
    const terminal = findTerminal(terminalAddress)
    const isIdle =
      terminal?.state === 'live' &&
      terminal.status?.state !== 'working' &&
      terminal.status?.state !== 'blocked'
    if (!terminal || !isIdle) {
      replySuggestionService.cancelTerminal(terminalAddress)
      return {
        terminal: terminalAddress,
        turnHash: '',
        chips: [],
        pending: false,
      }
    }
    let state: HerdrTranscriptState<Message>
    try {
      state = await transcriptService.getTranscript(terminalAddress, false)
    } catch {
      return {
        terminal: terminalAddress,
        turnHash: '',
        chips: [],
        pending: false,
      }
    }
    const trailing = extractTrailingAssistantTurn(state)
    if (!trailing) {
      replySuggestionService.cancelTerminal(terminalAddress)
      return {
        terminal: terminalAddress,
        turnHash: '',
        chips: [],
        pending: false,
      }
    }
    const engine =
      normalizeHerdrEngine(state.binding.engine) ??
      normalizeHerdrEngine(terminal.status?.app) ??
      normalizeHerdrEngine(terminal.engine) ??
      'agent'
    return replySuggestionService.resolveForTurn({
      terminal: terminalAddress,
      engine,
      isIdle: true,
      messageId: trailing.messageId,
      assistantText: trailing.text,
    })
  }

  const getStepSummaries = (
    _terminal: string,
    keys: readonly string[],
  ): HerdrStepSummariesResult => stepSummaryService.getStatusForKeys(keys)

  const observeSnapshot = (snapshot: HerdrSnapshot): void => {
    if (disposed) return
    for (const terminal of snapshot.terminals) {
      const state = terminal.status?.state
      if (
        terminal.state !== 'live' ||
        state === 'working' ||
        state === 'blocked'
      ) {
        replySuggestionService.cancelTerminal(terminal.address)
      }
    }
  }

  const observeLifecycleEvent = (event: TerminalLifecycleEvent): void => {
    if (disposed) return
    if (event.type === 'terminal_removed') {
      replySuggestionService.cancelTerminal(event.address)
      return
    }
    if (
      event.type === 'phase_changed' &&
      (event.phase === 'working' ||
        event.phase === 'awaiting_approval' ||
        event.phase === 'blocked_startup' ||
        event.phase === 'exited' ||
        event.phase === 'sleeping' ||
        event.phase === 'bare_shell')
    ) {
      replySuggestionService.cancelTerminal(event.address)
      return
    }
    if (event.type === 'snapshot_reconciled') {
      observeSnapshot(event.snapshot)
    }
  }

  return {
    replySuggestionService,
    stepSummaryService,
    enrichTranscript,
    getReplySuggestions,
    getStepSummaries,
    observeSnapshot,
    observeLifecycleEvent,
    forgetTerminal(address: string) {
      replySuggestionService.cancelTerminal(address)
    },
    subscribeReplySuggestions(listener) {
      if (disposed) return () => {}
      replyListeners.add(listener)
      return () => {
        replyListeners.delete(listener)
      }
    },
    subscribeStepSummary(listener) {
      if (disposed) return () => {}
      summaryListeners.add(listener)
      return () => {
        summaryListeners.delete(listener)
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      replyListeners.clear()
      summaryListeners.clear()
      replySuggestionService.dispose()
      stepSummaryService.dispose()
    },
  }
}
