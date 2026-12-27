import { expect } from 'bun:test'
import type { Locator, Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  ExternalAppTarget,
  LocalProject,
  Routine,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

async function settleAnimations(locator: Locator) {
  await locator.evaluate((el) =>
    Promise.all(
      el
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished),
    ).catch(() => {}),
  )
}

export async function verifyWave1Parity(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  scenario:
    | 'command-card-and-picker'
    | 'settings-and-logs'
    | 'open-in-app-and-routines-undo',
) {
  const script = await page.addInitScript(
    ({
      baseSettings,
      emptyProjects,
    }: {
      baseSettings: SettingsState
      emptyProjects: boolean
    }) => {
      const settings: SettingsState = {
        ...baseSettings,
        folder: '/fixture/vela',
        files: {
          config: '/fixture/vela/config.json',
          auth: '/fixture/vela/auth.json',
        },
        pinnedWorkspaces: ['/fixture/workspace-alpha'],
        providers: [
          {
            name: 'test-provider',
            models: [{ id: 'original' }, { id: 'replacement' }],
            credential: 'auth.json',
            custom: true,
          },
        ],
      }
      const project: LocalProject = {
        id: 'proj-local',
        channel: 'local',
        name: 'Fixture Repo',
        cwd: '/fixture/repo',
        location: { environment: 'local', cwd: '/fixture/repo' },
        checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
        defaultDriver: 'vela',
      }
      const codexProject: LocalProject = {
        id: 'proj-codex',
        channel: 'local',
        name: 'Codex parity session',
        cwd: '/fixture/workspace-alpha',
        hubSessionId: 'sess-codex',
        location: { environment: 'local', cwd: '/fixture/workspace-alpha' },
      }
      const codexSession: Session = {
        sessionId: 'sess-codex',
        channel: 'local',
        chatId: null,
        chatKind: 'direct',
        projectId: codexProject.id,
        isHub: true,
        engine: { driver: 'codex', model: 'gpt-5-codex' },
        state: 'running',
        runId: 'run-codex-1',
        task: 'Codex parity session',
        requester: { id: 'local-user', name: 'You' },
        updatedAt: '2026-12-16T06:00:00.000Z',
        location: { environment: 'local', cwd: '/fixture/workspace-alpha' },
      }
      const listeners = new Set<(event: Event) => void>()
      const emit = (event: Event) => {
        for (const listener of listeners) listener(event)
      }
      let dbCalls = 0
      let restartCalls = 0
      let codexAvailable = true
      const prefPatches: Record<string, unknown>[] = []
      const openedFolders: { path: string; target: ExternalAppTarget }[] = []
      const createdRoutines: {
        channel: string
        target: { chatId: string; rootId?: string }
        message: string
      }[] = []
      let routines: Routine[] = [
        {
          id: 'rtn-1',
          message: 'Morning status check',
          schedule: { time: '09:00' },
          creator: { id: 'local-user', name: 'You' },
          timezone: 'UTC',
          scheduleText: 'Daily at 09:00',
          target: 'Session: Release thread',
          rootId: 'om_root_exact_42',
          nextRun: '2026-12-17 09:00',
        },
      ]

      Object.assign(window, {
        __parity: {
          emit,
          setCodexAvailable: (value: boolean) => {
            codexAvailable = value
          },
          stats: () => ({
            dbCalls,
            restartCalls,
            prefPatches,
            openedFolders,
            createdRoutines,
            defaultDriver: settings.defaultDriver,
            defaultTerminal: settings.defaultTerminal,
            terminalAppearance: settings.terminalAppearance,
            notificationsMuted: settings.notificationsMuted,
          }),
        },
      })

      let persistedDefaultTerminal = settings.defaultTerminal ?? 'auto'
      let persistedTerminalAppearance = settings.terminalAppearance ?? 'system'

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings }),
        savePreferences: async (patch) => {
          prefPatches.push({ ...patch })
          // Simulate real main-process async disk persistence occurring AFTER
          // store.savePreferences publishes optimistic settings to React.
          if (
            patch.defaultTerminal !== undefined ||
            patch.terminalAppearance !== undefined
          ) {
            await new Promise((r) => setTimeout(r, 40))
          }
          if (patch.defaultDriver !== undefined) {
            settings.defaultDriver =
              patch.defaultDriver === 'vela' ? undefined : patch.defaultDriver
          }
          if (patch.defaultTerminal !== undefined) {
            settings.defaultTerminal = patch.defaultTerminal
            persistedDefaultTerminal = patch.defaultTerminal
          }
          if (patch.terminalAppearance !== undefined) {
            settings.terminalAppearance = patch.terminalAppearance
            persistedTerminalAppearance = patch.terminalAppearance
          }
          if (typeof patch.notificationsMuted === 'boolean') {
            settings.notificationsMuted = patch.notificationsMuted
          }
          if (patch.locale !== undefined) {
            settings.locale = patch.locale
            settings.resolvedLocale =
              patch.locale === 'system' ? 'en' : patch.locale
          }
          return { ...settings }
        },
        ...(emptyProjects
          ? {
              getTerminalProfile: async () => {
                const kaku = {
                  id: 'kaku' as const,
                  name: 'Kaku',
                  bundleId: 'fun.tw93.kaku',
                  installed: true,
                }
                const ghostty = {
                  id: 'ghostty' as const,
                  name: 'Ghostty',
                  bundleId: 'com.mitchellh.ghostty',
                  installed: true,
                }
                const terminal = {
                  id: 'terminal' as const,
                  name: 'Terminal',
                  bundleId: 'com.apple.Terminal',
                  installed: true,
                }
                const configured = persistedDefaultTerminal
                const resolved =
                  configured === 'ghostty'
                    ? ghostty
                    : configured === 'terminal'
                      ? terminal
                      : kaku
                return {
                  configuredApp: configured,
                  appearanceMode: persistedTerminalAppearance,
                  detectedDefaultApp: kaku,
                  resolvedApp: resolved,
                  resolutionSource:
                    configured === 'auto'
                      ? ('launchservices' as const)
                      : ('preference' as const),
                  installedApps: [kaku, ghostty, terminal],
                  profile: {
                    sourceAppId: resolved.id,
                    sourceAppName: resolved.name,
                    configPaths: [],
                    fontFamilies: ['JetBrains Mono'],
                    nerdFontFamily: 'Symbols Nerd Font Mono',
                    colorSchemeName:
                      resolved.id === 'kaku'
                        ? 'Kaku Light / Kaku Dark'
                        : 'Catppuccin Mocha',
                    optionAsMeta: 'left' as const,
                  },
                }
              },
            }
          : {}),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () =>
          emptyProjects ? [] : [project, codexProject],
        sessions: async () => [codexSession],
        messages: async ({ sessionId }) => ({
          messages:
            sessionId === 'sess-codex'
              ? [
                  {
                    id: 'u-1',
                    sessionId: 'sess-codex',
                    role: 'user',
                    text: 'Run the desktop checks',
                    createdAt: '2026-12-16T06:00:00.000Z',
                  },
                ]
              : [],
        }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        listDrivers: async () => [
          { id: 'vela', available: true },
          { id: 'claude-code', available: true },
          {
            id: 'codex',
            available: codexAvailable,
            ...(codexAvailable ? {} : { reason: 'codex binary not found' }),
          },
          { id: 'pi', available: false, reason: 'pi CLI not found on PATH' },
        ],
        driverModels: async (driver) => {
          if (driver === 'codex') {
            return {
              models: [
                {
                  id: 'gpt-5-codex',
                  name: 'GPT-5 Codex',
                  thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
                },
              ],
              thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
            }
          }
          return {
            models: [
              {
                id: 'test-provider/original',
                name: 'Alpha Sonnet',
                thinkingLevels: ['low', 'medium', 'high', 'max'],
              },
              {
                id: 'test-provider/beta',
                name: 'Beta Opus',
                thinkingLevels: ['off', 'high', 'max'],
              },
              {
                id: 'test-provider/lite',
                name: 'Gamma Lite',
                thinkingLevels: ['off', 'low'],
              },
            ],
            thinkingLevels: [],
          }
        },
        databaseSize: async () => {
          dbCalls += 1
          return {
            path: '/fixture/vela/vela.db',
            bytes: Math.round(4.2 * 1024 * 1024),
            includesWal: true,
            exists: true,
          }
        },
        restartDaemon: async () => {
          restartCalls += 1
        },
        openFolderInApp: async (path, target) => {
          openedFolders.push({ path, target })
        },
        showContextMenu: async () => 'settings',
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
        listRoutines: async (_channel, chatId) => ({
          timezone: 'UTC',
          routines: chatId === project.id ? routines : [],
        }),
        cancelRoutine: async (_channel, _chatId, id) => {
          routines = routines.filter((r) => r.id !== id)
          return true
        },
        createRoutine: async (channel, target, input) => {
          createdRoutines.push({ channel, target, message: input.message })
          const created: Routine = {
            id: `rtn-restored-${createdRoutines.length}`,
            message: input.message,
            schedule: input.schedule,
            creator: { id: 'local-user', name: 'You' },
            timezone: 'UTC',
            scheduleText: 'Daily at 09:00',
            target: target.rootId
              ? 'Session: Release thread'
              : 'Project default',
            ...(target.rootId ? { rootId: target.rootId } : {}),
            nextRun: '2026-12-17 09:00',
          }
          routines = [...routines, created]
          return created
        },
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
      window.vela = { ...window.vela, ...bridge }
    },
    {
      baseSettings: initialSettings,
      emptyProjects: scenario === 'settings-and-logs',
    },
  )

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    if (scenario === 'command-card-and-picker') {
      // 1. EnginePicker filter, single-click apply, compatible thinking preservation, no textarea overlap.
      const engineBtn = page.getByRole('button', {
        name: 'Engine and model',
        exact: true,
      })
      const thinkingBtn = page.getByRole('button', {
        name: 'Thinking level',
        exact: true,
      })
      const picker = page.getByRole('dialog', {
        name: 'Engine and model',
        exact: true,
      })
      await engineBtn.click()
      await picker.getByRole('slider', { name: 'Thinking level' }).waitFor()
      await settleAnimations(picker)

      const filter = picker.getByRole('searchbox', { name: 'Filter models' })
      await filter.waitFor()
      const overlap = await picker.evaluate((dialog) => {
        const textarea = document.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="Message Vela"]',
        )!
        const p = dialog.getBoundingClientRect()
        const t = textarea.getBoundingClientRect()
        return p.bottom > t.top && p.top < t.bottom
      })
      expect(overlap).toBe(false)

      // Set thinking to High, apply, then single-click compatible model Beta Opus (keeps High).
      await picker.getByText('High', { exact: true }).click()
      await picker.getByRole('button', { name: 'Apply' }).click()
      await picker.waitFor({ state: 'hidden' })
      expect(await thinkingBtn.textContent()).toBe('High')

      await engineBtn.click()
      await filter.fill('opus')
      expect(
        await picker
          .getByRole('group', { name: 'Model' })
          .getByRole('button')
          .count(),
      ).toBe(1)
      await picker.getByRole('button', { name: 'Beta Opus' }).click()
      await picker.waitFor({ state: 'hidden' })
      expect(await engineBtn.textContent()).toContain('test-provider/beta')
      expect(await thinkingBtn.textContent()).toBe('High')

      // Switching to Gamma Lite (off/low only) drops incompatible High.
      await engineBtn.click()
      await filter.fill('codex')
      await picker.getByRole('button', { name: 'Switch to Codex' }).waitFor()
      await filter.fill('gamma')
      await picker.getByRole('button', { name: 'Gamma Lite' }).click()
      await picker.waitFor({ state: 'hidden' })
      expect(await engineBtn.textContent()).toContain('test-provider/lite')
      expect(await thinkingBtn.textContent()).toBe('Thinking')

      // Non-compact Settings EnginePicker remains staged across model click & engine switch.
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'Fixture Repo Local', exact: true })
        .click({ button: 'right' })
      const projEngine = page.getByRole('button', {
        name: 'Main Session engine and model',
        exact: true,
      })
      const projPicker = page.getByRole('dialog', {
        name: 'Main Session engine and model',
        exact: true,
      })
      await projEngine.click()
      await projPicker.getByRole('button', { name: 'Beta Opus' }).click()
      expect(await projPicker.isVisible()).toBe(true)
      await projPicker.getByText('Codex', { exact: true }).click()
      await projPicker.getByText('Vela', { exact: true }).click()
      expect(
        await projPicker
          .getByRole('button', { name: 'Beta Opus' })
          .getAttribute('aria-pressed'),
      ).toBe('true')
      await page.keyboard.press('Escape')
      await projPicker.waitFor({ state: 'hidden' })
      await page
        .getByRole('button', { name: 'Close dialog', exact: true })
        .click()

      // 2. Running Codex commandExecution -> RunningBashCard + output tail + run_finished settlement.
      await page
        .getByLabel('Sidebar')
        .getByRole('button', {
          name: 'Codex parity session Local',
          exact: true,
        })
        .click()
      await page.getByText('Run the desktop checks').waitFor()
      await page.evaluate(() => {
        const api = (
          window as unknown as { __parity: { emit: (e: Event) => void } }
        ).__parity
        api.emit({
          type: 'stream',
          channel: 'local',
          value: {
            type: 'run_started',
            sessionId: 'sess-codex',
            runId: 'run-codex-1',
          },
        })
        api.emit({
          type: 'stream',
          channel: 'local',
          value: {
            type: 'tool_started',
            sessionId: 'sess-codex',
            runId: 'run-codex-1',
            toolCallId: 'cmd-live-1',
            toolName: 'commandExecution',
            input: "/bin/zsh -lc 'bun test apps/desktop'",
          },
        })
        api.emit({
          type: 'stream',
          channel: 'local',
          value: {
            type: 'tool_output_delta',
            sessionId: 'sess-codex',
            runId: 'run-codex-1',
            toolCallId: 'cmd-live-1',
            toolName: 'commandExecution',
            delta: 'PASS test/wave1-parity.test.ts\n12 pass, 0 fail',
            replace: true,
          },
        })
      })
      const card = page.locator(
        '[data-tool-name="commandExecution"][data-tool-status="running"]',
      )
      await card.waitFor()
      expect(await card.textContent()).toContain('bun test apps/desktop')
      expect(await card.locator('pre').textContent()).toContain(
        '12 pass, 0 fail',
      )
      await page.evaluate(() => {
        const api = (
          window as unknown as { __parity: { emit: (e: Event) => void } }
        ).__parity
        api.emit({
          type: 'stream',
          channel: 'local',
          value: {
            type: 'run_finished',
            sessionId: 'sess-codex',
            runId: 'run-codex-1',
          },
        })
      })
      await card.waitFor({ state: 'detached' })
      return
    }

    if (scenario === 'settings-and-logs') {
      const sidebar = page.getByLabel('Sidebar')
      await sidebar
        .getByRole('button', { name: 'Settings', exact: true })
        .click()
      const sections = page.getByLabel('Settings sections')

      // General -> Terminal default app & appearance inheritance card.
      const defaultTermSelect = page.getByRole('combobox', {
        name: 'Default terminal app',
      })
      await defaultTermSelect.waitFor()
      expect(await defaultTermSelect.textContent()).toContain('Auto (Kaku)')
      const appearanceSelect = page.getByRole('combobox', {
        name: 'Built-in terminal appearance',
      })
      expect(await appearanceSelect.textContent()).toContain(
        'Match default terminal (Kaku)',
      )
      const termSummary = page.locator('[data-terminal-profile-summary="true"]')
      await termSummary.waitFor()
      expect(await termSummary.textContent()).toContain(
        'JetBrains Mono + Symbols Nerd Font Mono · Kaku Light / Kaku Dark · Left ⌥ Meta',
      )
      await defaultTermSelect.click()
      await page.getByRole('option', { name: 'Ghostty', exact: true }).click()
      await page.waitForFunction(
        () =>
          document
            .getElementById('general-terminal-appearance')
            ?.textContent?.includes('Match default terminal (Ghostty)') ===
          true,
        undefined,
        { timeout: 10_000 },
      )
      await appearanceSelect.click()
      await page
        .getByRole('option', { name: 'Match Vela theme', exact: true })
        .click()
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-terminal-profile-summary="true"]')
            ?.textContent?.includes('Using Vela theme') === true,
        undefined,
        { timeout: 10_000 },
      )

      // General -> Language hot-switching without reload (quiet mode 1A: no % badge on 100% locales).
      const languageSelect = page.getByRole('combobox', {
        name: 'Display language',
      })
      await languageSelect.waitFor()
      expect(await languageSelect.textContent()).toContain('English')
      expect(await languageSelect.textContent()).not.toContain('%')
      expect(
        await page.locator('[data-locale-fallback-note="true"]').count(),
      ).toBe(0)
      await languageSelect.click()
      await page.getByRole('option', { name: '简体中文', exact: true }).click()
      await page.waitForFunction(
        () =>
          document.documentElement.lang === 'zh-Hans' &&
          localStorage.getItem('vela:locale') === 'zh-Hans',
        undefined,
        { timeout: 10_000 },
      )
      await page.getByRole('heading', { name: '通用', exact: true }).waitFor()
      const zhSections = page.getByLabel('设置分栏')
      await zhSections.waitFor()
      for (const tabLabel of [
        '通用',
        '模型',
        'Lark',
        'Herdr',
        '移动端',
        'Artifacts',
        '执行环境',
        '日志与数据',
        '关于',
      ]) {
        await zhSections
          .getByRole('button', { name: tabLabel, exact: true })
          .waitFor()
      }
      await zhSections
        .getByRole('button', { name: '模型', exact: true })
        .click()
      await page.getByRole('heading', { name: '模型', exact: true }).waitFor()
      await page.getByText('当前模型', { exact: true }).waitFor()
      await zhSections
        .getByRole('button', { name: '日志与数据', exact: true })
        .click()
      await page
        .getByRole('heading', { name: '日志与数据', exact: true })
        .waitFor()
      await page.getByText(/4\.2 MB（含 WAL\/SHM）/).waitFor()
      await page
        .getByRole('button', { name: '重启守护进程', exact: true })
        .waitFor()
      await zhSections
        .getByRole('button', { name: '关于', exact: true })
        .click()
      await page.getByRole('heading', { name: '关于', exact: true }).waitFor()
      await page
        .getByRole('button', { name: '复制诊断信息', exact: true })
        .waitFor()
      await zhSections
        .getByRole('button', { name: '通用', exact: true })
        .click()
      const zhLanguageSelect = page.getByRole('combobox', {
        name: '显示语言',
      })
      await zhLanguageSelect.waitFor()
      await zhLanguageSelect.click()
      await page.getByRole('option', { name: 'English', exact: true }).click()
      await page.waitForFunction(
        () =>
          document.documentElement.lang === 'en' &&
          localStorage.getItem('vela:locale') === 'en',
        undefined,
        { timeout: 10_000 },
      )
      await page
        .getByRole('heading', { name: 'General', exact: true })
        .waitFor()

      // General -> Mute notification sounds.
      const muteSwitch = page.getByRole('switch', {
        name: 'Mute notification sounds',
      })
      await muteSwitch.waitFor()
      expect(await muteSwitch.getAttribute('aria-checked')).toBe('false')
      await muteSwitch.click()
      await page.waitForFunction(
        () =>
          document
            .querySelector('button[role="switch"][aria-checked="true"]')
            ?.getAttribute('aria-checked') === 'true',
        undefined,
        { timeout: 10_000 },
      )

      // Models -> lists installed/unavailable external engines, keeps config.json count 2, sets Codex default.
      await sections.getByRole('button', { name: 'Models' }).click()
      await page.getByRole('heading', { name: 'Models', exact: true }).waitFor()
      await page
        .locator('[data-engine-id="codex"]')
        .getByText('Installed', { exact: true })
        .waitFor()
      expect(await page.getByText('config.json', { exact: true }).count()).toBe(
        2,
      )
      expect(
        await page
          .locator('[data-engine-id="pi"]')
          .getByRole('button', { name: 'Set as default' })
          .isDisabled(),
      ).toBe(true)
      await page
        .locator('[data-engine-id="codex"]')
        .getByRole('button', { name: 'Set as default' })
        .click()
      await page
        .locator('[data-engine-id="codex"]')
        .getByText('Default', { exact: true })
        .waitFor()

      // Logs & Data -> formatted vela.db size + Restart daemon.
      await sections.getByRole('button', { name: 'Logs & Data' }).click()
      await page.getByText(/4\.2 MB \(including WAL\/SHM\)/).waitFor()
      await page.getByRole('button', { name: 'Restart daemon' }).click()
      await page.getByText('Background service restarted.').waitFor()

      // Switching back to Models after Codex becomes unavailable shows fallback warning.
      await page.evaluate(() => {
        ;(
          window as unknown as {
            __parity: { setCodexAvailable: (v: boolean) => void }
          }
        ).__parity.setCodexAvailable(false)
      })
      await sections.getByRole('button', { name: 'Models' }).click()
      await page
        .getByRole('alert')
        .filter({ hasText: /Codex is currently unavailable/ })
        .waitFor()

      // Home inherits saved Codex global default via useEngineDraft.
      await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
      expect(
        await page
          .getByRole('button', { name: 'Engine and model', exact: true })
          .textContent(),
      ).toContain('Codex')

      const stats = await page.evaluate(() =>
        (
          window as unknown as {
            __parity: {
              stats: () => {
                dbCalls: number
                restartCalls: number
                defaultDriver?: string
                defaultTerminal?: string
                terminalAppearance?: string
                notificationsMuted?: boolean
              }
            }
          }
        ).__parity.stats(),
      )
      expect(stats.notificationsMuted).toBe(true)
      expect(stats.defaultDriver).toBe('codex')
      expect(stats.defaultTerminal).toBe('ghostty')
      expect(stats.terminalAppearance).toBe('vela')
      expect(stats.restartCalls).toBe(1)
      expect(stats.dbCalls).toBeGreaterThanOrEqual(2)
      return
    }

    // open-in-app-and-routines-undo
    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: /Fixture Repo/ }).click()
    await page.getByRole('button', { name: 'Open in Editor' }).click()
    await page.getByRole('button', { name: 'Open in Terminal' }).click()

    await sidebar
      .getByRole('button', { name: 'Fixture Repo Local', exact: true })
      .click({ button: 'right' })
    const projDialog = page
      .getByRole('dialog')
      .filter({ hasText: 'Project Settings' })
    await projDialog.getByRole('button', { name: 'Open in Editor' }).click()
    await projDialog.getByRole('button', { name: 'Close dialog' }).click()

    await sidebar
      .getByRole('button', { name: 'Codex parity session Local', exact: true })
      .click({ button: 'right' })
    const wsDialog = page.getByRole('dialog')
    await wsDialog.getByRole('button', { name: 'Open in Terminal' }).click()
    await wsDialog.getByRole('button', { name: 'Close dialog' }).click()

    await sidebar.getByRole('button', { name: 'Routines', exact: true }).click()
    await page.getByText('Morning status check', { exact: true }).waitFor()
    await page
      .getByRole('button', { name: 'Delete routine: Morning status check' })
      .click()
    await page.getByRole('button', { name: 'Undo' }).click()
    await page
      .getByRole('button', { name: 'Delete routine: Morning status check' })
      .waitFor()

    const stats = await page.evaluate(() =>
      (
        window as unknown as {
          __parity: {
            stats: () => {
              openedFolders: { path: string; target: ExternalAppTarget }[]
              createdRoutines: {
                channel: string
                target: { chatId: string; rootId?: string }
                message: string
              }[]
            }
          }
        }
      ).__parity.stats(),
    )
    expect(stats.openedFolders).toEqual([
      { path: '/fixture/repo', target: 'editor' },
      { path: '/fixture/repo', target: 'terminal' },
      { path: '/fixture/repo', target: 'editor' },
      { path: '/fixture/workspace-alpha', target: 'terminal' },
    ])
    expect(stats.createdRoutines).toEqual([
      {
        channel: 'local',
        target: { chatId: 'proj-local', rootId: 'om_root_exact_42' },
        message: 'Morning status check',
      },
    ])
  } finally {
    await script.dispose()
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}
