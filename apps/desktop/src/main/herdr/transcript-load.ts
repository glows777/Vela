/**
 * Stateless transcript loading, pagination, and manual-binding validation helpers
 * for `HerdrTranscriptService`.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { HERDR_SLASH_ECHO_PREFIX } from '../../shared/herdr-slash-echo.ts'
import {
  type LocalVelaCandidatesLister,
  resolveSessionBinding,
} from './binding.ts'
import type { HerdrClient } from './client.ts'
import {
  extractLastAssistantText,
  isTranscriptAwaitingReply,
} from './live-preview-context.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
  isValidSessionId,
  isValidVelaSessionId,
} from './parsers/normalize.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  ensurePersistedSessionIdentity,
  identityClaimFromBinding,
  resolveSessionIdentity,
  shouldUpgradeSessionIdentity,
} from './session-identity.ts'
import {
  createTranscriptSlashEchoTracker,
  type HerdrSlashEchoTracker,
} from './slash-echo.ts'
import { settleParsedTranscript } from './subagent-transcript.ts'
import { sanitizeTranscriptError } from './transcript-byte-io.ts'
import { projectTranscriptStateForTerminal } from './transcript-projection.ts'
import {
  createTranscriptTailReader,
  type TranscriptTailReader,
} from './transcript-tail.ts'
import {
  bindingKeyOf,
  emptyBindingState,
  failedBindingState,
  isReusableTranscriptCache,
  manualBindingKeyOf,
  parsedToTranscriptState,
  type ResolvedActiveBinding,
  terminalBindingSignature,
  toBindingTerminal,
} from './transcript-watch.ts'
import {
  fetchVelaRpcEarlierPage,
  loadVelaRpcState,
  type VelaMessagesFetcher,
} from './vela-remote.ts'
import {
  applyVelaRpcEarlierPage,
  type RemoteVelaToolRow,
  sharesVelaHistoryAnchor,
} from './vela-rpc-merge.ts'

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

export type InFlightEarlierEntry = {
  bindingKey: string
  promise: Promise<HerdrTranscriptState<Message>>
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

export function createServiceSlashEchoTracker(input: {
  readScreen: (address: string) => Promise<string | null>
  getCached: (address: string) => TranscriptCacheEntry | undefined
  isActive: () => boolean
  emit: (state: HerdrTranscriptState<Message>) => void
  waitMs?: number
}): HerdrSlashEchoTracker {
  const tracker = createTranscriptSlashEchoTracker({
    readScreen: input.readScreen,
    getSnapshot: (address) => {
      const cached = input.getCached(address)
      return cached
        ? { bindingKey: cached.bindingKey, messages: cached.state.messages }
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

export type TranscriptCacheEntry = {
  bindingKey: string
  bindingSig: string
  manualKey: string | null
  workspaceCwd?: string
  binding: SessionBinding
  reader?: TranscriptTailReader
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
  state: HerdrTranscriptState<Message>
}

async function loadFileTranscriptState(input: {
  address: string
  terminal: HerdrTerminal
  binding: Extract<SessionBinding, { kind: 'file' }>
  cachedReader?: TranscriptTailReader
  cachedState?: HerdrTranscriptState<Message>
  io: TranscriptIO
  pageSize?: number
}): Promise<{
  state: HerdrTranscriptState<Message>
  reader: TranscriptTailReader
}> {
  const reader =
    input.cachedReader ??
    createTranscriptTailReader({
      binding: input.binding,
      on: input.terminal.machine,
      io: input.io,
      ...(input.pageSize ? { pageSize: input.pageSize } : {}),
    })
  try {
    const parsed = await settleParsedTranscript(
      input.cachedReader ? await reader.tail() : await reader.open(),
      input.binding,
      input.terminal.machine,
      input.io,
    )
    return {
      state: parsedToTranscriptState(
        input.address,
        input.binding,
        parsed,
        input.terminal.cwd,
      ),
      reader,
    }
  } catch (error) {
    return {
      state: failedBindingState(
        input.address,
        input.binding,
        input.cachedState,
        sanitizeTranscriptError(error),
      ),
      reader,
    }
  }
}

/** Loads transcript state for `binding` and builds the next `TranscriptCacheEntry`. */
export async function loadTranscriptForBinding(input: {
  terminal: HerdrTerminal
  binding: SessionBinding
  cached?: TranscriptCacheEntry
  getCached?: () => TranscriptCacheEntry | undefined
  manualKey: string | null
  io: TranscriptIO
  pageSize?: number
  fetchVelaMessages?: VelaMessagesFetcher
  getSessionTitle?: (address: string) => string | undefined
}): Promise<{
  state: HerdrTranscriptState<Message>
  entry: TranscriptCacheEntry
}> {
  const { terminal, binding, cached, manualKey, io } = input
  const address = terminal.address
  const key = bindingKeyOf(binding)
  const bindingSig = terminalBindingSignature(terminal)
  if (cached && cached.bindingKey !== key) {
    cached.reader?.invalidatePrefetch()
  }

  const build = (
    state: HerdrTranscriptState<Message>,
    extra?: Pick<
      TranscriptCacheEntry,
      'reader' | 'prevCursor' | 'pendingRemoteToolRows'
    >,
  ) => {
    const sessionTitle = input.getSessionTitle?.(address)
    const enriched =
      sessionTitle && !state.sessionTitle ? { ...state, sessionTitle } : state
    return {
      state: enriched,
      entry: {
        bindingKey: key,
        bindingSig,
        manualKey,
        ...(terminal.cwd ? { workspaceCwd: terminal.cwd } : {}),
        binding,
        ...extra,
        state: enriched,
      },
    }
  }

  if (binding.kind === 'unbound' || binding.kind === 'pending') {
    return build(emptyBindingState(address, binding))
  }

  if (binding.kind === 'vela-rpc') {
    const readSameBinding = () => {
      const latest = input.getCached ? input.getCached() : cached
      return latest && latest.bindingKey === key ? latest : undefined
    }
    const loaded = await loadVelaRpcState({
      address,
      terminal,
      binding,
      io,
      fetchVelaMessages: input.fetchVelaMessages,
      getCached: readSameBinding,
    })
    return build(loaded.state, {
      prevCursor: loaded.prevCursor,
      pendingRemoteToolRows: loaded.pendingRemoteToolRows,
    })
  }

  const loaded = await loadFileTranscriptState({
    address,
    terminal,
    binding,
    cachedReader:
      cached && cached.bindingKey === key ? cached.reader : undefined,
    cachedState: cached?.state,
    io,
    pageSize: input.pageSize,
  })
  return build(loaded.state, { reader: loaded.reader })
}

/**
 * Re-checks live runtime proofs during a background cache refresh so in-TUI `/resume`
 * switches rebind cleanly through the canonical `shouldUpgradeSessionIdentity` arbiter
 * without downgrading live proof back to a stale `vela.session` label.
 */
async function resolveLiveBackgroundBinding(input: {
  terminal: HerdrTerminal
  cached: TranscriptCacheEntry
  manual: ManualBinding | undefined
  allowRebind: boolean
  io: TranscriptIO
}): Promise<{
  binding: SessionBinding
  bindingKey: string
  bindingChanged: boolean
}> {
  const { terminal, cached, manual, allowRebind, io } = input
  const resolved =
    allowRebind && terminal.state === 'live' && !manual
      ? await resolveSessionBinding({
          terminal: toBindingTerminal(terminal),
          io,
          manual: null,
        })
      : cached.binding
  const currentClaim = identityClaimFromBinding(terminal, cached.binding)
  const candidateClaim = identityClaimFromBinding(terminal, resolved)
  const currentIdentity = currentClaim
    ? resolveSessionIdentity([currentClaim], {
        currentVelaSessionLabel: terminal.labels['vela.session'],
      })
    : null
  const candidateIdentity = candidateClaim
    ? resolveSessionIdentity([candidateClaim], {
        currentVelaSessionLabel: terminal.labels['vela.session'],
      })
    : null
  const canUpgrade =
    (resolved.kind === 'file' || resolved.kind === 'vela-rpc') &&
    shouldUpgradeSessionIdentity(currentIdentity, candidateIdentity, {
      bindingSignatureChanged:
        terminalBindingSignature(terminal) !== cached.bindingSig,
      isLive: terminal.state === 'live',
    })
  const binding = canUpgrade ? resolved : cached.binding
  const bindingKey = bindingKeyOf(binding)
  return {
    binding,
    bindingKey,
    bindingChanged: bindingKey !== cached.bindingKey,
  }
}

/**
 * Runs a stateless background refresh against a cached transcript entry, re-checking live
 * runtime proofs for `/resume` rebinds without mutating cache or labels before the caller
 * re-validates commit invariants.
 */
export async function executeBackgroundRefresh(input: {
  expectedBindingKey: string
  terminal: HerdrTerminal | undefined
  cached: TranscriptCacheEntry | undefined
  manual: ManualBinding | undefined
  allowRebind: boolean
  io: TranscriptIO
  pageSize?: number
  fetchVelaMessages?: VelaMessagesFetcher
  getSessionTitle?: (address: string) => string | undefined
  isAborted: () => boolean
  getCurrentCached: () => TranscriptCacheEntry | undefined
}): Promise<{
  binding: SessionBinding
  bindingKey: string
  bindingChanged: boolean
  entry: TranscriptCacheEntry
  state: HerdrTranscriptState<Message>
} | null> {
  const {
    expectedBindingKey,
    terminal,
    cached,
    manual,
    allowRebind,
    io,
    pageSize,
    fetchVelaMessages,
    getSessionTitle,
    isAborted,
    getCurrentCached,
  } = input
  if (
    isAborted() ||
    !terminal ||
    !cached ||
    cached.bindingKey !== expectedBindingKey ||
    cached.binding.kind === 'unbound' ||
    cached.binding.kind === 'pending'
  ) {
    return null
  }
  const guardedIo: TranscriptIO = {
    ...io,
    readLines: (req) =>
      isAborted()
        ? Promise.resolve({ text: '', first: 1, last: 0, lines: 0 })
        : io.readLines(req),
    readLocalFile: (path, maxBytes) =>
      isAborted() ? Promise.resolve(null) : io.readLocalFile(path, maxBytes),
    exec: (req) =>
      isAborted()
        ? Promise.resolve({ code: 1, stdout: '', stderr: '' })
        : io.exec(req),
    ...(io.readScreen
      ? {
          readScreen: (addr) =>
            isAborted() ? Promise.resolve(null) : io.readScreen!(addr),
        }
      : {}),
  }
  const { binding, bindingKey, bindingChanged } =
    await resolveLiveBackgroundBinding({
      terminal,
      cached,
      manual,
      allowRebind,
      io: guardedIo,
    })
  if (isAborted() || getCurrentCached() !== cached) {
    return null
  }
  const loaded = await loadTranscriptForBinding({
    terminal,
    binding,
    cached,
    getCached: getCurrentCached,
    manualKey: manualBindingKeyOf(manual),
    io: guardedIo,
    pageSize,
    fetchVelaMessages,
    getSessionTitle,
  })
  return {
    binding,
    bindingKey,
    bindingChanged,
    entry: loaded.entry,
    state: loaded.state,
  }
}

function preserveFinishedCachedBinding(
  terminal: HerdrTerminal,
  resolved: SessionBinding,
  cached: TranscriptCacheEntry | undefined,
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

/** Resolves the session binding for a full transcript load or refresh, reusing cache when permitted. */
export async function resolveBindingForLoad(input: {
  terminal: HerdrTerminal
  cached: TranscriptCacheEntry | undefined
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
  cached: TranscriptCacheEntry | undefined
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
  return {
    terminal,
    binding,
    homeDir: io.homeDir,
    ...(io.agyDataDir ? { agyDataDir: io.agyDataDir } : {}),
  }
}

/**
 * Best-effort unconditional write-through of `vela.session=<engine>:id:<sessionId>`
 * for ANY terminal launch origin (Vela GUI, ProjectRuntime `--bg --keep`, Herdr.app,
 * or external `hc run`) whenever a confirmed P1 / P2 / P4 identity is resolved or
 * switched via in-TUI `/resume`.
 */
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
  assertUnderAllowedRoot(engine, path, io.homeDir, {
    agyDataDir: io.isLocal(terminal.machine) ? io.agyDataDir : undefined,
    verifyLocal: io.isLocal(terminal.machine),
  })
  return { engine, sessionId, path }
}

/** Loads an older page for a cached `file` or `vela-rpc` binding and reconciles against the latest cache entry. */
export async function executeLoadEarlier(input: {
  address: string
  cached: TranscriptCacheEntry
  terminal?: HerdrTerminal
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
  isDisposed: () => boolean
  getCurrent: () => TranscriptCacheEntry | undefined
}): Promise<{
  committed: boolean
  entry?: TranscriptCacheEntry
  state: HerdrTranscriptState<Message>
  scheduleFilePrefetch?: boolean
}> {
  const {
    address,
    cached,
    terminal,
    io,
    fetchVelaMessages,
    isDisposed,
    getCurrent,
  } = input
  if (cached.binding.kind === 'file' && cached.reader) {
    let state: HerdrTranscriptState<Message>
    let failed = false
    try {
      const parsed = await settleParsedTranscript(
        await cached.reader.loadEarlier(),
        cached.binding,
        terminal?.machine ?? null,
        io,
      )
      const base = parsedToTranscriptState(
        address,
        cached.binding,
        parsed,
        terminal?.cwd,
      )
      state = cached.state.sessionTitle
        ? { ...base, sessionTitle: cached.state.sessionTitle }
        : base
    } catch (error) {
      failed = true
      state = {
        ...cached.state,
        error: sanitizeTranscriptError(error),
      }
    }
    const current = getCurrent()
    if (isDisposed() || current !== cached) {
      return { committed: false, state: current?.state ?? state }
    }
    if (failed) return { committed: false, state }
    cached.state = state
    return {
      committed: true,
      entry: cached,
      state,
      scheduleFilePrefetch: state.hasEarlier,
    }
  }
  if (cached.binding.kind === 'vela-rpc' && cached.prevCursor && terminal) {
    const binding = cached.binding
    try {
      const page = await fetchVelaRpcEarlierPage({
        terminal,
        binding,
        prevCursor: cached.prevCursor,
        io,
        fetchVelaMessages,
      })
      if (isDisposed()) return { committed: false, state: cached.state }
      const current = getCurrent()
      if (!current || current.bindingKey !== cached.bindingKey) {
        return { committed: false, state: current?.state ?? cached.state }
      }
      if (
        current.prevCursor !== cached.prevCursor ||
        (current !== cached &&
          !sharesVelaHistoryAnchor(
            cached.state.messages,
            current.state.messages,
          ))
      ) {
        return { committed: false, state: current.state }
      }
      const merged = applyVelaRpcEarlierPage({
        address,
        binding,
        cached: current.state,
        pendingRemoteToolRows: current.pendingRemoteToolRows,
        page,
      })
      const projectedState = projectTranscriptStateForTerminal(
        merged.state,
        terminal,
      )
      current.prevCursor = merged.prevCursor
      current.pendingRemoteToolRows = merged.pendingRemoteToolRows
      current.state = projectedState
      return { committed: true, entry: current, state: projectedState }
    } catch (error) {
      const current = getCurrent()
      if (
        isDisposed() ||
        !current ||
        current.bindingKey !== cached.bindingKey
      ) {
        return { committed: false, state: current?.state ?? cached.state }
      }
      return {
        committed: false,
        state: {
          ...current.state,
          error: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
  return { committed: false, state: cached.state }
}
