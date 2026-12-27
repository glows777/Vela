import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

declare global {
  interface Window {
    __narrowEarlierCursors?: string[]
  }
}

export async function verifyNarrowWidthPolish(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const project: Project = {
    id: 'proj-narrow',
    channel: 'local',
    name: 'NarrowProj',
    cwd: '/Users/tester/code/narrow',
    hubSessionId: 'hub-narrow',
  }
  const sessions: Session[] = [
    {
      channel: 'local',
      sessionId: 'hub-narrow',
      chatId: 'proj-narrow',
      chatKind: 'direct',
      projectId: 'proj-narrow',
      isHub: true,
      task: '',
      state: 'done',
      hasActivity: true,
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:00:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 'thread-pr',
      chatId: 'proj-narrow',
      chatKind: 'direct',
      projectId: 'proj-narrow',
      worktreeId: 'wt-27',
      task: 'Confirm Wave 1 priority and narrow drawer badge',
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:05:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 's-long',
      chatId: null,
      chatKind: 'direct',
      projectId: 'proj-long',
      isHub: true,
      task: 'Long history session',
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:10:00.000Z',
    },
  ]

  const script = await page.addInitScript(
    ({ baseSettings, proj, sessionList }) => {
      const settings: SettingsState = {
        ...baseSettings,
        pinnedWorkspaces: ['/Users/tester/code/narrow'],
        theme: 'dark',
      }
      const cursors: string[] = []
      window.__narrowEarlierCursors = cursors
      const baseTime = Date.UTC(2026, 11, 16, 10, 0, 0)
      const makeMessage = (
        sessionId: string,
        index: number,
        text: string,
      ): Message => ({
        id: `${sessionId}-m-${index}`,
        sessionId,
        role: index % 2 === 0 ? 'user' : 'assistant',
        text,
        createdAt: new Date(baseTime + index * 1000).toISOString(),
      })
      const longMessages: Message[] = Array.from({ length: 120 }, (_, i) =>
        makeMessage(
          's-long',
          i,
          `History row ${i}: steady content for narrow find-bar clearance.`,
        ),
      )

      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [
          proj,
          {
            channel: 'local',
            id: 'proj-long',
            name: 'Long history session',
            cwd: '/Users/tester/code/narrow-long',
            hubSessionId: 's-long',
          },
        ],
        sessions: async (channel, projectId) =>
          sessionList.filter((s: Session) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async (input) => {
          if (input.sessionId === 's-long') {
            if (input.before !== undefined) cursors.push(input.before)
            const end = input.before !== undefined ? Number(input.before) : 120
            const start = Math.max(0, end - 20)
            return {
              messages: longMessages.slice(start, end),
              ...(start > 0 ? { prevCursor: String(start) } : {}),
            }
          }
          return {
            messages: [
              makeMessage(input.sessionId, 0, `Body for ${input.sessionId}`),
            ],
          }
        },
        previewWorktree: async () => ({
          id: 'wt-27',
          branch: 'feat/narrow-pr-badge',
          baseRef: 'main',
          head: 'abc1234',
          linkedPrUrl: 'https://github.com/glows777/Vela/pull/27',
          status: 'active',
          mergeState: 'unmerged',
          changedPaths: [
            'apps/desktop/src/renderer/session/checkout-controls.tsx',
          ],
          atRiskLocalFiles: [],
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
          cwd: '/Users/tester/code/narrow',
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
        listEnvironments: async () => [],
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    { baseSettings: initialSettings, proj: project, sessionList: sessions },
  )

  const settle = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        ),
    )

  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

  try {
    await page.setViewportSize({ width: 1360, height: 800 })
    await openRenderer()

    // #952: Quiet PR badge stays readable and unclipped in ThreadsDrawer header across widths.
    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: 'NarrowProj Local' }).click()
    const drawer = page.getByRole('complementary', { name: 'Threads' })
    await drawer
      .getByRole('button', {
        name: 'Confirm Wave 1 priority and narrow drawer badge',
        exact: true,
      })
      .click()
    const badgeBtn = drawer.locator('header').getByRole('button', {
      name: 'Show changes for Confirm Wave 1 priority and narrow drawer badge',
    })
    await badgeBtn.getByText('PR #27', { exact: true }).waitFor()
    const title = await badgeBtn.getAttribute('title')
    expect(title).toContain('feat/narrow-pr-badge')
    expect(title).toContain('Dirty')
    expect(title).toContain('https://github.com/glows777/Vela/pull/27')

    for (const width of [1360, 1280, 1024, 800]) {
      await page.setViewportSize({ width, height: 700 })
      await settle()
      if (width <= 1000) {
        // Narrow resize auto-collapses the drawer with an exit animation; wait for unmount
        // before reopening so metrics never sample a mid-exit 0px drawer.
        await drawer.waitFor({ state: 'detached' })
      }
      if ((await drawer.count()) === 0) {
        await page.getByRole('button', { name: 'Show threads' }).click()
        await badgeBtn.waitFor({ state: 'visible' })
        await page.waitForFunction(() => {
          const panel = document.querySelector('aside[aria-label="Threads"]')
          return panel !== null && panel.getBoundingClientRect().width >= 200
        })
        await settle()
      }
      const metrics = await drawer.evaluate((panel) => {
        const header = panel.querySelector('header')!
        const button = header.querySelector<HTMLButtonElement>(
          'button[aria-label^="Show changes for"]',
        )!
        const primary = button.querySelector('span')!
        const hRect = header.getBoundingClientRect()
        const bRect = button.getBoundingClientRect()
        const pRect = primary.getBoundingClientRect()
        return {
          text: primary.textContent?.trim() ?? '',
          headerOverflow: header.scrollWidth - header.clientWidth,
          primaryWidth: pRect.width,
          primaryTruncated: primary.scrollWidth > primary.clientWidth + 1,
          insideButton: pRect.right <= bRect.right + 1,
          insideHeader: bRect.right <= hRect.right + 1,
        }
      })
      const detail = JSON.stringify({ width, ...metrics })
      expect(metrics.text, detail).toBe('PR #27')
      expect(metrics.primaryWidth, detail).toBeGreaterThan(30)
      expect(metrics.primaryTruncated, detail).toBe(false)
      expect(metrics.insideButton, detail).toBe(true)
      expect(metrics.insideHeader, detail).toBe(true)
      expect(metrics.headerOverflow, detail).toBeLessThanOrEqual(1)
    }

    // #953: Open find bar never overlaps Show earlier messages and center-click loads earlier page.
    await page.setViewportSize({ width: 1280, height: 700 })
    await settle()
    await drawer.getByRole('button', { name: 'Close threads' }).click()
    await drawer.waitFor({ state: 'detached' })
    await sidebar
      .getByRole('button', { name: 'Long history session Local' })
      .click()
    const chat = page.getByLabel('Session messages', { exact: true })
    await chat.locator('[data-reading-id="s-long-m-119"]').waitFor()
    await page.keyboard.press(`${mod}+f`)
    const findBar = page.getByRole('search', { name: 'Find in session' })
    const hint = findBar.getByText('Loaded only · ⌘K for all', { exact: true })
    await hint.waitFor()

    const showEarlier = chat.getByRole('button', {
      name: 'Show earlier messages',
      exact: true,
    })

    let expectedLoads = 0
    for (const width of [1280, 1000, 800, 640]) {
      await page.setViewportSize({ width, height: 700 })
      await chat.evaluate((el) => {
        ;(el as HTMLElement).scrollTop = 0
      })
      await settle()
      await showEarlier.waitFor({ state: 'visible' })
      const box = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>(
          'search[aria-label="Find in session"]',
        )!
        const btn = document.querySelector<HTMLButtonElement>(
          'section[aria-label="Session messages"] button[data-history-control="true"]',
        )!
        const br = bar.getBoundingClientRect()
        const tr = btn.getBoundingClientRect()
        const cx = tr.left + tr.width / 2
        const cy = tr.top + tr.height / 2
        const hit = document.elementFromPoint(cx, cy)
        return {
          position: getComputedStyle(bar).position,
          barOverflow: bar.scrollWidth - bar.clientWidth,
          overlaps:
            br.left < tr.right &&
            br.right > tr.left &&
            br.top < tr.bottom &&
            br.bottom > tr.top,
          cx,
          cy,
          hitsButton: Boolean(hit && (hit === btn || btn.contains(hit))),
          btnWidth: tr.width,
          btnHeight: tr.height,
        }
      })
      const detail = JSON.stringify({ width, ...box })
      expect(box.position, detail).toBe(width >= 1280 ? 'absolute' : 'static')
      expect(box.barOverflow, detail).toBeLessThanOrEqual(1)
      expect(box.overlaps, detail).toBe(false)
      expect(box.hitsButton, detail).toBe(true)
      expect(box.btnWidth, detail).toBeGreaterThan(80)
      expect(box.btnHeight, detail).toBeGreaterThan(16)
      await expect(hint.isVisible()).resolves.toBe(true)

      expectedLoads += 1
      await page.mouse.click(box.cx, box.cy)
      await page.waitForFunction(
        (count) => (window.__narrowEarlierCursors?.length ?? 0) === count,
        expectedLoads,
      )
      await settle()
    }
  } finally {
    await script.dispose()
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}
