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

test('filterPaletteItems caps empty-query PastArchived entries while returning full query matches', () => {
  const pastItems = Array.from({ length: 10 }, (_, idx) => ({
    id: `past-archived:past:claude:${idx}`,
    group: 'PastArchived' as const,
    label: `Past session ${idx}`,
    detail: 'vela-app · Claude Code',
    iconKind: 'agent' as const,
    agentEngine: 'claude',
    keywords: `vela-app claude past item-${idx}`,
  }))

  const emptyResult = filterPaletteItems(pastItems, '')
  expect(emptyResult).toHaveLength(6)

  const queryResult = filterPaletteItems(pastItems, 'item-9')
  expect(queryResult.map((item) => item.id)).toEqual([
    'past-archived:past:claude:9',
  ])
})

test('buildAppPaletteItems wires Open Past & Archived command and PastArchived preview/reopen items', () => {
  const events: string[] = []
  const noop = () => {}
  const items = buildAppPaletteItems({
    herdrSnapshot: {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.24',
      coreName: 'herdr-core',
      features: [],
      terminals: [],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    },
    archivedChats: [
      {
        id: 'past:codex:0123456789abcdef01234567',
        title: 'Migrate billing webhooks',
        engine: 'codex',
        machine: 'gpu-box',
        cwd: '/srv/billing',
        spaceName: 'billing',
        terminalAddress: 'past:codex:0123456789abcdef01234567',
        archivedAt: 1_700_000_000_000,
        canReopen: true,
        source: 'past',
      },
      {
        id: 'arch-manual-1',
        title: 'Release notes draft',
        engine: 'claude',
        machine: null,
        cwd: '/work/vela',
        spaceName: 'vela',
        terminalAddress: 't-1',
        archivedAt: 1_700_000_001_000,
        canReopen: false,
        source: 'archived',
      },
    ],
    sidebarCollapsed: false,
    mod: '⌘',
    shiftMod: '⇧⌘',
    openPastArchived: () => events.push('open-dialog'),
    openArchivedChat: (id) => events.push(`preview:${id}`),
    reopenArchivedChat: (id) => events.push(`reopen:${id}`),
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

  const openCmd = items.find((item) => item.id === 'cmd:past-archived')
  expect(openCmd?.label).toBe('Open Past & Archived…')
  openCmd?.onSelect()

  const pastItem = items.find(
    (item) => item.id === 'past-archived:past:codex:0123456789abcdef01234567',
  )
  expect(pastItem?.group).toBe('PastArchived')
  expect(pastItem?.badge).toBe('Past')
  expect(pastItem?.secondaryAction?.label).toBe('Reopen')
  pastItem?.onSelect()
  pastItem?.secondaryAction?.onSelect()

  const manualItem = items.find(
    (item) => item.id === 'past-archived:arch-manual-1',
  )
  expect(manualItem?.badge).toBeUndefined()
  expect(manualItem?.secondaryAction).toBeUndefined()

  expect(events).toEqual([
    'open-dialog',
    'preview:past:codex:0123456789abcdef01234567',
    'reopen:past:codex:0123456789abcdef01234567',
  ])
})
