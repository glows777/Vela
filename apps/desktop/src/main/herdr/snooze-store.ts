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
import type { HerdrSnoozeState } from '../../shared/herdr.ts'

export const MAX_SNOOZED_ENTRIES = 128
export const SNOOZE_STATE_TTL_MS = 35 * 24 * 60 * 60_000
const SNOOZE_STALE_RESTORE_MS = 12 * 60 * 60_000
const SNOOZE_RELOAD_DELAY_MS = 5_000

export type IncidentMark = { key: string; atMs: number; turn?: number }
export type AutoRunMark = { count: number; atMs: number }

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
