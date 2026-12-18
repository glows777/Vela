/**
 * Stateless transcript loading, pagination, and manual-binding validation helpers
 * for `HerdrTranscriptService`.
 */

import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrTerminal,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { LocalVelaCandidatesLister } from './binding.ts'
import type { HerdrClient } from './client.ts'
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
  createTranscriptTailReader,
  type TranscriptTailReader,
} from './transcript-tail.ts'
import {
  bindingKeyOf,
  emptyBindingState,
  failedBindingState,
  parsedToTranscriptState,
  terminalBindingSignature,
  toBindingTerminal,
} from './transcript-watch.ts'
import {
  loadVelaRpcEarlierState,
  loadVelaRpcState,
  type RemoteVelaToolRow,
  type VelaMessagesFetcher,
} from './vela-remote.ts'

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
  livePreviewPollMs?: number
  livePreviewStyledPollMs?: number
  livePreviewSettlingTtlMs?: number
  sendNudgeDelaysMs?: readonly [number, number]
  onBindingResolved?: (terminal: HerdrTerminal, binding: SessionBinding) => void
  getSessionTitle?: (address: string) => string | undefined
  io?: TranscriptIO
}

export type TranscriptCacheEntry = {
  bindingKey: string
  bindingSig: string
  manualKey: string | null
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
    const parsed = input.cachedReader
      ? await reader.tail()
      : await reader.open()
    return {
      state: parsedToTranscriptState(input.address, input.binding, parsed),
      reader,
    }
  } catch (error) {
    return {
      state: failedBindingState(
        input.address,
        input.binding,
        input.cachedState,
        error,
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
    const loaded = await loadVelaRpcState({
      address,
      terminal,
      binding,
      io,
      fetchVelaMessages: input.fetchVelaMessages,
      cachedState: cached?.state,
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

/** Best-effort persist `vela.session` once when a GUI-launched `codex`/`agy` terminal binds via FD/lock. */
export function persistAutoSessionLabel(input: {
  terminal: HerdrTerminal
  binding: SessionBinding
  labelFn?: HerdrClient['label']
  persisted: Set<string>
}): void {
  const { terminal, binding, labelFn, persisted } = input
  if (
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] !== '1' ||
    terminal.labels['vela.session'] ||
    binding.kind !== 'file' ||
    (binding.engine !== 'codex' && binding.engine !== 'agy') ||
    (binding.source !== 'pid' && binding.source !== 'lock') ||
    typeof labelFn !== 'function'
  ) {
    return
  }
  const key = `${terminal.address}:${binding.engine}:${binding.sessionId}`
  if (persisted.has(key)) return
  persisted.add(key)
  void labelFn(terminal.address, {
    'vela.session': `${binding.engine}:id:${binding.sessionId}`,
  }).catch(() => {
    persisted.delete(key)
  })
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

/** Loads an older page for a cached `file` or `vela-rpc` transcript binding. */
export async function loadEarlierCachedPage(input: {
  address: string
  terminal?: HerdrTerminal
  binding: SessionBinding
  reader?: TranscriptTailReader
  prevCursor?: string
  pendingRemoteToolRows?: readonly RemoteVelaToolRow[]
  currentState: HerdrTranscriptState<Message>
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
}): Promise<{
  kind: 'file' | 'vela-rpc' | 'none'
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
  failed?: boolean
}> {
  const {
    address,
    terminal,
    binding,
    reader,
    prevCursor,
    pendingRemoteToolRows,
    currentState,
    io,
    fetchVelaMessages,
  } = input
  if (binding.kind === 'file' && reader) {
    try {
      const parsed = await reader.loadEarlier()
      const base = parsedToTranscriptState(address, binding, parsed)
      const state = currentState.sessionTitle
        ? { ...base, sessionTitle: currentState.sessionTitle }
        : base
      return { kind: 'file', state }
    } catch (error) {
      return {
        kind: 'file',
        failed: true,
        state: {
          ...currentState,
          error: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
  if (binding.kind === 'vela-rpc' && prevCursor && terminal) {
    try {
      const loaded = await loadVelaRpcEarlierState({
        address,
        terminal,
        binding,
        prevCursor,
        cached: currentState,
        pendingRemoteToolRows,
        io,
        fetchVelaMessages,
      })
      return {
        kind: 'vela-rpc',
        state: loaded.state,
        prevCursor: loaded.prevCursor,
        pendingRemoteToolRows: loaded.pendingRemoteToolRows,
      }
    } catch (error) {
      return {
        kind: 'vela-rpc',
        failed: true,
        state: {
          ...currentState,
          error: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
  return { kind: 'none', state: currentState }
}
