import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  DEFAULT_WINDOW_BOUNDS,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveWindowBounds,
} from '../src/main/window-bounds.ts'

const dirs: string[] = []
afterEach(() => {
  delete process.env.VELA_DESKTOP_PREFERENCES_PATH
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveWindowBounds returns defaults when saved bounds are absent and clamps to display work areas', () => {
  const primary = { x: 0, y: 25, width: 1440, height: 875 }
  const secondary = { x: 1440, y: 0, width: 1920, height: 1080 }

  expect(resolveWindowBounds(undefined, [primary])).toEqual({
    width: DEFAULT_WINDOW_BOUNDS.width,
    height: DEFAULT_WINDOW_BOUNDS.height,
  })

  expect(
    resolveWindowBounds({ x: 1600, y: 120, width: 1200, height: 760 }, [
      primary,
      secondary,
    ]),
  ).toEqual({
    x: 1600,
    y: 120,
    width: 1200,
    height: 760,
  })

  // Clamps undersized and oversized dimensions while keeping origin visible.
  expect(
    resolveWindowBounds({ x: 1200, y: 700, width: 500, height: 2000 }, [
      primary,
    ]),
  ).toEqual({
    x: 640,
    y: 25,
    width: MIN_WINDOW_WIDTH,
    height: 875,
  })

  // When straddling two displays, restores onto the display with the greatest overlap area.
  expect(
    resolveWindowBounds({ x: 1350, y: 100, width: 1200, height: 760 }, [
      primary,
      secondary,
    ]),
  ).toEqual({
    x: 1440,
    y: 100,
    width: 1200,
    height: 760,
  })

  // Falls back cleanly when an external monitor is unplugged.
  expect(
    resolveWindowBounds({ x: 2000, y: 100, width: 1100, height: 720 }, [
      primary,
    ]),
  ).toEqual({
    width: DEFAULT_WINDOW_BOUNDS.width,
    height: DEFAULT_WINDOW_BOUNDS.height,
  })

  expect(
    resolveWindowBounds(undefined, [{ x: 0, y: 0, width: 1024, height: 700 }]),
  ).toEqual({
    width: 1024,
    height: Math.max(MIN_WINDOW_HEIGHT, 700),
  })
})

test('preferences persist windowBounds alongside theme/stopDaemonOnQuit and ignore malformed bounds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-bounds-prefs-'))
  dirs.push(dir)

  savePreferences(
    {
      theme: 'dark',
      windowBounds: { x: 100.4, y: 80.6, width: 1260.2, height: 810.8 },
    },
    dir,
  )
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: false,
    theme: 'dark',
    chatTextSize: 'default',
    windowBounds: { x: 100, y: 81, width: 1260, height: 811 },
  })

  // Updating theme/stopDaemonOnQuit preserves saved windowBounds.
  savePreferences({ stopDaemonOnQuit: true }, dir)
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: true,
    theme: 'dark',
    chatTextSize: 'default',
    windowBounds: { x: 100, y: 81, width: 1260, height: 811 },
  })

  // Malformed bounds are discarded without dropping other preferences.
  writeFileSync(
    join(dir, 'desktop-preferences.json'),
    JSON.stringify({
      stopDaemonOnQuit: true,
      theme: 'light',
      windowBounds: { x: 0, y: 0, width: 'wide', height: 700 },
    }),
  )
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: true,
    theme: 'light',
    chatTextSize: 'default',
  })
})
