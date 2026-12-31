/**
 * Session binding resolution, auto-label persistence, manual binding validation,
 * and service timing/echo helpers shared by `transcript-load.ts` and
 * `transcript-service.ts`. Strictly Electron-free.
 */

import type { Message } from '../../../shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../../shared/herdr.ts'
import { HERDR_SLASH_ECHO_PREFIX } from '../../../shared/herdr-slash-echo.ts'
import {
  type LocalVelaCandidatesLister,
  resolveSessionBinding,
} from '../binding.ts'
import type { HerdrClient } from '../client.ts'
import {
  extractLastAssistantText,
  isTranscriptAwaitingReply,
} from '../live-preview-context.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
  isValidSessionId,
  isValidVelaSessionId,
} from '../parsers/normalize.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from '../parsers/types.ts'
import {
  ensurePersistedSessionIdentity,
  identityClaimFromBinding,
  resolveSessionIdentity,
  shouldUpgradeSessionIdentity,
} from '../session-identity.ts'
import {
  createTranscriptSlashEchoTracker,
  type HerdrSlashEchoTracker,
} from '../slash-echo.ts'
import type { VelaMessagesFetcher } from '../vela-remote.ts'
import { withTerminalTranscriptIO } from './io.ts'
import {
  buildResolvedActiveBinding,
  isReusableTranscriptCache,
  manualBindingKeyOf,
  type ResolvedActiveBinding,
  type TranscriptIdMode,
  terminalBindingSignature,
  toBindingTerminal,
} from './state.ts'

export type HerdrTranscriptServiceOptions = {
  client: Pick<
    HerdrClient,
    'getSnapshot' | 'subscribe' | 'fileRead' | 'machineExec'
  > & {
    label?: HerdrClient['label']
    readScreen?: HerdrClient['readScreen']
    attach?: HerdrClient['attach']
  }
  fetchVelaMessages?: VelaMessagesFetcher
  listLocalVelaCandidates?: LocalVelaCandidatesLister
  homeDir?: string
  agyDataDir?: string
  pageSize?: number
  pendingPollMs?: number
  remoteWorkingPollMs?: number
  prefetchDelayMs?: number
  livePreviewSettlingTtlMs?: number
  sendNudgeDelaysMs?: readonly [number, number]
  missGraceMs?: number
  now?: () => number
  slashEchoWaitMs?: number
  onBindingResolved?: (terminal: HerdrTerminal, binding: SessionBinding) => void
  getSessionTitle?: (address: string) => string | undefined
  io?: TranscriptIO
}

type BindingCacheShape = {
  bindingKey: string
  bindingSig: string
  manualKey: string | null
  workspaceCwd?: string
  binding: SessionBinding
  reader?: { getIdMode(): TranscriptIdMode }
  state: HerdrTranscriptState<Message>
}

export function resolveTranscriptTimingOptions(
  options: HerdrTranscriptServiceOptions,
): {
  pendingPollMs: number
  remoteWorkingPollMs: number
  prefetchDelayMs: number
  sendNudgeDelaysMs: readonly [number, number]
  homeDir: string
  agyDataDir?: string
} {
  return {
    pendingPollMs: Math.max(20, options.pendingPollMs ?? 800),
    remoteWorkingPollMs: Math.max(20, options.remoteWorkingPollMs ?? 800),
    prefetchDelayMs: Math.max(0, options.prefetchDelayMs ?? 80),
    sendNudgeDelaysMs: options.sendNudgeDelaysMs ?? [350, 1200],
    homeDir: options.homeDir ?? '',
    agyDataDir: options.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR,
  }
}

export function resumePausedWatchedAddresses(input: {
  pausedAddresses: Set<string>
  desiredWatched: ReadonlySet<string>
  bumpWatchGen: (address: string) => number
  isValidGen: (address: string, gen: number) => boolean
  load: (address: string, gen: number) => Promise<HerdrTranscriptState<Message>>
  emit: (state: HerdrTranscriptState<Message>) => void
}): void {
  const toResume = [...input.pausedAddresses].filter((address) =>
    input.desiredWatched.has(address),
  )
  input.pausedAddresses.clear()
  for (const address of toResume) {
    const gen = input.bumpWatchGen(address)
    void input
      .load(address, gen)
      .then((state) => {
        if (input.isValidGen(address, gen)) input.emit(state)
      })
      .catch(() => {})
  }
}

export function createServiceSlashEchoTracker<
  TEntry extends BindingCacheShape,
>(input: {
  readScreen: (address: string) => Promise<string | null>
  getCached: (address: string) => TEntry | undefined
  isActive: () => boolean
  emit: (state: HerdrTranscriptState<Message>) => void
  waitMs?: number
}): HerdrSlashEchoTracker {
  const tracker = createTranscriptSlashEchoTracker({
    readScreen: input.readScreen,
    getSnapshot: (address) => {
      const cached = input.getCached(address)
      return cached
        ? {
            bindingKey: cached.bindingKey,
            engine: cached.binding.engine,
            messages: cached.state.messages,
          }
        : null
    },
    onEchoReady: (address) => {
      const cached = input.getCached(address)
      if (input.isActive() && cached) {
        input.emit(
          tracker.applyToState(
            address,
            cached.bindingKey,
            cached.state,
            cached.workspaceCwd,
          ),
        )
      }
    },
    waitMs: input.waitMs,
  })
  return tracker
}

function preserveFinishedCachedBinding(
  terminal: HerdrTerminal,
  resolved: SessionBinding,
  cached: BindingCacheShape | undefined,
  manual: ManualBinding | undefined,
): SessionBinding {
  if (
    terminal.state !== 'live' &&
    !manual &&
    resolved.kind === 'unbound' &&
    resolved.reason === 'no_session_proof' &&
    cached &&
    cached.manualKey === null &&
    (cached.binding.kind === 'file' || cached.binding.kind === 'vela-rpc') &&
    cached.binding.engine === resolved.engine
  ) {
    const currentClaim = identityClaimFromBinding(terminal, cached.binding)
    const currentIdentity = currentClaim
      ? resolveSessionIdentity([currentClaim], {
          currentVelaSessionLabel: terminal.labels['vela.session'],
        })
      : null
    if (!shouldUpgradeSessionIdentity(currentIdentity, null)) {
      return cached.binding
    }
  }
  return resolved
}

/** Best-effort unconditional write-through of `vela.session=<engine>:id:<sessionId>`. */
export function persistAutoSessionLabel(input: {
  terminal: HerdrTerminal
  binding: SessionBinding
  labelFn?: HerdrClient['label']
  persisted: Set<string>
  hasManualOverride?: boolean
}): void {
  const { terminal, binding, labelFn, persisted, hasManualOverride } = input
  const claim = identityClaimFromBinding(terminal, binding)
  const identity = claim
    ? resolveSessionIdentity([claim], {
        currentVelaSessionLabel: terminal.labels['vela.session'],
      })
    : null
  void ensurePersistedSessionIdentity({
    terminal,
    identity,
    hasManualOverride,
    labelFn,
    persisted,
  })
}

/** Resolves the session binding for a full transcript load or refresh, reusing cache when permitted. */
export async function resolveBindingForLoad(input: {
  terminal: HerdrTerminal
  cached: BindingCacheShape | undefined
  manual: ManualBinding | undefined
  watchMode: 'start' | 'refresh' | 'none'
  forceRebind: boolean
  io: TranscriptIO
  labelFn?: HerdrClient['label']
  persisted?: Set<string>
}): Promise<{ binding: SessionBinding; reused: boolean }> {
  const {
    terminal,
    cached,
    manual,
    watchMode,
    forceRebind,
    io,
    labelFn,
    persisted,
  } = input
  const reused =
    (watchMode === 'refresh' || watchMode === 'none') &&
    !forceRebind &&
    isReusableTranscriptCache(terminal, cached, manual)
  const binding = reused
    ? cached!.binding
    : preserveFinishedCachedBinding(
        terminal,
        await resolveSessionBinding({
          terminal: toBindingTerminal(terminal),
          io,
          manual: manual ?? null,
        }),
        cached,
        manual,
      )
  if (labelFn) {
    persistAutoSessionLabel({
      terminal,
      binding,
      labelFn,
      persisted: persisted ?? new Set(),
      hasManualOverride: Boolean(manual),
    })
  }
  return { binding, reused }
}

/** Resolves the currently active binding for a terminal, reusing a fresh cached entry when unchanged. */
export async function resolveActiveTerminalBinding(input: {
  terminal: HerdrTerminal
  cached: BindingCacheShape | undefined
  manual: ManualBinding | undefined
  io: TranscriptIO
  labelFn?: HerdrClient['label']
  persisted?: Set<string>
}): Promise<ResolvedActiveBinding> {
  const { terminal, cached, manual, io, labelFn, persisted } = input
  const reuse =
    (cached?.binding.kind === 'file' || cached?.binding.kind === 'vela-rpc') &&
    cached.bindingSig === terminalBindingSignature(terminal) &&
    cached.manualKey === manualBindingKeyOf(manual)
  const binding = reuse
    ? cached.binding
    : preserveFinishedCachedBinding(
        terminal,
        await resolveSessionBinding({
          terminal: toBindingTerminal(terminal),
          io,
          manual: manual ?? null,
        }),
        cached,
        manual,
      )
  if (labelFn && !manual) {
    persistAutoSessionLabel({
      terminal,
      binding,
      labelFn,
      persisted: persisted ?? new Set(),
    })
  }
  return buildResolvedActiveBinding(terminal, binding, cached, io)
}

/** Builds the committed-transcript snapshot used to settle live terminal previews. */
export function buildCommittedTranscriptMeta(
  state: HerdrTranscriptState<Message>,
) {
  const realMessages = state.messages.some((m) =>
    m.id.startsWith(HERDR_SLASH_ECHO_PREFIX),
  )
    ? state.messages.filter((m) => !m.id.startsWith(HERDR_SLASH_ECHO_PREFIX))
    : state.messages
  const cleanState =
    realMessages === state.messages
      ? state
      : { ...state, messages: realMessages }
  const lastAssistantText = extractLastAssistantText(realMessages)
  const lastMsg = realMessages.at(-1)
  return {
    totalLines: state.totalLines,
    lastMessageId: lastMsg?.id ?? null,
    lastMessageRole: lastMsg?.role ?? null,
    awaitingReply: isTranscriptAwaitingReply(cleanState),
    lastAssistantText,
  }
}

/** Validates and builds a manual transcript binding under the engine's allowed root. */
export function validateManualBinding(input: {
  address: string
  terminal: HerdrTerminal | undefined
  sessionId: string
  path: string
  io: TranscriptIO
}): ManualBinding {
  const { address, terminal, sessionId, path, io } = input
  if (!terminal) throw new Error(`Herdr terminal not found: ${address}`)
  const engine = detectTerminalEngine(toBindingTerminal(terminal))
  if (engine !== 'vela' && !isTranscriptEngine(engine)) {
    throw new Error(`Cannot bind transcript for engine: ${engine}`)
  }
  if (engine === 'vela') {
    if (!isValidVelaSessionId(sessionId)) {
      throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
    }
    if (path && path !== sessionId) {
      throw new TypeError(`Invalid transcript path for vela: ${path}`)
    }
    return { engine: 'vela', sessionId }
  }
  if (!isValidSessionId(sessionId)) {
    throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
  }
  const effectiveIo = withTerminalTranscriptIO(toBindingTerminal(terminal), io)
  const isLocal = effectiveIo.isLocal(terminal.machine)
  assertUnderAllowedRoot(engine, path, effectiveIo.homeDir, {
    agyDataDir: isLocal ? effectiveIo.agyDataDir : undefined,
    codexHome: isLocal ? effectiveIo.codexHome : undefined,
    piSessionDir: isLocal ? effectiveIo.piSessionDir : undefined,
    claudeConfigDir: isLocal ? effectiveIo.claudeConfigDir : undefined,
    verifyLocal: isLocal,
  })
  return { engine, sessionId, path }
}
