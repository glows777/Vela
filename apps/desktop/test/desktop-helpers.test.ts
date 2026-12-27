import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  formatApprovalAge,
  formatClock,
  formatShortTime,
  isKeyError,
  shortHomePath,
} from '../src/renderer/format.ts'

const dirs: string[] = []
afterEach(() => {
  delete process.env.VELA_DESKTOP_PREFERENCES_PATH
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop preferences persist edits and ignore invalid or corrupt values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-prefs-'))
  dirs.push(dir)
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: false,
    theme: 'system',
    chatTextSize: 'default',
  })

  const saved = savePreferences(
    { stopDaemonOnQuit: true, theme: 'dark', chatTextSize: 'xl' },
    dir,
  )
  expect(saved).toEqual({
    stopDaemonOnQuit: true,
    theme: 'dark',
    chatTextSize: 'xl',
  })
  expect(loadPreferences(dir)).toEqual(saved)

  const hc = savePreferences({ theme: 'high-contrast', zoomLevel: 1.5 }, dir)
  expect(hc).toEqual({ ...saved, theme: 'high-contrast', zoomLevel: 1.5 })
  expect(loadPreferences(dir)).toEqual(hc)

  const resetZoom = savePreferences({ zoomLevel: 0 }, dir)
  expect(resetZoom).toEqual({ ...saved, theme: 'high-contrast' })
  expect(loadPreferences(dir)).toEqual(resetZoom)

  writeFileSync(
    join(dir, 'desktop-preferences.json'),
    JSON.stringify({
      stopDaemonOnQuit: true,
      theme: 'sepia',
      chatTextSize: '20px',
      zoomLevel: 'big',
    }),
  )
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: true,
    theme: 'system',
    chatTextSize: 'default',
  })

  writeFileSync(join(dir, 'desktop-preferences.json'), '{not-json')
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: false,
    theme: 'system',
    chatTextSize: 'default',
  })
})

test('corrupt or non-object desktop preferences are backed up safely instead of overwritten (#941)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-prefs-corrupt-'))
  dirs.push(dir)
  const filePath = join(dir, 'desktop-preferences.json')
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
  try {
    loadPreferences(dir)
    expect(readdirSync(dir)).toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()

    writeFileSync(filePath, '{broken-json', 'utf8')
    expect(loadPreferences(dir)).toEqual({
      stopDaemonOnQuit: false,
      theme: 'system',
      chatTextSize: 'default',
    })
    savePreferences(
      { windowBounds: { x: 10, y: 20, width: 900, height: 700 } },
      dir,
    )
    const backups = readdirSync(dir)
      .filter((name) => name.startsWith('desktop-preferences.json.corrupt.'))
      .sort()
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe('{broken-json')
    expect(loadPreferences(dir).windowBounds).toEqual({
      x: 10,
      y: 20,
      width: 900,
      height: 700,
    })

    for (const raw of ['[]', 'null', '"text"', '42']) {
      writeFileSync(filePath, raw, 'utf8')
      expect(loadPreferences(dir)).toEqual({
        stopDaemonOnQuit: false,
        theme: 'system',
        chatTextSize: 'default',
      })
    }
    const allBackups = readdirSync(dir).filter((name) =>
      name.startsWith('desktop-preferences.json.corrupt.'),
    )
    expect(allBackups).toHaveLength(5)
    expect(
      allBackups.map((name) => readFileSync(join(dir, name), 'utf8')).sort(),
    ).toEqual(['"text"', '42', '[]', 'null', '{broken-json'])
    expect(errorSpy.mock.calls.length).toBeGreaterThanOrEqual(5)

    if (process.getuid?.() !== 0) {
      const roDir = mkdtempSync(join(tmpdir(), 'vela-prefs-ro-'))
      dirs.push(roDir)
      const roFile = join(roDir, 'desktop-preferences.json')
      writeFileSync(roFile, '{keep-me', 'utf8')
      chmodSync(roDir, 0o500)
      try {
        expect(() => savePreferences({ theme: 'dark' }, roDir)).toThrow(
          /could not be backed up/i,
        )
        expect(readFileSync(roFile, 'utf8')).toBe('{keep-me')
      } finally {
        chmodSync(roDir, 0o700)
      }
    }
  } finally {
    errorSpy.mockRestore()
  }
})

test('format helpers shorten home paths, detect auth errors, and format timestamps', () => {
  expect(shortHomePath('/Users/liam/code', '/Users/liam')).toBe('~/code')
  expect(shortHomePath('/Users/liam', '/Users/liam')).toBe('~')
  expect(shortHomePath('/tmp/work', '/Users/liam')).toBe('/tmp/work')
  expect(isKeyError('401 Unauthorized')).toBe(true)
  expect(isKeyError('Network error', 'network')).toBe(false)
  expect(isKeyError('anything', 'auth')).toBe(true)

  const now = new Date(2026, 11, 12, 15, 0, 0).getTime()
  const today = new Date(2026, 11, 12, 11, 34, 0).toISOString()
  const yesterday = new Date(2026, 11, 11, 9, 0, 0).toISOString()
  const fiveDaysAgo = new Date(2026, 11, 7, 10, 0, 0).toISOString()
  expect(formatShortTime(today, now)).toBe(formatClock(today))
  expect(formatApprovalAge(today, now)).toBe(formatClock(today))
  expect(formatApprovalAge(yesterday, now)).toBe('Yesterday')
  expect(formatApprovalAge(fiveDaysAgo, now)).toBe('Dec 7 · 5d ago')
  expect(formatApprovalAge('not-a-date', now)).toBe('')
})
