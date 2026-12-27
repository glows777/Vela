import { isPendingLaunchAddress } from '../herdr/use-herdr-launch.ts'
import { getLayoutSnapshot, setLayoutSidebarWidth } from './layout-store.ts'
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

const MAX_PERSISTED_DRAFTS = 50
const MAX_DRAFT_CHARS = 32_768
const MAX_DRAFTS_TOTAL_CHARS = 200_000
const PERSISTED_DRAFTS_VERSION = 2
const MAX_DRAFT_ATTACHMENT_NAMES = 20
const MAX_ATTACHMENT_NAME_CHARS = 120
const MAX_DRAFT_ATTACHMENT_TOTAL_CHARS = 20_000
const MAX_DRAFT_QUOTES = 10
const MAX_DRAFT_QUOTE_TEXT_CHARS = 2_000
const MAX_DRAFT_QUOTE_META_CHARS = 120
const MAX_DRAFT_QUOTES_TOTAL_CHARS = 40_000

export type PersistedDraftQuote = {
  messageId: string
  authorLabel: string
  timestamp?: string
  text: string
}

const PERSISTABLE_DRAFT_PREFIXES = [
  'home:',
  'project:',
  'session:',
  'herdr:',
] as const

export type PersistedViewState = {
  view: Exclude<View, { name: 'history' } | { name: 'archived-agent' }>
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
): Exclude<View, { name: 'history' } | { name: 'archived-agent' }> | undefined {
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
    case 'project-v2':
      if (typeof raw.slug !== 'string' || !raw.slug.trim()) return undefined
      return { name: 'project-v2', slug: raw.slug }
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
  if (view.name === 'history' || view.name === 'archived-agent') return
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

type PersistedDraftStore = {
  drafts: Map<string, string>
  attachments: Map<string, string[]>
  quotes: Map<string, PersistedDraftQuote[]>
}

function sanitizeDraftQuote(raw: unknown): PersistedDraftQuote | undefined {
  if (!isPlainRecord(raw)) return undefined
  const messageId =
    typeof raw.messageId === 'string'
      ? raw.messageId.trim().slice(0, MAX_DRAFT_QUOTE_META_CHARS)
      : ''
  const authorLabel =
    typeof raw.authorLabel === 'string'
      ? raw.authorLabel.trim().slice(0, MAX_DRAFT_QUOTE_META_CHARS)
      : ''
  const text =
    typeof raw.text === 'string'
      ? raw.text.slice(0, MAX_DRAFT_QUOTE_TEXT_CHARS)
      : ''
  if (!messageId || !authorLabel || !text.trim()) return undefined
  const timestamp =
    typeof raw.timestamp === 'string' && raw.timestamp.trim()
      ? raw.timestamp.trim().slice(0, 48)
      : undefined
  return {
    messageId,
    authorLabel,
    ...(timestamp ? { timestamp } : {}),
    text,
  }
}

function sanitizeAttachmentName(raw: string): string | undefined {
  const base = raw.trim().split(/[\\/]/).pop()?.trim()
  if (!base) return undefined
  const cleaned = Array.from(base, (char) => {
    const code = char.codePointAt(0) ?? 0
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : char
  }).join('')
  const name = cleaned.slice(0, MAX_ATTACHMENT_NAME_CHARS).trim()
  return name || undefined
}

function readPersistedDraftStore(
  storage: Storage,
): PersistedDraftStore | undefined {
  let raw: string | null
  try {
    raw = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)
  } catch {
    return undefined
  }
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) {
      safeRemove(storage, COMPOSER_DRAFTS_STORAGE_KEY)
      return undefined
    }
    let draftRecord: Record<string, unknown> = parsed
    let attachmentRecord: Record<string, unknown> = {}
    let quoteRecord: Record<string, unknown> = {}
    if ('version' in parsed) {
      if (
        parsed.version !== PERSISTED_DRAFTS_VERSION ||
        !isPlainRecord(parsed.drafts) ||
        (parsed.attachments !== undefined &&
          !isPlainRecord(parsed.attachments)) ||
        (parsed.quotes !== undefined && !isPlainRecord(parsed.quotes))
      ) {
        safeRemove(storage, COMPOSER_DRAFTS_STORAGE_KEY)
        return undefined
      }
      draftRecord = parsed.drafts
      attachmentRecord = parsed.attachments ?? {}
      quoteRecord = parsed.quotes ?? {}
    }
    const drafts = new Map<string, string>()
    let total = 0
    for (const [key, value] of Object.entries(draftRecord)) {
      if (drafts.size >= MAX_PERSISTED_DRAFTS) break
      if (!isPersistableDraftKey(key) || typeof value !== 'string') continue
      if (!value.trim() || value.length > MAX_DRAFT_CHARS) continue
      if (total + value.length > MAX_DRAFTS_TOTAL_CHARS) continue
      drafts.set(key, value)
      total += value.length
    }
    const attachments = new Map<string, string[]>()
    let attachmentTotal = 0
    for (const [key, value] of Object.entries(attachmentRecord)) {
      if (attachments.size >= MAX_PERSISTED_DRAFTS) break
      if (!isPersistableDraftKey(key) || !Array.isArray(value)) continue
      const names: string[] = []
      for (const item of value) {
        if (names.length >= MAX_DRAFT_ATTACHMENT_NAMES) break
        if (typeof item !== 'string') continue
        const name = sanitizeAttachmentName(item)
        if (!name) continue
        if (attachmentTotal + name.length > MAX_DRAFT_ATTACHMENT_TOTAL_CHARS)
          break
        names.push(name)
        attachmentTotal += name.length
      }
      if (names.length > 0) attachments.set(key, names)
    }
    const quotes = new Map<string, PersistedDraftQuote[]>()
    let quoteTotal = 0
    for (const [key, value] of Object.entries(quoteRecord)) {
      if (quotes.size >= MAX_PERSISTED_DRAFTS) break
      if (!isPersistableDraftKey(key) || !Array.isArray(value)) continue
      const items: PersistedDraftQuote[] = []
      for (const rawItem of value) {
        if (items.length >= MAX_DRAFT_QUOTES) break
        const item = sanitizeDraftQuote(rawItem)
        if (!item) continue
        const size =
          item.text.length + item.authorLabel.length + item.messageId.length
        if (quoteTotal + size > MAX_DRAFT_QUOTES_TOTAL_CHARS) break
        items.push(item)
        quoteTotal += size
      }
      if (items.length > 0) quotes.set(key, items)
    }
    return { drafts, attachments, quotes }
  } catch {
    safeRemove(storage, COMPOSER_DRAFTS_STORAGE_KEY)
    return undefined
  }
}

export function loadPersistedDrafts(): Map<string, string> {
  const storage = getStorage()
  if (!storage) return new Map()
  return readPersistedDraftStore(storage)?.drafts ?? new Map()
}

export function loadPersistedDraftAttachments(): Map<string, string[]> {
  const storage = getStorage()
  if (!storage) return new Map()
  return readPersistedDraftStore(storage)?.attachments ?? new Map()
}

export function loadPersistedDraftQuotes(): Map<string, PersistedDraftQuote[]> {
  const storage = getStorage()
  if (!storage) return new Map()
  return readPersistedDraftStore(storage)?.quotes ?? new Map()
}

export function savePersistedDrafts(
  drafts: ReadonlyMap<string, string>,
  attachments: ReadonlyMap<string, readonly string[]> = new Map(),
  quotes: ReadonlyMap<string, readonly PersistedDraftQuote[]> = new Map(),
): void {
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
  const attachmentEntries: [string, string[]][] = []
  let attachmentTotal = 0
  for (const [key, values] of Array.from(attachments.entries()).reverse()) {
    if (attachmentEntries.length >= MAX_PERSISTED_DRAFTS) break
    if (!isPersistableDraftKey(key)) continue
    const names: string[] = []
    for (const value of values) {
      if (names.length >= MAX_DRAFT_ATTACHMENT_NAMES) break
      const name = sanitizeAttachmentName(value)
      if (!name) continue
      if (attachmentTotal + name.length > MAX_DRAFT_ATTACHMENT_TOTAL_CHARS)
        break
      names.push(name)
      attachmentTotal += name.length
    }
    if (names.length > 0) attachmentEntries.push([key, names])
  }
  const quoteEntries: [string, PersistedDraftQuote[]][] = []
  let quoteTotal = 0
  for (const [key, values] of Array.from(quotes.entries()).reverse()) {
    if (quoteEntries.length >= MAX_PERSISTED_DRAFTS) break
    if (!isPersistableDraftKey(key)) continue
    const items: PersistedDraftQuote[] = []
    for (const value of values) {
      if (items.length >= MAX_DRAFT_QUOTES) break
      const item = sanitizeDraftQuote(value)
      if (!item) continue
      const size =
        item.text.length + item.authorLabel.length + item.messageId.length
      if (quoteTotal + size > MAX_DRAFT_QUOTES_TOTAL_CHARS) break
      items.push(item)
      quoteTotal += size
    }
    if (items.length > 0) quoteEntries.push([key, items])
  }
  try {
    if (
      entries.length === 0 &&
      attachmentEntries.length === 0 &&
      quoteEntries.length === 0
    ) {
      storage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY)
      return
    }
    entries.reverse()
    attachmentEntries.reverse()
    quoteEntries.reverse()
    const payload =
      attachmentEntries.length > 0 || quoteEntries.length > 0
        ? {
            version: PERSISTED_DRAFTS_VERSION,
            drafts: Object.fromEntries(entries),
            ...(attachmentEntries.length > 0
              ? { attachments: Object.fromEntries(attachmentEntries) }
              : {}),
            ...(quoteEntries.length > 0
              ? { quotes: Object.fromEntries(quoteEntries) }
              : {}),
          }
        : Object.fromEntries(entries)
    storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(payload))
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
  return getLayoutSnapshot().sidebarWidth
}

/** Persists a custom left sidebar width, or clears it back to the `240px` default when `null`. */
export function saveSidebarWidth(width: number | null): void {
  if (width === null) {
    setLayoutSidebarWidth(null)
  } else if (Number.isFinite(width)) {
    setLayoutSidebarWidth(clampSidebarWidth(width))
  }
}
