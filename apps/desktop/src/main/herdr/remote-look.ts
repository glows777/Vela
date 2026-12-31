/**
 * 1-RTT Remote `LookScript` batch discovery cache with `5s` per-machine TTL,
 * microtask coalescing, single-flight in-flight deduplication, and explicit
 * invalidation on terminal exit / manual rebind.
 */

import { posix } from 'node:path'
import { type HerdrSnapshot, unwrapHerdrShellArgv } from '../../shared/herdr.ts'
import {
  extractCodexOsc7577RefFromTerminal,
  parseHerdrSessionLabel,
} from '../../shared/herdr-resume.ts'
import {
  allowedRootRelative,
  detectTerminalEngine,
  isValidPid,
  isValidSessionId,
} from './parsers/normalize.ts'
import type { BindingTerminal, TranscriptIO } from './parsers/types.ts'
import {
  type NormalizedRemoteLookRequest,
  parseRemoteLookOutput,
  type RemoteAgyLookEntry,
  type RemoteClaudeSessionRecord,
  type RemoteMachineLook,
} from './remote-look-parse.ts'
import {
  buildRemoteLookCommand,
  normalizeRemoteLookRequest,
  REMOTE_LOOK_TIMEOUT_SEC,
  type RemoteLookRequest,
} from './remote-look-script.ts'
import { isZstdTranscriptPath } from './transcript-store/addressing.ts'

export {
  parseClaudePidSessionJson,
  parseRemoteLookOutput,
  REMOTE_LOOK_MAX_STDOUT_BYTES,
  type RemoteMachineLook,
} from './remote-look-parse.ts'
export { buildRemoteLookCommand, shellQuote } from './remote-look-script.ts'

export const REMOTE_LOOK_TTL_MS = 5_000
const MAX_CACHED_MACHINES = 64

type CachedLookEntry = {
  look: RemoteMachineLook
  expiresAt: number
}

type InFlightEntry = {
  req: NormalizedRemoteLookRequest
  generation: number
  promise: Promise<RemoteMachineLook | null>
}

type PendingMicrotaskBatch = {
  claudePids: Set<number>
  codexPids: Set<number>
  agyPids: Set<number>
  piSessionIds: Set<string>
  promise: Promise<RemoteMachineLook | null>
  resolve: (value: RemoteMachineLook | null) => void
}

type MachineCacheState = {
  generation: number
  cached?: CachedLookEntry
  inFlight?: InFlightEntry
  pending?: PendingMicrotaskBatch
}

const cacheByKey = new WeakMap<object, Map<string, MachineCacheState>>()

function cacheKeyOf(io: Pick<TranscriptIO, 'exec' | 'remoteLookKey'>): object {
  return io.remoteLookKey ?? io
}

function getMachineMap(key: object): Map<string, MachineCacheState> {
  let map = cacheByKey.get(key)
  if (!map) {
    map = new Map()
    cacheByKey.set(key, map)
  }
  return map
}

function getOrCreateMachineState(
  map: Map<string, MachineCacheState>,
  machine: string,
): MachineCacheState {
  let state = map.get(machine)
  if (!state) {
    if (map.size >= MAX_CACHED_MACHINES) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    state = { generation: 0 }
    map.set(machine, state)
  }
  return state
}

function mergeRequestIntoSets(
  target: {
    claudePids: Set<number>
    codexPids: Set<number>
    agyPids: Set<number>
    piSessionIds: Set<string>
  },
  req: NormalizedRemoteLookRequest,
): void {
  for (const p of req.claudePids) target.claudePids.add(p)
  for (const p of req.codexPids) target.codexPids.add(p)
  for (const p of req.agyPids) target.agyPids.add(p)
  for (const id of req.piSessionIds) target.piSessionIds.add(id)
}

function extractPiSessionIdFromArgv(argv: readonly string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (arg === '--session-id' || arg === '--session') {
      const next = argv[i + 1]
      if (next && !next.includes('/') && !next.endsWith('.jsonl')) {
        return isValidSessionId(next) ? next : null
      }
    } else if (arg.startsWith('--session-id=')) {
      const val = arg.slice('--session-id='.length)
      return isValidSessionId(val) ? val : null
    }
  }
  return null
}

/** Extracts strict process/session discovery hints for a single remote terminal. */
export function collectRemoteLookRequestForTerminal(
  terminal: BindingTerminal,
): RemoteLookRequest {
  const isLive = (terminal.state ?? 'live') === 'live'
  const engine = detectTerminalEngine(terminal)
  const probePid =
    terminal.foreground?.pid ?? (isLive ? terminal.pid : null) ?? null
  const req: RemoteLookRequest = {}

  if (engine === 'claude' && isValidPid(probePid)) {
    req.claudePids = [probePid]
  } else if (engine === 'codex' && isValidPid(probePid)) {
    // Only skip remote FD/lock probing when P1 OSC 7577 telemetry is already present;
    // P4 launch argv never suppresses live P2 FD discovery.
    if (!extractCodexOsc7577RefFromTerminal(terminal)) {
      req.codexPids = [probePid]
    }
  } else if (engine === 'agy' && isValidPid(probePid)) {
    req.agyPids = [probePid]
  } else if (engine === 'pi') {
    const ids: string[] = []
    for (const raw of [
      terminal.labels['vela.session'],
      terminal.labels['alma.session'],
    ]) {
      if (!raw) continue
      const parsed = parseHerdrSessionLabel(raw, 'pi', false)
      if (parsed?.engine === 'pi' && parsed.sessionId) {
        ids.push(parsed.sessionId)
      }
    }
    const argv = unwrapHerdrShellArgv(
      terminal.foreground?.argv.length
        ? terminal.foreground.argv
        : terminal.argv,
    )
    const argvId = extractPiSessionIdFromArgv(argv)
    if (argvId) ids.push(argvId)
    if (ids.length > 0) req.piSessionIds = ids
  }

  return req
}

function mergeMachineTerminals(
  base: NormalizedRemoteLookRequest,
  machine: string,
  io: Pick<TranscriptIO, 'listRemoteTerminals'>,
): NormalizedRemoteLookRequest {
  const terminals = io.listRemoteTerminals?.(machine)
  if (!terminals?.length) return base
  const sets = {
    claudePids: new Set(base.claudePids),
    codexPids: new Set(base.codexPids),
    agyPids: new Set(base.agyPids),
    piSessionIds: new Set(base.piSessionIds),
  }
  for (const terminal of terminals) {
    if (terminal.machine !== machine) continue
    mergeRequestIntoSets(
      sets,
      normalizeRemoteLookRequest(collectRemoteLookRequestForTerminal(terminal)),
    )
  }
  return normalizeRemoteLookRequest({
    claudePids: [...sets.claudePids],
    codexPids: [...sets.codexPids],
    agyPids: [...sets.agyPids],
    piSessionIds: [...sets.piSessionIds],
  })
}

function lookCoversRequest(
  look: RemoteMachineLook,
  req: NormalizedRemoteLookRequest,
): boolean {
  for (const pid of req.claudePids) {
    if (
      !look.claudeByPid.has(pid) &&
      !look.claudeSessionsComplete &&
      !look.probedClaudePids.has(pid)
    ) {
      return false
    }
  }
  for (const pid of req.codexPids) {
    if (!look.probedCodexPids.has(pid)) return false
  }
  for (const pid of req.agyPids) {
    if (!look.probedAgyPids.has(pid)) return false
  }
  for (const sid of req.piSessionIds) {
    if (!look.files.pi.complete && !look.probedPiSessionIds.has(sid)) {
      return false
    }
  }
  return true
}

function requestCoversRequest(
  superset: NormalizedRemoteLookRequest,
  req: NormalizedRemoteLookRequest,
): boolean {
  const claudeSet = new Set(superset.claudePids)
  const codexSet = new Set(superset.codexPids)
  const agySet = new Set(superset.agyPids)
  const piSet = new Set(superset.piSessionIds)
  return (
    req.claudePids.every((p) => claudeSet.has(p)) &&
    req.codexPids.every((p) => codexSet.has(p)) &&
    req.agyPids.every((p) => agySet.has(p)) &&
    req.piSessionIds.every((id) => piSet.has(id))
  )
}

async function executeLookRpc(
  machine: string,
  io: Pick<TranscriptIO, 'exec'>,
  req: NormalizedRemoteLookRequest,
): Promise<RemoteMachineLook | null> {
  const { argv, requested } = buildRemoteLookCommand(req)
  const res = await io
    .exec({
      on: machine,
      argv,
      timeout: REMOTE_LOOK_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (res?.code !== 0 || res.timedOut || res.truncated) return null
  return parseRemoteLookOutput(res.stdout, requested)
}

/**
 * Fetch (or reuse within `5s` TTL / single-flight batch) a 1-RTT `LookScript` snapshot
 * for remote machine `machine`. Returns `null` when the remote shell probe fails,
 * times out, truncates, or produces malformed output so callers fall back cleanly.
 */
export async function getRemoteMachineLook(
  machine: string,
  io: Pick<TranscriptIO, 'exec' | 'listRemoteTerminals' | 'remoteLookKey'>,
  req: RemoteLookRequest = {},
  options?: { now?: () => number; ttlMs?: number },
): Promise<RemoteMachineLook | null> {
  const trimmed = machine.trim()
  if (!trimmed) return null
  const nowFn = options?.now ?? Date.now
  const ttlMs = options?.ttlMs ?? REMOTE_LOOK_TTL_MS
  const normalized = normalizeRemoteLookRequest(req)
  const map = getMachineMap(cacheKeyOf(io))
  const state = getOrCreateMachineState(map, trimmed)

  const cached = state.cached
  if (
    cached &&
    cached.expiresAt > nowFn() &&
    lookCoversRequest(cached.look, normalized)
  ) {
    return cached.look
  }

  // If an in-flight RPC already covers this request, join it directly (single-flight).
  if (state.inFlight && requestCoversRequest(state.inFlight.req, normalized)) {
    return state.inFlight.promise
  }

  // Coalesce concurrent same-tick callers into a single 1-RTT batch RPC.
  if (!state.pending) {
    let resolveBatch!: (value: RemoteMachineLook | null) => void
    const promise = new Promise<RemoteMachineLook | null>((resolve) => {
      resolveBatch = resolve
    })
    const batch: PendingMicrotaskBatch = {
      claudePids: new Set(),
      codexPids: new Set(),
      agyPids: new Set(),
      piSessionIds: new Set(),
      promise,
      resolve: resolveBatch,
    }
    state.pending = batch
    queueMicrotask(() => {
      if (state.pending === batch) state.pending = undefined
      const merged = mergeMachineTerminals(
        normalizeRemoteLookRequest({
          claudePids: [...batch.claudePids],
          codexPids: [...batch.codexPids],
          agyPids: [...batch.agyPids],
          piSessionIds: [...batch.piSessionIds],
        }),
        trimmed,
        io,
      )
      const now = nowFn()
      if (
        state.cached &&
        state.cached.expiresAt > now &&
        lookCoversRequest(state.cached.look, merged)
      ) {
        batch.resolve(state.cached.look)
        return
      }
      if (state.inFlight && requestCoversRequest(state.inFlight.req, merged)) {
        void state.inFlight.promise.then(batch.resolve, () =>
          batch.resolve(null),
        )
        return
      }
      const generation = state.generation
      const rpcPromise = executeLookRpc(trimmed, io, merged).then((look) => {
        if (look && state.generation === generation) {
          state.cached = { look, expiresAt: nowFn() + ttlMs }
        }
        return look
      })
      const flight: InFlightEntry = {
        req: merged,
        generation,
        promise: rpcPromise,
      }
      state.inFlight = flight
      void rpcPromise
        .finally(() => {
          if (state.inFlight === flight) state.inFlight = undefined
        })
        .then(batch.resolve, () => batch.resolve(null))
    })
  }

  mergeRequestIntoSets(state.pending, normalized)
  return state.pending.promise
}

/**
 * Invalidate cached remote `LookScript` snapshots for `machine` (or all machines on `ioOrKey`).
 * Increments the per-machine generation so any stale in-flight RPC cannot repopulate the cache.
 */
export function invalidateRemoteMachineLook(
  ioOrKey: object,
  machine?: string | null,
): void {
  const key =
    'remoteLookKey' in ioOrKey &&
    typeof (ioOrKey as { remoteLookKey?: unknown }).remoteLookKey ===
      'object' &&
    (ioOrKey as { remoteLookKey?: object | null }).remoteLookKey !== null
      ? (ioOrKey as { remoteLookKey: object }).remoteLookKey
      : ioOrKey
  const map = cacheByKey.get(key)
  if (!map) return
  if (machine === undefined) {
    for (const state of map.values()) {
      state.generation += 1
      state.cached = undefined
      state.inFlight = undefined
    }
    return
  }
  const trimmed = machine?.trim()
  if (!trimmed) return
  const state = map.get(trimmed)
  if (!state) return
  state.generation += 1
  state.cached = undefined
  state.inFlight = undefined
}

/** Look up a Claude PID session record from a verified `RemoteMachineLook`. */
export function lookupRemoteClaudeSession(
  look: RemoteMachineLook | undefined,
  pid: number,
): { hit: true; record: RemoteClaudeSessionRecord | null } | { hit: false } {
  if (!look) return { hit: false }
  const found = look.claudeByPid.get(pid)
  if (found) return { hit: true, record: found }
  if (look.claudeSessionsComplete || look.probedClaudePids.has(pid)) {
    return { hit: true, record: null }
  }
  return { hit: false }
}

/** Look up an Agy PID lock/DB proof entry from a verified `RemoteMachineLook`. */
export function lookupRemoteAgyEntry(
  look: RemoteMachineLook | undefined,
  pid: number,
): RemoteAgyLookEntry | null {
  if (!look) return null
  return look.agyByPid.get(pid) ?? null
}

/** Tracks remote terminal process/state signatures and invalidates a machine's look cache on exit, removal, or PID change. */
export function syncRemoteLookInvalidation(
  io: object,
  remoteProcessSig: Map<string, string>,
  snapshot: HerdrSnapshot,
): void {
  const invalidatedMachines = new Set<string>()
  const seenAddresses = new Set<string>()
  for (const terminal of snapshot.terminals) {
    if (!terminal.machine) continue
    seenAddresses.add(terminal.address)
    const sig = `${terminal.machine}\0${terminal.state}\0${terminal.pid ?? ''}\0${terminal.foreground?.pid ?? ''}`
    const prev = remoteProcessSig.get(terminal.address)
    if (prev !== undefined && prev !== sig) {
      invalidatedMachines.add(terminal.machine)
    }
    remoteProcessSig.set(terminal.address, sig)
  }
  for (const [address, prev] of [...remoteProcessSig]) {
    if (seenAddresses.has(address)) continue
    remoteProcessSig.delete(address)
    const machine = prev.slice(0, prev.indexOf('\0'))
    if (machine) invalidatedMachines.add(machine)
  }
  for (const machine of invalidatedMachines) {
    invalidateRemoteMachineLook(io, machine)
  }
}

/**
 * Strict exact-ID file resolution over a `RemoteMachineLook` index (matching `findUniqueEngineFile`).
 * Returns `{ hit: false }` when the index was capped (`complete === false`) and no match was found,
 * so callers fall back cleanly to `findUniqueEngineFile` without false misses.
 */
export function lookupRemoteUniqueEngineFile(
  look: RemoteMachineLook | undefined,
  engine: 'pi' | 'codex' | 'claude',
  matchesName: (name: string) => boolean,
  subDir?: string,
  sessionId?: string,
): { hit: true; path: string | null } | { hit: false } {
  if (!look) return { hit: false }
  const index = look.files[engine]
  const exhaustiveForQuery =
    index.complete ||
    (engine === 'pi' &&
      sessionId !== undefined &&
      look.probedPiSessionIds.has(sessionId))
  const basePrefix = subDir
    ? `${allowedRootRelative(engine)}/${subDir}/`
    : `${allowedRootRelative(engine)}/`

  const hits: string[] = []
  for (const rel of index.paths) {
    if (!rel.startsWith(basePrefix)) continue
    if (subDir && rel.slice(basePrefix.length).includes('/')) continue
    if (matchesName(posix.basename(rel))) hits.push(rel)
  }

  if (hits.length > 1) {
    if (engine === 'codex') {
      const plain = hits.filter((p) => !isZstdTranscriptPath(p))
      if (plain.length === 1) {
        return exhaustiveForQuery
          ? { hit: true, path: plain[0]! }
          : { hit: false }
      }
    }
    return { hit: true, path: null }
  }
  if (!exhaustiveForQuery) return { hit: false }
  if (hits.length === 1) return { hit: true, path: hits[0]! }
  return { hit: true, path: null }
}
