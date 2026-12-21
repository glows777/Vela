import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge } from '../src/shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __terminalXtermTest?: {
      attachCalls: string[]
      writes: string[]
      openedLinks: string[]
    }
  }
}

let page!: Page
const { openRenderer } = setupRendererHarness((readyPage) => {
  page = readyPage
})

async function settleFrames(p: Page) {
  await p.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

test('TerminalPane inherits Kaku Light/Dark live without dropping PTY, supports ⌘F find, ⌘K clear vs palette, and macOS keys', async () => {
  const shellTerm: HerdrTerminal = {
    address: 't-shell',
    machine: null,
    id: 't-shell',
    name: null,
    title: 'zsh',
    state: 'live',
    cwd: '/fixture/vela',
    argv: ['zsh'],
    pid: 2024,
    cols: 100,
    rows: 30,
    parent: null,
    created_ms: 1_700_000_000_000,
    exit_code: null,
    turn: 0,
    engine: null,
    status: null,
    foreground: { name: 'zsh', argv: ['zsh'], cwd: '/fixture/vela' },
    labels: { 'herdr.space': 'sp-vela' },
    records: {},
    unread: false,
  }

  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['v1'],
    herdrAppAvailable: true,
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: '/fixture/vela',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t-shell'] }],
          },
        ],
      },
    },
    terminals: [shellTerm],
    sessionTitles: {},
  }

  const script = await page.addInitScript(
    ({ baseSettings, seed }) => {
      const attachCalls: string[] = []
      const writes: string[] = []
      const openedLinks: string[] = []
      const encoder = new TextEncoder()
      let currentSettings = {
        ...baseSettings,
        theme: 'light' as const,
        defaultTerminal: 'auto' as const,
        terminalAppearance: 'system' as const,
      }

      window.__terminalXtermTest = {
        get attachCalls() {
          return attachCalls
        },
        get writes() {
          return writes
        },
        get openedLinks() {
          return openedLinks
        },
      }

      const fail = async () => {
        throw new Error('unused')
      }
      const noopAsync = async () => {}
      const noopSub = () => () => {}
      const noopGet = async () => seed.terminals[0]!
      const defaultHerdrSettings = {
        notificationsEnabled: true,
        suppressWhenHerdrFrontmost: true,
        defaultBypassPermissions: false,
        mutedTerminals: [] as string[],
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({
          ...currentSettings,
          homeDir: '/fixture/home',
        }),
        savePreferences: async (patch) => {
          currentSettings = { ...currentSettings, ...patch }
          return { ...currentSettings, homeDir: '/fixture/home' }
        },
        channels: async () => [{ name: 'local', description: 'Local' }],
        projects: async () => [],
        sessions: async () => [],
        messages: async () => ({ messages: [] }),
        searchMessages: async () => [],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        onEvent: noopSub,
        openMessageLink: async (url: string) => {
          openedLinks.push(url)
        },
        getTerminalProfile: async () => ({
          configuredApp: currentSettings.defaultTerminal ?? 'auto',
          appearanceMode: currentSettings.terminalAppearance ?? 'system',
          detectedDefaultApp: {
            id: 'kaku',
            name: 'Kaku',
            bundleId: 'fun.tw93.kaku',
            path: '/Applications/Kaku.app',
            installed: true,
          },
          resolvedApp: {
            id: 'kaku',
            name: 'Kaku',
            bundleId: 'fun.tw93.kaku',
            path: '/Applications/Kaku.app',
            installed: true,
          },
          resolutionSource: 'launchservices',
          installedApps: [
            {
              id: 'kaku',
              name: 'Kaku',
              bundleId: 'fun.tw93.kaku',
              path: '/Applications/Kaku.app',
              installed: true,
            },
          ],
          profile: {
            sourceAppId: 'kaku',
            sourceAppName: 'Kaku',
            configPaths: ['/fixture/.config/kaku/kaku.lua'],
            fontFamilies: ['JetBrains Mono'],
            nerdFontFamily: 'Symbols Nerd Font Mono',
            fontSize: 13,
            lineHeight: 1.25,
            cursorStyle: 'bar',
            cursorBlink: false,
            scrollback: 12_000,
            optionAsMeta: 'left',
            colorSchemeName: 'Kaku',
            lightPalette: {
              background: '#f7f7f5',
              foreground: '#1c2423',
              cursor: '#2b6369',
            },
            darkPalette: {
              background: '#16181a',
              foreground: '#ebedf0',
              cursor: '#82d9b0',
            },
          },
        }),
        herdr: {
          getSnapshot: async () => seed,
          onSnapshot: noopSub,
          reconnect: noopAsync,
          run: noopGet,
          get: noopGet,
          kill: noopGet,
          rm: noopAsync,
          label: noopGet,
          rename: noopGet,
          markSeen: noopAsync,
          markUnread: noopAsync,
          setPinned: noopGet,
          send: async () => ({
            terminal: 't-shell',
            sent: true,
            bytes: 0,
            turn: 0,
          }),
          keys: async () => ({ terminal: 't-shell', sent: true }),
          interrupt: async () => ({ terminal: 't-shell', interrupted: true }),
          put: async () => ({ path: '/tmp/file', bytes: 0 }),
          readAttachmentImage: async () => undefined,
          readScreen: async () => ({
            terminal: 't-shell',
            lines: ['❯ '],
            cols: 100,
            rows: 30,
          }),
          openInHerdr: noopAsync,
          renameSpace: noopAsync,
          machineConnect: fail,
          machineAdd: fail,
          machineRename: fail,
          machineRm: noopAsync,
          attach: async (opts, onEvent) => {
            attachCalls.push(opts.terminal)
            queueMicrotask(() => {
              onEvent({
                type: 'data',
                data: encoder.encode(
                  'alpha needle line\r\nbeta needle line\r\nhttps://velab.si/docs\r\n❯ ',
                ),
              })
            })
            return {
              terminal: seed.terminals[0]!,
              automaticInput: false,
              resizeNotifications: Boolean(opts.resizeNotifications),
              write: (data: string | Uint8Array) => {
                writes.push(
                  typeof data === 'string'
                    ? data
                    : new TextDecoder().decode(data),
                )
              },
              resize: () => {},
              focus: () => {},
              ack: () => {},
              close: async () => {},
            }
          },
          getTranscript: async (address) => ({
            terminal: address,
            binding: { kind: 'unbound', engine: 'shell' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }),
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async (address) => ({
            terminal: address,
            binding: { kind: 'unbound', engine: 'shell' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }),
          listTranscriptCandidates: async () => [],
          bindTranscript: async (address) => ({
            terminal: address,
            binding: { kind: 'unbound', engine: 'shell' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }),
          onTranscriptUpdate: noopSub,
          onLivePreview: noopSub,
          getApproval: async () => null,
          resolveApproval: async () => ({ ok: true }),
          setActiveTerminal: async () => {},
          onNavigateTerminal: noopSub,
          getSettings: async () => defaultHerdrSettings,
          saveSettings: async () => defaultHerdrSettings,
          askSideChat: async () => ({
            ok: true,
            answer: '',
            via: 'fork',
            thread: null,
          }),
          cancelSideChat: async () => {},
          closeSideChat: async () => {},
          getModelControl: async () => null,
          applyModelChange: async () => ({ ok: true, applied: false }),
          listCommands: async () => [],
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    { baseSettings: initialSettings, seed: snapshot },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })

    // Open pure shell terminal from sidebar Terminals popover.
    await sidebar.getByRole('button', { name: /Terminals/ }).click()
    await page.getByRole('button', { name: /zsh/ }).click()

    const pane = page.locator(
      '[data-terminal-pane="true"][data-terminal-status="attached"]',
    )
    await pane.waitFor()

    // 1. Inherits Kaku Light surface initially.
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-terminal-pane="true"]')
          ?.getAttribute('data-terminal-light') === 'true',
    )
    const lightBg = await pane.evaluate(
      (el) => getComputedStyle(el).backgroundColor,
    )
    expect(lightBg).toBe('rgb(247, 247, 245)')
    const attachesBeforeSwitch = await page.evaluate(
      () => window.__terminalXtermTest?.attachCalls.length ?? 0,
    )
    expect(attachesBeforeSwitch).toBeGreaterThanOrEqual(1)

    // 2. Switching Vela Light -> Dark updates live to Kaku Dark WITHOUT re-attaching PTY.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-terminal-pane="true"]')
          ?.getAttribute('data-terminal-light') === 'false',
    )
    const darkBg = await pane.evaluate(
      (el) => getComputedStyle(el).backgroundColor,
    )
    expect(darkBg).toBe('rgb(22, 24, 26)')
    expect(
      await page.evaluate(
        () => window.__terminalXtermTest?.attachCalls.length ?? 0,
      ),
    ).toBe(attachesBeforeSwitch)

    // 3. Focus terminal and open embedded ⌘F (or Ctrl+Shift+F) Find Bar.
    await pane.click()
    await settleFrames(page)
    await page.keyboard.press(isMac ? 'Meta+f' : 'Control+Shift+f')
    const findBar = page.locator('[data-terminal-find-bar="true"]')
    await findBar.waitFor()
    const findInput = findBar.getByRole('textbox', {
      name: 'Find in terminal',
    })
    await findInput.fill('needle')
    const countBadge = findBar.locator('[data-terminal-find-count="true"]')
    await countBadge.waitFor()
    await page.waitForFunction(() => {
      const text =
        document
          .querySelector('[data-terminal-find-count="true"]')
          ?.textContent?.trim() ?? ''
      return text === '1 / 2' || text === '2 / 2'
    })
    const initialCount = (await countBadge.textContent())?.trim()
    await findInput.press('Enter')
    await page.waitForFunction((prev) => {
      const text =
        document
          .querySelector('[data-terminal-find-count="true"]')
          ?.textContent?.trim() ?? ''
      return (text === '1 / 2' || text === '2 / 2') && text !== prev
    }, initialCount)

    // Escape closes terminal find bar and restores focus to xterm textarea.
    await findInput.press('Escape')
    await findBar.waitFor({ state: 'detached' })
    await page.waitForFunction(() =>
      Boolean(
        document.activeElement?.classList.contains('xterm-helper-textarea'),
      ),
    )

    // 4. macOS ⌘K clears terminal without opening Command Palette; ⌘←/→/⌫ & ⌥←/→/⌫ send exact bytes.
    if (isMac) {
      await page.keyboard.press('Meta+k')
      await settleFrames(page)
      expect(
        await page.locator('[role="dialog"][data-state="open"]').count(),
      ).toBe(0)

      await page.keyboard.press('Meta+ArrowLeft')
      await page.keyboard.press('Meta+ArrowRight')
      await page.keyboard.press('Meta+Backspace')
      await page.keyboard.press('Alt+ArrowLeft')
      await page.keyboard.press('Alt+ArrowRight')
      await page.keyboard.press('Alt+Backspace')

      const writes = await page.evaluate(
        () => window.__terminalXtermTest?.writes ?? [],
      )
      expect(writes).toEqual([
        '\x01',
        '\x05',
        '\x15',
        '\x1bb',
        '\x1bf',
        '\x1b\x7f',
      ])

      // Moving focus outside terminal restores global ⌘K Command Palette!
      await sidebar.click({ position: { x: 12, y: 12 } })
      await page.keyboard.press('Meta+k')
      await page.getByRole('dialog', { name: 'Command palette' }).waitFor()
      await page.keyboard.press('Escape')
    }

    // Active PTY attach stream was never dropped throughout theme switch, find, clear, and shortcuts.
    expect(
      await page.evaluate(
        () => window.__terminalXtermTest?.attachCalls.length ?? 0,
      ),
    ).toBe(attachesBeforeSwitch)
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)
