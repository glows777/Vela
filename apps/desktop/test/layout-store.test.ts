import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  getLayoutSnapshot,
  LAYOUT_MAX_SCOPES,
  LAYOUT_STORAGE_KEY,
  resetLayoutStoreForTest,
  setLayoutHerdrSidebarSort,
  setLayoutInspectorTab,
  setLayoutPanelWidth,
  setLayoutSidebarWidth,
  setLayoutThreadsDrawerOpen,
  useLayoutSelector,
} from '../src/renderer/frame/layout-store.ts'
import {
  loadHerdrSidebarSortMode,
  saveHerdrSidebarSortMode,
} from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import { useInspectorNavigation } from '../src/renderer/session/inspector-navigation.ts'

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
    setLayoutPanelWidth('rail', 460)
    setLayoutPanelWidth('inspector', 600)
    setLayoutHerdrSidebarSort('status')

    const rawV1 = store.get(LAYOUT_STORAGE_KEY)
    expect(rawV1).toBeDefined()
    const parsed = JSON.parse(rawV1!) as Record<string, unknown>
    expect(parsed.version).toBe(1)
    expect(parsed.sidebarWidth).toBe(340)
    expect(parsed.railWidth).toBe(460)
    expect(parsed.inspectorWidth).toBe(600)
    expect(parsed.herdrSidebarSort).toBe('status')

    expect(store.get('vela:sidebar-width')).toBe('340')
    expect(store.get('vela:rail-width')).toBe('460')
    expect(store.get('vela:inspector-width')).toBe('600')
    expect(store.get('vela:herdr-sidebar-sort')).toBe('status')

    setLayoutSidebarWidth(null)
    expect(store.has('vela:sidebar-width')).toBe(false)
    expect(getLayoutSnapshot().sidebarWidth).toBeNull()
  })

  test('enforces 64-scope LRU cap for threadsDrawerByProject and inspectorTabByScope (including numeric keys)', () => {
    const store = installMockLocalStorage()

    for (let i = 0; i < LAYOUT_MAX_SCOPES; i++) {
      setLayoutThreadsDrawerOpen(String(i), i % 2 === 0)
      setLayoutInspectorTab(`scope-${i}`, `tab-${i}`)
    }

    // Touch key '0' and 'scope-0' so they become MRU; key '1' / 'scope-1' should evict next.
    setLayoutThreadsDrawerOpen('0', false)
    setLayoutInspectorTab('scope-0', 'Changes')

    setLayoutThreadsDrawerOpen('extra-project', true)
    setLayoutInspectorTab('scope-extra', 'Files')

    const snap = getLayoutSnapshot()
    expect(Object.keys(snap.threadsDrawerByProject)).toHaveLength(
      LAYOUT_MAX_SCOPES,
    )
    expect(snap.threadsDrawerByProject['0']).toBe(false)
    expect(snap.threadsDrawerByProject['1']).toBeUndefined()
    expect(snap.threadsDrawerByProject['extra-project']).toBe(true)

    expect(Object.keys(snap.inspectorTabByScope)).toHaveLength(
      LAYOUT_MAX_SCOPES,
    )
    expect(snap.inspectorTabByScope['scope-0']).toBe('Changes')
    expect(snap.inspectorTabByScope['scope-1']).toBeUndefined()
    expect(snap.inspectorTabByScope['scope-extra']).toBe('Files')

    // Reloading from raw JSON preserves capped scopes cleanly.
    resetLayoutStoreForTest()
    const reloaded = getLayoutSnapshot()
    expect(Object.keys(reloaded.threadsDrawerByProject)).toHaveLength(
      LAYOUT_MAX_SCOPES,
    )
    expect(reloaded.threadsDrawerByProject['1']).toBeUndefined()
    expect(reloaded.threadsDrawerByProject['extra-project']).toBe(true)
    expect(store.get(LAYOUT_STORAGE_KEY)).toBeDefined()
  })

  test('returns referentially stable snapshot when localStorage has not changed', () => {
    installMockLocalStorage({ 'vela:sidebar-width': '260' })
    const first = getLayoutSnapshot()
    const second = getLayoutSnapshot()
    expect(first).toBe(second)
  })

  test('useLayoutSelector selects scoped layout state inside React', () => {
    installMockLocalStorage()
    setLayoutThreadsDrawerOpen('proj-1', false)
    setLayoutInspectorTab('scope-1', 'Changes')

    function Probe() {
      const open = useLayoutSelector((s) => s.threadsDrawerByProject['proj-1'])
      const tab = useLayoutSelector((s) => s.inspectorTabByScope['scope-1'])
      return createElement('span', null, `${String(open)}:${String(tab)}`)
    }

    expect(renderToStaticMarkup(createElement(Probe))).toBe(
      '<span>false:Changes</span>',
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

  test('routes herdr sidebar sort and useInspectorNavigation initial tab through LayoutStore', () => {
    const store = installMockLocalStorage()
    saveHerdrSidebarSortMode('name')
    expect(loadHerdrSidebarSortMode()).toBe('name')
    expect(
      (
        JSON.parse(store.get(LAYOUT_STORAGE_KEY)!) as {
          herdrSidebarSort?: string
        }
      ).herdrSidebarSort,
    ).toBe('name')

    setLayoutInspectorTab('proj-saved', 'Files')
    let restoredTab = ''
    let defaultTab = ''
    function Probe({
      projectId,
      onRead,
    }: {
      projectId: string
      onRead: (t: string) => void
    }) {
      const { navigation } = useInspectorNavigation(projectId, () => {})
      onRead(navigation.tab)
      return createElement('span', null, navigation.tab)
    }
    renderToStaticMarkup(
      createElement(Probe, {
        projectId: 'proj-saved',
        onRead: (t) => {
          restoredTab = t
        },
      }),
    )
    renderToStaticMarkup(
      createElement(Probe, {
        projectId: 'proj-fresh',
        onRead: (t) => {
          defaultTab = t
        },
      }),
    )
    expect(restoredTab).toBe('Files')
    expect(defaultTab).toBe('Overview')
  })
})
