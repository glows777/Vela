/**
 * Atomic JSON persistence for Herdr's Rate-Limit `Snoozed` Auto-Resume service
 * (`<userDataDir>/herdr-snoozed.json`, zero Core `vela.db` writes).
 */

import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { dismissClaudeLimitMenuForKeysClient } from './limit-menu.ts'
import {
  inspectTerminalScreen,
  resolveTerminalScreenEngine,
} from './screen-state/index.ts'
import {
  normalizeRelativeResetText,
  type ParsedRateLimit,
  parseRateLimitText,
  parseTerminalStatusRateLimit,
} from './snooze-parse.ts'

export const MAX_SNOOZED_ENTRIES = 128
export const SNOOZE_STATE_TTL_MS = 35 * 24 * 60 * 60_000
const SNOOZE_WORKING_FLICKER_MS = 10_000
const SNOOZE_STALE_RESTORE_MS = 12 * 60 * 60_000
const SNOOZE_RELOAD_DELAY_MS = 5_000

export type IncidentMark = {
  key: string
  atMs: number
  turn?: number
  detail?: string
  userCancelled?: boolean
}
export type AutoRunMark = { count: number; atMs: number }

export type SuspendedWorkingSnooze = {
  workingSinceMs: number
  item?: StoredSnoozeItem
  dismissed?: IncidentMark
  autoRun?: AutoRunMark
}

export function normalizeSnoozeDetail(raw: string | undefined): string {
  return normalizeRelativeResetText(raw ?? '')
}

export function isSnoozeInBounceGuard(
  nowMs: number,
  fired: IncidentMark | undefined,
  autoRun: AutoRunMark | undefined,
  guardMs: number,
): boolean {
  const lastFireAt = Math.max(fired?.atMs ?? 0, autoRun?.atMs ?? 0)
  return lastFireAt > 0 && nowMs >= lastFireAt && nowMs - lastFireAt < guardMs
}

export function captureSuspendedWorkingSnooze(
  nowMs: number,
  item: StoredSnoozeItem | undefined,
  dismissed: IncidentMark | undefined,
  autoRun: AutoRunMark | undefined,
): SuspendedWorkingSnooze | null {
  const autoLimitItem =
    item?.auto && item.reason === 'usage_limit' && item.resumeAtMs > nowMs
      ? item
      : undefined
  const userDismissed =
    dismissed?.userCancelled === true ? dismissed : undefined
  if (!autoLimitItem && !userDismissed) return null
  return {
    workingSinceMs: nowMs,
    ...(autoLimitItem ? { item: autoLimitItem } : {}),
    ...(userDismissed ? { dismissed: userDismissed } : {}),
    ...(autoRun ? { autoRun } : {}),
  }
}

export function isDismissedIncident(
  mark: IncidentMark | undefined,
  incKey: string,
  normMsg: string,
  cutoffMs: number,
): boolean {
  if (!mark || mark.atMs <= cutoffMs) return false
  return (
    mark.key === incKey ||
    (mark.detail !== undefined &&
      normalizeSnoozeDetail(mark.detail) === normMsg)
  )
}

export function resolveSuspendedWorkingSnooze(
  saved: SuspendedWorkingSnooze | undefined,
  message: string,
  nowMs: number,
  cutoffMs: number,
):
  | { kind: 'none' }
  | { kind: 'dismissed'; mark: IncidentMark }
  | { kind: 'restore'; item: StoredSnoozeItem; autoRun?: AutoRunMark } {
  if (!saved || !matchesSuspendedDetail(saved, message, nowMs)) {
    return { kind: 'none' }
  }
  if (saved.dismissed && saved.dismissed.atMs > cutoffMs) {
    return { kind: 'dismissed', mark: saved.dismissed }
  }
  if (saved.item && saved.item.resumeAtMs > nowMs) {
    return {
      kind: 'restore',
      item: saved.item,
      ...(saved.autoRun ? { autoRun: saved.autoRun } : {}),
    }
  }
  return { kind: 'none' }
}

function matchesSuspendedDetail(
  saved: SuspendedWorkingSnooze,
  message: string,
  nowMs: number,
): boolean {
  if (nowMs < saved.workingSinceMs) return false
  if (nowMs - saved.workingSinceMs >= SNOOZE_WORKING_FLICKER_MS) return false
  const norm = normalizeSnoozeDetail(message)
  if (!norm) return false
  return (
    (saved.item?.detail !== undefined &&
      normalizeSnoozeDetail(saved.item.detail) === norm) ||
    (saved.dismissed?.detail !== undefined &&
      normalizeSnoozeDetail(saved.dismissed.detail) === norm)
  )
}

export function computeSnoozeSchedule(params: {
  resetAtMs: number | null
  nowMs: number
  rapidBounce: boolean
  runCount: number
  backoffMs: readonly number[]
  resetMarginMs: number
  expiredGraceMs: number
  maxWaitMs: number
}): { resumeAtMs: number; attempt?: number; maxAttempts?: number } | null {
  const {
    resetAtMs,
    nowMs,
    rapidBounce,
    runCount,
    backoffMs,
    resetMarginMs,
    expiredGraceMs,
    maxWaitMs,
  } = params
  const maxAttemptsCap = backoffMs.length
  const pickBackoff = () => {
    if (runCount >= maxAttemptsCap) return null
    const idx = Math.min(runCount, maxAttemptsCap - 1)
    return {
      resumeAtMs: nowMs + backoffMs[idx]!,
      attempt: runCount + 1,
      maxAttempts: maxAttemptsCap,
    }
  }

  if (rapidBounce) return pickBackoff()
  if (
    resetAtMs !== null &&
    resetAtMs > nowMs &&
    resetAtMs - nowMs <= maxWaitMs
  ) {
    return { resumeAtMs: resetAtMs + resetMarginMs }
  }
  if (resetAtMs !== null && resetAtMs <= nowMs - expiredGraceMs) {
    // Reset timestamp already passed beyond clock-skew grace: stale notice, do not loop.
    return null
  }
  if (
    resetAtMs !== null &&
    resetAtMs > nowMs - expiredGraceMs &&
    resetAtMs <= nowMs
  ) {
    return { resumeAtMs: nowMs + resetMarginMs }
  }
  return pickBackoff()
}

export function migrateSnoozeAddressMarks(
  oldAddr: string,
  newAddr: string,
  fired: Map<string, IncidentMark>,
  autoRuns: Map<string, AutoRunMark>,
): void {
  if (oldAddr === newAddr) return
  const firedMark = fired.get(oldAddr)
  if (firedMark) {
    fired.delete(oldAddr)
    fired.set(newAddr, firedMark)
  }
  const runMark = autoRuns.get(oldAddr)
  if (runMark) {
    autoRuns.delete(oldAddr)
    autoRuns.set(newAddr, runMark)
  }
}

export function buildPersistedSnoozeDoc(
  items: Map<string, StoredSnoozeItem>,
  dismissed: Map<string, IncidentMark>,
  fired: Map<string, IncidentMark>,
  autoRuns: Map<string, AutoRunMark>,
  nowMs: number,
): PersistedSnoozeDoc {
  const cutoff = nowMs - SNOOZE_STATE_TTL_MS
  for (const [k, v] of [...dismissed]) {
    if (v.atMs <= cutoff) dismissed.delete(k)
  }
  for (const [k, v] of [...fired]) {
    if (v.atMs <= cutoff) fired.delete(k)
  }
  for (const [k, v] of [...autoRuns]) {
    if (v.atMs <= cutoff) autoRuns.delete(k)
  }
  return {
    items: [...items.values()],
    ...(dismissed.size > 0 ? { dismissed: Object.fromEntries(dismissed) } : {}),
    ...(fired.size > 0 ? { fired: Object.fromEntries(fired) } : {}),
    ...(autoRuns.size > 0 ? { autoRuns: Object.fromEntries(autoRuns) } : {}),
  }
}

export type StoredSnoozeItem = HerdrSnoozeState & {
  incidentKey?: string
}

export type PersistedSnoozeDoc = {
  items: StoredSnoozeItem[]
  dismissed?: Record<string, IncidentMark>
  fired?: Record<string, IncidentMark>
  autoRuns?: Record<string, AutoRunMark>
}

export function resolveSnoozeStorePath(userDataDir?: string): string {
  if (userDataDir) return join(userDataDir, 'herdr-snoozed.json')
  const prefOverride = process.env.VELA_DESKTOP_PREFERENCES_PATH?.trim()
  if (prefOverride) return join(dirname(prefOverride), 'herdr-snoozed.json')
  const dir = process.env.VELA_DIR ?? process.cwd()
  return join(dir, 'herdr-snoozed.json')
}

export function toPublicSnoozeState(item: StoredSnoozeItem): HerdrSnoozeState {
  const { incidentKey: _internal, ...pub } = item
  return { ...pub }
}

function sanitizeMarks(
  raw: unknown,
  cutoffMs: number,
): Map<string, IncidentMark> {
  const out = new Map<string, IncidentMark>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [addr, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!addr || !val || typeof val !== 'object') continue
    const rec = val as Partial<IncidentMark>
    if (
      typeof rec.key === 'string' &&
      rec.key &&
      typeof rec.atMs === 'number' &&
      Number.isFinite(rec.atMs) &&
      rec.atMs > cutoffMs
    ) {
      out.set(addr, {
        key: rec.key,
        atMs: Math.round(rec.atMs),
        ...(typeof rec.turn === 'number' && Number.isInteger(rec.turn)
          ? { turn: rec.turn }
          : {}),
        ...(typeof rec.detail === 'string' && rec.detail.trim()
          ? { detail: rec.detail.trim() }
          : {}),
        ...(rec.userCancelled === true ? { userCancelled: true } : {}),
      })
    }
  }
  return out
}

function sanitizeAutoRuns(
  raw: unknown,
  cutoffMs: number,
): Map<string, AutoRunMark> {
  const out = new Map<string, AutoRunMark>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [addr, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!addr || !val || typeof val !== 'object') continue
    const rec = val as Partial<AutoRunMark>
    if (
      typeof rec.count === 'number' &&
      Number.isInteger(rec.count) &&
      rec.count > 0 &&
      typeof rec.atMs === 'number' &&
      Number.isFinite(rec.atMs) &&
      rec.atMs > cutoffMs
    ) {
      out.set(addr, { count: rec.count, atMs: Math.round(rec.atMs) })
    }
  }
  return out
}

export function loadPersistedSnoozeDoc(
  filePath: string,
  nowMs: number,
): {
  items: Map<string, StoredSnoozeItem>
  dismissed: Map<string, IncidentMark>
  fired: Map<string, IncidentMark>
  autoRuns: Map<string, AutoRunMark>
  dirty: boolean
} {
  const items = new Map<string, StoredSnoozeItem>()
  const cutoff = nowMs - SNOOZE_STATE_TTL_MS
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error(`Could not read snoozed state at ${filePath}:`, error)
    }
    return {
      items,
      dismissed: new Map(),
      fired: new Map(),
      autoRuns: new Map(),
      dirty: false,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      items,
      dismissed: new Map(),
      fired: new Map(),
      autoRuns: new Map(),
      dirty: false,
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      items,
      dismissed: new Map(),
      fired: new Map(),
      autoRuns: new Map(),
      dirty: false,
    }
  }
  const doc = parsed as Partial<PersistedSnoozeDoc>
  let dirty = false
  if (Array.isArray(doc.items)) {
    for (const rawItem of doc.items) {
      if (items.size >= MAX_SNOOZED_ENTRIES) break
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        continue
      }
      const rec = rawItem as Partial<StoredSnoozeItem>
      if (
        typeof rec.terminal !== 'string' ||
        !rec.terminal.trim() ||
        typeof rec.resumeAtMs !== 'number' ||
        !Number.isFinite(rec.resumeAtMs) ||
        typeof rec.snoozedAtMs !== 'number' ||
        !Number.isFinite(rec.snoozedAtMs)
      ) {
        dirty = true
        continue
      }
      if (rec.resumeAtMs <= nowMs - SNOOZE_STALE_RESTORE_MS) {
        dirty = true
        continue
      }
      const resumeAtMs = Math.max(
        Math.round(rec.resumeAtMs),
        nowMs + SNOOZE_RELOAD_DELAY_MS,
      )
      items.set(rec.terminal, {
        terminal: rec.terminal,
        resumeAtMs,
        snoozedAtMs: Math.round(rec.snoozedAtMs),
        reason: rec.reason === 'manual' ? 'manual' : 'usage_limit',
        auto: rec.auto === true,
        ...(typeof rec.prompt === 'string' && rec.prompt.trim()
          ? { prompt: rec.prompt.trim() }
          : {}),
        ...(typeof rec.detail === 'string' && rec.detail.trim()
          ? { detail: rec.detail.trim() }
          : {}),
        ...(rec.windowKind ? { windowKind: rec.windowKind } : {}),
        ...(typeof rec.attempt === 'number' && Number.isInteger(rec.attempt)
          ? { attempt: rec.attempt }
          : {}),
        ...(typeof rec.maxAttempts === 'number' &&
        Number.isInteger(rec.maxAttempts)
          ? { maxAttempts: rec.maxAttempts }
          : {}),
        ...(typeof rec.lastError === 'string' && rec.lastError.trim()
          ? { lastError: rec.lastError.trim() }
          : {}),
        ...(typeof rec.incidentKey === 'string' && rec.incidentKey
          ? { incidentKey: rec.incidentKey }
          : {}),
      })
    }
  }
  return {
    items,
    dismissed: sanitizeMarks(doc.dismissed, cutoff),
    fired: sanitizeMarks(doc.fired, cutoff),
    autoRuns: sanitizeAutoRuns(doc.autoRuns, cutoff),
    dirty,
  }
}

export function savePersistedSnoozeDoc(
  filePath: string,
  doc: PersistedSnoozeDoc,
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  const payload = `${JSON.stringify(doc, null, 2)}\n`
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

/** Probes screen and optional latest transcript text for a rate-limit notice. */
export async function probeRateLimitForTerminal(params: {
  terminal: HerdrTerminal
  nowMs: number
  readScreen: (address: string) => Promise<{ text?: string } | null>
  readLatestAssistantText?: (address: string) => Promise<string | null>
}): Promise<ParsedRateLimit | null> {
  const { terminal, nowMs, readScreen, readLatestAssistantText } = params
  let detected: ParsedRateLimit | null = null
  try {
    const screenRes = await readScreen(terminal.address)
    if (screenRes?.text) {
      detected = inspectTerminalScreen({
        screen: screenRes.text,
        terminal,
        nowMs,
      }).facts.rateLimit
    }
  } catch {
    // Fall through to transcript check.
  }
  if (!detected && readLatestAssistantText) {
    const text = await readLatestAssistantText(terminal.address).catch(
      () => null,
    )
    if (text) {
      detected = parseRateLimitText(
        text,
        nowMs,
        terminal.status?.state === 'error',
      )
    }
  }
  return detected
}

/** Returns true if a snoozed terminal's blocked screen is a rate-limit notice/menu, false for real approvals, or null when the screen is unavailable or empty. */
export async function checkBlockedScreenIsRateLimit(params: {
  terminal: HerdrTerminal
  nowMs: number
  readScreen: (address: string) => Promise<{ text?: string } | null>
}): Promise<boolean | null> {
  if (parseTerminalStatusRateLimit(params.terminal.status, params.nowMs)) {
    return true
  }
  let text: string | undefined
  try {
    text = (await params.readScreen(params.terminal.address))?.text
  } catch {
    return null
  }
  if (!text?.trim()) return null
  const { facts } = inspectTerminalScreen({
    screen: text,
    terminal: params.terminal,
    nowMs: params.nowMs,
  })
  return Boolean(facts.rateLimit || facts.claudeLimitMenuOpen)
}

/** Wakes/reconnects/resumes a snoozed terminal, dismisses Claude's limit menu, and sends the resume prompt. */
export async function performSnoozeWake(params: {
  address: string
  prompt: string | null
  getSnapshot: () => HerdrSnapshot
  readScreen: (address: string) => Promise<{ text?: string } | null>
  sendEscape: (address: string) => Promise<void>
  deliver: (address: string, prompt: string) => Promise<unknown>
  ensureAwakeForSend?: (address: string) => Promise<string>
  reconnectDisconnectedTerminal?: (address: string) => Promise<string | null>
  resumeFinishedTerminal?: (address: string) => Promise<string | null>
  notifySent?: (address: string) => void
  sleep?: (ms: number) => Promise<void>
}): Promise<string> {
  let targetAddr = params.address
  if (params.ensureAwakeForSend) {
    targetAddr = await params.ensureAwakeForSend(params.address)
  }
  const snap = params.getSnapshot()
  const snapTerm = snap.terminals.find((t) => t.address === targetAddr)
  if (snap.disconnected?.[targetAddr]) {
    if (!params.reconnectDisconnectedTerminal) {
      throw new Error(
        `Cannot auto-resume disconnected terminal ${targetAddr}: reconnect unavailable`,
      )
    }
    const reconnected = await params.reconnectDisconnectedTerminal(targetAddr)
    if (!reconnected) {
      throw new Error(
        `Could not reconnect disconnected terminal ${targetAddr} before resuming`,
      )
    }
    targetAddr = reconnected
  } else if (
    snapTerm &&
    snapTerm.state !== 'live' &&
    params.resumeFinishedTerminal
  ) {
    const resumed = await params.resumeFinishedTerminal(targetAddr)
    if (resumed) targetAddr = resumed
  }

  if (!params.prompt) return targetAddr

  const targetTerm = params
    .getSnapshot()
    .terminals.find((t) => t.address === targetAddr)
  const engine = resolveTerminalScreenEngine(targetTerm)
  if (engine === 'claude') {
    const readText = async () =>
      (await params.readScreen(targetAddr).catch(() => null))?.text ?? null
    const initialScreen = await readText()
    if (initialScreen) {
      await dismissClaudeLimitMenuForKeysClient({
        engine,
        address: targetAddr,
        initialScreen,
        readScreen: readText,
        sendEsc: () => params.sendEscape(targetAddr),
        sleep: params.sleep,
      })
    }
  }

  await params.deliver(targetAddr, params.prompt)
  params.notifySent?.(targetAddr)
  return targetAddr
}

export function migrateSnoozeSlotState(params: {
  oldAddress: string
  newAddress: string
  items: Map<string, StoredSnoozeItem>
  fired: Map<string, IncidentMark>
  autoRuns: Map<string, AutoRunMark>
  inFlightWakes: ReadonlySet<string>
  prevStatus: Map<string, string>
  evaluatedSig: Map<string, string>
  snoozedBlockedSig: Map<string, string>
  suspendedOnWorking: Map<string, SuspendedWorkingSnooze>
}): { dirty: boolean; itemMoved: boolean } {
  const { oldAddress, newAddress } = params
  params.prevStatus.delete(oldAddress)
  params.evaluatedSig.delete(oldAddress)
  params.snoozedBlockedSig.delete(oldAddress)
  params.suspendedOnWorking.delete(oldAddress)
  let dirty = false
  if (params.fired.has(oldAddress) || params.autoRuns.has(oldAddress)) {
    migrateSnoozeAddressMarks(
      oldAddress,
      newAddress,
      params.fired,
      params.autoRuns,
    )
    dirty = true
  }
  const existing = params.items.get(oldAddress)
  if (existing && !params.inFlightWakes.has(oldAddress)) {
    params.items.delete(oldAddress)
    params.items.set(newAddress, { ...existing, terminal: newAddress })
    return { dirty: true, itemMoved: true }
  }
  return { dirty, itemMoved: false }
}

export function computeNextSnoozeWakeDelayMs(
  items: Iterable<StoredSnoozeItem>,
  inFlightWakes: ReadonlySet<string>,
  nowMs: number,
  maxDelayMs: number,
): number | null {
  let minDelay: number | null = null
  for (const item of items) {
    if (item.lastError || inFlightWakes.has(item.terminal)) continue
    const remaining = Math.max(10, item.resumeAtMs - nowMs)
    if (minDelay === null || remaining < minDelay) minDelay = remaining
  }
  return minDelay === null ? null : Math.min(maxDelayMs, minDelay)
}

export function pruneMissingSnoozeItems(
  snapshot: HerdrSnapshot,
  items: Map<string, StoredSnoozeItem>,
  inFlightWakes: ReadonlySet<string>,
): boolean {
  const liveOrSleeping = new Set<string>(Object.keys(snapshot.sleeping ?? {}))
  for (const t of snapshot.terminals) {
    if (t.state === 'live') liveOrSleeping.add(t.address)
  }
  let pruned = false
  for (const addr of [...items.keys()]) {
    if (!liveOrSleeping.has(addr) && !inFlightWakes.has(addr)) {
      items.delete(addr)
      pruned = true
    }
  }
  return pruned
}
