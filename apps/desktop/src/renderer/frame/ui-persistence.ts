import type { View } from './view-history.ts'

export const SIDEBAR_GROUPS_STORAGE_KEY = 'vela:sidebar-groups-collapsed'
export const LAST_VIEW_STORAGE_KEY = 'vela:last-view'
export const COMPOSER_DRAFTS_STORAGE_KEY = 'vela:composer-drafts'

const MAX_COLLAPSED_GROUPS = 500
const MAX_PERSISTED_DRAFTS = 50
const MAX_DRAFT_CHARS = 32_768
const MAX_DRAFTS_TOTAL_CHARS = 200_000

const PERSISTABLE_DRAFT_PREFIXES = [
  'home:',
  'project:',
  'session:',
  'quick:',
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

export function loadCollapsedGroups(): Record<string, boolean> {
  const storage = getStorage()
  if (!storage) return {}
  let raw: string | null
  try {
    raw = storage.getItem(SIDEBAR_GROUPS_STORAGE_KEY)
  } catch {
    return {}
  }
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) {
      safeRemove(storage, SIDEBAR_GROUPS_STORAGE_KEY)
      return {}
    }
    const result: Record<string, boolean> = {}
    let count = 0
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true && count < MAX_COLLAPSED_GROUPS) {
        result[key] = true
        count++
      }
    }
    return result
  } catch {
    safeRemove(storage, SIDEBAR_GROUPS_STORAGE_KEY)
    return {}
  }
}

export function saveCollapsedGroups(map: Record<string, boolean>): void {
  const storage = getStorage()
  if (!storage) return
  const collapsedOnly: Record<string, true> = {}
  let count = 0
  for (const [key, value] of Object.entries(map)) {
    if (value === true && count < MAX_COLLAPSED_GROUPS) {
      collapsedOnly[key] = true
      count++
    }
  }
  try {
    if (count === 0) storage.removeItem(SIDEBAR_GROUPS_STORAGE_KEY)
    else
      storage.setItem(SIDEBAR_GROUPS_STORAGE_KEY, JSON.stringify(collapsedOnly))
  } catch {
    // Ignore storage quota or security errors safely.
  }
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
    case 'quick':
      if (
        raw.workspaceCwd !== undefined &&
        typeof raw.workspaceCwd !== 'string'
      )
        return undefined
      return raw.workspaceCwd
        ? { name: 'quick', workspaceCwd: raw.workspaceCwd }
        : { name: 'quick' }
    case 'project':
      if (typeof raw.projectId !== 'string' || !raw.projectId.trim())
        return undefined
      return { name: 'project', projectId: raw.projectId }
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
  const storage = getStorage()
  if (!storage) return
  const sessionId =
    view.name === 'quick' || view.name === 'project'
      ? panelSessionId
      : undefined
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
