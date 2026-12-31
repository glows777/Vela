import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  composerDraft,
  discardComposerDraft,
  drafts,
  prunePersistedDrafts,
  seedComposerDraft,
  transferComposerDraft,
} from '../src/renderer/components/composer-drafts.ts'
import { findTextMatches } from '../src/renderer/components/session-find.tsx'
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  LAST_VIEW_STORAGE_KEY,
  loadLastView,
  loadPersistedDrafts,
  saveLastView,
  savePersistedDrafts,
} from '../src/renderer/frame/ui-persistence.ts'
import {
  createViewHistory,
  MAX_VIEW_HISTORY,
  pushViewHistory,
  replaceViewHistory,
  stepViewHistory,
  type View,
} from '../src/renderer/frame/view-history.ts'

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

let store: Map<string, string>

function installMemoryStorage() {
  store = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    },
  })
}

beforeEach(() => {
  installMemoryStorage()
  drafts.clear()
})

afterEach(() => {
  drafts.clear()
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('view history deduplicates, truncates forward stack, skips invalid entries, and caps size', () => {
  let history = createViewHistory({ view: { name: 'home' } })
  history = pushViewHistory(history, { view: { name: 'home' } })
  expect(history.entries).toHaveLength(1)

  history = pushViewHistory(history, {
    view: { name: 'project', slug: 'p-0' },
  })
  history = replaceViewHistory(history, {
    view: { name: 'project', slug: 'p-0' },
  })
  history = pushViewHistory(history, {
    view: { name: 'project', slug: 'p-1' },
  })
  history = pushViewHistory(history, { view: { name: 'settings' } })
  expect(history.index).toBe(3)

  // Skip deleted project p-1 when stepping back from settings.
  const back = stepViewHistory(history, -1, (entry) =>
    entry.view.name === 'project' ? entry.view.slug !== 'p-1' : true,
  )
  expect(back?.entry).toEqual({
    view: { name: 'project', slug: 'p-0' },
  })
  history = back!.history

  // Pushing a new destination truncates forward entries.
  history = pushViewHistory(history, { view: { name: 'memory' } })
  expect(history.entries.map((entry) => entry.view.name)).toEqual([
    'home',
    'project',
    'memory',
  ])
  expect(stepViewHistory(history, 1)).toBeUndefined()

  // Enforce MAX_VIEW_HISTORY cap.
  for (let i = 0; i < MAX_VIEW_HISTORY + 15; i++) {
    history = pushViewHistory(history, {
      view: { name: 'project', slug: `p-${i}` },
    })
  }
  expect(history.entries).toHaveLength(MAX_VIEW_HISTORY)
  expect(history.index).toBe(MAX_VIEW_HISTORY - 1)
})

test('last-view persistence validates payloads, drops removed quick views, ignores archived-agent view, and handles storage failures', () => {
  saveLastView({ name: 'project', slug: 'proj-1' }, '/fixture/data')
  expect(loadLastView()).toEqual({
    view: { name: 'project', slug: 'proj-1' },
    folder: '/fixture/data',
  })

  // Archived-agent preview leaves the saved last-view untouched.
  saveLastView({
    name: 'archived-agent',
    archiveId: 'arch-1',
  })
  expect(loadLastView()?.view).toEqual({ name: 'project', slug: 'proj-1' })

  // Returning Home clears the stored record.
  saveLastView({ name: 'home' })
  expect(store.has(LAST_VIEW_STORAGE_KEY)).toBe(false)
  expect(loadLastView()).toBeUndefined()

  // Persisted removed 'quick' and legacy 'project' views fall back to Home and clear storage.
  store.set(
    LAST_VIEW_STORAGE_KEY,
    JSON.stringify({ view: { name: 'quick' }, panelSessionId: 'q-42' }),
  )
  expect(loadLastView()).toBeUndefined()
  expect(store.has(LAST_VIEW_STORAGE_KEY)).toBe(false)

  store.set(
    LAST_VIEW_STORAGE_KEY,
    JSON.stringify({ view: { name: 'project', projectId: 'legacy-1' } }),
  )
  expect(loadLastView()).toBeUndefined()
  expect(store.has(LAST_VIEW_STORAGE_KEY)).toBe(false)

  // Invalid shapes are discarded cleanly.
  store.set(
    LAST_VIEW_STORAGE_KEY,
    JSON.stringify({ view: { name: 'project' } }),
  )
  expect(loadLastView()).toBeUndefined()
  expect(store.has(LAST_VIEW_STORAGE_KEY)).toBe(false)

  store.set(LAST_VIEW_STORAGE_KEY, '{broken')
  expect(loadLastView()).toBeUndefined()
  expect(store.has(LAST_VIEW_STORAGE_KEY)).toBe(false)

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => {
        throw new DOMException('Blocked', 'SecurityError')
      },
      setItem: () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      },
      removeItem: () => {
        throw new DOMException('Blocked', 'SecurityError')
      },
    },
  })
  expect(() =>
    saveLastView({ name: 'settings' } satisfies View, '/fixture'),
  ).not.toThrow()
  expect(loadLastView()).toBeUndefined()
})

test('draft persistence skips transient edit keys, caps size, transfers across targets, and prunes deleted records', () => {
  const many = new Map<string, string>()
  many.set('edit:s-1:abc', 'must not persist')
  many.set('quick:s-1', 'retired quick chat key must not persist')
  many.set('session:empty', '   ')
  many.set('session:huge', 'x'.repeat(40_000))
  for (let i = 0; i < 60; i++) {
    many.set(`session:s-${i}`, `draft ${i}`)
  }
  savePersistedDrafts(many)
  const loaded = loadPersistedDrafts()
  expect(loaded.size).toBe(50)
  expect(loaded.has('edit:s-1:abc')).toBe(false)
  expect(loaded.has('quick:s-1')).toBe(false)
  expect(loaded.has('session:empty')).toBe(false)
  expect(loaded.has('session:huge')).toBe(false)
  expect(loaded.has('session:s-0')).toBe(false)
  expect(loaded.get('session:s-59')).toBe('draft 59')

  // Round-trip transfer across Home targets preserves text without duplication.
  const homeSource = composerDraft('home:alive-proj')
  homeSource.write('Switch target safely')
  transferComposerDraft('home:alive-proj', 'home:proj-1')
  expect(drafts.get('home:proj-1')).toBe('Switch target safely')
  expect(drafts.get('home:alive-proj')).toBe('')
  transferComposerDraft('home:proj-1', 'home:alive-proj')
  expect(drafts.get('home:alive-proj')).toBe('Switch target safely')

  // Prune removes deleted session/project drafts and retired Quick Chat drafts while keeping workspace home drafts.
  seedComposerDraft('session:alive', 'keep')
  seedComposerDraft('session:gone', 'drop')
  seedComposerDraft('project:gone-proj', 'drop')
  seedComposerDraft('home:__quick__', 'retired quick draft')
  seedComposerDraft('home:ws:/fixture/ws', 'keep ws')
  prunePersistedDrafts(new Set(['alive']), new Set(['alive-proj']))
  expect(drafts.has('session:alive')).toBe(true)
  expect(drafts.has('session:gone')).toBe(false)
  expect(drafts.has('project:gone-proj')).toBe(false)
  expect(drafts.has('home:__quick__')).toBe(false)
  expect(drafts.has('home:ws:/fixture/ws')).toBe(true)
  expect(drafts.get('home:alive-proj')).toBe('Switch target safely')

  discardComposerDraft('home:alive-proj')
  discardComposerDraft('home:proj-1')
  discardComposerDraft('session:alive')
  discardComposerDraft('home:ws:/fixture/ws')
  expect(store.has(COMPOSER_DRAFTS_STORAGE_KEY)).toBe(false)
})

test('findTextMatches returns case-insensitive non-overlapping UTF-16 spans', () => {
  expect(findTextMatches('Alpha beta ALPHA alpha', 'alpha')).toEqual([
    { start: 0, end: 5 },
    { start: 11, end: 16 },
    { start: 17, end: 22 },
  ])
  expect(findTextMatches('aaaa', 'aa')).toEqual([
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ])
  expect(findTextMatches('hello', '')).toEqual([])
})

test('findTextMatches maps case-folded İ offsets back to original UTF-16 bounds', () => {
  const text = 'Second question with İstanbul and İZMİR dotted capital'
  expect(findTextMatches(text, 'dotted')).toEqual([{ start: 40, end: 46 }])
  expect(findTextMatches(text, 'İZ')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(text, 'capital')).toEqual([{ start: 47, end: 54 }])
  expect(findTextMatches('İstanbul tail', 'tail')).toEqual([
    { start: 9, end: 13 },
  ])
  // İ folds symmetrically to plain i (#965), so it matches both the i in Final and the trailing İ.
  expect(findTextMatches('Final İ', 'İ')).toEqual([
    { start: 1, end: 2 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('İ', 'i\u0307')).toEqual([{ start: 0, end: 1 }])
  expect(findTextMatches('i\u0307', 'İ')).toEqual([{ start: 0, end: 2 }])
})

test('findTextMatches preserves surrogate pairs, ASCII, and final-character spans', () => {
  const text = 'Emoji 😀 and ASCII tail'
  expect(findTextMatches(text, '😀')).toEqual([{ start: 6, end: 8 }])
  expect(findTextMatches(text, 'ASCII')).toEqual([{ start: 13, end: 18 }])
  expect(findTextMatches(text, 'tail')).toEqual([{ start: 19, end: 23 }])
  expect(findTextMatches('😀İ😀', 'İ')).toEqual([{ start: 2, end: 3 }])
})

test('findTextMatches folds Turkish İ and i+U+0307 with exact UTF-16 highlight bounds (#965)', () => {
  const sample = 'Second question with İstanbul and İZMİR dotted capital'
  for (const query of [
    'istanbul',
    'İstanbul',
    'ISTANBUL',
    'i\u0307stanbul',
    'I\u0307stanbul',
  ]) {
    const spans = findTextMatches(sample, query)
    expect(spans).toEqual([{ start: 21, end: 29 }])
    expect(sample.slice(spans[0]!.start, spans[0]!.end)).toBe('İstanbul')
  }
  for (const query of ['izmir', 'İzmir', 'İZMİR', 'i\u0307zmir']) {
    const spans = findTextMatches(sample, query)
    expect(spans).toEqual([{ start: 34, end: 39 }])
    expect(sample.slice(spans[0]!.start, spans[0]!.end)).toBe('İZMİR')
  }
  expect(findTextMatches(sample, 'iz')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(sample, 'İZ')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(sample, 'mir')).toEqual([{ start: 36, end: 39 }])
  expect(findTextMatches(sample, 'dotted')).toEqual([{ start: 40, end: 46 }])
  expect(findTextMatches(sample, 'capital')).toEqual([{ start: 47, end: 54 }])

  expect(findTextMatches('i\u0307stanbul', 'istanbul')).toEqual([
    { start: 0, end: 9 },
  ])
  expect(findTextMatches('I\u0307stanbul', 'İstanbul')).toEqual([
    { start: 0, end: 9 },
  ])
  expect(findTextMatches('i\u0307tail', 'tail')).toEqual([{ start: 2, end: 6 }])
  expect(findTextMatches('i\u0307i\u0307', 'ii')).toEqual([
    { start: 0, end: 4 },
  ])
  expect(findTextMatches('İİ', 'i')).toEqual([
    { start: 0, end: 1 },
    { start: 1, end: 2 },
  ])
  expect(findTextMatches('a\u0307', '\u0307')).toEqual([{ start: 1, end: 2 }])

  expect(findTextMatches('ıI', 'ı')).toEqual([{ start: 0, end: 1 }])
  expect(findTextMatches('ıI', 'i')).toEqual([{ start: 1, end: 2 }])
  expect(findTextMatches('ıI', 'I')).toEqual([{ start: 1, end: 2 }])
  expect(findTextMatches('Straße', 'ß')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Straße', 'ẞ')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Äpfel äpfel', 'ä')).toEqual([
    { start: 0, end: 1 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('Äpfel äpfel', 'Ä')).toEqual([
    { start: 0, end: 1 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('😀İstanbul😀', 'istanbul')).toEqual([
    { start: 2, end: 10 },
  ])
  expect(findTextMatches('End İ', 'İ')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Final İ', 'İ')).toEqual([
    { start: 1, end: 2 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('istanbul', 'İstanbul')).toEqual([
    { start: 0, end: 8 },
  ])
  expect(findTextMatches('😀İ😀', 'i')).toEqual([{ start: 2, end: 3 }])
  expect(findTextMatches('😀İ😀', 'İ')).toEqual([{ start: 2, end: 3 }])
})
