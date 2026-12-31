import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  getLayoutSnapshot,
  LAYOUT_MAX_SCOPES,
  LAYOUT_STORAGE_KEY,
  resetLayoutStoreForTest,
  setLayoutHerdrSidebarSort,
  setLayoutSidebarWidth,
  useLayoutSelector,
} from '../src/renderer/frame/layout-store.ts'
import { saveHerdrSidebarSortMode } from '../src/renderer/herdr/herdr-sidebar-sort.ts'

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

function installMockLocalStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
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
  return store
}

afterEach(() => {
  resetLayoutStoreForTest()
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

describe('LayoutStore (vela:layout:v1)', () => {
  test('reads legacy localStorage keys as backward-compatible fallback', () => {
    installMockLocalStorage({
      'vela:sidebar-width': '310',
      'vela:rail-width': '480',
      'vela:inspector-width': '560',
      'vela:herdr-sidebar-sort': 'time',
    })

    const snap = getLayoutSnapshot()
    expect(snap.sidebarWidth).toBe(310)
    expect(snap.railWidth).toBe(480)
    expect(snap.inspectorWidth).toBe(560)
    expect(snap.herdrSidebarSort).toBe('time')
    expect(snap.threadsDrawerByProject).toEqual({})
    expect(snap.inspectorTabByScope).toEqual({})
  })

  test('persists layout fields into vela:layout:v1 and keeps legacy keys synchronized', () => {
    const store = installMockLocalStorage()

    setLayoutSidebarWidth(340)
    setLayoutHerdrSidebarSort('status')

    const rawV1 = store.get(LAYOUT_STORAGE_KEY)
    expect(rawV1).toBeDefined()
    const parsed = JSON.parse(rawV1!) as Record<string, unknown>
    expect(parsed.version).toBe(1)
    expect(parsed.sidebarWidth).toBe(340)
    expect(parsed.herdrSidebarSort).toBe('status')

    expect(store.get('vela:sidebar-width')).toBe('340')
    expect(store.get('vela:herdr-sidebar-sort')).toBe('status')

    setLayoutSidebarWidth(null)
    expect(store.has('vela:sidebar-width')).toBe(false)
    expect(getLayoutSnapshot().sidebarWidth).toBeNull()
  })

  test('returns referentially stable snapshot when localStorage has not changed', () => {
    installMockLocalStorage({ 'vela:sidebar-width': '260' })
    const first = getLayoutSnapshot()
    const second = getLayoutSnapshot()
    expect(first).toBe(second)
  })

  test('useLayoutSelector selects scoped layout state inside React', () => {
    installMockLocalStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({
        version: 1,
        sidebarWidth: 300,
        herdrSidebarSort: 'time',
      }),
    })

    function Probe() {
      const width = useLayoutSelector((s) => s.sidebarWidth)
      const sort = useLayoutSelector((s) => s.herdrSidebarSort)
      return createElement('span', null, `${String(width)}:${String(sort)}`)
    }

    expect(renderToStaticMarkup(createElement(Probe))).toBe(
      '<span>300:time</span>',
    )
  })

  test('recovers cleanly from corrupt vela:layout:v1 JSON, out-of-range dimensions, and oversized persisted LRU maps', () => {
    const oversizedMap: Record<string, boolean> = {}
    const oversizedOrder: string[] = []
    for (let i = 0; i < LAYOUT_MAX_SCOPES + 10; i++) {
      const k = `proj-${i}`
      oversizedMap[k] = i % 2 === 0
      oversizedOrder.push(k)
    }
    const store = installMockLocalStorage({
      [LAYOUT_STORAGE_KEY]: JSON.stringify({
        version: 1,
        sidebarWidth: 12,
        railWidth: 'not-a-number',
        herdrSidebarSort: 'invalid-sort',
        threadsDrawerByProject: oversizedMap,
        threadsDrawerOrder: oversizedOrder,
      }),
    })

    const snap = getLayoutSnapshot()
    expect(snap.sidebarWidth).toBeNull()
    expect(snap.railWidth).toBeNull()
    expect(snap.herdrSidebarSort).toBe('space')
    expect(Object.keys(snap.threadsDrawerByProject)).toHaveLength(
      LAYOUT_MAX_SCOPES,
    )
    expect(snap.threadsDrawerByProject['proj-0']).toBeUndefined()
    expect(snap.threadsDrawerByProject['proj-10']).toBe(true)

    resetLayoutStoreForTest()
    store.set(LAYOUT_STORAGE_KEY, '{corrupt-json')
    const recovered = getLayoutSnapshot()
    expect(recovered.herdrSidebarSort).toBe('space')
    expect(store.get(LAYOUT_STORAGE_KEY)).toBeUndefined()
  })

  test('routes herdr sidebar sort through LayoutStore', () => {
    const store = installMockLocalStorage()
    saveHerdrSidebarSortMode('name')
    expect(getLayoutSnapshot().herdrSidebarSort).toBe('name')
    expect(
      (
        JSON.parse(store.get(LAYOUT_STORAGE_KEY)!) as {
          herdrSidebarSort?: string
        }
      ).herdrSidebarSort,
    ).toBe('name')
  })
})
