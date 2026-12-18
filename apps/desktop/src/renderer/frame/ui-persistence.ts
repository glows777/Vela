import { isPendingLaunchAddress } from '../herdr/use-herdr-launch.ts'
import type { View } from './view-history.ts'

export const LAST_VIEW_STORAGE_KEY = 'vela:last-view'
export const COMPOSER_DRAFTS_STORAGE_KEY = 'vela:composer-drafts'
export const SIDEBAR_WIDTH_STORAGE_KEY = 'vela:sidebar-width'

export const SIDEBAR_MIN_WIDTH = 180
export const SIDEBAR_DEFAULT_WIDTH = 240
export const SIDEBAR_NARROW_DEFAULT_WIDTH = 220
export const SIDEBAR_MAX_WIDTH = 420
const SIDEBAR_NARROW_BREAKPOINT = 900
const SIDEBAR_MIN_MAIN_WIDTH = 520
const STRICT_INT_RE = /^\d+$/

const MAX_PERSISTED_DRAFTS = 50
const MAX_DRAFT_CHARS = 32_768
const MAX_DRAFTS_TOTAL_CHARS = 200_000

const PERSISTABLE_DRAFT_PREFIXES = [
  'home:',
  'project:',
  'session:',
  'quick:',
  'herdr:',
] as const

export type PersistedViewState = {
  view: Exclude<View, { name: 'history' }>
  panelSessionId?: string
  folder?: string
}

function getStorage(): Storage | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    return localStorage
  } catch {
    return undefined
  }
}

function safeRemove(storage: Storage, key: string): void {
  try {
    storage.removeItem(key)
  } catch {
    // Ignore storage removal errors in restricted contexts.
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePersistedView(
  raw: unknown,
): Exclude<View, { name: 'history' }> | undefined {
  if (!isPlainRecord(raw) || typeof raw.name !== 'string') return undefined
  switch (raw.name) {
    case 'home':
    case 'routines':
    case 'memory':
    case 'settings':
      return { name: raw.name }
    case 'project':
      if (typeof raw.projectId !== 'string' || !raw.projectId.trim())
        return undefined
      return { name: 'project', projectId: raw.projectId }
    case 'agent':
      if (
        typeof raw.address !== 'string' ||
        !raw.address.trim() ||
        isPendingLaunchAddress(raw.address)
      ) {
        return undefined
      }
      return { name: 'agent', address: raw.address }
    default:
      return undefined
  }
}

export function loadLastView(): PersistedViewState | undefined {
  const storage = getStorage()
  if (!storage) return undefined
  let raw: string | null
  try {
    raw = storage.getItem(LAST_VIEW_STORAGE_KEY)
  } catch {
    return undefined
  }
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) {
      safeRemove(storage, LAST_VIEW_STORAGE_KEY)
      return undefined
    }
    const view = parsePersistedView(parsed.view)
    if (!view) {
      safeRemove(storage, LAST_VIEW_STORAGE_KEY)
      return undefined
    }
    if (
      parsed.panelSessionId !== undefined &&
      typeof parsed.panelSessionId !== 'string'
    ) {
      safeRemove(storage, LAST_VIEW_STORAGE_KEY)
      return undefined
    }
    if (parsed.folder !== undefined && typeof parsed.folder !== 'string') {
      safeRemove(storage, LAST_VIEW_STORAGE_KEY)
      return undefined
    }
    return {
      view,
      ...(parsed.panelSessionId
        ? { panelSessionId: parsed.panelSessionId }
        : {}),
      ...(parsed.folder ? { folder: parsed.folder } : {}),
    }
  } catch {
    safeRemove(storage, LAST_VIEW_STORAGE_KEY)
    return undefined
  }
}

export function saveLastView(
  view: View,
  panelSessionId?: string,
  folder?: string,
): void {
  if (view.name === 'history') return
  if (view.name === 'agent' && isPendingLaunchAddress(view.address)) return
  const storage = getStorage()
  if (!storage) return
  const sessionId = view.name === 'project' ? panelSessionId : undefined
  try {
    if (view.name === 'home' && !sessionId) {
      storage.removeItem(LAST_VIEW_STORAGE_KEY)
      return
    }
    const payload: PersistedViewState = {
      view,
      ...(sessionId ? { panelSessionId: sessionId } : {}),
      ...(folder ? { folder } : {}),
    }
    storage.setItem(LAST_VIEW_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota or security errors safely.
  }
}

export function isPersistableDraftKey(key: string): boolean {
  return PERSISTABLE_DRAFT_PREFIXES.some((prefix) => key.startsWith(prefix))
}

export function loadPersistedDrafts(): Map<string, string> {
  const result = new Map<string, string>()
  const storage = getStorage()
  if (!storage) return result
  let raw: string | null
  try {
    raw = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)
  } catch {
    return result
  }
  if (!raw) return result
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) {
      safeRemove(storage, COMPOSER_DRAFTS_STORAGE_KEY)
      return result
    }
    let total = 0
    for (const [key, value] of Object.entries(parsed)) {
      if (result.size >= MAX_PERSISTED_DRAFTS) break
      if (!isPersistableDraftKey(key) || typeof value !== 'string') continue
      if (!value.trim() || value.length > MAX_DRAFT_CHARS) continue
      if (total + value.length > MAX_DRAFTS_TOTAL_CHARS) continue
      result.set(key, value)
      total += value.length
    }
    return result
  } catch {
    safeRemove(storage, COMPOSER_DRAFTS_STORAGE_KEY)
    return result
  }
}

export function savePersistedDrafts(drafts: ReadonlyMap<string, string>): void {
  const storage = getStorage()
  if (!storage) return
  const entries: [string, string][] = []
  let total = 0
  // Keep the most recently written drafts within entry and byte caps.
  for (const [key, value] of Array.from(drafts.entries()).reverse()) {
    if (entries.length >= MAX_PERSISTED_DRAFTS) break
    if (!isPersistableDraftKey(key) || !value.trim()) continue
    if (value.length > MAX_DRAFT_CHARS) continue
    if (total + value.length > MAX_DRAFTS_TOTAL_CHARS) continue
    entries.push([key, value])
    total += value.length
  }
  try {
    if (entries.length === 0) {
      storage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY)
      return
    }
    entries.reverse()
    storage.setItem(
      COMPOSER_DRAFTS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    )
  } catch {
    // Ignore storage quota or security errors safely.
  }
}

/** Returns the default unresized sidebar width (`240px` desktop, `220px` at `<= 900px`). */
export function defaultSidebarWidth(viewportWidth?: number): number {
  if (
    typeof viewportWidth === 'number' &&
    Number.isFinite(viewportWidth) &&
    viewportWidth > 0 &&
    viewportWidth <= SIDEBAR_NARROW_BREAKPOINT
  ) {
    return SIDEBAR_NARROW_DEFAULT_WIDTH
  }
  return SIDEBAR_DEFAULT_WIDTH
}

/** Returns the maximum allowed sidebar width for the given viewport width. */
export function maxSidebarWidth(viewportWidth?: number): number {
  if (
    typeof viewportWidth === 'number' &&
    Number.isFinite(viewportWidth) &&
    viewportWidth > 0 &&
    viewportWidth <= SIDEBAR_NARROW_BREAKPOINT
  ) {
    return Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.min(
        SIDEBAR_MAX_WIDTH,
        Math.floor(viewportWidth - SIDEBAR_MIN_MAIN_WIDTH),
      ),
    )
  }
  return SIDEBAR_MAX_WIDTH
}

/** Clamps a user-resized left sidebar width into `[180, 420]` (or narrower on `<= 900px` viewports). */
export function clampSidebarWidth(
  width: number,
  viewportWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : defaultSidebarWidth(viewportWidth)
  const upper = maxSidebarWidth(viewportWidth)
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(finite, upper))
}

/** Loads the persisted left sidebar width override, or `null` when using the `240px` default. */
export function loadSidebarWidth(): number | null {
  const storage = getStorage()
  if (!storage) return null
  let raw: string | null
  try {
    raw = storage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  const trimmed = raw.trim()
  if (!STRICT_INT_RE.test(trimmed)) {
    safeRemove(storage, SIDEBAR_WIDTH_STORAGE_KEY)
    return null
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (
    !Number.isFinite(parsed) ||
    parsed < SIDEBAR_MIN_WIDTH ||
    parsed > SIDEBAR_MAX_WIDTH
  ) {
    safeRemove(storage, SIDEBAR_WIDTH_STORAGE_KEY)
    return null
  }
  return parsed
}

/** Persists a custom left sidebar width, or clears it back to the `240px` default when `null`. */
export function saveSidebarWidth(width: number | null): void {
  const storage = getStorage()
  if (!storage) return
  try {
    if (width === null) {
      storage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY)
    } else if (Number.isFinite(width)) {
      storage.setItem(
        SIDEBAR_WIDTH_STORAGE_KEY,
        String(clampSidebarWidth(width)),
      )
    }
  } catch {
    // Ignore storage quota or security errors safely.
  }
}
