import { afterEach, expect, test } from 'bun:test'
import {
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_WIDE_BREAKPOINT,
  loadSavedInspectorWidth,
  loadSavedRailWidth,
  maxInspectorWidth,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  RAIL_NARROW_DEFAULT,
  RAIL_WIDE_DEFAULT,
  resolveInspectorWidth,
  resolveRailWidth,
  saveInspectorWidth,
  saveRailWidth,
} from '../src/renderer/session/panel-width.ts'

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

afterEach(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('resolveRailWidth adapts defaults at 1280px breakpoint and clamps dragged widths safely', () => {
  expect(resolveRailWidth(null, 1440)).toBe(RAIL_WIDE_DEFAULT)
  expect(resolveRailWidth(null, 1280)).toBe(RAIL_WIDE_DEFAULT)
  expect(resolveRailWidth(null, 1279)).toBe(RAIL_NARROW_DEFAULT)

  // Preserves user drag override inside [340, 620] when center pane keeps >=420px.
  expect(resolveRailWidth(520, 1440)).toBe(520)
  expect(resolveRailWidth(200, 1440)).toBe(RAIL_MIN_WIDTH)
  expect(resolveRailWidth(900, 1440)).toBe(RAIL_MAX_WIDTH)

  // Clamps width so center column keeps >=420px on narrower desktop windows (1040 - 240 - 420 = 380).
  expect(resolveRailWidth(520, 1040)).toBe(380)
  expect(resolveRailWidth(null, 1020)).toBe(360)
})

test('loadSavedRailWidth and saveRailWidth surface actionable errors on storage failures', () => {
  const store = new Map<string, string>()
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

  expect(saveRailWidth(512)).toBeNull()
  expect(loadSavedRailWidth()).toEqual({ width: 512, error: null })
  expect(saveRailWidth(null)).toBeNull()
  expect(loadSavedRailWidth()).toEqual({ width: null, error: null })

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

  expect(loadSavedRailWidth()).toEqual({
    width: null,
    error: 'Could not read saved drawer width: Blocked',
  })
  expect(saveRailWidth(480)).toBe('Could not save drawer width: Quota exceeded')
  expect(saveRailWidth(null)).toBe('Could not save drawer width: Blocked')
})

test('resolveInspectorWidth defaults to 480px, supports wide split dragging, clamps to viewport bounds, and persists width', () => {
  expect(resolveInspectorWidth(null, 1440)).toBe(INSPECTOR_DEFAULT_WIDTH)
  expect(resolveInspectorWidth(null, 1280)).toBe(INSPECTOR_DEFAULT_WIDTH)
  expect(resolveInspectorWidth(200, 1440)).toBe(INSPECTOR_MIN_WIDTH)
  expect(resolveInspectorWidth(560, 1440)).toBe(560)

  // Allows dragging >= 580px on normal desktop viewports while preserving >=320px chat pane and <=75% viewport.
  expect(maxInspectorWidth(1140)).toBe(INSPECTOR_WIDE_BREAKPOINT)
  expect(maxInspectorWidth(1200)).toBe(640)
  expect(maxInspectorWidth(1280)).toBe(720)
  expect(maxInspectorWidth(1440)).toBe(880)
  expect(maxInspectorWidth(1600)).toBe(1040)
  expect(maxInspectorWidth(1920)).toBe(INSPECTOR_MAX_WIDTH)
  expect(resolveInspectorWidth(640, 1200)).toBe(640)
  expect(resolveInspectorWidth(900, 1600)).toBe(900)
  expect(resolveInspectorWidth(1500, 1600)).toBe(1040)
  expect(resolveInspectorWidth(1500, 1920)).toBe(INSPECTOR_MAX_WIDTH)

  // Default width clamps politely so center keeps >=420px on narrower windows (1040 - 240 - 420 = 380) and falls back to 320px at 800px.
  expect(resolveInspectorWidth(null, 1040)).toBe(380)
  expect(resolveInspectorWidth(null, 800)).toBe(INSPECTOR_MIN_WIDTH)

  const store = new Map<string, string>()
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
  expect(saveInspectorWidth(544)).toBeNull()
  expect(loadSavedInspectorWidth()).toEqual({ width: 544, error: null })
  expect(saveInspectorWidth(null)).toBeNull()
  expect(loadSavedInspectorWidth()).toEqual({ width: null, error: null })
})
