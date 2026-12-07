import { afterEach, expect, test } from 'bun:test'
import {
  loadSavedRailWidth,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  RAIL_NARROW_DEFAULT,
  RAIL_WIDE_DEFAULT,
  resolveRailWidth,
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

  // Clamps width so center column keeps >=420px on narrower desktop windows (1040 - 232 - 420 = 388).
  expect(resolveRailWidth(520, 1040)).toBe(388)
  expect(resolveRailWidth(null, 1020)).toBe(368)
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
