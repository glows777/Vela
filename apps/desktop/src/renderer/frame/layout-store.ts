import { useRef, useSyncExternalStore } from 'react'

export const LAYOUT_STORAGE_KEY = 'vela:layout:v1'
export const LAYOUT_MAX_SCOPES = 64

const LEGACY_SIDEBAR_WIDTH_KEY = 'vela:sidebar-width'
const LEGACY_RAIL_WIDTH_KEY = 'vela:rail-width'
const LEGACY_INSPECTOR_WIDTH_KEY = 'vela:inspector-width'
const LEGACY_HERDR_SORT_KEY = 'vela:herdr-sidebar-sort'

const SIDEBAR_MIN_WIDTH = 180
const SIDEBAR_MAX_WIDTH = 420
const RAIL_MIN_WIDTH = 340
const INSPECTOR_MIN_WIDTH = 320
const TERMINAL_DRAWER_MIN_HEIGHT = 120
const STRICT_INT_RE = /^\d+$/

export type LayoutHerdrSortMode = 'space' | 'time' | 'status' | 'name'

export interface LayoutSnapshot {
  sidebarWidth: number | null
  railWidth: number | null
  inspectorWidth: number | null
  herdrSidebarSort: LayoutHerdrSortMode
  terminalDrawerHeight: number | null
  threadsDrawerByProject: Record<string, boolean>
  inspectorTabByScope: Record<string, string>
}

interface PersistedLayoutRecord {
  version: 1
  sidebarWidth?: number | null
  railWidth?: number | null
  inspectorWidth?: number | null
  herdrSidebarSort?: LayoutHerdrSortMode
  terminalDrawerHeight?: number | null
  threadsDrawerByProject?: Record<string, boolean>
  threadsDrawerOrder?: string[]
  inspectorTabByScope?: Record<string, string>
  inspectorTabOrder?: string[]
}

const DEFAULT_SNAPSHOT: LayoutSnapshot = {
  sidebarWidth: null,
  railWidth: null,
  inspectorWidth: null,
  herdrSidebarSort: 'space',
  terminalDrawerHeight: null,
  threadsDrawerByProject: {},
  inspectorTabByScope: {},
}

interface InternalLayoutState {
  snapshot: LayoutSnapshot
  threadsDrawerOrder: string[]
  inspectorTabOrder: string[]
  /** Tracks which fields were explicitly written into `vela:layout:v1`. */
  explicitKeys: Set<
    | 'sidebarWidth'
    | 'railWidth'
    | 'inspectorWidth'
    | 'herdrSidebarSort'
    | 'terminalDrawerHeight'
  >
}

const listeners = new Set<() => void>()
let lastSignature: string | null = null
let cachedInternal: InternalLayoutState = {
  snapshot: DEFAULT_SNAPSHOT,
  threadsDrawerOrder: [],
  inspectorTabOrder: [],
  explicitKeys: new Set(),
}

function getStorage(): Storage | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    return localStorage
  } catch {
    return undefined
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIntInRange(
  raw: unknown,
  min: number,
  max?: number,
): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    const rounded = Math.round(raw)
    if (rounded < min || (max !== undefined && rounded > max)) return null
    return rounded
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!STRICT_INT_RE.test(trimmed)) return null
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed) || parsed < min) return null
  if (max !== undefined && parsed > max) return null
  return parsed
}

function parseSortMode(raw: unknown): LayoutHerdrSortMode | undefined {
  if (raw === 'space' || raw === 'time' || raw === 'status' || raw === 'name') {
    return raw
  }
  return undefined
}

function normalizeLruMap<T>(
  rawMap: unknown,
  rawOrder: unknown,
  isValidValue: (value: unknown) => value is T,
): { map: Record<string, T>; order: string[] } {
  if (!isPlainRecord(rawMap)) return { map: {}, order: [] }
  const entries = new Map<string, T>()
  const orderHint = Array.isArray(rawOrder)
    ? rawOrder.filter((item): item is string => typeof item === 'string')
    : []
  for (const key of orderHint) {
    if (Object.hasOwn(rawMap, key) && isValidValue(rawMap[key])) {
      entries.set(key, rawMap[key])
    }
  }
  for (const [key, value] of Object.entries(rawMap)) {
    if (!entries.has(key) && isValidValue(value)) {
      entries.set(key, value)
    }
  }
  const order = Array.from(entries.keys())
  if (order.length > LAYOUT_MAX_SCOPES) {
    const trimmed = order.slice(order.length - LAYOUT_MAX_SCOPES)
    const map: Record<string, T> = {}
    for (const key of trimmed) {
      map[key] = entries.get(key)!
    }
    return { map, order: trimmed }
  }
  return { map: Object.fromEntries(entries), order }
}

function readStorageSignature(storage: Storage): string {
  const v1 = storage.getItem(LAYOUT_STORAGE_KEY) ?? ''
  const sw = storage.getItem(LEGACY_SIDEBAR_WIDTH_KEY) ?? ''
  const rw = storage.getItem(LEGACY_RAIL_WIDTH_KEY) ?? ''
  const iw = storage.getItem(LEGACY_INSPECTOR_WIDTH_KEY) ?? ''
  const hs = storage.getItem(LEGACY_HERDR_SORT_KEY) ?? ''
  return `${v1}\0${sw}\0${rw}\0${iw}\0${hs}`
}

function loadInternalState(throwOnStorageError = false): InternalLayoutState {
  const storage = getStorage()
  if (!storage) return cachedInternal
  let signature: string
  try {
    signature = readStorageSignature(storage)
  } catch (cause) {
    if (throwOnStorageError) throw cause
    return cachedInternal
  }
  if (signature === lastSignature) return cachedInternal

  const explicitKeys = new Set<
    | 'sidebarWidth'
    | 'railWidth'
    | 'inspectorWidth'
    | 'herdrSidebarSort'
    | 'terminalDrawerHeight'
  >()
  let parsedV1: Record<string, unknown> | null = null
  const rawV1 = storage.getItem(LAYOUT_STORAGE_KEY)
  if (rawV1) {
    try {
      const parsed: unknown = JSON.parse(rawV1)
      if (isPlainRecord(parsed)) parsedV1 = parsed
      else storage.removeItem(LAYOUT_STORAGE_KEY)
    } catch {
      try {
        storage.removeItem(LAYOUT_STORAGE_KEY)
      } catch {
        // Ignore storage removal errors in restricted contexts.
      }
    }
  }

  const legacySidebar = storage.getItem(LEGACY_SIDEBAR_WIDTH_KEY)
  const parsedLegacySidebar = legacySidebar
    ? parseIntInRange(legacySidebar, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
    : null
  if (legacySidebar && parsedLegacySidebar === null) {
    try {
      storage.removeItem(LEGACY_SIDEBAR_WIDTH_KEY)
    } catch {
      // Ignore storage cleanup errors.
    }
  }

  let sidebarWidth: number | null = null
  if (parsedV1 && Object.hasOwn(parsedV1, 'sidebarWidth')) {
    explicitKeys.add('sidebarWidth')
    sidebarWidth =
      parsedV1.sidebarWidth === null
        ? null
        : parseIntInRange(
            parsedV1.sidebarWidth,
            SIDEBAR_MIN_WIDTH,
            SIDEBAR_MAX_WIDTH,
          )
  } else {
    sidebarWidth = parsedLegacySidebar
  }

  let railWidth: number | null = null
  if (parsedV1 && Object.hasOwn(parsedV1, 'railWidth')) {
    explicitKeys.add('railWidth')
    railWidth =
      parsedV1.railWidth === null
        ? null
        : parseIntInRange(parsedV1.railWidth, RAIL_MIN_WIDTH)
  } else {
    railWidth = parseIntInRange(
      storage.getItem(LEGACY_RAIL_WIDTH_KEY),
      RAIL_MIN_WIDTH,
    )
  }

  let inspectorWidth: number | null = null
  if (parsedV1 && Object.hasOwn(parsedV1, 'inspectorWidth')) {
    explicitKeys.add('inspectorWidth')
    inspectorWidth =
      parsedV1.inspectorWidth === null
        ? null
        : parseIntInRange(parsedV1.inspectorWidth, INSPECTOR_MIN_WIDTH)
  } else {
    inspectorWidth = parseIntInRange(
      storage.getItem(LEGACY_INSPECTOR_WIDTH_KEY),
      INSPECTOR_MIN_WIDTH,
    )
  }

  let herdrSidebarSort: LayoutHerdrSortMode = 'space'
  if (parsedV1 && Object.hasOwn(parsedV1, 'herdrSidebarSort')) {
    explicitKeys.add('herdrSidebarSort')
    herdrSidebarSort = parseSortMode(parsedV1.herdrSidebarSort) ?? 'space'
  } else {
    herdrSidebarSort =
      parseSortMode(storage.getItem(LEGACY_HERDR_SORT_KEY)) ?? 'space'
  }

  let terminalDrawerHeight: number | null = null
  if (parsedV1 && Object.hasOwn(parsedV1, 'terminalDrawerHeight')) {
    explicitKeys.add('terminalDrawerHeight')
    terminalDrawerHeight =
      parsedV1.terminalDrawerHeight === null
        ? null
        : parseIntInRange(
            parsedV1.terminalDrawerHeight,
            TERMINAL_DRAWER_MIN_HEIGHT,
          )
  }

  const threads = normalizeLruMap(
    parsedV1?.threadsDrawerByProject,
    parsedV1?.threadsDrawerOrder,
    (v): v is boolean => typeof v === 'boolean',
  )
  const inspectorTabs = normalizeLruMap(
    parsedV1?.inspectorTabByScope,
    parsedV1?.inspectorTabOrder,
    (v): v is string => typeof v === 'string' && v.length > 0,
  )

  const snapshot: LayoutSnapshot = {
    sidebarWidth,
    railWidth,
    inspectorWidth,
    herdrSidebarSort,
    terminalDrawerHeight,
    threadsDrawerByProject: threads.map,
    inspectorTabByScope: inspectorTabs.map,
  }

  cachedInternal = {
    snapshot,
    threadsDrawerOrder: threads.order,
    inspectorTabOrder: inspectorTabs.order,
    explicitKeys,
  }
  lastSignature = signature
  return cachedInternal
}

function persistState(
  next: InternalLayoutState,
  mirrorLegacy?: { key: string; value: string | null },
): unknown {
  cachedInternal = next
  const storage = getStorage()
  let storageError: unknown = null
  if (storage) {
    const payload: PersistedLayoutRecord = {
      version: 1,
      ...(next.explicitKeys.has('sidebarWidth')
        ? { sidebarWidth: next.snapshot.sidebarWidth }
        : {}),
      ...(next.explicitKeys.has('railWidth')
        ? { railWidth: next.snapshot.railWidth }
        : {}),
      ...(next.explicitKeys.has('inspectorWidth')
        ? { inspectorWidth: next.snapshot.inspectorWidth }
        : {}),
      ...(next.explicitKeys.has('herdrSidebarSort')
        ? { herdrSidebarSort: next.snapshot.herdrSidebarSort }
        : {}),
      ...(next.explicitKeys.has('terminalDrawerHeight')
        ? { terminalDrawerHeight: next.snapshot.terminalDrawerHeight }
        : {}),
      ...(next.threadsDrawerOrder.length > 0
        ? {
            threadsDrawerByProject: next.snapshot.threadsDrawerByProject,
            threadsDrawerOrder: next.threadsDrawerOrder,
          }
        : {}),
      ...(next.inspectorTabOrder.length > 0
        ? {
            inspectorTabByScope: next.snapshot.inspectorTabByScope,
            inspectorTabOrder: next.inspectorTabOrder,
          }
        : {}),
    }
    try {
      if (mirrorLegacy) {
        if (mirrorLegacy.value === null) {
          storage.removeItem(mirrorLegacy.key)
        } else {
          storage.setItem(mirrorLegacy.key, mirrorLegacy.value)
        }
      }
      storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(payload))
      lastSignature = readStorageSignature(storage)
    } catch (cause) {
      storageError = cause
      lastSignature = null
    }
  }
  for (const listener of listeners) listener()
  return storageError
}

function touchLruEntry<T>(
  map: Record<string, T>,
  order: string[],
  key: string,
  value: T,
): { map: Record<string, T>; order: string[] } {
  const nextOrder = order.filter((item) => item !== key)
  nextOrder.push(key)
  const nextMap: Record<string, T> = { ...map, [key]: value }
  while (nextOrder.length > LAYOUT_MAX_SCOPES) {
    const evicted = nextOrder.shift()!
    delete nextMap[evicted]
  }
  return { map: nextMap, order: nextOrder }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getLayoutSnapshot(): LayoutSnapshot {
  return loadInternalState().snapshot
}

export function useLayoutSelector<T>(
  selector: (state: LayoutSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{
    hasValue: boolean
    snapshot: LayoutSnapshot
    selector: (state: LayoutSnapshot) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
    hasValue: false,
    snapshot: DEFAULT_SNAPSHOT,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnapshot = () => {
    const nextSnapshot = getLayoutSnapshot()
    const cache = cacheRef.current
    if (
      cache.hasValue &&
      cache.snapshot === nextSnapshot &&
      cache.selector === selector &&
      cache.isEqual === isEqual
    ) {
      return cache.value
    }
    const nextValue = selector(nextSnapshot)
    cache.snapshot = nextSnapshot
    cache.selector = selector
    cache.isEqual = isEqual
    if (cache.hasValue && isEqual(cache.value, nextValue)) {
      return cache.value
    }
    cache.value = nextValue
    cache.hasValue = true
    return nextValue
  }
  return useSyncExternalStore(subscribe, getSnapshot, () =>
    selector(DEFAULT_SNAPSHOT),
  )
}

export function setLayoutSidebarWidth(width: number | null): void {
  const cur = loadInternalState()
  const normalized =
    width === null
      ? null
      : Math.max(
          SIDEBAR_MIN_WIDTH,
          Math.min(
            Number.isFinite(width) ? Math.round(width) : SIDEBAR_MIN_WIDTH,
            SIDEBAR_MAX_WIDTH,
          ),
        )
  const explicitKeys = new Set(cur.explicitKeys)
  explicitKeys.add('sidebarWidth')
  persistState(
    {
      ...cur,
      explicitKeys,
      snapshot: { ...cur.snapshot, sidebarWidth: normalized },
    },
    {
      key: LEGACY_SIDEBAR_WIDTH_KEY,
      value: normalized === null ? null : String(normalized),
    },
  )
}

export function readLayoutWidthWithStatus(kind: 'rail' | 'inspector'): {
  width: number | null
  error: unknown
} {
  const storage = getStorage()
  if (!storage) return { width: null, error: null }
  try {
    const snapshot = loadInternalState(true).snapshot
    return {
      width: kind === 'rail' ? snapshot.railWidth : snapshot.inspectorWidth,
      error: null,
    }
  } catch (cause) {
    return { width: null, error: cause }
  }
}

export function setLayoutPanelWidth(
  kind: 'rail' | 'inspector',
  width: number | null,
): unknown {
  const cur = loadInternalState()
  const normalized =
    width === null
      ? null
      : Math.max(
          kind === 'rail' ? RAIL_MIN_WIDTH : INSPECTOR_MIN_WIDTH,
          Math.round(width),
        )
  const field = kind === 'rail' ? 'railWidth' : 'inspectorWidth'
  const legacyKey =
    kind === 'rail' ? LEGACY_RAIL_WIDTH_KEY : LEGACY_INSPECTOR_WIDTH_KEY
  const explicitKeys = new Set(cur.explicitKeys)
  explicitKeys.add(field)
  return persistState(
    {
      ...cur,
      explicitKeys,
      snapshot: { ...cur.snapshot, [field]: normalized },
    },
    {
      key: legacyKey,
      value: normalized === null ? null : String(normalized),
    },
  )
}

export function setLayoutHerdrSidebarSort(mode: LayoutHerdrSortMode): void {
  const cur = loadInternalState()
  const explicitKeys = new Set(cur.explicitKeys)
  explicitKeys.add('herdrSidebarSort')
  persistState(
    {
      ...cur,
      explicitKeys,
      snapshot: { ...cur.snapshot, herdrSidebarSort: mode },
    },
    { key: LEGACY_HERDR_SORT_KEY, value: mode },
  )
}

export function setLayoutTerminalDrawerHeight(height: number | null): void {
  const cur = loadInternalState()
  const normalized =
    height === null
      ? null
      : Math.max(TERMINAL_DRAWER_MIN_HEIGHT, Math.round(height))
  const explicitKeys = new Set(cur.explicitKeys)
  explicitKeys.add('terminalDrawerHeight')
  persistState({
    ...cur,
    explicitKeys,
    snapshot: { ...cur.snapshot, terminalDrawerHeight: normalized },
  })
}

export function setLayoutThreadsDrawerOpen(
  projectId: string,
  open: boolean,
): void {
  if (!projectId) return
  const cur = loadInternalState()
  const touched = touchLruEntry(
    cur.snapshot.threadsDrawerByProject,
    cur.threadsDrawerOrder,
    projectId,
    open,
  )
  persistState({
    ...cur,
    threadsDrawerOrder: touched.order,
    snapshot: {
      ...cur.snapshot,
      threadsDrawerByProject: touched.map,
    },
  })
}

export function setLayoutInspectorTab(scopeKey: string, tab: string): void {
  if (!scopeKey || !tab) return
  const cur = loadInternalState()
  const touched = touchLruEntry(
    cur.snapshot.inspectorTabByScope,
    cur.inspectorTabOrder,
    scopeKey,
    tab,
  )
  persistState({
    ...cur,
    inspectorTabOrder: touched.order,
    snapshot: {
      ...cur.snapshot,
      inspectorTabByScope: touched.map,
    },
  })
}

export function resetLayoutStoreForTest(): void {
  lastSignature = null
  cachedInternal = {
    snapshot: DEFAULT_SNAPSHOT,
    threadsDrawerOrder: [],
    inspectorTabOrder: [],
    explicitKeys: new Set(),
  }
}
