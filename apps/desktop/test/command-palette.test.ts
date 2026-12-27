import { expect, test } from 'bun:test'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import {
  filterPaletteItems,
  shouldToggleCommandPalette,
} from '../src/renderer/frame/command-palette-model.ts'

test('filterPaletteItems caps empty-query sessions, matches multi-token AND queries, and ranks prefix hits first', () => {
  const sessions = Array.from({ length: 16 }, (_, idx) => ({
    id: `s-${idx}`,
    group: 'Sessions' as const,
    label: `Session ${idx}`,
    detail: 'Vela',
    iconKind: 'session' as const,
  }))
  const items = [
    {
      id: 'p-1',
      group: 'Projects' as const,
      label: 'Vela',
      detail: '~/code/vela',
      iconKind: 'local' as const,
      keywords: 'local',
    },
    {
      id: 'p-2',
      group: 'Projects' as const,
      label: 'Alpha',
      detail: '~/code/alpha',
      iconKind: 'local' as const,
      keywords: 'local',
    },
    ...sessions,
    {
      id: 'c-1',
      group: 'Commands' as const,
      label: 'Open Settings',
      shortcut: '⌘,',
      iconKind: 'settings' as const,
      keywords: 'preferences lark',
    },
    {
      id: 'c-2',
      group: 'Commands' as const,
      label: 'Settings: Theme Dark',
      iconKind: 'theme' as const,
      keywords: 'dark appearance',
    },
  ]

  // Empty query caps Sessions at 12 while keeping Projects and Commands intact.
  const initial = filterPaletteItems(items, '')
  expect(initial.filter((i) => i.group === 'Sessions')).toHaveLength(12)
  expect(initial.filter((i) => i.group === 'Projects')).toHaveLength(2)
  expect(initial.filter((i) => i.group === 'Commands')).toHaveLength(2)

  // Prefix matches outrank substring matches.
  const settingsHits = filterPaletteItems(items, 'settings')
  expect(settingsHits.map((i) => i.id)).toEqual(['c-2', 'c-1'])

  // Multi-token AND filtering across label, detail, and keywords.
  const multiHits = filterPaletteItems(items, 'vela lark')
  expect(multiHits).toEqual([])
  const keywordHits = filterPaletteItems(items, 'lark pref')
  expect(keywordHits.map((i) => i.id)).toEqual(['c-1'])
})

test('shouldToggleCommandPalette toggles closed even while its own dialog is open (#696)', () => {
  expect(shouldToggleCommandPalette('k', false, false)).toBe(true)
  expect(shouldToggleCommandPalette('k', false, true)).toBe(false)
  expect(shouldToggleCommandPalette('k', true, true)).toBe(true)
  expect(shouldToggleCommandPalette('K', true, true)).toBe(true)
  expect(shouldToggleCommandPalette('n', true, true)).toBe(false)
})

test('buildAppPaletteItems excludes Quick chat and workspaces while including Projects v2 projects', () => {
  const noop = () => {}
  const items = buildAppPaletteItems({
    projectsV2: {
      enabled: true,
      projects: [
        {
          slug: 'alpha',
          name: 'Alpha',
          goal: 'Ship v2',
          createdAt: '2026-12-26T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
          archived: false,
          pinned: false,
          repos: [{ path: '/fixture/alpha', machine: null }],
          engineDefaults: {
            coordinator: { engine: 'claude' },
            thread: { engine: 'claude' },
          },
          autoSleepIdleThreads: true,
          useAccountMemory: true,
          p2pEnabled: false,
        },
      ],
      openProjectV2: noop,
      openProjectV2Settings: noop,
      handoffProjectV2Main: noop,
    },
    sidebarCollapsed: false,
    mod: '⌘',
    shiftMod: '⇧⌘',
    newSession: noop,
    openNewProject: noop,
    goHome: noop,
    goRoutines: noop,
    goMemory: noop,
    toggleSidebar: noop,
    openGeneralSettings: noop,
    openSettingsSection: noop,
    setTheme: noop,
  })

  expect(items.some((item) => item.id === 'cmd:quick')).toBe(false)
  expect(items.some((item) => item.id === 'cmd:add-workspace')).toBe(false)
  expect(items.some((item) => item.id === 'project-v2:alpha')).toBe(true)
})
