/** Stateless transcript loading, background refresh, and earlier pagination for `HerdrTranscriptService`. */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { resolveSessionBinding } from './binding.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  identityClaimFromBinding,
  resolveSessionIdentity,
  shouldUpgradeSessionIdentity,
} from './session-identity.ts'
import { settleParsedTranscript } from './subagent-transcript.ts'
import { sanitizeTranscriptError } from './transcript-byte-io.ts'
import { projectTranscriptStateForTerminal } from './transcript-projection.ts'
import {
  buildCommittedTranscriptMeta,
  createServiceSlashEchoTracker,
  type HerdrTranscriptServiceOptions,
  persistAutoSessionLabel,
  resolveActiveTerminalBinding,
  resolveBindingForLoad,
  resolveTranscriptTimingOptions,
  resumePausedWatchedAddresses,
  validateManualBinding,
} from './transcript-store/binding-load.ts'
import { withTerminalTranscriptIO } from './transcript-store/io.ts'
import {
  bindingKeyOf,
  emptyBindingState,
  failedBindingState,
  isReusableTranscriptCache,
  manualBindingKeyOf,
  parsedToTranscriptState,
  stateSignature,
  terminalBindingSignature,
  toBindingTerminal,
} from './transcript-store/state.ts'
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

export {
  buildCommittedTranscriptMeta,
  createServiceSlashEchoTracker,
  type HerdrTranscriptServiceOptions,
  persistAutoSessionLabel,
  resolveActiveTerminalBinding,
  resolveBindingForLoad,
  resolveTranscriptTimingOptions,
  resumePausedWatchedAddresses,
  validateManualBinding,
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
  const { terminal, binding, cached, manualKey } = input
  const io = withTerminalTranscriptIO(toBindingTerminal(terminal), input.io)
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

/** Re-checks live runtime proofs during background cache refresh for `/resume` switches. */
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

/** Runs a stateless background refresh against a cached transcript entry. */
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
  if (isAborted() || getCurrentCached() !== cached) return null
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
    fetchVelaMessages,
    isDisposed,
    getCurrent,
  } = input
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

/**
 * Orchestrates `HerdrTranscriptService.getTranscript`: reusable cache fast path
 * + background refresh, in-flight deduplication, and foreground load tracking.
 */
export async function runServiceGetTranscript(input: {
  address: string
  watch: boolean
  fresh: boolean
  isDisposed: () => boolean
  markDesiredWatch: () => number
  isWatchStillDesired: (gen?: number) => boolean
  isWatched: () => boolean
  findTerminal: () => HerdrTerminal | undefined
  getCached: () => TranscriptCacheEntry | undefined
  getManual: () => ManualBinding | undefined
  inFlightLoads: Map<string, Promise<HerdrTranscriptState<Message>>>
  lastEmittedSig: Map<string, string>
  applyEcho: (
    entry: Pick<TranscriptCacheEntry, 'bindingKey' | 'workspaceCwd'>,
    state: HerdrTranscriptState<Message>,
  ) => HerdrTranscriptState<Message>
  ensureWatched: (
    terminal: HerdrTerminal,
    binding: SessionBinding,
    state: HerdrTranscriptState<Message>,
  ) => void
  touchCache: (entry: TranscriptCacheEntry) => void
  refreshCachedInBackground: (bindingKey: string, allowRebind: boolean) => void
  loadFresh: (
    watchMode: 'start' | 'none',
    expectedWatchGen?: number,
    forceRebind?: boolean,
  ) => Promise<HerdrTranscriptState<Message>>
}): Promise<HerdrTranscriptState<Message>> {
  const { address, watch, fresh } = input
  const expectedWatchGen =
    watch && !input.isDisposed() ? input.markDesiredWatch() : undefined
  if (!input.isDisposed() && !fresh) {
    const terminal = input.findTerminal()
    const cached = input.getCached()
    if (
      terminal &&
      cached &&
      isReusableTranscriptCache(terminal, cached, input.getManual())
    ) {
      const viewState = input.applyEcho(cached, cached.state)
      if (watch) {
        input.ensureWatched(terminal, cached.binding, cached.state)
        input.lastEmittedSig.set(address, stateSignature(viewState))
      }
      input.touchCache(cached)
      input.refreshCachedInBackground(
        cached.bindingKey,
        watch || input.isWatched(),
      )
      return viewState
    }
  }
  const existingLoad = !fresh ? input.inFlightLoads.get(address) : undefined
  if (existingLoad) {
    const state = await existingLoad
    if (watch && input.isWatchStillDesired(expectedWatchGen)) {
      const terminal = input.findTerminal()
      const cached = input.getCached()
      if (terminal && cached) {
        input.ensureWatched(terminal, cached.binding, state)
      }
    }
    if (watch) input.lastEmittedSig.set(address, stateSignature(state))
    return state
  }
  const promise = input.loadFresh(
    watch ? 'start' : 'none',
    expectedWatchGen,
    watch || !fresh,
  )
  input.inFlightLoads.set(address, promise)
  try {
    const state = await promise
    if (watch) input.lastEmittedSig.set(address, stateSignature(state))
    return state
  } finally {
    if (input.inFlightLoads.get(address) === promise) {
      input.inFlightLoads.delete(address)
    }
  }
}

/**
 * Orchestrates `HerdrTranscriptService.loadEarlier` with per-binding Vela RPC
 * deduplication, cache touch, slash-echo projection, emit, and earlier prefetch.
 */
export async function runServiceLoadEarlier(input: {
  address: string
  cached: TranscriptCacheEntry
  terminal: HerdrTerminal | undefined
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
  inFlightVelaEarlier: Map<string, InFlightEarlierEntry>
  isDisposed: () => boolean
  getCurrent: () => TranscriptCacheEntry | undefined
  touchCache: (entry: TranscriptCacheEntry) => void
  applyEcho: (
    entry: TranscriptCacheEntry,
    state: HerdrTranscriptState<Message>,
  ) => HerdrTranscriptState<Message>
  emitIfChanged: (state: HerdrTranscriptState<Message>) => void
  schedulePrefetchNow: () => void
}): Promise<HerdrTranscriptState<Message>> {
  const { address, cached, inFlightVelaEarlier } = input
  const isVela = cached.binding.kind === 'vela-rpc'
  const existing = isVela ? inFlightVelaEarlier.get(address) : undefined
  if (existing?.bindingKey === cached.bindingKey) return existing.promise
  const promise = executeLoadEarlier({
    address,
    cached,
    terminal: input.terminal,
    io: input.io,
    fetchVelaMessages: input.fetchVelaMessages,
    isDisposed: input.isDisposed,
    getCurrent: input.getCurrent,
  }).then((result) => {
    if (input.isDisposed() || !result.committed || !result.entry) {
      return result.state
    }
    input.touchCache(result.entry)
    const viewState = input.applyEcho(result.entry, result.state)
    input.emitIfChanged(viewState)
    if (result.scheduleFilePrefetch) input.schedulePrefetchNow()
    return viewState
  })
  if (!isVela) return promise
  const entry = { bindingKey: cached.bindingKey, promise }
  inFlightVelaEarlier.set(address, entry)
  return promise.finally(() => {
    if (inFlightVelaEarlier.get(address) === entry) {
      inFlightVelaEarlier.delete(address)
    }
  })
}
