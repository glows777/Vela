/**
 * Bounded persistent per-session prompt history ring buffer for `<Composer />`.
 * Pressing `ArrowUp` when the caret is on line 1 (or empty composer) walks
 * previous sent prompts while preserving any in-progress draft so `ArrowDown`
 * restores it cleanly.
 */

const COMPOSER_HISTORY_STORAGE_KEY = 'vela:composer-history'

const MAX_HISTORY_PER_BOX = 50
const MAX_HISTORY_BOXES = 40
const MAX_HISTORY_ITEM_CHARS = 16_384
const MAX_HISTORY_TOTAL_CHARS = 250_000
const HISTORY_VERSION = 1

type HistoryBox = {
  box: string
  items: string[]
}

type HistoryNavState = {
  index: number
  savedDraft: string
  shownText: string
}

let loaded = false
let boxes: HistoryBox[] = []
const navByBox = new Map<string, HistoryNavState>()

function getStorage(): Storage | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    return localStorage
  } catch {
    return undefined
  }
}

function loadHistory(): void {
  if (loaded) return
  loaded = true
  const storage = getStorage()
  if (!storage) return
  let raw: string | null
  try {
    raw = storage.getItem(COMPOSER_HISTORY_STORAGE_KEY)
  } catch {
    return
  }
  if (!raw) return
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as { version?: unknown }).version !== HISTORY_VERSION ||
      !Array.isArray((parsed as { boxes?: unknown }).boxes)
    ) {
      storage.removeItem(COMPOSER_HISTORY_STORAGE_KEY)
      return
    }
    const nextBoxes: HistoryBox[] = []
    let totalChars = 0
    for (const rawBox of (parsed as { boxes: unknown[] }).boxes) {
      if (nextBoxes.length >= MAX_HISTORY_BOXES) break
      if (
        typeof rawBox !== 'object' ||
        rawBox === null ||
        typeof (rawBox as { box?: unknown }).box !== 'string' ||
        !Array.isArray((rawBox as { items?: unknown }).items)
      ) {
        continue
      }
      const box = (rawBox as { box: string }).box
      if (!box) continue
      const items: string[] = []
      for (const item of (rawBox as { items: unknown[] }).items) {
        if (typeof item !== 'string') continue
        const trimmed = item.trim()
        if (!trimmed || trimmed.length > MAX_HISTORY_ITEM_CHARS) continue
        if (totalChars + trimmed.length > MAX_HISTORY_TOTAL_CHARS) continue
        items.push(trimmed)
        totalChars += trimmed.length
      }
      if (items.length > 0) {
        nextBoxes.push({
          box,
          items: items.slice(-MAX_HISTORY_PER_BOX),
        })
      }
    }
    boxes = nextBoxes
  } catch {
    try {
      storage.removeItem(COMPOSER_HISTORY_STORAGE_KEY)
    } catch {
      // Ignore storage cleanup errors in restricted environments.
    }
  }
}

function saveHistory(): void {
  const storage = getStorage()
  if (!storage) return
  try {
    if (boxes.length === 0) {
      storage.removeItem(COMPOSER_HISTORY_STORAGE_KEY)
      return
    }
    const bounded: HistoryBox[] = []
    let totalChars = 0
    for (let i = boxes.length - 1; i >= 0; i--) {
      if (bounded.length >= MAX_HISTORY_BOXES) break
      const box = boxes[i]!
      const kept: string[] = []
      for (let j = box.items.length - 1; j >= 0; j--) {
        if (kept.length >= MAX_HISTORY_PER_BOX) break
        const item = box.items[j]!
        if (item.length > MAX_HISTORY_ITEM_CHARS) continue
        if (totalChars + item.length > MAX_HISTORY_TOTAL_CHARS) continue
        kept.push(item)
        totalChars += item.length
      }
      if (kept.length > 0) {
        kept.reverse()
        bounded.push({ box: box.box, items: kept })
      }
    }
    bounded.reverse()
    boxes = bounded
    storage.setItem(
      COMPOSER_HISTORY_STORAGE_KEY,
      JSON.stringify({ version: HISTORY_VERSION, boxes }),
    )
  } catch {
    // Ignore storage quota or security errors safely.
  }
}

function findBoxIndex(box: string): number {
  return boxes.findIndex((entry) => entry.box === box)
}

function itemsForBox(box: string): readonly string[] {
  loadHistory()
  const idx = findBoxIndex(box)
  return idx >= 0 ? boxes[idx]!.items : []
}

/** Records a sent prompt into the bounded ring buffer for `box`. */
export function recordComposerHistory(box: string, rawText: string): void {
  loadHistory()
  navByBox.delete(box)
  const text = rawText.trim()
  if (!box || !text || text.length > MAX_HISTORY_ITEM_CHARS) return
  const idx = findBoxIndex(box)
  const prevItems = idx >= 0 ? boxes[idx]!.items : []
  if (prevItems.length > 0 && prevItems[prevItems.length - 1] === text) return
  const nextItems = [...prevItems, text].slice(-MAX_HISTORY_PER_BOX)
  if (idx >= 0) boxes.splice(idx, 1)
  boxes.push({ box, items: nextItems })
  if (boxes.length > MAX_HISTORY_BOXES) {
    boxes = boxes.slice(-MAX_HISTORY_BOXES)
  }
  saveHistory()
}

/**
 * Steps composer prompt history on `ArrowUp` / `ArrowDown`.
 * Returns the replacement `{ text, caret }` when handled, or `null` when
 * the key should remain with the native textarea.
 */
export function stepComposerHistory(
  box: string,
  direction: 'up' | 'down',
  text: string,
  selStart: number,
  selEnd: number,
): { text: string; caret: number } | null {
  if (selStart !== selEnd) return null
  const items = itemsForBox(box)
  let nav = navByBox.get(box)
  const browsing = nav !== undefined && nav.shownText === text
  if (!browsing) {
    nav = undefined
    navByBox.delete(box)
  }
  const caret = Math.max(0, Math.min(selStart, text.length))

  if (direction === 'up') {
    if (items.length === 0) return null
    // Only engage on line 1 (or empty composer) so multi-line navigation still works.
    if (text.slice(0, caret).includes('\n')) return null
    const savedDraft = browsing && nav ? nav.savedDraft : text
    const nextIndex =
      browsing && nav ? Math.max(0, nav.index - 1) : items.length - 1
    const nextText = items[nextIndex]!
    navByBox.set(box, {
      index: nextIndex,
      savedDraft,
      shownText: nextText,
    })
    const firstNewline = nextText.indexOf('\n')
    return {
      text: nextText,
      caret: firstNewline >= 0 ? firstNewline : nextText.length,
    }
  }

  if (!browsing || !nav) return null
  // Only walk forward when caret is on the last line of the recalled prompt.
  if (text.slice(caret).includes('\n')) return null
  if (nav.index + 1 >= items.length) {
    const restored = nav.savedDraft
    navByBox.delete(box)
    return { text: restored, caret: restored.length }
  }
  const nextIndex = nav.index + 1
  const nextText = items[nextIndex]!
  navByBox.set(box, {
    index: nextIndex,
    savedDraft: nav.savedDraft,
    shownText: nextText,
  })
  return { text: nextText, caret: nextText.length }
}

/** Resets ephemeral history browse state for `box` (e.g. after programmatic clear). */
export function resetComposerHistoryNav(box: string): void {
  navByBox.delete(box)
}

/** Resets in-memory history cache and storage (used by unit tests). */
export function resetComposerHistoryForTest(clearStorage = false): void {
  loaded = false
  boxes = []
  navByBox.clear()
  if (clearStorage) {
    const storage = getStorage()
    try {
      storage?.removeItem(COMPOSER_HISTORY_STORAGE_KEY)
    } catch {
      // Ignore storage cleanup errors.
    }
  }
}
