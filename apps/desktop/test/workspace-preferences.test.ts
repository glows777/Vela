import { afterEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadPreferences,
  pinWorkspacePreference,
  savePreferences,
} from '../src/main/preferences.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preferences canonicalize, deduplicate, preserve other fields, and unpin Workspaces cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-ws-prefs-'))
  const wsOne = join(dir, 'ws-one')
  const wsTwo = join(dir, 'ws-two')
  const wsOneLink = join(dir, 'ws-one-link')
  mkdirSync(wsOne)
  mkdirSync(wsTwo)
  symlinkSync(wsOne, wsOneLink)
  dirs.push(dir)

  const realOne = realpathSync(wsOne)
  const realTwo = realpathSync(wsTwo)

  savePreferences(
    {
      theme: 'dark',
      pinnedWorkspaces: [` ${wsOne}/ `, realOne, '', wsTwo],
    },
    dir,
  )

  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: false,
    theme: 'dark',
    chatTextSize: 'default',
    pinnedWorkspaces: [realOne, realTwo],
  })

  // Adding a symlink to an already-pinned non-last entry resolves to that entry's canonical path.
  const repinned = pinWorkspacePreference(wsOneLink, dir)
  expect(repinned.cwd).toBe(realOne)
  expect(repinned.preferences.pinnedWorkspaces).toEqual([realOne, realTwo])

  savePreferences(
    {
      workspacePreferences: {
        [realOne]: {
          defaultDriver: 'pi',
          defaultModel: 'native/model',
          defaultThinkingLevel: 'high',
        },
        [realTwo]: { defaultModel: 'legacy/model' },
      },
    },
    dir,
  )
  expect(loadPreferences(dir).workspacePreferences).toEqual({
    [realOne]: {
      defaultDriver: 'pi',
      defaultModel: 'native/model',
      defaultThinkingLevel: 'high',
    },
    [realTwo]: { defaultModel: 'legacy/model' },
  })
  savePreferences({ workspacePreferences: {} }, dir)

  // Unrelated preference writes preserve pinnedWorkspaces.
  savePreferences({ stopDaemonOnQuit: true }, dir)
  expect(loadPreferences(dir).pinnedWorkspaces).toEqual([realOne, realTwo])

  // Clearing pinnedWorkspaces omits the empty array key cleanly.
  savePreferences({ pinnedWorkspaces: [] }, dir)
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: true,
    theme: 'dark',
    chatTextSize: 'default',
  })
})
