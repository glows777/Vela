/**
 * Subdomain wiring for Herdr background intelligence (direct `~/.vela` utility
 * model, all-engine ReplyChips, settled collapsed step-group LLM summaries,
 * and cross-5-engine `afterturn` skill auto-extraction).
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
  type SkillExtractionSettings,
  type SkillExtractionSnapshot,
  type SkillSuggestionActionResult,
  type SkillSuggestionUpdate,
} from '../../shared/herdr.ts'
import type { CanonicalTurn } from '../../shared/herdr-canonical.ts'
import { loadPreferences } from '../preferences.ts'
import { readStyledScreenSnapshot } from './attach-snapshot.ts'
import type { HerdrClient } from './client.ts'
import { HerdrReplySuggestionService } from './reply-suggestions.ts'
import { HerdrSkillExtractionService } from './skill-extraction-service.ts'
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

const DEFAULT_SKILL_EXTRACTION_DEBOUNCE_MS = 1_500
const DEFAULT_SKILL_EXTRACTION_REMOTE_COOLDOWN_MS = 15_000
const SKILL_EXTRACTION_ENGINES = new Set([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])

export type HerdrIntelligenceSubscriptions = {
  subscribeReplySuggestions(
    listener: (state: HerdrReplySuggestionsState) => void,
  ): () => void
  subscribeStepSummary(
    listener: (update: HerdrStepSummaryUpdate) => void,
  ): () => void
  subscribeSkillSuggestion(
    listener: (update: SkillSuggestionUpdate) => void,
  ): () => void
}

export type HerdrIntelligenceService = HerdrIntelligenceSubscriptions & {
  readonly replySuggestionService: HerdrReplySuggestionService
  readonly stepSummaryService: HerdrStepSummaryService
  readonly skillExtractionService: HerdrSkillExtractionService
  enrichTranscript(
    state: HerdrTranscriptState<Message>,
  ): HerdrTranscriptState<Message>
  getReplySuggestions(terminal: string): Promise<HerdrReplySuggestionsState>
  getStepSummaries(
    terminal: string,
    keys: readonly string[],
  ): HerdrStepSummariesResult
  getSkillSuggestions(terminal: string): SkillExtractionSnapshot
  acceptSkillSuggestion(
    terminal: string,
    id: string,
  ): SkillSuggestionActionResult
  dismissSkillSuggestion(
    terminal: string,
    id: string,
  ): SkillSuggestionActionResult
  observeSnapshot(snapshot: HerdrSnapshot): void
  observeLifecycleEvent(event: TerminalLifecycleEvent): void
  forgetTerminal(address: string): void
  dispose(): void
}

function isSubagentTerminal(terminal: HerdrTerminal): boolean {
  return (
    Boolean(terminal.parent) ||
    Boolean(terminal.labels['vela.subagent']) ||
    terminal.labels['vela.role'] === 'subagent'
  )
}

function resolveTerminalAgentEngine(terminal: HerdrTerminal): string | null {
  const engine =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine)
  return engine && SKILL_EXTRACTION_ENGINES.has(engine) ? engine : null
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

function extractSessionKeyFromTranscript(
  state: HerdrTranscriptState<Message>,
): string | null {
  if (
    (state.binding.kind === 'file' || state.binding.kind === 'vela-rpc') &&
    state.binding.sessionId
  ) {
    return `${state.binding.engine}:${state.binding.sessionId}`
  }
  return null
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
  home?: string
  env?: Record<string, string | undefined>
  utilityModel?: UtilityModelRunner
  getSkillExtractionSettings?: () => Partial<SkillExtractionSettings>
  skillExtractionDebounceMs?: number
  skillExtractionRemoteCooldownMs?: number
  now?: () => number
}): HerdrIntelligenceService {
  const { client, transcriptService } = params
  const now = params.now ?? (() => Date.now())
  const skillDebounceMs = Math.max(
    0,
    params.skillExtractionDebounceMs ?? DEFAULT_SKILL_EXTRACTION_DEBOUNCE_MS,
  )
  const skillRemoteCooldownMs = Math.max(
    0,
    params.skillExtractionRemoteCooldownMs ??
      DEFAULT_SKILL_EXTRACTION_REMOTE_COOLDOWN_MS,
  )
  const replyListeners = new Set<(state: HerdrReplySuggestionsState) => void>()
  const summaryListeners = new Set<(update: HerdrStepSummaryUpdate) => void>()
  const skillSuggestionListeners = new Set<
    (update: SkillSuggestionUpdate) => void
  >()
  const pendingSkillTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const inFlightSkillTerminals = new Set<string>()
  const lastRemoteTranscriptFetchMs = new Map<string, number>()
  const lastSessionKeyByTerminal = new Map<string, string>()
  let disposed = false

  const utilityModel =
    params.utilityModel ??
    createDirectUtilityModelRunner({
      agentDir: params.agentDir,
      userDataDir: params.userDataDir,
      env: params.env,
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

  const skillExtractionService = new HerdrSkillExtractionService({
    userDataDir: params.userDataDir,
    utilityModel,
    now,
    getSettings:
      params.getSkillExtractionSettings ??
      (() => {
        try {
          const prefs = loadPreferences(params.userDataDir ?? params.agentDir)
          return {
            enabled: prefs.skillExtractionEnabled !== false,
            ...(prefs.skillExtractionMinToolCalls !== undefined
              ? { minToolCalls: prefs.skillExtractionMinToolCalls }
              : {}),
            autoSave: prefs.skillExtractionAutoSave === true,
          }
        } catch {
          return {}
        }
      }),
    installerOptions: {
      home: params.home,
      env: params.env,
      velaAgentDir: params.agentDir,
    },
    onSuggestionUpdate: (update) => {
      if (disposed) return
      for (const listener of skillSuggestionListeners) listener(update)
    },
  })

  const findTerminal = (address: string): HerdrTerminal | undefined =>
    client.getSnapshot().terminals.find((t) => t.address === address)

  const cancelScheduledSkillExtraction = (address: string): void => {
    const timer = pendingSkillTimers.get(address)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingSkillTimers.delete(address)
    }
  }

  const resolveSessionKeyForTerminal = (address: string): string => {
    const cachedBinding = transcriptService.getCachedBinding(address)
    if (
      cachedBinding &&
      (cachedBinding.kind === 'file' || cachedBinding.kind === 'vela-rpc') &&
      cachedBinding.sessionId
    ) {
      const key = `${cachedBinding.engine}:${cachedBinding.sessionId}`
      lastSessionKeyByTerminal.set(address, key)
      return key
    }
    return lastSessionKeyByTerminal.get(address) ?? ''
  }

  const runSkillExtractionForTerminal = async (
    address: string,
    turnNumber: number,
  ): Promise<void> => {
    if (disposed || inFlightSkillTerminals.has(address)) return
    const terminal = findTerminal(address)
    if (
      terminal?.state !== 'live' ||
      terminal.status?.state === 'working' ||
      terminal.status?.state === 'blocked' ||
      isSubagentTerminal(terminal) ||
      !resolveTerminalAgentEngine(terminal)
    ) {
      return
    }

    const knownSessionKey = resolveSessionKeyForTerminal(address) || undefined
    if (!skillExtractionService.canEvaluate(knownSessionKey)) {
      return
    }

    inFlightSkillTerminals.add(address)
    try {
      const isWatched = transcriptService.isWatched?.(address) === true
      let state = isWatched
        ? transcriptService.getCachedTranscript(address)
        : null
      if (!state || state.messages.length === 0) {
        if (terminal.machine !== null) {
          const lastFetch = lastRemoteTranscriptFetchMs.get(address) ?? 0
          if (now() - lastFetch < skillRemoteCooldownMs) {
            return
          }
          lastRemoteTranscriptFetchMs.set(address, now())
        }
        try {
          state = await transcriptService.getTranscript(
            address,
            false,
            !isWatched,
          )
        } catch {
          return
        }
      }
      if (disposed || !state || state.messages.length === 0) return

      // Re-verify terminal is still live & idle after async transcript fetch
      // so a removed/restarted terminal never poisons lastSessionKeyByTerminal.
      const latestTerminal = findTerminal(address)
      if (
        latestTerminal?.state !== 'live' ||
        latestTerminal.status?.state === 'working' ||
        latestTerminal.status?.state === 'blocked'
      ) {
        return
      }

      const sessionKey =
        extractSessionKeyFromTranscript(state) ??
        lastSessionKeyByTerminal.get(address) ??
        `terminal:${address}`
      lastSessionKeyByTerminal.set(address, sessionKey)

      const trailing = extractTrailingAssistantTurn(state)
      const turnId = trailing?.messageId ?? `turn-${turnNumber}`

      await skillExtractionService.analyzeTurn({
        terminal: address,
        sessionKey,
        turnId,
        messages: state.messages,
        isAgent: true,
        isSubagent: false,
      })
    } finally {
      inFlightSkillTerminals.delete(address)
    }
  }

  const scheduleSkillExtraction = (
    address: string,
    turnNumber: number,
  ): void => {
    if (disposed) return
    cancelScheduledSkillExtraction(address)
    const timer = setTimeout(() => {
      pendingSkillTimers.delete(address)
      void runSkillExtractionForTerminal(address, turnNumber)
    }, skillDebounceMs)
    timer.unref?.()
    pendingSkillTimers.set(address, timer)
  }

  const enrichTranscript = (
    state: HerdrTranscriptState<Message>,
  ): HerdrTranscriptState<Message> => {
    if (disposed) return state
    const sessionKey = extractSessionKeyFromTranscript(state)
    if (sessionKey) {
      lastSessionKeyByTerminal.set(state.terminal, sessionKey)
    }
    if (!state.canonicalTurns?.length) return state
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

  const getSkillSuggestions = (terminal: string): SkillExtractionSnapshot => {
    if (disposed) {
      return {
        terminal,
        sessionKey: '',
        silenced: false,
        quietUntilMs: 0,
        suggestions: [],
      }
    }
    const sessionKey = resolveSessionKeyForTerminal(terminal)
    return skillExtractionService.getSnapshot(terminal, sessionKey || undefined)
  }

  const acceptSkillSuggestion = (
    terminal: string,
    id: string,
  ): SkillSuggestionActionResult => {
    if (disposed) {
      return { ok: false, error: 'Herdr intelligence service is disposed.' }
    }
    const sessionKey = resolveSessionKeyForTerminal(terminal) || undefined
    return skillExtractionService.acceptSuggestion(id, {
      terminal,
      sessionKey,
    })
  }

  const dismissSkillSuggestion = (
    terminal: string,
    id: string,
  ): SkillSuggestionActionResult => {
    if (disposed) {
      return { ok: false, error: 'Herdr intelligence service is disposed.' }
    }
    const sessionKey = resolveSessionKeyForTerminal(terminal) || undefined
    return skillExtractionService.dismissSuggestion(id, {
      terminal,
      sessionKey,
    })
  }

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
        cancelScheduledSkillExtraction(terminal.address)
      }
    }
  }

  const observeLifecycleEvent = (event: TerminalLifecycleEvent): void => {
    if (disposed) return
    if (event.type === 'terminal_removed') {
      replySuggestionService.cancelTerminal(event.address)
      cancelScheduledSkillExtraction(event.address)
      lastRemoteTranscriptFetchMs.delete(event.address)
      lastSessionKeyByTerminal.delete(event.address)
      return
    }
    if (event.type === 'phase_changed') {
      if (
        event.phase === 'working' ||
        event.phase === 'awaiting_approval' ||
        event.phase === 'blocked_startup' ||
        event.phase === 'exited' ||
        event.phase === 'sleeping' ||
        event.phase === 'bare_shell'
      ) {
        replySuggestionService.cancelTerminal(event.address)
        cancelScheduledSkillExtraction(event.address)
        return
      }
      if (
        event.previousPhase === 'working' &&
        event.phase === 'idle' &&
        !event.isBaseline
      ) {
        const terminal = event.current.raw ?? findTerminal(event.address)
        if (
          terminal &&
          terminal.state === 'live' &&
          !isSubagentTerminal(terminal) &&
          resolveTerminalAgentEngine(terminal) &&
          skillExtractionService.canEvaluate(
            resolveSessionKeyForTerminal(event.address) || undefined,
          )
        ) {
          scheduleSkillExtraction(event.address, event.current.turn)
        }
      }
      return
    }
    if (event.type === 'snapshot_reconciled') {
      observeSnapshot(event.snapshot)
    }
  }

  return {
    replySuggestionService,
    stepSummaryService,
    skillExtractionService,
    enrichTranscript,
    getReplySuggestions,
    getStepSummaries,
    getSkillSuggestions,
    acceptSkillSuggestion,
    dismissSkillSuggestion,
    observeSnapshot,
    observeLifecycleEvent,
    forgetTerminal(address: string) {
      replySuggestionService.cancelTerminal(address)
      cancelScheduledSkillExtraction(address)
      lastRemoteTranscriptFetchMs.delete(address)
      lastSessionKeyByTerminal.delete(address)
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
    subscribeSkillSuggestion(listener) {
      if (disposed) return () => {}
      skillSuggestionListeners.add(listener)
      return () => {
        skillSuggestionListeners.delete(listener)
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const timer of pendingSkillTimers.values()) clearTimeout(timer)
      pendingSkillTimers.clear()
      inFlightSkillTerminals.clear()
      lastRemoteTranscriptFetchMs.clear()
      lastSessionKeyByTerminal.clear()
      replyListeners.clear()
      summaryListeners.clear()
      skillSuggestionListeners.clear()
      replySuggestionService.dispose()
      stepSummaryService.dispose()
      skillExtractionService.dispose()
    },
  }
}
