import { expect, test } from 'bun:test'
import {
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  RAIL_NARROW_DEFAULT,
  RAIL_WIDE_DEFAULT,
  resolveRailWidth,
} from '../src/renderer/session/panel-width.ts'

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
