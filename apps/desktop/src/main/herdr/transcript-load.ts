/**
 * Stateless transcript loading, binding resolution, auto-label persistence,
 * background refresh, manual binding validation, and earlier pagination.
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
import { settleParsedTranscript } from './subagent-transcript.ts'
import { projectTranscriptStateForTerminal } from './transcript-projection.ts'
import {
  resolveAllowedTranscriptPath,
  withTerminalTranscriptIO,
} from './transcript-store/io.ts'
import {
  bindingKeyOf,
  buildResolvedActiveBinding,
  emptyBindingState,
  failedBindingState,
  isReusableTranscriptCache,
  manualBindingKeyOf,
  parsedToTranscriptState,
  type ResolvedActiveBinding,
  terminalBindingSignature,
  toBindingTerminal,
} from './transcript-store/state.ts'
import { sanitizeTranscriptError } from './transcript-store/types.ts'
import {
  createTranscriptTailReader,
  type TranscriptTailReader,
} from './transcript-tail.ts'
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

type BindInput = {
  terminal: HerdrTerminal
  cached: TranscriptCacheEntry | undefined
  manual: ManualBinding | undefined
  io: TranscriptIO
  labelFn?: HerdrClient['label']
  persisted?: Set<string>
}

type LoadDeps = {
  io: TranscriptIO
  pageSize?: number
  fetchVelaMessages?: VelaMessagesFetcher
  getSessionTitle?: (address: string) => string | undefined
}

const identityFor = (t: HerdrTerminal, b: SessionBinding) => {
  const claim = identityClaimFromBinding(t, b)
  return claim
    ? resolveSessionIdentity([claim], {
        currentVelaSessionLabel: t.labels['vela.session'],
      })
    : null
}

/** Best-effort unconditional write-through of `vela.session=<engine>:id:<sessionId>`. */
export function persistAutoSessionLabel(input: {
  terminal: HerdrTerminal
  binding: SessionBinding
  labelFn?: HerdrClient['label']
  persisted: Set<string>
  hasManualOverride?: boolean
}): void {
  void ensurePersistedSessionIdentity({
    terminal: input.terminal,
    identity: identityFor(input.terminal, input.binding),
    hasManualOverride: input.hasManualOverride,
    labelFn: input.labelFn,
    persisted: input.persisted,
  })
}

async function resolveOrReuse(
  input: BindInput,
  reusable: boolean,
  persistOnManual: boolean,
): Promise<{ binding: SessionBinding; reused: boolean }> {
  const { terminal, cached, manual, io } = input
  let binding: SessionBinding
  if (reusable) binding = cached!.binding
  else {
    const res = await resolveSessionBinding({
      terminal: toBindingTerminal(terminal),
      io,
      manual: manual ?? null,
    })
    binding =
      terminal.state !== 'live' &&
      !manual &&
      res.kind === 'unbound' &&
      res.reason === 'no_session_proof' &&
      cached &&
      cached.manualKey === null &&
      (cached.binding.kind === 'file' || cached.binding.kind === 'vela-rpc') &&
      cached.binding.engine === res.engine &&
      !shouldUpgradeSessionIdentity(identityFor(terminal, cached.binding), null)
        ? cached.binding
        : res
  }
  if (input.labelFn && (persistOnManual || !manual)) {
    persistAutoSessionLabel({
      terminal,
      binding,
      labelFn: input.labelFn,
      persisted: input.persisted ?? new Set(),
      hasManualOverride: Boolean(manual),
    })
  }
  return { binding, reused: reusable }
}

export const resolveBindingForLoad = (
  input: BindInput & {
    watchMode: 'start' | 'refresh' | 'none'
    forceRebind: boolean
  },
) =>
  resolveOrReuse(
    input,
    (input.watchMode === 'refresh' || input.watchMode === 'none') &&
      !input.forceRebind &&
      isReusableTranscriptCache(input.terminal, input.cached, input.manual),
    true,
  )

export async function resolveActiveTerminalBinding(
  input: BindInput,
): Promise<ResolvedActiveBinding> {
  const reusable = Boolean(
    (input.cached?.binding.kind === 'file' ||
      input.cached?.binding.kind === 'vela-rpc') &&
      input.cached.bindingSig === terminalBindingSignature(input.terminal) &&
      input.cached.manualKey === manualBindingKeyOf(input.manual),
  )
  const { binding } = await resolveOrReuse(input, reusable, false)
  return buildResolvedActiveBinding(
    input.terminal,
    binding,
    input.cached,
    input.io,
  )
}

export function buildCommittedTranscriptMeta(
  state: HerdrTranscriptState<Message>,
) {
  const msgs = state.messages.some((m) =>
    m.id.startsWith(HERDR_SLASH_ECHO_PREFIX),
  )
    ? state.messages.filter((m) => !m.id.startsWith(HERDR_SLASH_ECHO_PREFIX))
    : state.messages
  const last = msgs.at(-1)
  return {
    totalLines: state.totalLines,
    lastMessageId: last?.id ?? null,
    lastMessageRole: last?.role ?? null,
    awaitingReply: isTranscriptAwaitingReply(
      msgs === state.messages ? state : { ...state, messages: msgs },
    ),
    lastAssistantText: extractLastAssistantText(msgs),
  }
}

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
  if (engine !== 'vela' && !isTranscriptEngine(engine))
    throw new Error(`Cannot bind transcript for engine: ${engine}`)
  if (engine === 'vela') {
    if (!isValidVelaSessionId(sessionId))
      throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
    if (path && path !== sessionId)
      throw new TypeError(`Invalid transcript path for vela: ${path}`)
    return { engine: 'vela', sessionId }
  }
  if (!isValidSessionId(sessionId))
    throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
  resolveAllowedTranscriptPath(
    engine,
    path,
    terminal.machine,
    withTerminalTranscriptIO(toBindingTerminal(terminal), io),
  )
  return { engine, sessionId, path }
}

/** Loads transcript state for `binding` and builds the next `TranscriptCacheEntry`. */
export async function loadTranscriptForBinding(
  input: LoadDeps & {
    terminal: HerdrTerminal
    binding: SessionBinding
    cached?: TranscriptCacheEntry
    getCached?: () => TranscriptCacheEntry | undefined
    manualKey: string | null
  },
): Promise<{
  state: HerdrTranscriptState<Message>
  entry: TranscriptCacheEntry
}> {
  const { terminal, binding, cached, manualKey } = input
  const io = withTerminalTranscriptIO(toBindingTerminal(terminal), input.io)
  const address = terminal.address
  const key = bindingKeyOf(binding)
  const bindingSig = terminalBindingSignature(terminal)
  if (cached && cached.bindingKey !== key) cached.reader?.invalidatePrefetch()

  const build = (
    raw: HerdrTranscriptState<Message>,
    extra?: Pick<
      TranscriptCacheEntry,
      'reader' | 'prevCursor' | 'pendingRemoteToolRows'
    >,
  ) => {
    const title = input.getSessionTitle?.(address)
    const state =
      title && !raw.sessionTitle ? { ...raw, sessionTitle: title } : raw
    return {
      state,
      entry: {
        bindingKey: key,
        bindingSig,
        manualKey,
        ...(terminal.cwd ? { workspaceCwd: terminal.cwd } : {}),
        binding,
        ...extra,
        state,
      },
    }
  }

  if (binding.kind === 'unbound' || binding.kind === 'pending')
    return build(emptyBindingState(address, binding))
  if (binding.kind === 'vela-rpc') {
    const loaded = await loadVelaRpcState({
      address,
      terminal,
      binding,
      io,
      fetchVelaMessages: input.fetchVelaMessages,
      getCached: () => {
        const latest = input.getCached ? input.getCached() : cached
        return latest?.bindingKey === key ? latest : undefined
      },
    })
    return build(loaded.state, {
      prevCursor: loaded.prevCursor,
      pendingRemoteToolRows: loaded.pendingRemoteToolRows,
    })
  }

  const cachedReader = cached?.bindingKey === key ? cached.reader : undefined
  const reader =
    cachedReader ??
    createTranscriptTailReader({
      binding,
      on: terminal.machine,
      io,
      ...(input.pageSize ? { pageSize: input.pageSize } : {}),
    })
  try {
    const parsed = await settleParsedTranscript(
      cachedReader ? await reader.tail() : await reader.open(),
      binding,
      terminal.machine,
      io,
    )
    return build(
      parsedToTranscriptState(address, binding, parsed, terminal.cwd),
      { reader },
    )
  } catch (err) {
    return build(
      failedBindingState(
        address,
        binding,
        cached?.state,
        sanitizeTranscriptError(err),
      ),
      { reader },
    )
  }
}

/** Runs a stateless background refresh against a cached transcript entry. */
export async function executeBackgroundRefresh(
  input: LoadDeps & {
    expectedBindingKey: string
    terminal: HerdrTerminal | undefined
    cached: TranscriptCacheEntry | undefined
    manual: ManualBinding | undefined
    allowRebind: boolean
    isAborted: () => boolean
    getCurrentCached: () => TranscriptCacheEntry | undefined
  },
) {
  const { terminal, cached, manual, isAborted } = input
  if (
    isAborted() ||
    !terminal ||
    !cached ||
    cached.bindingKey !== input.expectedBindingKey ||
    cached.binding.kind === 'unbound' ||
    cached.binding.kind === 'pending'
  )
    return null
  const io: TranscriptIO = {
    ...input.io,
    readLines: (r) =>
      isAborted()
        ? Promise.resolve({ text: '', first: 1, last: 0, lines: 0 })
        : input.io.readLines(r),
    readLocalFile: (p, m) =>
      isAborted() ? Promise.resolve(null) : input.io.readLocalFile(p, m),
    exec: (r) =>
      isAborted()
        ? Promise.resolve({ code: 1, stdout: '', stderr: '' })
        : input.io.exec(r),
    ...(input.io.readScreen
      ? {
          readScreen: (a) =>
            isAborted() ? Promise.resolve(null) : input.io.readScreen!(a),
        }
      : {}),
  }
  const resolved =
    input.allowRebind && terminal.state === 'live' && !manual
      ? await resolveSessionBinding({
          terminal: toBindingTerminal(terminal),
          io,
          manual: null,
        })
      : cached.binding
  const binding =
    (resolved.kind === 'file' || resolved.kind === 'vela-rpc') &&
    shouldUpgradeSessionIdentity(
      identityFor(terminal, cached.binding),
      identityFor(terminal, resolved),
      {
        bindingSignatureChanged:
          terminalBindingSignature(terminal) !== cached.bindingSig,
        isLive: terminal.state === 'live',
      },
    )
      ? resolved
      : cached.binding
  const bindingKey = bindingKeyOf(binding)
  if (isAborted() || input.getCurrentCached() !== cached) return null
  const loaded = await loadTranscriptForBinding({
    terminal,
    binding,
    cached,
    getCached: input.getCurrentCached,
    manualKey: manualBindingKeyOf(manual),
    io,
    pageSize: input.pageSize,
    fetchVelaMessages: input.fetchVelaMessages,
    getSessionTitle: input.getSessionTitle,
  })
  return {
    binding,
    bindingKey,
    bindingChanged: bindingKey !== cached.bindingKey,
    entry: loaded.entry,
    state: loaded.state,
  }
}

/** Loads an older page for a cached `file` or `vela-rpc` binding and reconciles against latest cache. */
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
  const { address, cached, terminal, isDisposed, getCurrent } = input
  const io = terminal
    ? withTerminalTranscriptIO(toBindingTerminal(terminal), input.io)
    : input.io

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
    } catch (err) {
      failed = true
      state = { ...cached.state, error: sanitizeTranscriptError(err) }
    }
    const cur = getCurrent()
    if (isDisposed() || cur !== cached)
      return { committed: false, state: cur?.state ?? state }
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
    try {
      const page = await fetchVelaRpcEarlierPage({
        terminal,
        binding: cached.binding,
        prevCursor: cached.prevCursor,
        io,
        fetchVelaMessages: input.fetchVelaMessages,
      })
      const cur = isDisposed() ? undefined : getCurrent()
      if (!cur || cur.bindingKey !== cached.bindingKey)
        return { committed: false, state: cur?.state ?? cached.state }
      if (
        cur.prevCursor !== cached.prevCursor ||
        (cur !== cached &&
          !sharesVelaHistoryAnchor(cached.state.messages, cur.state.messages))
      )
        return { committed: false, state: cur.state }
      const merged = applyVelaRpcEarlierPage({
        address,
        binding: cached.binding,
        cached: cur.state,
        pendingRemoteToolRows: cur.pendingRemoteToolRows,
        page,
      })
      const projected = projectTranscriptStateForTerminal(
        merged.state,
        terminal,
      )
      cur.prevCursor = merged.prevCursor
      cur.pendingRemoteToolRows = merged.pendingRemoteToolRows
      cur.state = projected
      return { committed: true, entry: cur, state: projected }
    } catch (err) {
      const cur = isDisposed() ? undefined : getCurrent()
      if (!cur || cur.bindingKey !== cached.bindingKey)
        return { committed: false, state: cur?.state ?? cached.state }
      return {
        committed: false,
        state: {
          ...cur.state,
          error: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }
  return { committed: false, state: cached.state }
}
