import { expect } from 'bun:test'
import { join } from 'node:path'
import type { Page } from 'playwright'
import tokens from '../design/tokens.json'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

export type Wave1NavScenario =
  | 'sidebar-and-home'
  | 'quick-and-messages'
  | 'shortcuts-and-persistence'

const NAV_STORAGE_KEYS = [
  'vela:sidebar-groups-collapsed',
  'vela:last-view',
  'vela:composer-drafts',
  'vela:theme',
] as const

declare global {
  interface Window {
    __wave1Nav?: {
      copied: string[]
      submitted: { sessionId: string; text: string }[]
      created: { projectId: string | null; cwd?: string }[]
      deleteSessionFromHost(sessionId: string): void
    }
  }
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: id,
    source: 'Desktop',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    task: id,
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-16T10:00:00.000Z',
    ...overrides,
  }
}

async function resolveCssColor(page: Page, value: string): Promise<string> {
  return page.evaluate((raw) => {
    const probe = document.createElement('span')
    probe.style.color = raw
    document.body.appendChild(probe)
    const computed = getComputedStyle(probe).color
    probe.remove()
    return computed
  }, value)
}

async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

async function captureThemePair(
  page: Page,
  shotDir: string | undefined,
  baseName: string,
  afterTheme?: () => Promise<void>,
) {
  if (!shotDir) return
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next
    }, theme)
    await settleFrames(page)
    await afterTheme?.()
    await settleFrames(page)
    await page.screenshot({ path: join(shotDir, `${baseName}-${theme}.png`) })
  }
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme
  })
}

async function clearNavStorage(page: Page) {
  if (!page.url().startsWith('file:')) return
  await page.evaluate((keys) => {
    for (const key of keys) localStorage.removeItem(key)
    sessionStorage.removeItem('vela.search.message')
  }, NAV_STORAGE_KEYS)
}

function isoMinute(index: number): string {
  const base = Date.UTC(2026, 11, 16, 12, 0, 0)
  return new Date(base - index * 60_000).toISOString()
}

export async function verifyWave1Nav(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  scenario: Wave1NavScenario,
) {
  const shotDir = process.env.VELA_NAV_SHOT_DIR
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const workspaceCwd = '/fixture/workspace'

  const quickChats: Session[] = Array.from({ length: 65 }, (_, i) =>
    makeSession(`qc-${i + 1}`, {
      task:
        i === 0
          ? 'Refactor tree lines'
          : i === 1
            ? 'Audit keyboard shortcuts'
            : i === 64
              ? 'Needle archive quick chat'
              : `Quick chat item ${i + 1}`,
      updatedAt: isoMinute(i),
    }),
  )
  const workspaceSessions: Session[] = Array.from({ length: 20 }, (_, i) =>
    makeSession(`ws-${i + 1}`, {
      workspaceCwd,
      task: `Workspace session ${i + 1}`,
      updatedAt: isoMinute(i + 100),
    }),
  )
  const project: Project = {
    id: 'proj-alpha',
    channel: 'local',
    name: 'Alpha',
    cwd: '/fixture/alpha',
    hubSessionId: 'hub-alpha',
  }
  const hubSession = makeSession('hub-alpha', {
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    isHub: true,
    task: '',
    blank: true,
    updatedAt: isoMinute(300),
  })

  const messagesBySession: Record<string, Message[]> = {
    'qc-1': [
      {
        id: 'm-opening',
        sessionId: 'qc-1',
        role: 'assistant',
        text: 'Welcome back. Ready to inspect the needle layout.',
        createdAt: '2026-12-16T09:10:00.000Z',
      },
      {
        id: 'm-user-1',
        sessionId: 'qc-1',
        role: 'user',
        text: 'Please check the needle offset in sidebar counts.',
        createdAt: '2026-12-16T09:12:00.000Z',
      },
      {
        id: 'm-asst-1',
        sessionId: 'qc-1',
        role: 'assistant',
        text: 'Aligned the needle counts by giving Quick chats the same sibling + slot.',
        createdAt: '2026-12-16T09:13:00.000Z',
      },
      {
        id: 'm-unicode-1',
        sessionId: 'qc-1',
        role: 'user',
        text: 'Second question with İstanbul and İZMİR dotted capital',
        createdAt: '2026-12-16T09:14:00.000Z',
      },
      {
        id: 'm-unicode-2',
        sessionId: 'qc-1',
        role: 'user',
        text: 'Emoji 😀 and ASCII tail',
        createdAt: '2026-12-16T09:15:00.000Z',
      },
    ],
    'qc-2': [
      {
        id: 'm-q2-1',
        sessionId: 'qc-2',
        role: 'user',
        text: 'Check shortcut guards.',
        createdAt: '2026-12-16T08:00:00.000Z',
      },
    ],
  }

  const baseProjects = scenario === 'shortcuts-and-persistence' ? [project] : []
  const baseSessions =
    scenario === 'sidebar-and-home'
      ? [...quickChats, ...workspaceSessions]
      : scenario === 'quick-and-messages'
        ? quickChats.slice(0, 6)
        : [hubSession, ...quickChats.slice(0, 4)]

  const deletedStorageKey = '__vela_nav_test_deleted__'

  const script = await page.addInitScript(
    ({
      settings,
      projects,
      sessions,
      messages,
      pinnedWorkspaces,
      deletedKey,
    }) => {
      const deleted = new Set<string>(
        JSON.parse(sessionStorage.getItem(deletedKey) ?? '[]'),
      )
      const created: { projectId: string | null; cwd?: string }[] = []
      const liveSessions: Session[] = sessions.filter(
        (s: Session) => !deleted.has(s.sessionId),
      )
      const copied: string[] = []
      const submitted: { sessionId: string; text: string }[] = []
      let seq = 0

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({
          ...settings,
          homeDir: '/fixture/home',
          folder: '/fixture/data',
          pinnedWorkspaces,
        }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        projects: async () => projects,
        sessions: async (_channel, projectId) =>
          liveSessions.filter((s) => {
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async ({ sessionId }) => ({
          messages: messages[sessionId] ?? [],
        }),
        createSession: async (input) => {
          seq += 1
          created.push({
            projectId: input.projectId ?? null,
            cwd: input.cwd,
          })
          const next: Session = {
            channel: 'local',
            sessionId: `created-${seq}`,
            source: 'Desktop',
            chatId: input.projectId ?? null,
            chatKind: input.projectId ? 'direct' : 'quick',
            projectId: input.projectId ?? null,
            ...(input.cwd ? { workspaceCwd: input.cwd } : {}),
            task: '',
            blank: true,
            state: 'done',
            requester: { id: 'local-user', name: 'You' },
            updatedAt: '2026-12-16T12:30:00.000Z',
          }
          liveSessions.unshift(next)
          return next
        },
        submit: async (_channel, payload) => {
          submitted.push({
            sessionId: payload.sessionId ?? '',
            text: payload.text,
          })
          return {
            outcome: 'posted',
            sessionId: payload.sessionId ?? '',
          }
        },
        copyMessageCode: async (text) => {
          copied.push(text)
        },
        workspaceActivity: async ({ query, quick }) => {
          if (!quick) return []
          const needle = query.toLowerCase()
          return 'secret body marker'.includes(needle)
            ? [
                {
                  sessionId: 'qc-65',
                  messageId: 'm-qc65-1',
                  createdAt: '2026-12-16T06:00:00.000Z',
                  preview: 'Contains secret body marker',
                },
              ]
            : []
        },
        openMessage: async ({ sessionId, messageId }) => ({
          session:
            liveSessions.find((s) => s.sessionId === sessionId) ??
            liveSessions[0]!,
          messages: [
            {
              id: messageId,
              sessionId,
              role: 'assistant',
              text: 'Contains secret body marker',
              createdAt: '2026-12-16T06:00:00.000Z',
            },
          ],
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
          cwd: '/fixture',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'medium',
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
        listEnvironments: async () => [],
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__wave1Nav = {
        copied,
        submitted,
        created,
        deleteSessionFromHost(sessionId) {
          deleted.add(sessionId)
          sessionStorage.setItem(deletedKey, JSON.stringify([...deleted]))
        },
      }
    },
    {
      settings: initialSettings,
      projects: baseProjects,
      sessions: baseSessions,
      messages: messagesBySession,
      pinnedWorkspaces: scenario === 'sidebar-and-home' ? [workspaceCwd] : [],
      deletedKey: deletedStorageKey,
    },
  )

  const sidebar = page.getByLabel('Sidebar')

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    if (scenario === 'sidebar-and-home') {
      const sessionsRegion = sidebar.getByRole('region', { name: 'Sessions' })
      const qcRows = sessionsRegion.getByRole('button', {
        name: /^(Refactor tree lines|Audit keyboard shortcuts|Quick chat item \d+|Needle archive quick chat)$/,
      })
      await qcRows.first().waitFor({ timeout: 10_000 })
      expect(await qcRows.count()).toBe(5)

      // Visible empty Projects '+' button without hovering.
      const projectsAddOpacity = await sidebar
        .getByRole('button', { name: 'New project', exact: true })
        .evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity))
      expect(projectsAddOpacity).toBeGreaterThanOrEqual(0.7)

      // Aligned right edges for workspace count (20) and Quick chats count (65).
      const wsCount = sessionsRegion.getByRole('button', {
        name: 'View all 20 sessions in workspace',
      })
      const qcCount = sessionsRegion.getByRole('button', {
        name: 'View all 65 quick chats',
      })
      const wsBox = (await wsCount.boundingBox())!
      const qcBox = (await qcCount.boundingBox())!
      expect(
        Math.abs(wsBox.x + wsBox.width - (qcBox.x + qcBox.width)),
      ).toBeLessThanOrEqual(1)

      // Subtle tree guide lines under expanded groups using --vela-tree-guide.
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light'
      })
      const expectedLightGuide = await resolveCssColor(
        page,
        tokens.tokens['vela-tree-guide'].light,
      )
      await page.waitForFunction(
        (expected) => {
          const lists = [
            ...document.querySelectorAll(
              'aside[aria-label="Sidebar"] section[aria-label="Sessions"] ul',
            ),
          ]
          return (
            lists.length >= 2 &&
            lists.every((ul) => {
              const cs = getComputedStyle(ul)
              return (
                cs.borderLeftWidth === '1px' && cs.borderLeftColor === expected
              )
            })
          )
        },
        expectedLightGuide,
        { timeout: 10_000 },
      )

      // Home Recent sessions capped at 8 + Show more toggle.
      const recentRegion = page.getByRole('region', { name: 'Recent sessions' })
      const recentItems = recentRegion.locator('li')
      expect(await recentItems.count()).toBe(8)

      // Home Composer control order: Target (Project) < Engine < Thinking, with chevron.
      const orderCheck = await page.evaluate(() => {
        const target = document
          .querySelector('button[aria-label="Project"]')!
          .getBoundingClientRect()
        const engine = document
          .querySelector('button[aria-label="Engine and model"]')!
          .getBoundingClientRect()
        const thinkingEl = document.querySelector(
          'button[aria-label="Thinking level"]',
        )!
        const thinking = thinkingEl.getBoundingClientRect()
        return {
          targetLeft: target.x,
          engineLeft: engine.x,
          thinkingLeft: thinking.x,
          thinkingText: thinkingEl.textContent?.trim(),
          thinkingDefault: thinkingEl.getAttribute('data-default'),
          thinkingDesc: thinkingEl.getAttribute('aria-description'),
          thinkingHasChevron: Boolean(thinkingEl.querySelector('svg')),
        }
      })
      expect(orderCheck.targetLeft).toBeLessThan(orderCheck.engineLeft)
      expect(orderCheck.engineLeft).toBeLessThan(orderCheck.thinkingLeft)
      expect(orderCheck.thinkingText).toBe('Thinking')
      expect(orderCheck.thinkingDefault).toBe('true')
      expect(orderCheck.thinkingDesc).toBe('Default')
      expect(orderCheck.thinkingHasChevron).toBe(true)

      await captureThemePair(page, shotDir, 'nav-sidebar-paginated')
      await recentRegion.scrollIntoViewIfNeeded()
      await captureThemePair(page, shotDir, 'nav-home-recent-capped')

      // Expand and collapse Home Recent sessions.
      await recentRegion.getByRole('button', { name: 'Show more' }).click()
      expect(await recentItems.count()).toBe(85)
      await recentRegion.getByRole('button', { name: 'Show less' }).click()
      expect(await recentItems.count()).toBe(8)

      // Home draft preserved across target switches without duplication.
      const homeComposer = page.getByRole('textbox', {
        name: 'Message Vela',
        exact: true,
      })
      await homeComposer.scrollIntoViewIfNeeded()
      await homeComposer.fill('Draft stays intact across switch')
      const targetSelect = page.getByRole('combobox', {
        name: 'Project',
        exact: true,
      })
      await targetSelect.click()
      await page.getByRole('option', { name: 'workspace · Workspace' }).click()
      expect(await homeComposer.inputValue()).toBe(
        'Draft stays intact across switch',
      )
      expect(await homeComposer.getAttribute('data-draft')).toBe(
        `home:ws:${workspaceCwd}`,
      )
      await targetSelect.click()
      await page
        .getByRole('option', { name: 'Quick chat', exact: true })
        .click()
      expect(await homeComposer.inputValue()).toBe(
        'Draft stays intact across switch',
      )

      // Quick chats pagination: Show more 5 -> 10 -> 15 -> 20.
      const quickGroup = qcCount.locator('xpath=../..')
      for (const expectedCount of [10, 15, 20]) {
        await quickGroup.getByRole('button', { name: 'Show more' }).click()
        await page.waitForFunction(
          (count) =>
            document.querySelectorAll(
              'aside[aria-label="Sidebar"] section[aria-label="Sessions"] button[title^="Quick chat item"], aside[aria-label="Sidebar"] section[aria-label="Sessions"] button[title="Refactor tree lines"], aside[aria-label="Sidebar"] section[aria-label="Sessions"] button[title="Audit keyboard shortcuts"]',
            ).length === count,
          expectedCount,
          { timeout: 10_000 },
        )
      }
      expect(
        await quickGroup.getByRole('button', { name: 'Show more' }).count(),
      ).toBe(0)

      // View all opens Quick chats history dialog and searches Quick chats through quick-scoped workspaceActivity.
      await quickGroup
        .getByRole('button', { name: 'View all', exact: true })
        .click()
      const historyDialog = page.getByRole('dialog', { name: 'Quick chats' })
      await historyDialog.waitFor({ timeout: 10_000 })
      await historyDialog
        .getByRole('option')
        .first()
        .waitFor({ timeout: 10_000 })
      expect(await historyDialog.getByRole('option').count()).toBe(65)
      await historyDialog
        .getByLabel('Search titles and messages')
        .fill('secret body')
      await historyDialog
        .getByRole('option', { name: /Needle archive quick chat/ })
        .waitFor({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await historyDialog.waitFor({ state: 'hidden' })

      // Collapse Quick chats and confirm collapse state survives reload.
      await sessionsRegion
        .getByRole('button', { name: 'Collapse Quick chats' })
        .click()
      await sessionsRegion
        .getByRole('button', { name: 'Expand Quick chats' })
        .waitFor({ timeout: 10_000 })
      await page.reload()
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'Expand Quick chats' })
        .waitFor({ timeout: 10_000 })
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'Expand Quick chats' })
        .click()

      // Quick chats '+' creates a new Quick chat and focuses it.
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'New quick chat' })
        .click()
      await page.waitForFunction(
        () => window.__wave1Nav?.created.length === 1,
        undefined,
        { timeout: 10_000 },
      )
      expect(await page.evaluate(() => window.__wave1Nav?.created[0])).toEqual({
        projectId: null,
        cwd: undefined,
      })
      return
    }

    if (scenario === 'quick-and-messages') {
      await sidebar
        .getByRole('button', { name: 'Refactor tree lines', exact: true })
        .click()
      const banner = page.getByRole('banner')
      await banner
        .getByRole('heading', { name: 'Refactor tree lines', exact: true })
        .waitFor({ timeout: 10_000 })
      await banner.getByText('Quick chat', { exact: true }).waitFor()

      // Single sidebar highlight: only the active Quick chat tree row is aria-current="page".
      const currentButtons = sidebar.locator('[aria-current="page"]')
      expect(await currentButtons.count()).toBe(1)
      expect((await currentButtons.first().textContent())?.trim()).toBe(
        'Refactor tree lines',
      )
      expect(
        await sidebar
          .getByRole('button', { name: 'Quick chat', exact: true })
          .getAttribute('aria-current'),
      ).toBeNull()

      const opening = page.locator('[data-reading-id="m-opening"]')
      const userMsg = page.locator('[data-reading-id="m-user-1"]')
      const asstMsg = page.locator('[data-reading-id="m-asst-1"]')
      await asstMsg.waitFor({ timeout: 10_000 })

      // Accessible timestamps on Local messages.
      expect(
        await asstMsg
          .locator('time[datetime="2026-12-16T09:13:00.000Z"]')
          .count(),
      ).toBe(1)
      expect(
        await userMsg
          .locator('time[datetime="2026-12-16T09:12:00.000Z"]')
          .count(),
      ).toBe(1)

      // Opening assistant message with no preceding user prompt hides Retry.
      expect(
        await opening.getByRole('button', { name: 'Copy message' }).count(),
      ).toBe(1)
      expect(
        await opening.getByRole('button', { name: 'Retry message' }).count(),
      ).toBe(0)

      // Hovering reveals Copy/Retry with zero layout shift.
      await page.mouse.move(0, 0)
      await settleFrames(page)
      const beforeBox = (await asstMsg.boundingBox())!
      await asstMsg.hover()
      const copyBtn = asstMsg.getByRole('button', { name: 'Copy message' })
      const retryBtn = asstMsg.getByRole('button', { name: 'Retry message' })
      await page.waitForFunction(
        () => {
          const row = document.querySelector(
            '[data-reading-id="m-asst-1"] [data-message-actions]',
          )
          return row
            ? Number.parseFloat(getComputedStyle(row).opacity) === 1
            : false
        },
        undefined,
        { timeout: 10_000 },
      )
      const afterBox = (await asstMsg.boundingBox())!
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(afterBox.height - beforeBox.height)).toBeLessThanOrEqual(
        0.5,
      )

      // Cmd+F in-session find before Retry appends optimistic copies of the prompt.
      await page.keyboard.press(`${mod}+f`)
      const findInput = page.getByRole('textbox', {
        name: 'Find in session',
        exact: true,
      })
      await findInput.waitFor({ timeout: 10_000 })
      await findInput.fill('needle')
      const findBar = page.getByRole('search', { name: 'Find in session' })
      await findBar
        .getByText('1 of 3', { exact: true })
        .waitFor({ timeout: 10_000 })
      const findCheck = await page.evaluate(() => ({
        hasHighlight: Boolean(CSS.highlights?.has('vela-find')),
        markCount: document.querySelectorAll(
          'section[aria-label="Session messages"] mark',
        ).length,
      }))
      expect(findCheck.hasHighlight).toBe(true)
      expect(findCheck.markCount).toBe(0)

      await findInput.press('Enter')
      await findBar
        .getByText('2 of 3', { exact: true })
        .waitFor({ timeout: 10_000 })
      await findInput.press('Shift+Enter')
      await findBar
        .getByText('1 of 3', { exact: true })
        .waitFor({ timeout: 10_000 })

      await captureThemePair(page, shotDir, 'nav-quick-chat-find', async () => {
        await asstMsg.hover()
        await page.waitForFunction(
          () => {
            const row = document.querySelector(
              '[data-reading-id="m-asst-1"] [data-message-actions]',
            )
            return row
              ? Number.parseFloat(getComputedStyle(row).opacity) === 1
              : false
          },
          undefined,
          { timeout: 10_000 },
        )
      })

      // Case-folded Unicode offsets map back to exact original UTF-16 ranges.
      const findPageErrors: Error[] = []
      const onFindPageError = (error: Error) => {
        findPageErrors.push(error)
      }
      page.on('pageerror', onFindPageError)
      try {
        for (const expected of [
          {
            query: 'capital',
            text: 'Second question with İstanbul and İZMİR dotted capital',
            start: 47,
            end: 54,
          },
          {
            query: 'İZ',
            text: 'Second question with İstanbul and İZMİR dotted capital',
            start: 34,
            end: 36,
          },
          {
            query: 'dotted',
            text: 'Second question with İstanbul and İZMİR dotted capital',
            start: 40,
            end: 46,
          },
          {
            query: '😀',
            text: 'Emoji 😀 and ASCII tail',
            start: 6,
            end: 8,
          },
          {
            query: 'ASCII',
            text: 'Emoji 😀 and ASCII tail',
            start: 13,
            end: 18,
          },
          {
            query: 'tail',
            text: 'Emoji 😀 and ASCII tail',
            start: 19,
            end: 23,
          },
        ]) {
          await findInput.fill(expected.query)
          await settleFrames(page)
          expect(findPageErrors.map((error) => error.message)).toEqual([])
          await findBar
            .getByText('1 of 1', { exact: true })
            .waitFor({ timeout: 10_000 })
          const highlights = await page.evaluate(() => {
            const highlight = CSS.highlights?.get('vela-find')
            if (!highlight) return []
            return [...highlight].map((range) => ({
              text: range.toString(),
              start: range.startOffset,
              end: range.endOffset,
            }))
          })
          expect(highlights).toEqual([
            {
              text: expected.text.slice(expected.start, expected.end),
              start: expected.start,
              end: expected.end,
            },
          ])
          expect(
            await page
              .locator('#root')
              .evaluate((root) => root.childElementCount),
          ).toBeGreaterThan(0)
        }
      } finally {
        page.off('pageerror', onFindPageError)
      }

      await findInput.press('Escape')
      await findBar.waitFor({ state: 'detached' })

      await asstMsg.hover()
      await copyBtn.click()
      await asstMsg
        .getByRole('button', { name: 'Copied message' })
        .waitFor({ timeout: 10_000 })
      expect(await page.evaluate(() => window.__wave1Nav?.copied.at(-1))).toBe(
        'Aligned the needle counts by giving Quick chats the same sibling + slot.',
      )

      await retryBtn.click()
      await page.waitForFunction(
        () => window.__wave1Nav?.submitted.length === 1,
        undefined,
        { timeout: 10_000 },
      )
      expect(
        await page.evaluate(() => window.__wave1Nav?.submitted[0]),
      ).toEqual({
        sessionId: 'qc-1',
        text: 'Please check the needle offset in sidebar counts.',
      })

      // User message exposes Copy and Retry as well.
      await userMsg.hover()
      await userMsg.getByRole('button', { name: 'Copy message' }).click()
      expect(await page.evaluate(() => window.__wave1Nav?.copied.at(-1))).toBe(
        'Please check the needle offset in sidebar counts.',
      )
      await userMsg.getByRole('button', { name: 'Retry message' }).click()
      await page.waitForFunction(
        () => window.__wave1Nav?.submitted.length === 2,
        undefined,
        { timeout: 10_000 },
      )
      return
    }

    // shortcuts-and-persistence
    const banner = page.getByRole('banner')

    // Navigate Home -> qc-1 -> qc-2 -> Alpha -> Settings, then verify Cmd+[ and Cmd+].
    await sidebar
      .getByRole('button', { name: 'Refactor tree lines', exact: true })
      .click()
    await banner
      .getByRole('heading', { name: 'Refactor tree lines', exact: true })
      .waitFor({ timeout: 10_000 })

    await sidebar
      .getByRole('button', { name: 'Audit keyboard shortcuts', exact: true })
      .click()
    await banner
      .getByRole('heading', { name: 'Audit keyboard shortcuts', exact: true })
      .waitFor({ timeout: 10_000 })

    await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
    await banner
      .getByRole('heading', { name: 'Alpha', exact: true })
      .waitFor({ timeout: 10_000 })

    await sidebar.getByRole('button', { name: 'Settings' }).click()
    await banner
      .getByRole('heading', { name: 'Settings', exact: true })
      .waitFor({ timeout: 10_000 })

    await page.keyboard.press(`${mod}+[`)
    await banner
      .getByRole('heading', { name: 'Alpha', exact: true })
      .waitFor({ timeout: 10_000 })
    await page.keyboard.press(`${mod}+[`)
    await banner
      .getByRole('heading', { name: 'Audit keyboard shortcuts', exact: true })
      .waitFor({ timeout: 10_000 })
    await page.keyboard.press(`${mod}+[`)
    await banner
      .getByRole('heading', { name: 'Refactor tree lines', exact: true })
      .waitFor({ timeout: 10_000 })
    await page.keyboard.press(`${mod}+]`)
    await banner
      .getByRole('heading', { name: 'Audit keyboard shortcuts', exact: true })
      .waitFor({ timeout: 10_000 })

    // Cmd+N in Quick chat creates a Quick chat in context (does not kick back to Home).
    await page.keyboard.press(`${mod}+n`)
    await page.waitForFunction(
      () => window.__wave1Nav?.created.length === 1,
      undefined,
      { timeout: 10_000 },
    )
    expect(await page.evaluate(() => window.__wave1Nav?.created[0])).toEqual({
      projectId: null,
      cwd: undefined,
    })

    // Cmd+N in Local project creates a thread in Alpha (does not kick back to Home).
    await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
    await banner
      .getByRole('heading', { name: 'Alpha', exact: true })
      .waitFor({ timeout: 10_000 })
    await page.keyboard.press(`${mod}+n`)
    await page.waitForFunction(
      () => window.__wave1Nav?.created.length === 2,
      undefined,
      { timeout: 10_000 },
    )
    expect(await page.evaluate(() => window.__wave1Nav?.created[1])).toEqual({
      projectId: 'proj-alpha',
      cwd: undefined,
    })
    await page
      .getByRole('complementary', { name: 'Threads' })
      .waitFor({ timeout: 10_000 })

    // Open full session in MessageSearchSession without sending a dummy message.
    await page.evaluate(() => {
      sessionStorage.setItem(
        'vela.search.message',
        JSON.stringify({
          sessionId: 'qc-1',
          messageId: 'm-asst-1',
          projectId: null,
          sessionTitle: 'Refactor tree lines',
        }),
      )
    })
    await page.reload()
    const openFull = page.getByRole('button', {
      name: 'Open full session',
      exact: true,
    })
    await openFull.waitFor({ timeout: 10_000 })
    await openFull.click()
    await banner
      .getByRole('heading', { name: 'Refactor tree lines', exact: true })
      .waitFor({ timeout: 10_000 })
    expect(await page.evaluate(() => window.__wave1Nav?.submitted.length)).toBe(
      0,
    )

    // Unsent draft & last-view persist across reload.
    const composer = page.locator('textarea[data-draft="session:qc-1"]')
    await composer.waitFor({ timeout: 10_000 })
    await composer.fill('Persist me across restart')
    await page.waitForFunction(
      () =>
        Boolean(
          localStorage
            .getItem('vela:composer-drafts')
            ?.includes('Persist me across restart'),
        ),
      undefined,
      { timeout: 10_000 },
    )
    await page.reload()
    await banner
      .getByRole('heading', { name: 'Refactor tree lines', exact: true })
      .waitFor({ timeout: 10_000 })
    expect(await composer.inputValue()).toBe('Persist me across restart')

    // Deleted-session fallback restores Home safely without crashing.
    await page.evaluate(() => {
      window.__wave1Nav?.deleteSessionFromHost('qc-1')
    })
    await page.reload()
    await banner
      .getByRole('heading', { name: 'Home', exact: true })
      .waitFor({ timeout: 10_000 })
  } finally {
    await page
      .evaluate(
        ({ keys, deletedKey }) => {
          delete document.documentElement.dataset.theme
          window.dispatchEvent(new Event('pagehide'))
          sessionStorage.removeItem(deletedKey)
          sessionStorage.removeItem('vela.search.message')
          for (const key of keys) localStorage.removeItem(key)
        },
        { keys: NAV_STORAGE_KEYS, deletedKey: deletedStorageKey },
      )
      .catch(() => {})
    await clearNavStorage(page).catch(() => {})
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {})
    await script.dispose()
  }
}
