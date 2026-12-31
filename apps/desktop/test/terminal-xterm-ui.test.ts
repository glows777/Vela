import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import type { SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrAttachEvent,
  HerdrAttachOptions,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
  makeLocalSpaceDocs,
  makeTranscriptState,
} from './support/fixtures.ts'
import {
  installHerdrUiBridge,
  settleFrames,
} from './support/herdr-ui-bridge.ts'

declare global {
  interface Window {
    __terminalXtermTest?: {
      attachCalls: string[]
      writes: string[]
      openedLinks: string[]
    }
    __terminalSwitchScrollTest?: {
      attachCalls: Array<{
        terminal: string
        cols: number
        rows: number
        resumed?: boolean
      }>
      resizeCalls: Array<{ terminal: string; cols: number; rows: number }>
      focusCalls: Array<{ terminal: string; focused: boolean }>
      closeCalls: string[]
      writes: Array<{ terminal: string; data: string }>
      profileCalls: () => number
      releaseProfileAfter: (ms: number) => void
      pushData: (terminal: string, text: string) => void
      pushResize: (terminal: string, cols: number, rows: number) => void
    }
  }
}

let page!: Page
let scratchDir = ''
const { openRenderer } = setupRendererHarness((readyPage, readyScratch) => {
  page = readyPage
  scratchDir = readyScratch
})

function makeShellTerminal(
  address: string,
  opts: { cols?: number; rows?: number; pid?: number } = {},
): HerdrTerminal {
  return makeBaseTerminal(address, {
    title: 'zsh',
    cwd: '/fixture/vela',
    argv: ['zsh'],
    pid: opts.pid ?? 2024,
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 30,
    turn: 0,
    engine: null,
    status: null,
    foreground: {
      pid: opts.pid ?? 2024,
      name: 'zsh',
      argv: ['zsh'],
      cwd: '/fixture/vela',
    },
    labels: { 'herdr.space': 'sp-vela' },
  })
}

function makeXtermSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return makeBaseSnapshot(terminals, {
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['v1'],
    herdrAppAvailable: true,
    docs: makeLocalSpaceDocs(
      terminals.map((t) => t.address),
      { spaceName: 'Vela', folder: '/fixture/vela', tabName: '1' },
    ),
  })
}

function makeShellTranscripts(
  terminals: HerdrTerminal[],
): Record<string, HerdrTranscriptState> {
  return Object.fromEntries(
    terminals.map((t) => [
      t.address,
      makeTranscriptState(t.address, {
        binding: { kind: 'unbound', engine: 'shell' },
      }),
    ]),
  )
}

const xtermLightSettings = (
  extra: Partial<SettingsState> = {},
): SettingsState => ({
  ...initialSettings,
  theme: 'light',
  defaultTerminal: 'auto',
  terminalAppearance: 'system',
  ...extra,
})

const KAKU_16PX_PROFILE_PATCH = {
  fontFamilies: ['JetBrains Mono', 'PingFang SC'],
  fontSize: 16,
  lightFontWeight: 500,
  lightFontWeightBold: 600,
  darkFontWeight: 400,
  darkFontWeightBold: 500,
  fontLigatures: false,
  lineHeight: 1.28,
  cursorStyle: 'bar',
  cursorBlink: true,
  scrollback: 10_000,
  colorSchemeName: 'Kaku Light / Kaku Dark',
  lightPalette: {
    background: '#fffcf0',
    foreground: '#100f0f',
    cursor: '#343331',
  },
  darkPalette: {
    background: '#15141b',
    foreground: '#d5d4d6',
    cursor: '#8e6ad9',
  },
}

function loadKakuTestFontFaces(desktopRoot: string, includeNerd: boolean) {
  const kakuFontsDir = '/Applications/Kaku.app/Contents/Resources/fonts'
  const fallbackFontPath = join(
    desktopRoot,
    'src/assets/fonts/geist-mono-latin-wght-normal.woff2',
  )
  const readFaceBytes = (filename: string) => {
    const candidate = join(kakuFontsDir, filename)
    return Array.from(
      readFileSync(existsSync(candidate) ? candidate : fallbackFontPath),
    )
  }
  const serializedFaces = [
    {
      family: 'JetBrains Mono',
      weight: '400',
      style: 'normal' as const,
      bytes: readFaceBytes('JetBrainsMono-Regular.ttf'),
    },
    {
      family: 'JetBrains Mono',
      weight: '500',
      style: 'normal' as const,
      bytes: readFaceBytes('JetBrainsMono-Medium.ttf'),
    },
    {
      family: 'JetBrains Mono',
      weight: '600',
      style: 'normal' as const,
      bytes: readFaceBytes('JetBrainsMono-SemiBold.ttf'),
    },
  ]
  if (includeNerd) {
    serializedFaces.push({
      family: 'Symbols Nerd Font Mono',
      weight: '400',
      style: 'normal' as const,
      bytes: readFaceBytes('SymbolsNerdFontMono-Regular.ttf'),
    })
  }
  return {
    hasRealKakuFonts: existsSync(
      join(kakuFontsDir, 'JetBrainsMono-Regular.ttf'),
    ),
    serializedFaces,
  }
}

async function openShellTerminalPane(targetPage: Page) {
  const sidebar = targetPage.getByRole('complementary', { name: 'Sidebar' })
  await sidebar.getByRole('button', { name: /Terminals/ }).click()
  await targetPage.getByRole('button', { name: /zsh/ }).click()
  const pane = targetPage.locator(
    '[data-terminal-pane="true"][data-terminal-status="attached"]',
  )
  await pane.waitFor()
  return pane
}

async function waitForJetBrainsMediumLoaded(targetPage: Page): Promise<void> {
  await targetPage.waitForFunction(() =>
    Array.from(document.fonts).some(
      (f) =>
        f.family.replace(/^["']|["']$/g, '') === 'JetBrains Mono' &&
        f.weight === '500' &&
        f.status === 'loaded',
    ),
  )
}

function installBundledFontBridge(
  targetPage: Page,
  opts: {
    shellTerm: HerdrTerminal
    faces: Array<{
      family: string
      weight: string
      style: 'normal'
      bytes: number[]
    }>
    profilePatch: Record<string, unknown>
    initialData: string
    gateFonts?: boolean
  },
) {
  const snapshot = makeXtermSnapshot([opts.shellTerm])
  return installHerdrUiBridge(
    targetPage,
    {
      // Use 1:1 Original width so JetBrains Mono cell height metrics are directly observable at 16px.
      settings: xtermLightSettings({ terminalWidthMode: 'original' }),
      snapshot,
      transcripts: makeShellTranscripts([opts.shellTerm]),
      withDefaultTerminalProfile: true,
      clearSidebarCollapsed: false,
    },
    ({ faces, profilePatch, initialData, gateFonts }) => {
      const api = window.__velaTestBridge!
      const encoder = new TextEncoder()
      const cspViolations: string[] = []
      const resizeCalls: Array<{ cols: number; rows: number }> = []
      let bundledFontCalls = 0
      let releaseFonts: (() => void) | null = null
      const fontGate = gateFonts
        ? new Promise<void>((resolveGate) => {
            releaseFonts = resolveGate
          })
        : null
      document.addEventListener('securitypolicyviolation', (ev) => {
        cspViolations.push(`${ev.violatedDirective}:${ev.blockedURI}`)
      })
      const w = window as Window & {
        __fontCspTest?: {
          cspViolations: string[]
          resizeCalls: Array<{ cols: number; rows: number }>
          bundledFontCalls: () => number
        }
        __lateFontTest?: { release: () => void }
      }
      w.__fontCspTest = {
        cspViolations,
        resizeCalls,
        bundledFontCalls: () => bundledFontCalls,
      }
      w.__lateFontTest = {
        release() {
          releaseFonts?.()
          releaseFonts = null
        },
      }
      const baseGetProfile = api.bridge.getTerminalProfile as () => Promise<{
        profile: Record<string, unknown>
      }>
      api.patchBridge({
        getTerminalProfile: async () => {
          const res = await baseGetProfile()
          return { ...res, profile: { ...res.profile, ...profilePatch } }
        },
        getTerminalBundledFonts: async (appId: string) => {
          bundledFontCalls += 1
          if (appId !== 'kaku') return []
          if (fontGate) await fontGate
          return faces.map((f) => ({
            family: f.family,
            weight: f.weight,
            style: f.style,
            data: new Uint8Array(f.bytes),
          }))
        },
      })
      api.patchHerdr({
        attach: async (
          attachOpts: HerdrAttachOptions,
          onEvent: (event: HerdrAttachEvent) => void,
        ) => {
          queueMicrotask(() => {
            onEvent({ type: 'data', data: encoder.encode(initialData) })
          })
          return {
            terminal: api.getSnapshot().terminals[0]!,
            automaticInput: false,
            resizeNotifications: Boolean(attachOpts.resizeNotifications),
            write: () => {},
            resize: (cols: number, rows: number) => {
              resizeCalls.push({ cols, rows })
            },
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }
        },
      })
    },
    {
      faces: opts.faces,
      profilePatch: opts.profilePatch,
      initialData: opts.initialData,
      gateFonts: Boolean(opts.gateFonts),
    },
  )
}

test('TerminalPane inherits Kaku Light/Dark live without dropping PTY, supports ⌘F find, ⌘K clear vs palette, and macOS keys', async () => {
  const shellTerm = makeShellTerminal('t-shell', {
    cols: 100,
    rows: 30,
    pid: 2024,
  })
  const snapshot = makeXtermSnapshot([shellTerm])

  const script = await installHerdrUiBridge(
    page,
    {
      settings: xtermLightSettings(),
      snapshot,
      transcripts: makeShellTranscripts([shellTerm]),
      withDefaultTerminalProfile: true,
      clearSidebarCollapsed: false,
    },
    () => {
      const api = window.__velaTestBridge!
      const attachCalls: string[] = []
      const writes: string[] = []
      const openedLinks: string[] = []
      const encoder = new TextEncoder()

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

      api.patchBridge({
        openMessageLink: async (url: string) => {
          openedLinks.push(url)
        },
      })
      api.patchHerdr({
        attach: async (
          opts: HerdrAttachOptions,
          onEvent: (event: HerdrAttachEvent) => void,
        ) => {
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
            terminal: api.getSnapshot().terminals[0]!,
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
      })
    },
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

function makeHerdrAgentTerminal(
  address: string,
  title: string,
  cols: number,
  rows: number,
): HerdrTerminal {
  return makeBaseTerminal(address, {
    title,
    cwd: '/fixture/vela',
    argv: ['claude'],
    pid: 3000,
    cols,
    rows,
    engine: 'claude',
    status: { state: 'idle', app: 'claude', msg: title },
    foreground: {
      pid: 3000,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela',
    },
    labels: { 'herdr.space': 'sp-vela' },
  })
}

async function installSwitchScrollHarness(
  p: Page,
  options: {
    terminals: HerdrTerminal[]
    profileDelayMs?: number
    deferProfileUntilRelease?: boolean
    profileFontSize?: number
    initialDataByTerminal?: Record<string, string>
  },
) {
  const snapshot = makeXtermSnapshot(options.terminals)
  const transcripts = Object.fromEntries(
    options.terminals.map((t) => [
      t.address,
      makeTranscriptState(t.address, {
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: `sess-${t.address}`,
          source: 'label',
        },
        messages: [
          {
            id: `m-${t.address}-1`,
            sessionId: `sess-${t.address}`,
            role: 'user',
            text: `Hello ${t.address}`,
            createdAt: '2026-12-21T00:00:00.000Z',
          },
          {
            id: `m-${t.address}-2`,
            sessionId: `sess-${t.address}`,
            role: 'assistant',
            text: `Ready on ${t.address}`,
            createdAt: '2026-12-21T00:00:05.000Z',
          },
        ],
      }),
    ]),
  )

  return installHerdrUiBridge(
    p,
    {
      settings: xtermLightSettings({ terminalWidthMode: 'shrink' }),
      snapshot,
      transcripts,
      withDefaultTerminalProfile: true,
      clearSidebarCollapsed: false,
    },
    ({
      profileDelayMs,
      deferProfileUntilRelease,
      profileFontSize,
      initialDataByTerminal,
    }) => {
      const api = window.__velaTestBridge!
      const encoder = new TextEncoder()
      let profileCallCount = 0
      let releaseProfileGate: (() => void) | null = null
      const profileGate = deferProfileUntilRelease
        ? new Promise<void>((resolve) => {
            releaseProfileGate = resolve
          })
        : Promise.resolve()
      const attachCalls: Array<{
        terminal: string
        cols: number
        rows: number
        resumed?: boolean
      }> = []
      const resizeCalls: Array<{
        terminal: string
        cols: number
        rows: number
      }> = []
      const focusCalls: Array<{ terminal: string; focused: boolean }> = []
      const closeCalls: string[] = []
      const writes: Array<{ terminal: string; data: string }> = []
      const dataHandlers = new Map<string, (event: HerdrAttachEvent) => void>()

      window.__terminalSwitchScrollTest = {
        attachCalls,
        resizeCalls,
        focusCalls,
        closeCalls,
        writes,
        profileCalls: () => profileCallCount,
        releaseProfileAfter(ms: number) {
          setTimeout(() => {
            releaseProfileGate?.()
            releaseProfileGate = null
          }, ms)
        },
        pushData(terminal: string, text: string) {
          dataHandlers.get(terminal)?.({
            type: 'data',
            data: encoder.encode(text),
          })
        },
        pushResize(terminal: string, cols: number, rows: number) {
          dataHandlers.get(terminal)?.({ type: 'resize', cols, rows })
        },
      }

      const baseGetProfile = api.bridge.getTerminalProfile as () => Promise<{
        profile: Record<string, unknown>
      }>
      api.patchBridge({
        savePreferences: async (patch: Record<string, unknown>) => {
          const { terminalFontSize, ...rest } = patch
          const next = { ...api.getSettings(), ...rest } as Record<
            string,
            unknown
          >
          if (terminalFontSize === null) delete next.terminalFontSize
          else if (typeof terminalFontSize === 'number') {
            next.terminalFontSize = terminalFontSize
          }
          api.setSettings(next as unknown as SettingsState)
          return { ...next, homeDir: '/fixture/home' }
        },
        getTerminalProfile: async () => {
          profileCallCount += 1
          await profileGate
          if (profileDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, profileDelayMs))
          }
          const res = await baseGetProfile()
          return {
            ...res,
            profile: {
              ...res.profile,
              fontSize: profileFontSize,
              cursorStyle: 'block',
            },
          }
        },
      })
      api.patchHerdr({
        attach: async (
          opts: HerdrAttachOptions,
          onEvent: (event: HerdrAttachEvent) => void,
        ) => {
          attachCalls.push({
            terminal: opts.terminal,
            cols: opts.cols,
            rows: opts.rows,
            resumed: opts.resumed,
          })
          const snap = api.getSnapshot()
          const found =
            snap.terminals.find((t) => t.address === opts.terminal) ??
            snap.terminals[0]!
          dataHandlers.set(opts.terminal, onEvent)
          const initialText = initialDataByTerminal[opts.terminal]
          if (initialText) {
            queueMicrotask(() => {
              onEvent({ type: 'data', data: encoder.encode(initialText) })
            })
          }
          return {
            terminal: found,
            automaticInput: false,
            resizeNotifications: Boolean(opts.resizeNotifications),
            write: (data: string | Uint8Array) => {
              writes.push({
                terminal: opts.terminal,
                data:
                  typeof data === 'string'
                    ? data
                    : new TextDecoder().decode(data),
              })
            },
            resize: (cols: number, rows: number) => {
              resizeCalls.push({ terminal: opts.terminal, cols, rows })
            },
            focus: (focused: boolean) => {
              focusCalls.push({ terminal: opts.terminal, focused })
            },
            ack: () => {},
            close: async () => {
              dataHandlers.delete(opts.terminal)
              closeCalls.push(opts.terminal)
            },
          }
        },
      })
    },
    {
      profileDelayMs: options.profileDelayMs ?? 0,
      deferProfileUntilRelease: options.deferProfileUntilRelease ?? false,
      profileFontSize: options.profileFontSize ?? 14,
      initialDataByTerminal: options.initialDataByTerminal ?? {},
    },
  )
}

test('Chat <-> Terminal keep-alive preserves attach stream & scrollback, prevents hidden key leaks, and detaches on agent switch', async () => {
  const lines120 = `${Array.from({ length: 120 }, (_, i) => `scroll-line-${String(i + 1).padStart(3, '0')}`).join('\r\n')}\r\n❯ `
  const script = await installSwitchScrollHarness(page, {
    terminals: [
      makeHerdrAgentTerminal('t-keep-1', 'Keep Agent One', 100, 30),
      makeHerdrAgentTerminal('t-keep-2', 'Keep Agent Two', 100, 30),
    ],
    initialDataByTerminal: { 't-keep-1': lines120 },
  })
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar.getByRole('button', { name: /Keep Agent One/ }).click()
    await page.getByText('Ready on t-keep-1', { exact: true }).waitFor()

    // Lazy-mount: Chat-only session mounts 0 terminal stages and opens 0 attach streams.
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.attachCalls.length ?? 0,
      ),
    ).toBe(0)

    const viewModeGroup = page.getByRole('radiogroup', { name: 'View mode' })
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    const termStage = page.locator('[data-herdr-terminal-stage="true"]')
    await termStage.waitFor()
    await termStage
      .locator('[data-terminal-pane="true"][data-terminal-status="attached"]')
      .waitFor()
    await settleFrames(page)

    // Engage, verify scrollback exists, scroll up via real wheel into history, and open terminal find bar.
    const termApp = termStage.getByRole('application', { name: 'Terminal' })
    const termBox = (await termApp.boundingBox())!
    await page.mouse.click(
      termBox.x + termBox.width / 2,
      termBox.y + termBox.height / 2,
    )
    await settleFrames(page)
    const beforeToggle = await page.evaluate(() => ({
      attachCount: window.__terminalSwitchScrollTest?.attachCalls.length ?? 0,
      closeCount: window.__terminalSwitchScrollTest?.closeCalls.length ?? 0,
      resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
    }))
    const sliderAtBottomTop = await page.evaluate(() => {
      const slider = document.querySelector<HTMLElement>(
        '[data-terminal-pane="true"] .xterm-scrollable-element > .scrollbar.vertical > .slider',
      )
      return slider ? Number.parseFloat(slider.style.top || '0') : -1
    })
    expect(sliderAtBottomTop).toBeGreaterThan(20)

    await page.mouse.move(
      termBox.x + termBox.width / 2,
      termBox.y + termBox.height / 2,
    )
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -400)
    }
    await settleFrames(page)
    const scrolledUpSliderTop = await page.evaluate(() => {
      const slider = document.querySelector<HTMLElement>(
        '[data-terminal-pane="true"] .xterm-scrollable-element > .scrollbar.vertical > .slider',
      )
      return slider ? Number.parseFloat(slider.style.top || '0') : -1
    })
    expect(scrolledUpSliderTop).toBeGreaterThanOrEqual(0)
    expect(scrolledUpSliderTop).toBeLessThan(sliderAtBottomTop - 15)

    await page.keyboard.press(isMac ? 'Meta+f' : 'Control+Shift+f')
    await page.locator('[data-terminal-find-bar="true"]').waitFor()

    // Toggle back to Chat: stage stays mounted (hidden + inert), releases focus, closes find, 0 new close().
    await viewModeGroup.getByText('Chat', { exact: true }).click()
    await termStage.waitFor({ state: 'hidden' })
    await settleFrames(page)

    const hiddenState = await page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(
        '[data-herdr-terminal-stage="true"]',
      )
      const pane = document.querySelector<HTMLElement>(
        '[data-terminal-pane="true"]',
      )
      return {
        stageMounted: Boolean(stage),
        stageAriaHidden: stage?.getAttribute('aria-hidden'),
        stageInert: Boolean(stage?.hasAttribute('inert')),
        paneVisible: pane?.getAttribute('data-terminal-visible'),
        findOpen: Boolean(
          document.querySelector('[data-terminal-find-bar="true"]'),
        ),
        closeCount: window.__terminalSwitchScrollTest?.closeCalls.length ?? 0,
        focusCalls: [...(window.__terminalSwitchScrollTest?.focusCalls ?? [])],
      }
    })
    expect(hiddenState.stageMounted).toBe(true)
    expect(hiddenState.stageAriaHidden).toBe('true')
    expect(hiddenState.stageInert).toBe(true)
    expect(hiddenState.paneVisible).toBe('false')
    expect(hiddenState.findOpen).toBe(false)
    expect(hiddenState.closeCount).toBe(beforeToggle.closeCount)
    expect(hiddenState.focusCalls.at(-1)).toEqual({
      terminal: 't-keep-1',
      focused: false,
    })

    // Typing in Chat composer never leaks into hidden terminal; window resize while hidden sends 0 RESIZE.
    const composer = page.getByRole('textbox', {
      name: 'Message Keep Agent One',
      exact: true,
    })
    await composer.click()
    await page.keyboard.type('hello from chat')
    expect(await composer.inputValue()).toBe('hello from chat')
    await page.setViewportSize({ width: 1120, height: 740 })
    await settleFrames(page)
    await page.setViewportSize({ width: 1280, height: 800 })
    await settleFrames(page)
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.writes ?? [],
      ),
    ).toEqual([])
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
      ),
    ).toBe(beforeToggle.resizeCount)

    // Toggle back to Terminal: same attach stream (0 new attaches), 0 redundant RESIZE, scrollback position preserved!
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    await termStage.waitFor()
    await settleFrames(page)
    const afterReturn = await page.evaluate(() => {
      const slider = document.querySelector<HTMLElement>(
        '[data-terminal-pane="true"] .xterm-scrollable-element > .scrollbar.vertical > .slider',
      )
      return {
        attachCount: window.__terminalSwitchScrollTest?.attachCalls.length ?? 0,
        resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
        sliderTop: slider ? Number.parseFloat(slider.style.top || '0') : -1,
        visibleAttr: document
          .querySelector('[data-terminal-pane="true"]')
          ?.getAttribute('data-terminal-visible'),
      }
    })
    expect(afterReturn.attachCount).toBe(beforeToggle.attachCount)
    expect(afterReturn.resizeCount).toBe(beforeToggle.resizeCount)
    expect(afterReturn.visibleAttr).toBe('true')
    expect(
      Math.abs(afterReturn.sliderTop - scrolledUpSliderTop),
    ).toBeLessThanOrEqual(12)

    // Switching to another agent immediately detaches and disposes t-keep-1 cleanly.
    await sidebar.getByRole('button', { name: /Keep Agent Two/ }).click()
    await page.getByText('Ready on t-keep-2', { exact: true }).waitFor()
    await settleFrames(page)
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.closeCalls.length ?? 0,
      ),
    ).toBe(beforeToggle.closeCount + 1)
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)

test('cold-mount via ⌘J waits for delayed 16px terminal profile, attaches with cols:0/rows:0/resumed:true, focuses for typing, and emits 0 RESIZE', async () => {
  const script = await installSwitchScrollHarness(page, {
    terminals: [
      makeHerdrAgentTerminal('t-cold', 'Cold Profile Agent', 188, 51),
    ],
    deferProfileUntilRelease: true,
    profileFontSize: 16,
    initialDataByTerminal: { 't-cold': 'cold mount prompt\r\n❯ ' },
  })
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    // Renderer boot pre-warmed ensureTerminalProfile() before user even opened Terminal.
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.profileCalls() ?? 0,
      ),
    ).toBeGreaterThanOrEqual(1)

    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const mod = isMac ? 'Meta' : 'Control'
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar.getByRole('button', { name: /Cold Profile Agent/ }).click()
    await page.getByText('Ready on t-cold', { exact: true }).waitFor()

    // Release delayed 16px profile 80ms after pressing ⌘J so TerminalPane waits before attach.
    await page.evaluate(() =>
      window.__terminalSwitchScrollTest?.releaseProfileAfter(80),
    )
    await page.keyboard.press(`${mod}+j`)
    const pane = page.locator(
      '[data-terminal-pane="true"][data-terminal-status="attached"]',
    )
    await pane.waitFor()
    await page.waitForTimeout(250)
    await settleFrames(page)

    await page.keyboard.type('hi')
    await settleFrames(page)

    const coldMetrics = await page.evaluate(() => ({
      attachCalls: [...(window.__terminalSwitchScrollTest?.attachCalls ?? [])],
      resizeCalls: [...(window.__terminalSwitchScrollTest?.resizeCalls ?? [])],
      writes: [...(window.__terminalSwitchScrollTest?.writes ?? [])],
    }))
    const lastAttach = coldMetrics.attachCalls.at(-1)!
    expect(lastAttach).toEqual({
      terminal: 't-cold',
      cols: 0,
      rows: 0,
      resumed: true,
    })
    expect(coldMetrics.resizeCalls).toEqual([])
    expect(coldMetrics.writes.map((w) => w.data).join('')).toBe('hi')
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)

test('188x51 terminal defaults to Shrink to fit with 0 RESIZE, supports −/+/reset font size and Original width, resizes strictly once via Wrap to window, and yields cleanly on external takeover', async () => {
  const tallOutput = `${Array.from({ length: 50 }, (_, i) => `ROW_${String(i + 1).padStart(2, '0')} ${'x'.repeat(140)}`).join('\r\n')}\r\nPROMPT_ROW_51 > `
  const script = await installSwitchScrollHarness(page, {
    terminals: [makeHerdrAgentTerminal('t-tall', 'Tall Herdr Agent', 188, 51)],
    profileFontSize: 16,
    initialDataByTerminal: { 't-tall': tallOutput },
  })
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar.getByRole('button', { name: /Tall Herdr Agent/ }).click()
    await page.getByText('Ready on t-tall', { exact: true }).waitFor()

    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Terminal', { exact: true })
      .click()
    const termStage = page.locator('[data-herdr-terminal-stage="true"]')
    await termStage
      .locator('[data-terminal-pane="true"][data-terminal-status="attached"]')
      .waitFor()
    await settleFrames(page)

    const wrap = termStage.getByRole('application', { name: 'Terminal' })
    const controls = termStage.locator('[data-terminal-controls="true"]')
    const widthTrigger = termStage.locator(
      '[data-terminal-width-trigger="true"]',
    )
    const sizeBtn = termStage.locator('[data-terminal-font-size="true"]')
    const decBtn = termStage.locator('[data-terminal-font-decrease="true"]')
    const incBtn = termStage.locator('[data-terminal-font-increase="true"]')
    await controls.waitFor()

    // Controls overlay paints strictly above xterm v6 visible scrollbar (`z-index: 11`).
    const controlsZ = await controls.evaluate((el) =>
      Number.parseInt(getComputedStyle(el).zIndex, 10),
    )
    expect(controlsZ).toBeGreaterThanOrEqual(20)

    // Smoothly widening the viewport in <= 18px increments must NOT trap Shrink to fit at the narrow size.
    const originalViewport = page.viewportSize()!
    const narrowedFontSize = Number(
      await wrap.getAttribute('data-terminal-rendered-font-size'),
    )
    for (let width = originalViewport.width + 12; width <= 1680; width += 12) {
      await page.setViewportSize({ width, height: originalViewport.height })
      await settleFrames(page)
    }
    const reWidenedFontSize = Number(
      await wrap.getAttribute('data-terminal-rendered-font-size'),
    )
    expect(reWidenedFontSize).toBeGreaterThan(narrowedFontSize)
    await page.setViewportSize(originalViewport)
    await settleFrames(page)

    // Default `shrink` mode keeps 0 RESIZE while shrinking rendered font size below 16px to avoid clipping.
    const shrinkMetrics = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      widthMode: el.getAttribute('data-terminal-width-mode'),
      baseFontSize: Number(el.getAttribute('data-terminal-font-size')),
      renderedFontSize: Number(
        el.getAttribute('data-terminal-rendered-font-size'),
      ),
      focused: el.getAttribute('data-terminal-focused'),
      overflowX: getComputedStyle(el).overflowX,
      overflowY: getComputedStyle(el).overflowY,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      resizeCalls: [...(window.__terminalSwitchScrollTest?.resizeCalls ?? [])],
    }))
    expect(shrinkMetrics.fitted).toBe('false')
    expect(shrinkMetrics.widthMode).toBe('shrink')
    expect(shrinkMetrics.baseFontSize).toBe(16)
    expect(shrinkMetrics.renderedFontSize).toBeLessThan(16)
    expect(shrinkMetrics.focused).toBe('false')
    expect(shrinkMetrics.overflowX).toBe('auto')
    expect(shrinkMetrics.overflowY).toBe('auto')
    expect(shrinkMetrics.resizeCalls).toEqual([])
    expect((await sizeBtn.textContent())?.trim()).toBe('16 px')

    // Switch to `Original width`: restores 1:1 16px font size with horizontal/vertical overflow and 0 RESIZE.
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="original"]').click()
    await settleFrames(page)

    const initialMetrics = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      widthMode: el.getAttribute('data-terminal-width-mode'),
      renderedFontSize: Number(
        el.getAttribute('data-terminal-rendered-font-size'),
      ),
      focused: el.getAttribute('data-terminal-focused'),
      overflowX: getComputedStyle(el).overflowX,
      overflowY: getComputedStyle(el).overflowY,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      resizeCalls: [...(window.__terminalSwitchScrollTest?.resizeCalls ?? [])],
    }))
    expect(initialMetrics.fitted).toBe('false')
    expect(initialMetrics.widthMode).toBe('original')
    expect(initialMetrics.renderedFontSize).toBe(16)
    expect(initialMetrics.scrollWidth).toBeGreaterThan(
      initialMetrics.clientWidth + 40,
    )
    expect(initialMetrics.scrollHeight).toBeGreaterThan(
      initialMetrics.clientHeight + 40,
    )
    expect(
      initialMetrics.scrollHeight -
        initialMetrics.clientHeight -
        initialMetrics.scrollTop,
    ).toBeLessThanOrEqual(8)
    expect(initialMetrics.resizeCalls).toEqual([])

    // Adjust font size via pill − / + / click-to-reset live without dropping PTY or emitting RESIZE.
    const attachesBeforeFont = await page.evaluate(
      () => window.__terminalSwitchScrollTest?.attachCalls.length ?? 0,
    )
    await decBtn.click()
    await decBtn.click()
    await settleFrames(page)
    expect((await sizeBtn.textContent())?.trim()).toBe('14 px')
    expect(await sizeBtn.getAttribute('data-terminal-font-custom')).toBe('true')
    expect(await wrap.getAttribute('data-terminal-rendered-font-size')).toBe(
      '14',
    )
    await incBtn.click()
    await settleFrames(page)
    expect((await sizeBtn.textContent())?.trim()).toBe('15 px')
    await sizeBtn.click()
    await settleFrames(page)
    expect((await sizeBtn.textContent())?.trim()).toBe('16 px')
    expect(await sizeBtn.getAttribute('data-terminal-font-custom')).toBe(
      'false',
    )
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.attachCalls.length ?? 0,
      ),
    ).toBe(attachesBeforeFont)
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.resizeCalls ?? [],
      ),
    ).toEqual([])

    // Manual scroll up is respected even when new PTY output arrives.
    await wrap.evaluate((el) => {
      el.scrollTop = 24
      el.dispatchEvent(new Event('scroll'))
    })
    await settleFrames(page)
    await page.evaluate(() => {
      window.__terminalSwitchScrollTest?.pushData(
        't-tall',
        '\r\nROW_52_AFTER_SCROLL_UP',
      )
    })
    await settleFrames(page)
    const afterStreamScrollTop = await wrap.evaluate((el) => el.scrollTop)
    expect(afterStreamScrollTop).toBe(24)

    // Clicking on the vertical scrollbar track neither focuses nor triggers RESIZE.
    const box = (await wrap.boundingBox())!
    await page.mouse.click(box.x + box.width - 3, box.y + box.height / 2)
    await settleFrames(page)
    expect(await wrap.getAttribute('data-terminal-focused')).toBe('false')
    expect(await wrap.getAttribute('data-terminal-fitted')).toBe('false')
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.resizeCalls ?? [],
      ),
    ).toEqual([])

    // Clicking the center of the terminal focuses without yanking scroll or emitting RESIZE,
    // keeps controls visible while focused, and typing re-pins to bottom with 0 RESIZE.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await settleFrames(page)
    expect(await controls.isVisible()).toBe(true)
    const afterClick = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      focused: el.getAttribute('data-terminal-focused'),
      scrollTop: el.scrollTop,
      resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
    }))
    expect(afterClick).toEqual({
      fitted: 'false',
      focused: 'true',
      scrollTop: 24,
      resizeCount: 0,
    })

    await page.keyboard.type('ls')
    await settleFrames(page)
    const afterType = await wrap.evaluate((el) => ({
      atBottom: el.scrollHeight - el.clientHeight - el.scrollTop <= 8,
      writes: (window.__terminalSwitchScrollTest?.writes ?? [])
        .map((w) => w.data)
        .join(''),
      resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
    }))
    expect(afterType).toEqual({
      atBottom: true,
      writes: 'ls',
      resizeCount: 0,
    })

    // Explicitly selecting `Wrap to window` enters fitted mode, resets wrap scroll offsets, and sends strictly 1 RESIZE.
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="wrap"]').click()
    await settleFrames(page)
    const fittedMetrics = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      widthMode: el.getAttribute('data-terminal-width-mode'),
      focused: el.getAttribute('data-terminal-focused'),
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
      firstResize: window.__terminalSwitchScrollTest?.resizeCalls[0] ?? null,
    }))
    expect(fittedMetrics).toMatchObject({
      fitted: 'true',
      widthMode: 'wrap',
      focused: 'true',
      scrollTop: 0,
      scrollLeft: 0,
      resizeCount: 1,
    })

    // Echoing Vela's own Wrap resize back over the stream must be classified as a local echo
    // (staying fitted, emitting 0 extra RESIZE).
    await page.evaluate(
      ({ cols, rows }) => {
        window.__terminalSwitchScrollTest?.pushResize('t-tall', cols, rows)
      },
      {
        cols: fittedMetrics.firstResize!.cols,
        rows: fittedMetrics.firstResize!.rows,
      },
    )
    await settleFrames(page)
    expect(await wrap.getAttribute('data-terminal-fitted')).toBe('true')
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
      ),
    ).toBe(1)

    // If another viewer (e.g. Herdr.app) resizes back to 188x51 while Vela is unfocused,
    // Vela yields fitted mode, emits RESIZE(0, 0), marks yielded state, and shrinks cleanly.
    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur()
    })
    await settleFrames(page)
    await page.evaluate(() => {
      window.__terminalSwitchScrollTest?.pushResize('t-tall', 188, 51)
    })
    await settleFrames(page)
    const afterTakeover = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      renderedFontSize: Number(
        el.getAttribute('data-terminal-rendered-font-size'),
      ),
      lastResize: window.__terminalSwitchScrollTest?.resizeCalls.at(-1) ?? null,
    }))
    expect(afterTakeover.fitted).toBe('false')
    expect(afterTakeover.renderedFontSize).toBeLessThan(16)
    expect(afterTakeover.lastResize).toEqual({
      terminal: 't-tall',
      cols: 0,
      rows: 0,
    })
    expect(await widthTrigger.getAttribute('data-terminal-width-yielded')).toBe(
      'true',
    )

    // Re-focusing and typing after external takeover must emit 0 new RESIZE.
    const resizeCountAfterYield = await page.evaluate(
      () => window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
    )
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.type('x')
    await settleFrames(page)
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
      ),
    ).toBe(resizeCountAfterYield)

    // Selecting `Wrap to window` again re-engages fit immediately; then hide to Chat and switch
    // to `Shrink to fit` via Settings while hidden -> must still release RESIZE(0, 0) and exit fitted on return!
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="wrap"]').click()
    await settleFrames(page)
    expect(await wrap.getAttribute('data-terminal-fitted')).toBe('true')
    expect(await widthTrigger.getAttribute('data-terminal-width-yielded')).toBe(
      'false',
    )

    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await termStage.waitFor({ state: 'hidden' })
    const resizeCountBeforeSettings = await page.evaluate(
      () => window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
    )

    // Settings -> Appearance -> Terminal exposes independent Terminal font size and Terminal width controls.
    await sidebar.getByRole('button', { name: 'Settings' }).click()
    await page.locator('[data-settings-tab="appearance"]').click()
    const fontSelect = page.getByRole('combobox', {
      name: 'Terminal font size',
    })
    const widthSelect = page.getByRole('combobox', { name: 'Terminal width' })
    await fontSelect.waitFor()
    await widthSelect.waitFor()
    expect((await fontSelect.textContent())?.trim()).toBe('Auto (16 px)')
    expect((await widthSelect.textContent())?.trim()).toBe('Wrap to window')
    await fontSelect.click()
    await page.getByRole('option', { name: '13 px', exact: true }).click()
    await widthSelect.click()
    await page
      .getByRole('option', { name: 'Original width', exact: true })
      .click()
    await settleFrames(page)
    expect((await fontSelect.textContent())?.trim()).toBe('13 px')
    expect((await widthSelect.textContent())?.trim()).toBe('Original width')

    // Returning to the terminal reflects Settings changes (`13 px`, `original`, `fitted = false`)
    // with 0 spurious RESIZE calls.
    await sidebar.getByRole('button', { name: /Tall Herdr Agent/ }).click()
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Terminal', { exact: true })
      .click()
    await termStage.waitFor()
    await settleFrames(page)
    expect(await wrap.getAttribute('data-terminal-fitted')).toBe('false')
    expect(await wrap.getAttribute('data-terminal-width-mode')).toBe('original')
    expect(await wrap.getAttribute('data-terminal-font-size')).toBe('13')
    expect(await wrap.getAttribute('data-terminal-rendered-font-size')).toBe(
      '13',
    )
    expect(
      await page.evaluate(
        () => window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
      ),
    ).toBe(resizeCountBeforeSettings)
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)

test('fresh 120x40 shell keeps Row 1 prompt visible on attach and typing without yanking to empty bottom or emitting RESIZE', async () => {
  const script = await installSwitchScrollHarness(page, {
    terminals: [
      makeHerdrAgentTerminal('t-fresh', 'Fresh Shell Agent', 120, 40),
    ],
    profileFontSize: 16,
    initialDataByTerminal: { 't-fresh': '~/repo % ' },
  })
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar.getByRole('button', { name: /Fresh Shell Agent/ }).click()
    await page.getByText('Ready on t-fresh', { exact: true }).waitFor()

    const viewModeGroup = page.getByRole('radiogroup', { name: 'View mode' })
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    const termStage = page.locator('[data-herdr-terminal-stage="true"]')
    await termStage
      .locator('[data-terminal-pane="true"][data-terminal-status="attached"]')
      .waitFor()
    await settleFrames(page)

    const wrap = termStage.getByRole('application', { name: 'Terminal' })
    const initial = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
    }))
    expect(initial.fitted).toBe('false')
    expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight + 20)
    expect(initial.scrollTop).toBe(0)
    expect(initial.resizeCount).toBe(0)

    // Clicking and typing at Row 1 must keep Row 1 visible (scrollTop stays 0) with 0 RESIZE.
    const box = (await wrap.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + 40)
    await page.keyboard.type('ls')
    await settleFrames(page)
    const afterType = await wrap.evaluate((el) => ({
      scrollTop: el.scrollTop,
      focused: el.getAttribute('data-terminal-focused'),
      fitted: el.getAttribute('data-terminal-fitted'),
      resizeCount: window.__terminalSwitchScrollTest?.resizeCalls.length ?? 0,
      writes: (window.__terminalSwitchScrollTest?.writes ?? [])
        .filter((w) => w.terminal === 't-fresh')
        .map((w) => w.data)
        .join(''),
    }))
    expect(afterType).toEqual({
      scrollTop: 0,
      focused: 'true',
      fitted: 'false',
      resizeCount: 0,
      writes: 'ls',
    })
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)

test('classic always-visible scrollbars on 188x51 terminal emit 0 RESIZE on click and Chat -> ⌘J, and strictly 1 RESIZE on explicit Wrap to window', async () => {
  const tallOutput = `${Array.from({ length: 50 }, (_, i) => `CLASSIC_${String(i + 1).padStart(2, '0')} ${'y'.repeat(140)}`).join('\r\n')}\r\nCLASSIC_PROMPT_51 > `
  const script = await installSwitchScrollHarness(page, {
    terminals: [
      makeHerdrAgentTerminal('t-classic', 'Classic Scrollbar Agent', 188, 51),
      makeHerdrAgentTerminal('t-classic-cmdj', 'Classic CmdJ Agent', 188, 51),
    ],
    profileFontSize: 16,
    initialDataByTerminal: {
      't-classic': tallOutput,
      't-classic-cmdj': tallOutput,
    },
  })
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const mod = isMac ? 'Meta' : 'Control'
    // Force classic non-overlay scrollbars (matching Linux/Windows/macOS-Always) so gutters consume clientWidth/clientHeight.
    await page.addStyleTag({
      content: `
        .vela-terminal-scroll { scrollbar-width: auto !important; scrollbar-color: auto !important; }
        .vela-terminal-scroll::-webkit-scrollbar { width: 12px; height: 12px; }
      `,
    })
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar
      .getByRole('button', { name: /Classic Scrollbar Agent/ })
      .click()
    await page.getByText('Ready on t-classic', { exact: true }).waitFor()

    const viewModeGroup = page.getByRole('radiogroup', { name: 'View mode' })
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    const termStage = page.locator('[data-herdr-terminal-stage="true"]')
    await termStage
      .locator('[data-terminal-pane="true"][data-terminal-status="attached"]')
      .waitFor()
    await settleFrames(page)

    const wrap = termStage.getByRole('application', { name: 'Terminal' })
    const widthTrigger = termStage.locator(
      '[data-terminal-width-trigger="true"]',
    )
    await widthTrigger.waitFor()

    // Switch to Original width so both horizontal and vertical classic scrollbar gutters are active.
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="original"]').click()
    await settleFrames(page)

    const gutterMetrics = await wrap.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return {
        gutterX: Math.round(rect.width - el.clientWidth),
        gutterY: Math.round(rect.height - el.clientHeight),
        resizeCount:
          window.__terminalSwitchScrollTest?.resizeCalls.filter(
            (c) => c.terminal === 't-classic',
          ).length ?? 0,
      }
    })
    expect(gutterMetrics.gutterX).toBeGreaterThanOrEqual(10)
    expect(gutterMetrics.gutterY).toBeGreaterThanOrEqual(10)
    expect(gutterMetrics.resizeCount).toBe(0)

    // Clicking inside focuses without resizing.
    const box = (await wrap.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await settleFrames(page)
    expect(await wrap.getAttribute('data-terminal-focused')).toBe('true')
    expect(await wrap.getAttribute('data-terminal-fitted')).toBe('false')
    expect(
      await page.evaluate(
        () =>
          window.__terminalSwitchScrollTest?.resizeCalls.filter(
            (c) => c.terminal === 't-classic',
          ).length ?? 0,
      ),
    ).toBe(0)

    // Selecting Wrap to window waits for committed overflow-hidden before fitting -> strictly 1 RESIZE (not 2).
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="wrap"]').click()
    await settleFrames(page)

    const afterFit = await wrap.evaluate((el) => ({
      fitted: el.getAttribute('data-terminal-fitted'),
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      resizeCount:
        window.__terminalSwitchScrollTest?.resizeCalls.filter(
          (c) => c.terminal === 't-classic',
        ).length ?? 0,
    }))
    expect(afterFit).toEqual({
      fitted: 'true',
      scrollTop: 0,
      scrollLeft: 0,
      resizeCount: 1,
    })

    // Return to Original width before opening second terminal to test passive Chat -> ⌘J with classic scrollbars.
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="original"]').click()
    await settleFrames(page)

    // Unfitted 188x51 with classic scrollbars -> hide to Chat -> ⌘J/Ctrl+J focuses with 0 RESIZE,
    // and selecting Wrap to window afterwards emits strictly 1 RESIZE.
    await sidebar.getByRole('button', { name: /Classic CmdJ Agent/ }).click()
    await page.getByText('Ready on t-classic-cmdj', { exact: true }).waitFor()
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    await termStage
      .locator(
        '[data-terminal-address="t-classic-cmdj"][data-terminal-status="attached"]',
      )
      .waitFor()
    await settleFrames(page)
    await viewModeGroup.getByText('Chat', { exact: true }).click()
    await termStage.waitFor({ state: 'hidden' })
    await settleFrames(page)
    expect(
      await page.evaluate(
        () =>
          window.__terminalSwitchScrollTest?.resizeCalls.filter(
            (c) => c.terminal === 't-classic-cmdj',
          ).length ?? 0,
      ),
    ).toBe(0)

    await page.keyboard.press(`${mod}+j`)
    await termStage.waitFor()
    await settleFrames(page)
    const afterCmdJ = await termStage
      .getByRole('application', { name: 'Terminal' })
      .evaluate((el) => ({
        fitted: el.getAttribute('data-terminal-fitted'),
        focused: el.getAttribute('data-terminal-focused'),
        resizeCount:
          window.__terminalSwitchScrollTest?.resizeCalls.filter(
            (c) => c.terminal === 't-classic-cmdj',
          ).length ?? 0,
      }))
    expect(afterCmdJ).toEqual({
      fitted: 'false',
      focused: 'true',
      resizeCount: 0,
    })

    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="wrap"]').click()
    await settleFrames(page)
    const afterCmdJFit = await termStage
      .getByRole('application', { name: 'Terminal' })
      .evaluate((el) => ({
        fitted: el.getAttribute('data-terminal-fitted'),
        scrollTop: el.scrollTop,
        scrollLeft: el.scrollLeft,
        resizeCount:
          window.__terminalSwitchScrollTest?.resizeCalls.filter(
            (c) => c.terminal === 't-classic-cmdj',
          ).length ?? 0,
      }))
    expect(afterCmdJFit).toEqual({
      fitted: 'true',
      scrollTop: 0,
      scrollLeft: 0,
      resizeCount: 1,
    })
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)

test('bundled Kaku JetBrains Mono loads via FontFace with 0 CSP violations, matches Light 500/600 & Dark 400/500 weights, and keeps cold-mount resizeCount <= 1', async () => {
  const desktopRoot = resolve(import.meta.dir, '..')
  const indexHtml = readFileSync(join(desktopRoot, 'index.html'), 'utf8')
  const cspMatch =
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/>/i.exec(
      indexHtml,
    )
  expect(cspMatch).not.toBeNull()
  const productionCsp = cspMatch![1]!
  expect(productionCsp).toContain("font-src 'self'")
  // `renderer-test-harness` compiles Vite in `--mode development` (React dev stack traces use eval),
  // so allow `'unsafe-eval'` strictly for the test dev bundle while keeping `font-src 'self'` identical.
  const testCsp = productionCsp.replace(
    "script-src 'self'",
    "script-src 'self' 'unsafe-eval'",
  )

  // Use real Kaku bundled TTFs when installed on macOS; fall back to Vela's local
  // Geist Mono woff2 on CI hosts without Kaku.app so FontFace binary loading + CSP
  // and xterm DOM weight/metric assertions run deterministically everywhere.
  const { hasRealKakuFonts, serializedFaces } = loadKakuTestFontFaces(
    desktopRoot,
    true,
  )

  const cspPagePath = join(scratchDir, 'index-font-csp.html')
  writeFileSync(
    cspPagePath,
    `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${testCsp.replaceAll('"', '&quot;')}" /><link rel="stylesheet" href="main.css"><div id="root"></div><script defer src="main.js"></script>`,
  )

  const shellTerm = makeShellTerminal('t-kaku-font', {
    cols: 120,
    rows: 36,
    pid: 4096,
  })
  const script = await installBundledFontBridge(page, {
    shellTerm,
    faces: serializedFaces,
    profilePatch: KAKU_16PX_PROFILE_PATCH,
    initialData:
      'REGULAR_SPAN -> === \x1b[1mBOLD_SPAN\x1b[0m\r\nsecond row\r\n❯ ',
  })

  const pageErrors: string[] = []
  const cspConsoleErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  const onConsole = (msg: { type: () => string; text: () => string }) => {
    const text = msg.text()
    if (
      msg.type() === 'error' ||
      /content security policy|refused to load/i.test(text)
    ) {
      cspConsoleErrors.push(`[${msg.type()}] ${text}`)
    }
  }
  page.on('pageerror', onPageError)
  page.on('console', onConsole)

  try {
    await page.goto(pathToFileURL(cspPagePath).href)
    await page
      .locator('form.vela-composer-anchor')
      .first()
      .waitFor({ timeout: 12_000 })

    // Boot pre-warm loads bundled Kaku fonts cleanly under `font-src 'self'`.
    await waitForJetBrainsMediumLoaded(page)
    const fontChecks = await page.evaluate(() => {
      const hasLoadedFace = (family: string, weight: string) =>
        Array.from(document.fonts).some(
          (f) =>
            f.family.replace(/^["']|["']$/g, '') === family &&
            f.weight === weight &&
            f.status === 'loaded',
        )
      return {
        w400:
          hasLoadedFace('JetBrains Mono', '400') &&
          document.fonts.check('400 16px "JetBrains Mono"'),
        w500:
          hasLoadedFace('JetBrains Mono', '500') &&
          document.fonts.check('500 16px "JetBrains Mono"'),
        w600:
          hasLoadedFace('JetBrains Mono', '600') &&
          document.fonts.check('600 16px "JetBrains Mono"'),
        nerd:
          hasLoadedFace('Symbols Nerd Font Mono', '400') &&
          document.fonts.check('400 16px "Symbols Nerd Font Mono"'),
      }
    })
    expect(fontChecks).toEqual({
      w400: true,
      w500: true,
      w600: true,
      nerd: true,
    })

    // Open pure shell terminal -> auto-focus cold mount emits at most 1 RESIZE.
    const pane = await openShellTerminalPane(page)
    await page.waitForFunction(() =>
      (
        document.querySelector('[data-terminal-pane="true"] .xterm-rows')
          ?.textContent ?? ''
      ).includes('BOLD_SPAN'),
    )
    await settleFrames(page)

    const readRenderedTypography = () =>
      pane.evaluate((el) => {
        const rows = el.querySelector('.xterm-rows') as HTMLElement | null
        const firstRow = rows?.firstElementChild as HTMLElement | null
        const spans = Array.from(firstRow?.querySelectorAll('span') ?? [])
        const regularSpan = spans.find((s) =>
          s.textContent?.includes('REGULAR_SPAN'),
        )
        const boldSpan = spans.find((s) => s.textContent?.includes('BOLD_SPAN'))
        const viewport = el.querySelector('.xterm')?.parentElement
        return {
          fontFamily: rows ? getComputedStyle(rows).fontFamily : '',
          fontSize: rows ? getComputedStyle(rows).fontSize : '',
          rowHeight: firstRow ? firstRow.getBoundingClientRect().height : 0,
          regularWeight: regularSpan
            ? getComputedStyle(regularSpan).fontWeight
            : '',
          boldWeight: boldSpan ? getComputedStyle(boldSpan).fontWeight : '',
          ligatures: viewport
            ? getComputedStyle(viewport).fontVariantLigatures
            : '',
        }
      })

    // Light mode: Kaku Medium (500) / SemiBold (600), 16px JetBrains Mono, ligatures off.
    const lightTypo = await readRenderedTypography()
    expect(lightTypo.fontFamily.startsWith('"JetBrains Mono"')).toBe(true)
    expect(lightTypo.fontSize).toBe('16px')
    expect(lightTypo.regularWeight).toBe('500')
    expect(lightTypo.boldWeight).toBe('600')
    expect(lightTypo.ligatures).toBe('none')
    if (hasRealKakuFonts) {
      // Exact JetBrains Mono 16px * lineHeight 1.28 cell height on Retina/1x (~26–27px).
      expect(lightTypo.rowHeight).toBeGreaterThanOrEqual(26)
      expect(lightTypo.rowHeight).toBeLessThanOrEqual(27.5)
    }

    // Live Light -> Dark updates weights cleanly to Kaku Dark Regular (400) / Medium (500).
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-terminal-pane="true"]')
          ?.getAttribute('data-terminal-light') === 'false',
    )
    await settleFrames(page)

    const darkTypo = await readRenderedTypography()
    expect(darkTypo.regularWeight).toBe('400')
    expect(darkTypo.boldWeight).toBe('500')
    expect(darkTypo.fontSize).toBe('16px')

    const audit = await page.evaluate(() => {
      const state = (
        window as Window & {
          __fontCspTest?: {
            cspViolations: string[]
            resizeCalls: Array<{ cols: number; rows: number }>
            bundledFontCalls: () => number
          }
        }
      ).__fontCspTest
      return {
        cspViolations: state?.cspViolations ?? [],
        resizeCount: state?.resizeCalls.length ?? 0,
        bundledFontCalls: state?.bundledFontCalls() ?? 0,
      }
    })
    expect(audit.cspViolations).toEqual([])
    expect(audit.resizeCount).toBeLessThanOrEqual(1)
    expect(audit.bundledFontCalls).toBe(1)
    expect(cspConsoleErrors).toEqual([])
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    page.off('console', onConsole)
    await script.dispose()
  }
}, 60_000)

test('late bundled-font completion past the 200ms attach timeout still refreshes xterm cell metrics', async () => {
  const desktopRoot = resolve(import.meta.dir, '..')
  const { hasRealKakuFonts, serializedFaces } = loadKakuTestFontFaces(
    desktopRoot,
    false,
  )

  const shellTerm = makeShellTerminal('t-late-font', {
    cols: 100,
    rows: 30,
    pid: 4097,
  })
  const script = await installBundledFontBridge(page, {
    shellTerm,
    faces: serializedFaces,
    profilePatch: {
      ...KAKU_16PX_PROFILE_PATCH,
      fontFamilies: ['JetBrains Mono'],
      nerdFontFamily: undefined,
    },
    initialData: 'LATE_FONT_LINE\r\n❯ ',
    gateFonts: true,
  })

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    // Ensure document fonts are already loaded while bundled fonts remain gated,
    // and point fallback mono at SF Mono / Menlo (24px row height vs JetBrains Mono 26.5px)
    // so post-timeout metric re-measurement is directly observable in DOM row height on macOS.
    await page.evaluate(async () => {
      await document.fonts.ready
      document.documentElement.style.setProperty(
        '--vela-family-mono',
        '"SF Mono", Menlo, monospace',
      )
    })

    const pane = await openShellTerminalPane(page)
    await settleFrames(page)

    // Attached after the 200ms bundled-font timeout while document.fonts was already loaded.
    const beforeRelease = await pane.evaluate((el) => {
      const firstRow = el.querySelector('.xterm-rows > div')
      return {
        fontLoaded: Array.from(document.fonts).some(
          (f) =>
            f.family.replace(/^["']|["']$/g, '') === 'JetBrains Mono' &&
            f.weight === '500' &&
            f.status === 'loaded',
        ),
        rowHeight: firstRow ? firstRow.getBoundingClientRect().height : 0,
      }
    })
    expect(beforeRelease.fontLoaded).toBe(false)
    if (hasRealKakuFonts) {
      expect(beforeRelease.rowHeight).toBeLessThanOrEqual(24.5)
    }

    // Release delayed bundled fonts -> appearance hook MUST still re-measure xterm metrics!
    await page.evaluate(() => {
      ;(
        window as Window & { __lateFontTest?: { release: () => void } }
      ).__lateFontTest?.release()
    })
    await waitForJetBrainsMediumLoaded(page)
    if (hasRealKakuFonts) {
      await page.waitForFunction(() => {
        const firstRow = document.querySelector(
          '[data-terminal-pane="true"] .xterm-rows > div',
        )
        return Boolean(
          firstRow && firstRow.getBoundingClientRect().height >= 26,
        )
      })
    }
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)

test('zh-Hans and ja html lang keep monospace font inheritance intact inside xterm rows/spans and font-mono code spans (#1159)', async () => {
  const script = await installSwitchScrollHarness(page, {
    terminals: [makeHerdrAgentTerminal('t-zh-font', 'ZH Font Agent', 120, 30)],
    profileFontSize: 16,
    initialDataByTerminal: {
      't-zh-font':
        '\u001b[34mduplex-ai-extension\u001b[0m \u001b[35mmain\u001b[0m Waiting for application startup\r\n',
    },
  })
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar.getByRole('button', { name: /ZH Font Agent/ }).click()
    await page.getByText('Ready on t-zh-font', { exact: true }).waitFor()

    const viewModeGroup = page.getByRole('radiogroup', { name: 'View mode' })
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    const pane = page.locator(
      '[data-terminal-pane="true"][data-terminal-address="t-zh-font"][data-terminal-status="attached"]',
    )
    await pane.waitFor()
    await settleFrames(page)

    const metrics = await page.evaluate(() => {
      const prevLang = document.documentElement.lang
      const probe = document.createElement('div')
      probe.innerHTML =
        '<pre class="font-mono"><code><span>const x = 1;</span></code></pre>' +
        '<p class="zh-explicit" lang="zh">中文样本</p>' +
        '<p class="ja-explicit" lang="ja">日本語サンプル</p>'
      document.body.appendChild(probe)

      const measure = (htmlLang: string) => {
        document.documentElement.lang = htmlLang
        const rows = document.querySelector(
          '[data-terminal-pane="true"] .xterm-rows',
        ) as HTMLElement | null
        const row = rows?.querySelector(':scope > div') as HTMLElement | null
        const span = row?.querySelector('span') as HTMLElement | null
        const codeSpan = probe.querySelector('code > span') as HTMLElement
        const zhExplicit = probe.querySelector('.zh-explicit') as HTMLElement
        const jaExplicit = probe.querySelector('.ja-explicit') as HTMLElement
        return {
          rootFont: getComputedStyle(document.documentElement).fontFamily,
          bodyFont: getComputedStyle(document.body).fontFamily,
          rowsFont: rows ? getComputedStyle(rows).fontFamily : '',
          rowFont: row ? getComputedStyle(row).fontFamily : '',
          spanFont: span ? getComputedStyle(span).fontFamily : '',
          codeSpanFont: getComputedStyle(codeSpan).fontFamily,
          zhExplicitFont: getComputedStyle(zhExplicit).fontFamily,
          jaExplicitFont: getComputedStyle(jaExplicit).fontFamily,
        }
      }

      try {
        return {
          zh: measure('zh-Hans'),
          ja: measure('ja'),
          en: measure('en'),
        }
      } finally {
        probe.remove()
        document.documentElement.lang = prevLang
      }
    })

    // Under zh-Hans: root/body resolve --vela-family-sans-zh, while xterm rows/spans & code spans stay monospace.
    expect(metrics.zh.rootFont).toContain('Microsoft YaHei')
    expect(metrics.zh.bodyFont).toContain('Microsoft YaHei')
    expect(metrics.zh.rowsFont).toContain('Geist Mono')
    expect(metrics.zh.rowFont).toBe(metrics.zh.rowsFont)
    expect(metrics.zh.spanFont).toBe(metrics.zh.rowsFont)
    expect(metrics.zh.spanFont).not.toContain('Microsoft YaHei')
    expect(metrics.zh.codeSpanFont).toContain('Geist Mono')
    expect(metrics.zh.codeSpanFont).not.toContain('Microsoft YaHei')

    // Under ja: root/body resolve --vela-family-sans-ja, while xterm & code spans still inherit monospace.
    expect(metrics.ja.rootFont).toContain('Yu Gothic')
    expect(metrics.ja.bodyFont).toContain('Yu Gothic')
    expect(metrics.ja.rowFont).toBe(metrics.ja.rowsFont)
    expect(metrics.ja.spanFont).toBe(metrics.ja.rowsFont)
    expect(metrics.ja.spanFont).not.toContain('Yu Gothic')
    expect(metrics.ja.codeSpanFont).toContain('Geist Mono')
    expect(metrics.ja.codeSpanFont).not.toContain('Yu Gothic')

    // Explicit `lang="zh"` / `lang="ja"` elements (e.g. specimen.tsx) still receive CJK stacks under `lang="en"`.
    expect(metrics.en.zhExplicitFont).toContain('Microsoft YaHei')
    expect(metrics.en.jaExplicitFont).toContain('Yu Gothic')
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)
