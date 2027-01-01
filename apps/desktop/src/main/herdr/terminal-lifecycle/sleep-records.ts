/**
 * Shared sleep record persistence, session identity resolution, relaunch alias
 * lookup, space resolution, and local `pi` path validation primitives for
 * `ManagedTerminalLifecycle` and `HerdrSleepService`.
 */

import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import {
  findHerdrDocEntry,
  HERDR_PINNED_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrKeysResult,
  type HerdrPtyHeadroom,
  type HerdrReadResult,
  type HerdrSleepState,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../../shared/herdr.ts'
import { extractAllowedLaunchFlags } from '../../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../../shared/herdr-resume.ts'
import type { HerdrOverlayPatch } from '../client-snapshot.ts'
import {
  assertUnderAllowedRoot,
  isValidSessionId,
  isValidVelaSessionId,
} from '../parsers/normalize.ts'
import type { SessionBinding } from '../parsers/types.ts'
import {
  normalizeTierLabel,
  PERMISSION_MODE_LABEL,
} from '../permission-inspect.ts'
import {
  ensurePersistedSessionIdentity,
  formatVelaSessionLabel,
  type ResolvedSessionIdentity,
  resolveTerminalSessionIdentity,
} from '../session-identity.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in space IDs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const RESUMABLE_SET = new Set<string>(['claude', 'codex', 'agy', 'pi', 'vela'])

export type HerdrSleepClient = {
  getSnapshot(): HerdrSnapshot
  get(address: string): Promise<HerdrTerminal>
  kill(address: string): Promise<HerdrTerminal>
  rm(address: string): Promise<void>
  keys(address: string, keys: string[]): Promise<HerdrKeysResult>
  readScreen(address: string): Promise<HerdrReadResult>
  label?(address: string, labels: Record<string, string>): Promise<unknown>
  attach(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
  setOverlays?(patch: HerdrOverlayPatch): void
  setSleeping?(next: Readonly<Record<string, HerdrSleepState>>): void
  setPtyHeadroom?(headroom: HerdrPtyHeadroom | undefined): void
}

export type StoredSleepRecord = {
  address: string
  agent: ResumableEngineId
  sessionId: string
  path?: string
  allowedFlags: string[]
  cwd: string | null
  spaceId?: string
  title: string | null
  pinned?: boolean
  permissionMode?: 'ask' | 'bypass'
  sleptAtMs: number
  asleep: boolean
  resting: boolean
  mode: 'shell-in-place' | 'relaunch-tab'
}

function isResumableEngineId(raw: unknown): raw is ResumableEngineId {
  return typeof raw === 'string' && RESUMABLE_SET.has(raw)
}

function isValidResumeId(engine: ResumableEngineId, id: string): boolean {
  if (!id || id.startsWith('-')) return false
  return engine === 'vela' ? isValidVelaSessionId(id) : isValidSessionId(id)
}

export function detectResumableEngine(
  terminal: HerdrTerminal,
): ResumableEngineId | null {
  const candidates = [
    terminal.status?.app,
    terminal.engine,
    terminal.foreground?.name,
    terminal.foreground?.argv[0],
    terminal.argv[0],
  ]
  for (const raw of candidates) {
    const norm = normalizeHerdrEngine(raw)
    if (norm && isResumableEngineId(norm)) return norm
  }
  return null
}

export function validateSafeLocalPiPath(
  filePath: string | undefined,
  homeDir: string,
): string | undefined {
  if (!filePath || filePath.startsWith('-') || !isAbsolute(filePath)) {
    return undefined
  }
  try {
    const safe = assertUnderAllowedRoot('pi', filePath, homeDir, {
      verifyLocal: true,
    })
    const stat = lstatSync(safe, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      return undefined
    }
    return safe
  } catch {
    return undefined
  }
}

function cleanSpaceId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (
    !trimmed ||
    trimmed.startsWith('folder:') ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

export function resolveExplicitSpaceIdForTerminal(
  terminal: HerdrTerminal,
  snapshot: Pick<HerdrSnapshot, 'docs' | 'terminals'>,
  options?: { walkParents?: boolean },
): string | undefined {
  const fromOne = (target: HerdrTerminal): string | undefined => {
    const docId = cleanSpaceId(
      findHerdrDocEntry(target.address, target.machine, snapshot.docs)?.space
        .id,
    )
    if (docId) return docId
    return cleanSpaceId(target.labels[HERDR_SPACE_LABEL])
  }

  const direct = fromOne(terminal)
  if (direct || options?.walkParents === false) return direct

  const machineKey = terminal.machine ?? ''
  const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
  const visited = new Set<string>([terminal.address])
  let cursor = terminal.parent
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const parent = byAddr.get(cursor)
    if (!parent || (parent.machine ?? '') !== machineKey) break
    const parentSpace = fromOne(parent)
    if (parentSpace) return parentSpace
    cursor = parent.parent
  }
  return undefined
}

/** Resolves a terminal from a snapshot or falls back to `client.get(address)`. */
export async function resolveTerminalSnapshotOrGet(
  client: {
    getSnapshot(): Pick<HerdrSnapshot, 'terminals'>
    get(address: string): Promise<HerdrTerminal>
  },
  address: string,
  options?: {
    preferLiveGet?: boolean
    snapshot?: Pick<HerdrSnapshot, 'terminals'>
  },
): Promise<HerdrTerminal | null> {
  const snap = options?.snapshot ?? client.getSnapshot()
  if (options?.preferLiveGet) {
    try {
      return await client.get(address)
    } catch {
      return snap.terminals.find((t) => t.address === address) ?? null
    }
  }
  return (
    snap.terminals.find((t) => t.address === address) ??
    (await client.get(address).catch(() => null))
  )
}

export function toPublicSleepState(rec: StoredSleepRecord): HerdrSleepState {
  return {
    agent: rec.agent,
    sessionId: rec.sessionId,
    sleptAtMs: rec.sleptAtMs,
    resting: rec.resting,
    ...(rec.cwd !== null ? { cwd: rec.cwd } : {}),
    ...(rec.title !== null ? { title: rec.title } : {}),
  }
}

function parseStoredRecord(raw: unknown): StoredSleepRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.address !== 'string' || !o.address.trim()) return null
  if (!isResumableEngineId(o.agent)) return null
  if (
    typeof o.sessionId !== 'string' ||
    !isValidResumeId(o.agent, o.sessionId)
  ) {
    return null
  }
  if (o.asleep !== true) return null
  const rawFlags = Array.isArray(o.allowedFlags)
    ? o.allowedFlags.filter((x): x is string => typeof x === 'string')
    : []
  return {
    address: o.address,
    agent: o.agent,
    sessionId: o.sessionId,
    ...(typeof o.path === 'string' && o.path ? { path: o.path } : {}),
    allowedFlags: extractAllowedLaunchFlags(o.agent, [o.agent, ...rawFlags]),
    cwd: typeof o.cwd === 'string' && o.cwd ? o.cwd : null,
    ...(typeof o.spaceId === 'string' && o.spaceId
      ? { spaceId: o.spaceId }
      : {}),
    title: typeof o.title === 'string' && o.title ? o.title : null,
    ...(o.pinned === true ? { pinned: true } : {}),
    ...(o.permissionMode === 'ask' || o.permissionMode === 'bypass'
      ? { permissionMode: o.permissionMode }
      : {}),
    sleptAtMs:
      typeof o.sleptAtMs === 'number' && Number.isFinite(o.sleptAtMs)
        ? o.sleptAtMs
        : 0,
    asleep: true,
    resting: o.resting === true,
    mode: o.mode === 'relaunch-tab' ? 'relaunch-tab' : 'shell-in-place',
  }
}

export function buildSleepDraftRecord(input: {
  address: string
  terminal: HerdrTerminal
  snapshot: HerdrSnapshot
  ref: { engine: ResumableEngineId; sessionId: string; path?: string }
  shellHosted: boolean
  nowMs: number
}): StoredSleepRecord {
  const { address, terminal, snapshot, ref, shellHosted, nowMs } = input
  const sourceArgv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  const spaceId = resolveExplicitSpaceIdForTerminal(terminal, snapshot, {
    walkParents: false,
  })
  const permissionMode = normalizeTierLabel(
    terminal.labels[PERMISSION_MODE_LABEL],
  )
  return {
    address,
    agent: ref.engine,
    sessionId: ref.sessionId,
    ...(ref.path ? { path: ref.path } : {}),
    allowedFlags: extractAllowedLaunchFlags(ref.engine, sourceArgv),
    cwd: (terminal.foreground?.cwd || terminal.cwd).trim() || null,
    ...(spaceId ? { spaceId } : {}),
    title:
      terminal.labels[HERDR_TITLE_LABEL]?.trim() ||
      snapshot.sessionTitles[address]?.trim() ||
      terminal.title.trim() ||
      null,
    ...(terminal.labels[HERDR_PINNED_LABEL] === '1' ? { pinned: true } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    sleptAtMs: nowMs,
    asleep: false,
    resting: false,
    mode: shellHosted ? 'shell-in-place' : 'relaunch-tab',
  }
}

export function buildRelaunchLabels(
  rec: StoredSleepRecord,
  safePiPath?: string,
): Record<string, string> {
  return {
    'vela.session': formatVelaSessionLabel(rec.agent, rec.sessionId),
    ...(rec.title ? { [HERDR_TITLE_LABEL]: rec.title } : {}),
    ...(rec.pinned ? { [HERDR_PINNED_LABEL]: '1' } : {}),
    ...(rec.permissionMode
      ? { [PERMISSION_MODE_LABEL]: rec.permissionMode }
      : {}),
    ...(rec.agent === 'pi' && safePiPath
      ? { 'pi.session_file': safePiPath }
      : {}),
  }
}

export function loadPersistedSleepRecords(
  persistPath: string | null,
): StoredSleepRecord[] {
  if (!persistPath) return []
  try {
    const raw = readFileSync(persistPath, 'utf8')
    const parsed = JSON.parse(raw) as { terminals?: unknown[] }
    if (!parsed || !Array.isArray(parsed.terminals)) return []
    const out: StoredSleepRecord[] = []
    for (const item of parsed.terminals) {
      const rec = parseStoredRecord(item)
      if (rec) out.push(rec)
    }
    return out
  } catch {
    return []
  }
}

export function savePersistedSleepRecords(
  persistPath: string | null,
  records: Iterable<StoredSleepRecord>,
): void {
  if (!persistPath) return
  const terminals = [...records].filter((rec) => rec.asleep)
  try {
    mkdirSync(dirname(persistPath), { recursive: true })
    const tmpPath = `${persistPath}.tmp.${process.pid}.${randomUUID()}`
    writeFileSync(
      tmpPath,
      `${JSON.stringify({ terminals }, null, 2)}\n`,
      'utf8',
    )
    renameSync(tmpPath, persistPath)
  } catch {
    // Keep in-memory sleep state even if persistence fails.
  }
}

/**
 * Resolves the canonical sleep session identity via `resolveTerminalSessionIdentity`
 * (`P0 > P1 > P2 > P3 > P4`) and unconditionally writes through `vela.session` onto
 * `hc` before the process is put to sleep so recovery remains `O(1)` regardless of
 * launch origin.
 */
export async function resolveSleepSessionRef(
  terminal: HerdrTerminal,
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>,
  labelFn?: (
    terminal: string,
    labels: Record<string, string>,
  ) => Promise<unknown>,
): Promise<{
  engine: ResumableEngineId
  sessionId: string
  path?: string
} | null> {
  let activeBinding: SessionBinding | null = null
  if (resolveActiveBinding) {
    try {
      activeBinding =
        (await resolveActiveBinding(terminal.address))?.binding ?? null
    } catch {
      activeBinding = null
    }
  }
  const identity: ResolvedSessionIdentity | null =
    resolveTerminalSessionIdentity({
      terminal,
      activeBinding,
    })
  if (!identity || identity.pending) return null

  if (identity.shouldPersistLabel && labelFn) {
    await ensurePersistedSessionIdentity({
      terminal,
      identity,
      labelFn,
    })
  }

  return {
    engine: identity.engine,
    sessionId: identity.sessionId,
    ...(identity.path ? { path: identity.path } : {}),
  }
}

export function resolveRelaunchAliasTarget(
  aliases: Map<string, { target: string; expiresAtMs: number }>,
  address: string,
  nowMs: number,
  terminals: readonly HerdrTerminal[],
): string {
  const visited = new Set<string>([address])
  let current = address
  while (true) {
    const entry = aliases.get(current)
    if (!entry) break
    if (nowMs >= entry.expiresAtMs) {
      aliases.delete(current)
      break
    }
    if (visited.has(entry.target)) break
    visited.add(entry.target)
    current = entry.target
  }
  if (current !== address) {
    const live = terminals.find((t) => t.address === current)
    if (live && live.state !== 'live') {
      aliases.delete(address)
      return address
    }
  }
  return current
}

type PendingWakeOverlayEntry = {
  readonly sourceAddress: string
  readonly sourceTerminal: HerdrTerminal | null
  readonly fallbackLabels: Record<string, string>
  wokenTerminal: HerdrTerminal | null
  wokenAtMs: number | null
}

const DEFAULT_WOKEN_OVERLAY_TTL_MS = 15_000

/**
 * Bridges the brief async gap between `launchTerminal` / `setSleeping` and `hc`
 * event-stream delivery of `terminal.created` with a bounded post-wake TTL so
 * snapshot reconciliation never falsely revokes fresh credentials yet never
 * retains phantom live terminals indefinitely if a woken terminal vanishes.
 */
export class PendingWakeOverlayTracker {
  private readonly entries = new Map<string, PendingWakeOverlayEntry>()
  constructor(
    private readonly now: () => number = Date.now,
    private readonly wokenTtlMs = DEFAULT_WOKEN_OVERLAY_TTL_MS,
  ) {}

  begin(
    key: string,
    sourceAddress: string,
    sourceTerminal: HerdrTerminal | null,
    fallbackLabels: Record<string, string>,
  ): void {
    this.entries.set(key, {
      sourceAddress,
      sourceTerminal,
      fallbackLabels,
      wokenTerminal: null,
      wokenAtMs: null,
    })
  }

  markWoken(key: string, terminal: HerdrTerminal): void {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.wokenTerminal = terminal
    entry.wokenAtMs = this.now()
  }

  abort(key: string): void {
    this.entries.delete(key)
  }

  private isExpired(entry: PendingWakeOverlayEntry, nowMs: number): boolean {
    return (
      entry.wokenAtMs !== null && nowMs - entry.wokenAtMs >= this.wokenTtlMs
    )
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.entries.size === 0) return
    const nowMs = this.now()
    const seen = new Set(snapshot.terminals.map((t) => t.address))
    for (const [key, entry] of [...this.entries]) {
      if (!entry.wokenTerminal) continue
      if (
        seen.has(entry.wokenTerminal.address) ||
        this.isExpired(entry, nowMs)
      ) {
        this.entries.delete(key)
      }
    }
  }

  augmentSnapshot(snapshot: HerdrSnapshot): HerdrSnapshot {
    if (this.entries.size === 0) return snapshot
    const nowMs = this.now()
    let terminals: HerdrTerminal[] | null = null
    let sleeping: Record<
      string,
      NonNullable<HerdrSnapshot['sleeping']>[string]
    > | null = null
    const existingAddrs = new Set(snapshot.terminals.map((t) => t.address))

    for (const [key, entry] of [...this.entries]) {
      if (entry.wokenTerminal) {
        if (
          existingAddrs.has(entry.wokenTerminal.address) ||
          this.isExpired(entry, nowMs)
        ) {
          this.entries.delete(key)
          continue
        }
        terminals ??= [...snapshot.terminals]
        terminals.push({
          ...entry.wokenTerminal,
          labels: { ...entry.fallbackLabels, ...entry.wokenTerminal.labels },
        })
        existingAddrs.add(entry.wokenTerminal.address)
        continue
      }
      if (!snapshot.sleeping?.[entry.sourceAddress]) {
        sleeping ??= { ...(snapshot.sleeping ?? {}) }
        sleeping[entry.sourceAddress] = {
          agent: 'claude',
          sessionId: 'waking',
          sleptAtMs: 0,
          resting: false,
        }
      }
      if (entry.sourceTerminal && !existingAddrs.has(entry.sourceAddress)) {
        terminals ??= [...snapshot.terminals]
        terminals.push({
          ...entry.sourceTerminal,
          labels: { ...entry.fallbackLabels, ...entry.sourceTerminal.labels },
        })
        existingAddrs.add(entry.sourceAddress)
      }
    }

    if (!terminals && !sleeping) return snapshot
    return {
      ...snapshot,
      ...(terminals ? { terminals } : {}),
      ...(sleeping ? { sleeping } : {}),
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
