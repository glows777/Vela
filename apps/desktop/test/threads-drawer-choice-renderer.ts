import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

function makeSession(
  id: string,
  projectId: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    channel: 'local',
    sessionId: id,
    source: 'Desktop',
    chatId: projectId,
    chatKind: 'direct',
    projectId,
    task: id,
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-16T10:00:00.000Z',
    ...overrides,
  }
}

function makeHub(id: string, projectId: string): Session {
  return makeSession(id, projectId, {
    isHub: true,
    task: '',
    blank: true,
    updatedAt: '2026-12-16T09:00:00.000Z',
  })
}

/** Verifies that per-project Threads drawer choices survive sidebar/header navigation and Settings (#934). */
export async function verifyThreadsDrawerChoice(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const alpha: Project = {
    id: 'proj-alpha',
    channel: 'local',
    name: 'Alpha',
    cwd: '/Users/tester/code/alpha',
    hubSessionId: 'hub-alpha',
    checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
  }
  const empty: Project = {
    id: 'proj-empty',
    channel: 'local',
    name: 'EmptyProj',
    cwd: '/Users/tester/code/empty-proj',
    hubSessionId: 'hub-empty',
    checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
  }
  const gamma: Project = {
    id: 'proj-gamma',
    channel: 'local',
    name: 'Gamma',
    cwd: '/Users/tester/code/gamma',
    hubSessionId: 'hub-gamma',
    checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
  }
  const sessions: Session[] = [
    makeHub('hub-alpha', alpha.id),
    makeSession('thread-alpha-1', alpha.id, {
      task: 'Audit drawer state',
      hasActivity: true,
      updatedAt: '2026-12-16T10:05:00.000Z',
    }),
    makeHub('hub-empty', empty.id),
    makeHub('hub-gamma', gamma.id),
    makeSession('thread-gamma-1', gamma.id, {
      task: 'Check Gamma isolation',
      hasActivity: true,
      updatedAt: '2026-12-16T10:04:00.000Z',
    }),
  ]
  const messagesBySession: Record<string, Message[]> = {}

  const script = await page.addInitScript(
    ({ baseSettings, projects, sessionList, msgMap }) => {
      const settings: SettingsState = {
        ...baseSettings,
        homeDir: '/Users/tester',
      }
      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => projects,
        sessions: async (channel, projectId) =>
          sessionList.filter((s: Session) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async (input) => ({
          messages: msgMap[input.sessionId] ?? [],
        }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/Users/tester',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: { tokens: 0, contextWindow: 1000, percent: 0, costTotal: 0 },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        listApprovals: async () => [],
        workspaceActivity: async () => [],
        searchMessages: async () => [],
        getProjectUsage: async () => ({
          runs: 0,
          records: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          knownCostUsd: 0,
          unknownCostRecords: 0,
        }),
        listEnvironments: async () => [],
        savePreferences: async (patch) => {
          Object.assign(settings, patch)
          return settings
        },
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    {
      baseSettings: initialSettings,
      projects: [alpha, empty, gamma],
      sessionList: sessions,
      msgMap: messagesBySession,
    },
  )

  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const sidebar = page.getByLabel('Sidebar')
  const banner = page.getByRole('banner')
  const drawer = page.getByRole('complementary', { name: 'Threads' })
  const showThreads = page.getByRole('button', { name: 'Show threads' })
  const hideThreads = page.getByRole('button', { name: 'Hide threads' })

  const openProject = async (name: string) => {
    await sidebar
      .getByRole('button', { name: `${name} Local`, exact: true })
      .click()
    await banner.getByRole('heading', { name, exact: true }).waitFor()
    await settleFrames(page)
  }

  const expectHidden = async (badge: string) => {
    await drawer.waitFor({ state: 'detached' })
    expect(await drawer.count()).toBe(0)
    expect(await showThreads.getAttribute('aria-pressed')).toBe('false')
    expect((await showThreads.textContent())?.trim()).toBe(badge)
  }

  const expectOpen = async () => {
    await drawer.waitFor({ timeout: 5_000 })
    expect(await drawer.count()).toBe(1)
    expect(await hideThreads.getAttribute('aria-pressed')).toBe('true')
  }

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    // A project with threads starts open; hiding it persists across every sidebar re-entry.
    await openProject('Alpha')
    await expectOpen()
    expect(
      await drawer.getByRole('button', { name: /Audit drawer state/ }).count(),
    ).toBe(1)
    await hideThreads.click()
    await expectHidden('1')

    // A 0-thread project still starts collapsed without leaking its default.
    await openProject('EmptyProj')
    await page.getByText('EmptyProj is ready.', { exact: true }).waitFor()
    await expectHidden('')

    // Switching away and back to Alpha remembers the hidden drawer and badge count.
    await openProject('Alpha')
    await expectHidden('1')

    // Re-clicking the already active project does not discard the hidden choice.
    await openProject('Alpha')
    await expectHidden('1')

    // Returning from Settings via the sidebar and via history both keep Alpha hidden.
    await sidebar.getByRole('button', { name: 'Settings' }).click()
    await banner.getByRole('heading', { name: 'Settings' }).waitFor()
    await openProject('Alpha')
    await expectHidden('1')

    await sidebar.getByRole('button', { name: 'Settings' }).click()
    await banner.getByRole('heading', { name: 'Settings' }).waitFor()
    await page.keyboard.press(`${mod}+[`)
    await banner.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
    await settleFrames(page)
    await expectHidden('1')

    // Opening an explicit thread from Home opens the drawer for that project only.
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await banner.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    const recentThread = page
      .getByRole('region', { name: 'Recent sessions' })
      .getByRole('button', { name: /Audit drawer state/ })
    await recentThread.waitFor({ timeout: 5_000 })
    await recentThread.click()
    await banner.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
    await expectOpen()
    await hideThreads.click()
    await expectHidden('1')

    // Manually opening the drawer on a 0-thread project persists across leave and return.
    await openProject('EmptyProj')
    await expectHidden('')
    await showThreads.click()
    await expectOpen()
    await drawer.getByText('No threads yet', { exact: true }).waitFor()

    await openProject('Alpha')
    await expectHidden('1')
    await openProject('EmptyProj')
    await expectOpen()
    await drawer.getByText('No threads yet', { exact: true }).waitFor()

    await openProject('EmptyProj')
    await expectOpen()
    await drawer.getByText('No threads yet', { exact: true }).waitFor()

    await sidebar.getByRole('button', { name: 'Settings' }).click()
    await banner.getByRole('heading', { name: 'Settings' }).waitFor()
    await openProject('EmptyProj')
    await expectOpen()
    await drawer.getByText('No threads yet', { exact: true }).waitFor()

    // Hiding the manually opened 0-thread drawer persists too, and isolated toggles
    // across projects keep each project's own state.
    await hideThreads.click()
    await expectHidden('')
    await openProject('Gamma')
    await expectOpen()
    expect(
      await drawer
        .getByRole('button', { name: /Check Gamma isolation/ })
        .count(),
    ).toBe(1)
    await hideThreads.click()
    await expectHidden('1')

    await openProject('EmptyProj')
    await expectHidden('')
    await openProject('Gamma')
    await expectHidden('1')

    await openProject('EmptyProj')
    await showThreads.click()
    await expectOpen()
    await openProject('Gamma')
    await expectHidden('1')
    await openProject('EmptyProj')
    await expectOpen()
  } finally {
    await page.evaluate(() => {
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    })
    await page.setViewportSize({ width: 1280, height: 800 })
    await script.dispose()
  }
}
