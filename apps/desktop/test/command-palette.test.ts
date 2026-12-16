import { expect, test } from 'bun:test'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import {
  filterPaletteItems,
  shouldToggleCommandPalette,
} from '../src/renderer/frame/command-palette-model.ts'
import type { Session } from '../src/shared/bridge.ts'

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

test('buildAppPaletteItems exposes Archive current session only for non-archived standalone sessions (#945)', () => {
  const noop = () => {}
  const makeSession = (overrides: Partial<Session> = {}): Session => ({
    channel: 'local',
    sessionId: 's-1',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    task: 'Scratch pad',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-16T10:00:00.000Z',
    ...overrides,
  })
  const build = (activeStandaloneSession?: Session) =>
    buildAppPaletteItems({
      projects: [],
      workspaces: [],
      sessions: activeStandaloneSession
        ? { [activeStandaloneSession.sessionId]: activeStandaloneSession }
        : {},
      workspacePreferences: {},
      activeStandaloneSession,
      hasSessionsRail: false,
      panelOpen: false,
      sidebarCollapsed: false,
      canInspect: false,
      inspectorOpen: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      standaloneWorkspaceFor: () => ({ preserveNoWorkspace: true }),
      openProjectPage: noop,
      openWorkspace: noop,
      openSession: noop,
      newSession: noop,
      openNewProject: noop,
      openAddWorkspace: noop,
      goHome: noop,
      openQuickChat: noop,
      goRoutines: noop,
      goMemory: noop,
      toggleSidebar: noop,
      togglePanel: noop,
      toggleInspector: noop,
      openProjectSettings: noop,
      openWorkspaceSettings: noop,
      onArchiveSession: noop,
      openGeneralSettings: noop,
      openSettingsSection: noop,
      setTheme: noop,
    })

  const hasArchive = (session?: Session) =>
    build(session).some((item) => item.id === 'cmd:archive-session')

  expect(hasArchive(makeSession())).toBe(true)
  expect(hasArchive(undefined)).toBe(false)
  expect(hasArchive(makeSession({ archived: true }))).toBe(false)
  expect(hasArchive(makeSession({ isHub: true }))).toBe(false)
  expect(
    hasArchive(makeSession({ projectId: 'proj-1', chatKind: 'direct' })),
  ).toBe(false)
  expect(hasArchive(makeSession({ channel: 'lark', chatId: 'oc_1' }))).toBe(
    false,
  )
})
