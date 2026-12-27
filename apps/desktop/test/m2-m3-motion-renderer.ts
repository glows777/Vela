import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

export async function verifyM2M3Motion(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const project: Project = {
    id: 'proj-motion',
    channel: 'local',
    name: 'MotionProj',
    cwd: '/Users/tester/code/motion',
    hubSessionId: 'hub-motion',
  }
  const sessions: Session[] = [
    {
      channel: 'local',
      sessionId: 'hub-motion',
      chatId: 'proj-motion',
      chatKind: 'direct',
      projectId: 'proj-motion',
      isHub: true,
      task: '',
      state: 'done',
      hasActivity: true,
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:00:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 's-scroll',
      chatId: null,
      chatKind: 'direct',
      projectId: 'proj-scroll',
      isHub: true,
      task: 'Scroll and collapsible session',
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:10:00.000Z',
    },
  ]

  const script = await page.addInitScript(
    ({ baseSettings, proj, sessionList }) => {
      const settings: SettingsState = {
        ...baseSettings,
        pinnedWorkspaces: ['/Users/tester/code/motion'],
        theme: 'dark',
      }
      const baseTime = Date.UTC(2026, 11, 16, 10, 0, 0)
      const longMessages: Message[] = Array.from({ length: 60 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 's-scroll',
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `Message line ${i} for scroll-fade and jump-to-bottom checks.`,
        ...(i === 59
          ? {
              thinking: 'Detailed reasoning block that should detach on close.',
            }
          : {}),
        createdAt: new Date(baseTime + i * 1000).toISOString(),
      }))
      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [
          proj,
          {
            channel: 'local',
            id: 'proj-scroll',
            name: 'Scroll and collapsible session',
            cwd: '/Users/tester/code/motion-scroll',
            hubSessionId: 's-scroll',
          },
        ],
        sessions: async (channel, projectId) =>
          sessionList.filter((s: Session) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async ({ sessionId }) => ({
          messages: sessionId === 's-scroll' ? longMessages : [],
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
          cwd: '/Users/tester/code/motion',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: {
            tokens: 120,
            contextWindow: 1000,
            percent: 12,
            costTotal: 0,
          },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        getProjectInstructions: async () => ({
          path: '/Users/tester/code/motion/AGENTS.md',
          content: '',
          exists: true,
          trusted: true,
          environment: 'local',
        }),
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
        listDrivers: async () => [
          { id: 'vela', available: true },
          { id: 'codex', available: true },
        ],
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

  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const settle = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        ),
    )

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')

    // 1. NavPill is the FIRST child on active Sidebar row (button bg transparent, not doubled).
    const homePill = await sidebar
      .getByRole('button', { name: 'Home', exact: true })
      .evaluate((el) => {
        const first = el.firstElementChild
        return {
          isPill: first?.getAttribute('data-nav-pill') === 'true',
          ariaHidden: first?.getAttribute('aria-hidden'),
          buttonBg: getComputedStyle(el).backgroundColor,
          pillBg: first ? getComputedStyle(first).backgroundColor : null,
        }
      })
    expect(homePill.isPill).toBe(true)
    expect(homePill.ariaHidden).toBe('true')
    expect(homePill.buttonBg).toBe('rgba(0, 0, 0, 0)')
    expect(homePill.pillBg).not.toBe('rgba(0, 0, 0, 0)')

    // 2. NavPill on SettingsPage; fixed footer Settings has NO NavPill.
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByLabel('Settings sections').waitFor()
    await settle()
    const settingsCheck = await page.evaluate(() => {
      const footerSettings = document.querySelector<HTMLButtonElement>(
        'aside[aria-label="Sidebar"] button[aria-current="page"]',
      )!
      const settingsNav = document.querySelector<HTMLButtonElement>(
        'nav[aria-label="Settings sections"] button[aria-current="page"]',
      )!
      return {
        footerHasPill: Boolean(footerSettings.querySelector('[data-nav-pill]')),
        footerBg: getComputedStyle(footerSettings).backgroundColor,
        navFirstIsPill:
          settingsNav.firstElementChild?.getAttribute('data-nav-pill') ===
          'true',
        navButtonBg: getComputedStyle(settingsNav).backgroundColor,
      }
    })
    expect(settingsCheck.footerHasPill).toBe(false)
    expect(settingsCheck.footerBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(settingsCheck.navFirstIsPill).toBe(true)
    expect(settingsCheck.navButtonBg).toBe('rgba(0, 0, 0, 0)')

    // 3. Open session with 60 messages + collapsible ThinkingBlock.
    await sidebar
      .getByRole('button', { name: 'Scroll and collapsible session Local' })
      .click()
    const chat = page.getByLabel('Session messages', { exact: true })
    await chat.locator('[data-reading-id="m-59"]').waitFor()
    await settle()

    // NavPill on active Sidebar Project row is FIRST child.
    const treePill = await sidebar
      .locator('button[aria-current="page"]')
      .evaluate((el) => ({
        isPill: el.firstElementChild?.getAttribute('data-nav-pill') === 'true',
        buttonBg: getComputedStyle(el).backgroundColor,
      }))
    expect(treePill.isPill).toBe(true)
    expect(treePill.buttonBg).toBe('rgba(0, 0, 0, 0)')

    // 4. Collapsible lazy-mounts on open and detaches cleanly on close.
    const thoughtToggle = chat.getByRole('button', { name: 'Thought' })
    const thoughtBody = chat.getByText(
      'Detailed reasoning block that should detach on close.',
    )
    expect(await thoughtBody.count()).toBe(0)
    await thoughtToggle.click()
    await thoughtBody.waitFor({ state: 'visible' })
    await thoughtToggle.click()
    await thoughtBody.waitFor({ state: 'detached' })
    expect(await chat.locator('.vela-collapsible').count()).toBe(0)

    // 5. SessionFindBar opens and detaches cleanly on Escape.
    await page.keyboard.press(`${mod}+f`)
    const findBar = page.getByRole('search', { name: 'Find in session' })
    const findInput = findBar.getByRole('textbox', { name: 'Find in session' })
    await findInput.waitFor()
    await findInput.fill('Message line 59')
    await findBar.getByText('1 of 1').waitFor()
    await findInput.press('Escape')
    await findBar.waitFor({ state: 'detached' })
    const escapePreventedWhileClosed = await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      document.dispatchEvent(event)
      return event.defaultPrevented
    })
    expect(escapePreventedWhileClosed).toBe(false)

    // 6. --vela-fade-top writes to parent wrapper (not <section>) with 0 section MutationObserver records.
    const fadeResult = await page.evaluate(async () => {
      const section = document.querySelector<HTMLElement>(
        'section[aria-label="Session messages"]',
      )!
      const wrap = section.parentElement!
      let sectionStyleMutations = 0
      const mo = new MutationObserver(() => {
        sectionStyleMutations += 1
      })
      mo.observe(section, {
        attributes: true,
        attributeFilter: ['style', 'class'],
      })
      const waitFrame = () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        )
      section.scrollTop = 0
      await waitFrame()
      const atZero = wrap.style.getPropertyValue('--vela-fade-top')
      section.scrollTop = 12
      await waitFrame()
      const atMid = wrap.style.getPropertyValue('--vela-fade-top')
      section.scrollTop = 48
      await waitFrame()
      const atFull = wrap.style.getPropertyValue('--vela-fade-top')
      const sectionHasVar = section.style.getPropertyValue('--vela-fade-top')
      mo.disconnect()
      return {
        wrapHasClass: wrap.classList.contains('vela-scroll-fade-top'),
        atZero,
        atMid,
        atFull,
        sectionHasVar,
        sectionStyleMutations,
      }
    })
    expect(fadeResult.wrapHasClass).toBe(true)
    expect(fadeResult.atZero).toBe('0')
    expect(Number(fadeResult.atMid)).toBeCloseTo(0.5, 2)
    expect(fadeResult.atFull).toBe('1')
    expect(fadeResult.sectionHasVar).toBe('')
    expect(fadeResult.sectionStyleMutations).toBe(0)

    // 7. Jump to bottom stays section.nextElementSibling, snaps synchronously, and detaches.
    const jump = page.getByRole('button', { name: 'Jump to bottom' })
    await jump.waitFor({ state: 'visible' })
    const jumpCheck = await jump.evaluate((btn) => {
      const prev = btn.previousElementSibling as HTMLElement | null
      const isSibling =
        prev?.tagName === 'SECTION' &&
        prev.getAttribute('aria-label') === 'Session messages'
      ;(btn as HTMLButtonElement).click()
      const distance = prev
        ? prev.scrollHeight - prev.clientHeight - prev.scrollTop
        : Number.POSITIVE_INFINITY
      return { isSibling, distance }
    })
    expect(jumpCheck.isSibling).toBe(true)
    expect(jumpCheck.distance).toBeLessThanOrEqual(4)
    await jump.waitFor({ state: 'detached' })

    // 8. NavPill on Inspector TabsTrigger and EnginePicker MacSegmented stays FIRST child,
    // and EnginePicker keeps vertical column layout without flashing "Loading choices…" on exit.
    await page.getByRole('button', { name: 'Engine and model' }).click()
    const picker = page.getByRole('dialog', { name: 'Engine and model' })
    await picker.getByRole('radiogroup', { name: 'Engine' }).waitFor()
    await picker.getByText('Original').waitFor()
    const segFirstIsPill = await picker.evaluate((dlg) => {
      const label = dlg
        .querySelector<HTMLInputElement>(
          '[role="radiogroup"] input[type="radio"]:checked',
        )
        ?.closest('label')
      return label?.firstElementChild?.getAttribute('data-nav-pill') === 'true'
    })
    expect(segFirstIsPill).toBe(true)
    const exitProbe = await page.evaluateHandle(() => {
      const dlg = document.querySelector<HTMLDialogElement>(
        'dialog[aria-label="Engine and model"]',
      )!
      const directions: string[] = []
      let sawLoading = false
      let raf = 0
      const record = () => {
        if (dlg.textContent?.includes('Loading choices…')) sawLoading = true
        directions.push(getComputedStyle(dlg).flexDirection)
      }
      const tick = () => {
        record()
        raf = requestAnimationFrame(tick)
      }
      const mo = new MutationObserver(record)
      mo.observe(dlg, { childList: true, subtree: true, characterData: true })
      tick()
      return {
        dlg,
        finish: () => {
          cancelAnimationFrame(raf)
          mo.disconnect()
          record()
          return {
            sawLoading,
            allColumn:
              directions.length > 0 && directions.every((d) => d === 'column'),
            closedDirection: getComputedStyle(dlg).flexDirection,
          }
        },
      }
    })
    let pickerExit: {
      sawLoading: boolean
      allColumn: boolean
      closedDirection: string
    }
    try {
      await page.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      await settle()
      pickerExit = await exitProbe.evaluate(({ finish }) => finish())
    } finally {
      await exitProbe.dispose()
    }
    expect(pickerExit.sawLoading).toBe(false)
    expect(pickerExit.allColumn).toBe(true)
    expect(pickerExit.closedDirection).toBe('column')

    await page.getByRole('button', { name: 'Toggle inspector' }).click()
    const inspector = page.getByRole('complementary', { name: 'Inspector' })
    await inspector.waitFor()
    const tabPill = await inspector
      .locator('[role="tab"][data-state="active"]')
      .evaluate((el) => ({
        isPill: el.firstElementChild?.getAttribute('data-nav-pill') === 'true',
        buttonBg: getComputedStyle(el).backgroundColor,
      }))
    expect(tabPill.isPill).toBe(true)
    expect(tabPill.buttonBg).toBe('rgba(0, 0, 0, 0)')

    // 9. Reduced motion: Collapsible detaches immediately on close, and .vela-tactile does not scale on press.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await settle()
    await thoughtToggle.click()
    await thoughtBody.waitFor()
    await thoughtToggle.click()
    expect(await chat.locator('.vela-collapsible').count()).toBe(0)

    await page.getByRole('button', { name: 'Engine and model' }).click()
    await picker.getByText('Original').waitFor()
    const applyBtn = picker.getByRole('button', { name: 'Apply' })
    await expect(applyBtn.isEnabled()).resolves.toBe(true)
    const box = (await applyBtn.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    let tactileReduced: { isActive: boolean; transform: string }
    try {
      await settle()
      tactileReduced = await applyBtn.evaluate((el) => ({
        isActive: el.matches(':active'),
        transform: getComputedStyle(el).transform,
      }))
    } finally {
      await page.mouse.move(0, 0)
      await page.mouse.up()
    }
    expect(tactileReduced).toEqual({ isActive: true, transform: 'none' })
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
  } finally {
    await script.dispose()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}
