/**
 * Stateless helpers for `HerdrSleepService`: record persistence, session resolution,
 * graceful agent termination, and space/path safety validation.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  findHerdrDocEntry,
  HERDR_PINNED_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrKeysResult,
  type HerdrSleepState,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrWakeTerminalResult,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { extractAllowedLaunchFlags } from '../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { isValidSessionId, isValidVelaSessionId } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { validateSafeLocalPiPath } from './resume-terminal.ts'
import {
  ensurePersistedSessionIdentity,
  formatVelaSessionLabel,
  type ResolvedSessionIdentity,
  resolveTerminalSessionIdentity,
} from './session-identity.ts'
import {
  isRestingTerminal,
  posixShellQuote,
  resolveRestorableShellArgv,
  type ShellRestClient,
  wakeRestingShell,
} from './shell-rest.ts'
import { buildNonResizingAttachOptions } from './submit-guard.ts'

export { validateSafeLocalPiPath }

export function resolveSleepProcessRoots(terminal: HerdrTerminal): number[] {
  const fgPid = terminal.foreground?.pid
  if (fgPid && terminal.pid && fgPid !== terminal.pid) return [fgPid]
  return [fgPid, terminal.pid].filter(
    (pid): pid is number => typeof pid === 'number' && pid > 0,
  )
}

export function isTerminalAutoSleepBlocked(
  addr: string,
  snapshot: HerdrSnapshot,
  guards: {
    isViewed?: (address: string) => boolean
    hasDraftOrTyping?: (address: string) => boolean
    hasQueuedMessages?: (address: string) => boolean
    isOngoing?: (address: string) => boolean
    isSnoozeWakeImminent?: (address: string) => boolean
  },
): boolean {
  return Boolean(
    guards.isViewed?.(addr) ||
      guards.hasDraftOrTyping?.(addr) ||
      guards.hasQueuedMessages?.(addr) ||
      guards.isOngoing?.(addr) ||
      snapshot.ongoing?.[addr]?.blocksAutoSleep ||
      guards.isSnoozeWakeImminent?.(addr) ||
      snapshot.queues?.[addr]?.items.length,
  )
}

const RESUMABLE_SET = new Set<string>(['claude', 'codex', 'agy', 'pi', 'vela'])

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

function resolveTerminalSpaceId(
  terminal: HerdrTerminal,
  snapshot: HerdrSnapshot,
): string | undefined {
  const fromDoc = findHerdrDocEntry(
    terminal.address,
    terminal.machine,
    snapshot.docs,
  )?.space.id?.trim()
  if (fromDoc && !fromDoc.startsWith('folder:')) return fromDoc
  const fromLabel = terminal.labels[HERDR_SPACE_LABEL]?.trim()
  if (fromLabel && !fromLabel.startsWith('folder:')) return fromLabel
  return undefined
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
  const spaceId = resolveTerminalSpaceId(terminal, snapshot)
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

function signalProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
  override?: (pid: number, signal: NodeJS.Signals) => void,
): void {
  if (override) {
    override(pid, signal)
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Process already exited.
    }
  }
}

export async function quitAgentGracefully(input: {
  client: {
    get(address: string): Promise<HerdrTerminal>
    kill(address: string): Promise<HerdrTerminal>
    keys(address: string, keys: string[]): Promise<HerdrKeysResult>
  }
  terminal: HerdrTerminal
  shellHosted: boolean
  graceMs: number
  pollMs: number
  sleep: (ms: number) => Promise<void>
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
}): Promise<'shell-in-place' | 'relaunch-tab' | null> {
  const { client, terminal, shellHosted, graceMs, pollMs, sleep } = input
  const address = terminal.address

  const checkExited = async (): Promise<
    'shell-in-place' | 'relaunch-tab' | null
  > => {
    try {
      const now = await client.get(address)
      if (now.state !== 'live') return 'relaunch-tab'
      if (
        resolveRestorableShellArgv(now) !== null &&
        (now.pid === null ||
          now.foreground?.pid === undefined ||
          now.foreground.pid === now.pid)
      ) {
        return 'shell-in-place'
      }
      return null
    } catch {
      return null
    }
  }

  const waitExited = async (
    windowMs: number,
  ): Promise<'shell-in-place' | 'relaunch-tab' | null> => {
    for (let waited = 0; waited < windowMs; waited += pollMs) {
      const res = await checkExited()
      if (res) return res
      await sleep(pollMs)
    }
    return checkExited()
  }

  const sendKey = (key: string) => client.keys(address, [key]).catch(() => {})

  await sendKey('esc')
  await sleep(Math.min(300, pollMs * 2))
  await sendKey('ctrl+c')
  await sleep(Math.min(200, pollMs))
  await sendKey('ctrl+c')
  const first = await waitExited(Math.floor(graceMs / 2))
  if (first) return first

  await sendKey('ctrl+c')
  await sleep(Math.min(200, pollMs))
  await sendKey('ctrl+c')
  const second = await waitExited(Math.floor(graceMs / 2))
  if (second) return second

  const fgPid = terminal.foreground?.pid
  if (shellHosted && fgPid && fgPid !== terminal.pid) {
    signalProcessGroup(fgPid, 'SIGTERM', input.killProcessGroup)
    const afterTerm = await waitExited(Math.max(500, Math.floor(graceMs / 2)))
    if (afterTerm) return afterTerm
    signalProcessGroup(fgPid, 'SIGKILL', input.killProcessGroup)
    return waitExited(Math.max(500, Math.floor(graceMs / 2)))
  }

  await client.kill(address).catch(() => {})
  return waitExited(Math.max(500, Math.floor(graceMs / 2)))
}

export async function wakeShellInPlace(input: {
  client: ShellRestClient
  address: string
  current: HerdrTerminal
  rec: StoredSleepRecord
  resumeArgv: readonly string[]
  timeoutMs: number
  pollMs: number
  sleep: (ms: number) => Promise<void>
}): Promise<HerdrWakeTerminalResult> {
  const { client, address, rec, resumeArgv, timeoutMs, pollMs, sleep } = input
  let current = input.current

  if (isRestingTerminal(current)) {
    const shellWake = await wakeRestingShell(client, address, {
      pollMs,
      sleep,
    })
    if (shellWake.wasResting && !shellWake.restored) {
      return {
        woken: false,
        reason: shellWake.reason ?? 'shell_wake_failed',
      }
    }
    rec.resting = false
    current = await client.get(address)
  }

  const handle = await client.attach(
    buildNonResizingAttachOptions(address, current),
    { onData: () => {} },
  )
  try {
    if (
      rec.cwd &&
      current.foreground?.cwd &&
      current.foreground.cwd !== rec.cwd
    ) {
      handle.write(
        ` cd -- ${posixShellQuote(rec.cwd)}\r`,
        handle.automaticInput,
      )
      await sleep(Math.min(150, pollMs))
    }
    handle.write(
      ` ${resumeArgv.map(posixShellQuote).join(' ')}\r`,
      handle.automaticInput,
    )
  } finally {
    await handle.close()
  }

  let wokenTerminal = current
  let resumed = false
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    await sleep(pollMs)
    try {
      const polled = await client.get(address)
      wokenTerminal = polled
      if (
        polled.state === 'live' &&
        !isRestingTerminal(polled) &&
        resolveRestorableShellArgv(polled) === null
      ) {
        resumed = true
        break
      }
    } catch {
      // Continue until timeout.
    }
  }

  if (!resumed) {
    return { woken: false, reason: 'wake_timeout' }
  }
  return { woken: true, terminal: wokenTerminal }
}
