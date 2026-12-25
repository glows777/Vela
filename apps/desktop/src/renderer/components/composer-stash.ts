/**
 * Global persistent 20-item LIFO Prompt Stash (`Cmd/Ctrl+S`), shared across
 * all chats and persisted in `localStorage`.
 */

const COMPOSER_STASH_STORAGE_KEY = 'vela:composer-stash'
export const COMPOSER_STASH_MAX = 20

const MAX_STASH_ITEM_CHARS = 32_768
const STASH_SNIPPET_MAX_CHARS = 90

export type StashEntry = {
  id: string
  text: string
  createdAt: number
}

let loaded = false
let seq = 0
let entries: readonly StashEntry[] = []
const listeners = new Set<() => void>()

function getStorage(): Storage | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    return localStorage
  } catch {
    return undefined
  }
}

function notify(): void {
  for (const listener of listeners) listener()
}

function loadStash(): void {
  if (loaded) return
  loaded = true
  const storage = getStorage()
  if (!storage) return
  let raw: string | null
  try {
    raw = storage.getItem(COMPOSER_STASH_STORAGE_KEY)
  } catch {
    return
  }
  if (!raw) return
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      storage.removeItem(COMPOSER_STASH_STORAGE_KEY)
      return
    }
    const next: StashEntry[] = []
    for (const item of parsed) {
      if (next.length >= COMPOSER_STASH_MAX) break
      if (typeof item !== 'object' || item === null) continue
      const rec = item as {
        id?: unknown
        text?: unknown
        createdAt?: unknown
      }
      if (
        typeof rec.id !== 'string' ||
        !rec.id ||
        typeof rec.text !== 'string' ||
        !rec.text.trim() ||
        rec.text.length > MAX_STASH_ITEM_CHARS ||
        typeof rec.createdAt !== 'number' ||
        !Number.isFinite(rec.createdAt)
      ) {
        continue
      }
      next.push({ id: rec.id, text: rec.text, createdAt: rec.createdAt })
    }
    entries = next
  } catch {
    try {
      storage.removeItem(COMPOSER_STASH_STORAGE_KEY)
    } catch {
      // Ignore storage cleanup errors.
    }
  }
}

function saveStash(): void {
  const storage = getStorage()
  if (!storage) return
  try {
    if (entries.length === 0) {
      storage.removeItem(COMPOSER_STASH_STORAGE_KEY)
      return
    }
    storage.setItem(COMPOSER_STASH_STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // Ignore storage quota or security errors safely.
  }
}

/** Snapshot getter compatible with `useSyncExternalStore`. */
export function getStashEntries(): readonly StashEntry[] {
  loadStash()
  return entries
}

/** Subscribes to global stash mutations. */
export function subscribeStash(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Pushes non-empty text onto the top of the global LIFO stash (capped at 20). */
export function pushStash(
  rawText: string,
  now = Date.now(),
): StashEntry | null {
  loadStash()
  const text = rawText.trim()
  if (!text || text.length > MAX_STASH_ITEM_CHARS) return null
  seq += 1
  const entry: StashEntry = {
    id: `${now.toString(36)}-${seq}`,
    text,
    createdAt: now,
  }
  entries = [entry, ...entries].slice(0, COMPOSER_STASH_MAX)
  saveStash()
  notify()
  return entry
}

/** Removes entry `id` from the stash and merges it cleanly into `currentDraft`. */
export function popStash(
  id: string,
  currentDraft: string,
): { entry: StashEntry; nextText: string } | null {
  loadStash()
  const idx = entries.findIndex((item) => item.id === id)
  if (idx < 0) return null
  const entry = entries[idx]!
  entries = [...entries.slice(0, idx), ...entries.slice(idx + 1)]
  saveStash()
  notify()
  const nextText =
    currentDraft.trim() === ''
      ? entry.text
      : `${currentDraft.trimEnd()}\n\n${entry.text}`
  return { entry, nextText }
}

/** Deletes a stashed entry by `id`. */
export function deleteStash(id: string): boolean {
  loadStash()
  const idx = entries.findIndex((item) => item.id === id)
  if (idx < 0) return false
  entries = [...entries.slice(0, idx), ...entries.slice(idx + 1)]
  saveStash()
  notify()
  return true
}

/** Collapses whitespace and clips a stashed prompt into a clean single-line preview. */
export function formatStashSnippet(
  text: string,
  maxChars = STASH_SNIPPET_MAX_CHARS,
): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(collapsed)
  if (chars.length <= maxChars) return collapsed
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`
}

/** Resets stash in-memory cache and optionally clears storage (for unit tests). */
export function resetStashForTest(clearStorage = false): void {
  loaded = false
  seq = 0
  entries = []
  if (clearStorage) {
    const storage = getStorage()
    try {
      storage?.removeItem(COMPOSER_STASH_STORAGE_KEY)
    } catch {
      // Ignore storage cleanup errors.
    }
  }
  notify()
}
