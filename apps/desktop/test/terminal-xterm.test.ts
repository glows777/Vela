import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  formatTerminalFindCounter,
  TERMINAL_FIND_HIGHLIGHT_LIMIT,
  TerminalFindBar,
} from '../src/renderer/herdr/terminal-find-bar.tsx'
import {
  createTerminalBundledFontLoader,
  type FontFaceLike,
  refreshTerminalFontMetrics,
} from '../src/renderer/herdr/terminal-fonts.ts'
import {
  createAltModifierState,
  createTerminalKeyHandler,
  DOM_KEY_LOCATION_LEFT,
  DOM_KEY_LOCATION_RIGHT,
  isOptionAsMetaActive,
  matchTerminalWrapperShortcut,
  resetAltModifierState,
  type TerminalKeyEventLike,
  updateAltModifierState,
} from '../src/renderer/herdr/terminal-keys.ts'
import {
  createTerminalWebLinkHandler,
  isTerminalLinkActivationEvent,
  parseSafeTerminalLinkUrl,
} from '../src/renderer/herdr/terminal-links.ts'
import {
  buildTerminalFontFamily,
  buildVelaTerminalTheme,
  clampTerminalLineHeight,
  clampTerminalScrollback,
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_FONT_WEIGHT_BOLD,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_SCROLLBACK,
  FALLBACK_MONO_FONT,
  isLightColor,
  MAX_TERMINAL_SCROLLBACK,
  MIN_TERMINAL_SCROLLBACK,
  NERD_FONT_FALLBACK,
  resolveTerminalAppearance,
  resolveTerminalFontSizePx,
  resolveTerminalFontWeights,
} from '../src/renderer/herdr/terminal-theme.ts'
import {
  computeShrinkToFitFontSize,
  formatTerminalFontSize,
} from '../src/renderer/herdr/terminal-typography.ts'
import {
  captureTerminalScrollSnapshot,
  computeTerminalWrapCursorRevealScrollTop,
  computeTerminalWrapFollowScrollTop,
  isPointerOnViewportScrollbar,
  isViewportWrapAtBottom,
  isViewportWrapFollowing,
  raceWithTimeout,
  restoreTerminalScrollOnShow,
  waitForTerminalAttachReady,
} from '../src/renderer/herdr/terminal-viewport-helpers.ts'
import {
  type InheritedTerminalProfile,
  isTerminalWidthMode,
  MIN_TERMINAL_SHRINK_FONT_SIZE,
  normalizeTerminalFontSize,
  type TerminalOptionAsMeta,
  type TerminalPalette,
  type TerminalProfileSnapshot,
} from '../src/shared/terminal-profile.ts'
import { contrastRatioRgb, parseHexRgb } from '../src/shared/theme-engine.ts'

const KAKU_LIGHT_PALETTE: TerminalPalette = {
  background: '#f7f7f5',
  foreground: '#1c2423',
  cursor: '#2b6369',
  selectionBackground: '#d4e4df',
  black: '#242b2a',
  red: '#c23a22',
  green: '#1e744c',
  yellow: '#9a6814',
  blue: '#255e91',
  magenta: '#7a419e',
  cyan: '#1b6d73',
  white: '#d9dfdd',
  brightBlack: '#60706c',
  brightRed: '#db4d34',
  brightGreen: '#288f60',
  brightYellow: '#b57b18',
  brightBlue: '#3375b0',
  brightMagenta: '#9453bc',
  brightCyan: '#23868d',
  brightWhite: '#ffffff',
}

const KAKU_DARK_PALETTE: TerminalPalette = {
  background: '#16181a',
  foreground: '#ebedf0',
  cursor: '#82d9b0',
  selectionBackground: '#2c3940',
  black: '#22262a',
  red: '#f07178',
  green: '#82d9b0',
  yellow: '#f2cc8f',
  blue: '#82aaff',
  magenta: '#c792ea',
  cyan: '#89ddff',
  white: '#d8dee9',
  brightBlack: '#6c7785',
  brightRed: '#ff8a90',
  brightGreen: '#a8ebd0',
  brightYellow: '#ffe0a8',
  brightBlue: '#a3c1ff',
  brightMagenta: '#dcb8f5',
  brightCyan: '#b0ebff',
  brightWhite: '#ffffff',
}

function makeKakuProfile(
  overrides: Partial<InheritedTerminalProfile> = {},
): InheritedTerminalProfile {
  return {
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
    lightPalette: KAKU_LIGHT_PALETTE,
    darkPalette: KAKU_DARK_PALETTE,
    ...overrides,
  }
}

function makeSnapshot(
  profile: InheritedTerminalProfile | null,
  appearanceMode: 'system' | 'vela' = 'system',
): TerminalProfileSnapshot {
  const kakuApp = {
    id: 'kaku' as const,
    name: 'Kaku',
    bundleId: 'fun.tw93.kaku',
    path: '/Applications/Kaku.app',
    installed: true,
  }
  return {
    configuredApp: 'auto',
    appearanceMode,
    detectedDefaultApp: kakuApp,
    resolvedApp: kakuApp,
    resolutionSource: 'launchservices',
    installedApps: [kakuApp],
    profile,
  }
}

function makeKeyEvent(
  overrides: Partial<TerminalKeyEventLike> & { key: string },
): TerminalKeyEventLike & { prevented: boolean; stopped: boolean } {
  const state = {
    type: 'keydown',
    code: '',
    keyCode: 0,
    location: 0,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    repeat: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      state.prevented = true
    },
    stopPropagation() {
      state.stopped = true
    },
    ...overrides,
  }
  return state
}

describe('terminal-theme', () => {
  test('curated Vela 16-color ANSI palettes meet WCAG contrast across light, dark, and high-contrast', () => {
    const legibleAnsiKeys = [
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'white',
      'brightBlack',
      'brightRed',
      'brightGreen',
      'brightYellow',
      'brightBlue',
      'brightMagenta',
      'brightCyan',
      'brightWhite',
    ] as const

    for (const mode of ['light', 'dark', 'high-contrast'] as const) {
      const theme = buildVelaTerminalTheme(mode)
      const bg = parseHexRgb(theme.background ?? '')
      expect(bg).toBeDefined()
      expect(theme.black).toBeDefined()
      expect(theme.foreground).toBeDefined()
      expect(theme.cursor).toBeDefined()
      expect(theme.cursorAccent).toBe(theme.background)
      expect(theme.selectionBackground).toBeDefined()

      const minRatio = mode === 'high-contrast' ? 7.0 : 4.5
      for (const key of legibleAnsiKeys) {
        const fg = parseHexRgb(theme[key] ?? '')
        expect(fg, `${mode}.${key} valid hex`).toBeDefined()
        const ratio = contrastRatioRgb(fg!, bg!)
        expect(
          ratio,
          `${mode}.${key} (${theme[key]} on ${theme.background})`,
        ).toBeGreaterThanOrEqual(minRatio)
      }
    }
  })

  test('switches automatically between Kaku Light and Kaku Dark and adapts surface chrome', () => {
    const snapshot = makeSnapshot(makeKakuProfile(), 'system')

    const light = resolveTerminalAppearance({
      snapshot,
      themeMode: 'light',
    })
    expect(light.theme.background).toBe('#f7f7f5')
    expect(light.theme.foreground).toBe('#1c2423')
    expect(light.theme.red).toBe('#c23a22')
    expect(light.surface.isLight).toBe(true)
    expect(light.surface.background).toBe('#f7f7f5')
    expect(light.surface.borderColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(light.surface.raisedBackground).toMatch(/^#[0-9a-f]{6}$/)
    expect(light.surface.searchDecorations.matchBackground).toMatch(
      /^#[0-9a-f]{6}$/,
    )
    expect(light.surface.searchDecorations.activeMatchBackground).toMatch(
      /^#[0-9a-f]{6}$/,
    )
    expect(light.cursorStyle).toBe('bar')
    expect(light.cursorBlink).toBe(false)
    expect(light.lineHeight).toBe(1.25)
    expect(light.scrollback).toBe(12_000)
    expect(light.optionAsMeta).toBe('left')
    expect(light.fontSize).toBe(13)

    const dark = resolveTerminalAppearance({
      snapshot,
      themeMode: 'dark',
    })
    expect(dark.theme.background).toBe('#16181a')
    expect(dark.theme.foreground).toBe('#ebedf0')
    expect(dark.theme.blue).toBe('#82aaff')
    expect(dark.surface.isLight).toBe(false)
    expect(dark.surface.background).toBe('#16181a')
    expect(dark.surface.searchDecorations.activeMatchBackground).not.toBe(
      light.surface.searchDecorations.activeMatchBackground,
    )
  })

  test('falls back to curated Vela 16-color theme when appearanceMode is vela while preserving optionAsMeta', () => {
    const snapshot = makeSnapshot(makeKakuProfile(), 'system')
    const velaMode = resolveTerminalAppearance({
      snapshot,
      appearanceMode: 'vela',
      themeMode: 'light',
      tokens: {
        inverse: '#141918',
        inverseRaised: '#1d2422',
        onInverse: '#f5f5f0',
        mint: '#b8e8c8',
        terminalBorder: '#2e3b38',
        terminalTool: '#c3d4cd',
        monoFont: FALLBACK_MONO_FONT,
        chatTextPx: 14,
      },
    })

    expect(velaMode.theme.background).toBe('#141918')
    expect(velaMode.theme.foreground).toBe('#f5f5f0')
    expect(velaMode.theme.green).toBe('#7fdca4')
    expect(velaMode.surface.isLight).toBe(false)
    expect(velaMode.surface.borderColor).toBe('#2e3b38')
    expect(velaMode.cursorStyle).toBe('block')
    expect(velaMode.cursorBlink).toBe(true)
    expect(velaMode.scrollback).toBe(DEFAULT_TERMINAL_SCROLLBACK)
    expect(velaMode.lineHeight).toBe(DEFAULT_TERMINAL_LINE_HEIGHT)
    expect(velaMode.fontFamily.startsWith('"Geist Mono"')).toBe(true)
    expect(velaMode.fontFamily).toContain(`"${NERD_FONT_FALLBACK}"`)
    expect(velaMode.optionAsMeta).toBe('left')
  })

  test('fills missing ANSI slots with polarity-matched high-contrast base for partial light themes', () => {
    const partialLight = makeSnapshot(
      makeKakuProfile({
        lightPalette: undefined,
        darkPalette: undefined,
        palette: { background: '#ffffff', foreground: '#111111' },
      }),
    )
    const resolved = resolveTerminalAppearance({
      snapshot: partialLight,
      themeMode: 'light',
    })
    expect(resolved.surface.isLight).toBe(true)
    expect(resolved.theme.background).toBe('#ffffff')
    expect(resolved.theme.foreground).toBe('#111111')
    expect(resolved.theme.cursorAccent).toBe('#ffffff')
    const blue = parseHexRgb(resolved.theme.blue ?? '')
    const bg = parseHexRgb(resolved.theme.background ?? '')
    expect(contrastRatioRgb(blue!, bg!)).toBeGreaterThanOrEqual(4.5)
  })

  test('builds deduplicated font stacks keeping guaranteed monospace before CJK/Symbol/Emoji fallbacks and strips unsafe CSS chars', () => {
    // Regression: Kaku bundles JetBrains Mono privately inside Kaku.app; Vela mono fallbacks
    // must come strictly before proportional CJK/Symbol/Emoji families so ASCII never stretches.
    const kakuDefault = buildTerminalFontFamily({
      inheritedFamilies: [
        'JetBrains Mono',
        'PingFang SC',
        'Apple Symbols',
        'Apple Color Emoji',
      ],
      nerdFontFamily: 'Symbols Nerd Font Mono',
      velaMonoFont: FALLBACK_MONO_FONT,
    })
    expect(kakuDefault).toBe(
      '"JetBrains Mono", "Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Symbols Nerd Font Mono", "PingFang SC", "Apple Symbols", "Apple Color Emoji", monospace',
    )
    expect(kakuDefault.indexOf('"Geist Mono"')).toBeLessThan(
      kakuDefault.indexOf('"PingFang SC"'),
    )
    expect(kakuDefault.indexOf('"SF Mono"')).toBeLessThan(
      kakuDefault.indexOf('"PingFang SC"'),
    )
    expect(kakuDefault.indexOf('Menlo')).toBeLessThan(
      kakuDefault.indexOf('"Apple Symbols"'),
    )
    expect(kakuDefault.indexOf('"Symbols Nerd Font Mono"')).toBeLessThan(
      kakuDefault.indexOf('"Apple Color Emoji"'),
    )

    // Patched monospace Nerd Fonts stay primary, while CJK/Emoji fallbacks move behind Vela mono.
    const mixed = buildTerminalFontFamily({
      inheritedFamilies: [
        'Berkeley Mono',
        'Maple Mono NF',
        'Hiragino Sans',
        'Noto Sans CJK SC',
        'Symbols Nerd Font Mono',
        'Menlo; }',
      ],
      nerdFontFamily: 'Symbols Nerd Font Mono',
      velaMonoFont: FALLBACK_MONO_FONT,
    })
    expect(mixed).toBe(
      '"Berkeley Mono", "Maple Mono NF", Menlo, "Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Consolas, "Symbols Nerd Font Mono", "Hiragino Sans", "Noto Sans CJK SC", monospace',
    )

    const velaOnly = buildTerminalFontFamily({
      velaMonoFont: FALLBACK_MONO_FONT,
    })
    expect(velaOnly).toBe(
      '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Symbols Nerd Font Mono", monospace',
    )
  })

  test('scales inherited font size with chat text-size delta and clamps scrollback and lineHeight', () => {
    expect(
      resolveTerminalFontSizePx({
        inheritedFontSize: 13,
        chatTextPx: 14,
        compact: false,
      }),
    ).toBe(13)
    expect(
      resolveTerminalFontSizePx({
        inheritedFontSize: 13,
        chatTextPx: 16,
        compact: false,
      }),
    ).toBe(15)
    expect(
      resolveTerminalFontSizePx({
        inheritedFontSize: 13,
        chatTextPx: 14,
        compact: true,
      }),
    ).toBe(12)
    expect(
      resolveTerminalFontSizePx({
        inheritedFontSize: 40,
        chatTextPx: 16,
        compact: false,
      }),
    ).toBe(28)
    expect(
      resolveTerminalFontSizePx({
        inheritedFontSize: undefined,
        chatTextPx: 14,
        compact: false,
      }),
    ).toBe(13)
    expect(
      resolveTerminalFontSizePx({
        explicitFontSize: 13,
        inheritedFontSize: 16,
        chatTextPx: 18,
        compact: false,
      }),
    ).toBe(13)
    expect(
      resolveTerminalFontSizePx({
        explicitFontSize: 13,
        inheritedFontSize: 16,
        chatTextPx: 14,
        compact: true,
      }),
    ).toBe(12)
    expect(normalizeTerminalFontSize(13.4)).toBe(13)
    expect(normalizeTerminalFontSize(9)).toBeUndefined()
    expect(normalizeTerminalFontSize(29)).toBeUndefined()
    expect(normalizeTerminalFontSize(Number.NaN)).toBeUndefined()
    expect(isTerminalWidthMode('shrink')).toBe(true)
    expect(isTerminalWidthMode('original')).toBe(true)
    expect(isTerminalWidthMode('wrap')).toBe(true)
    expect(isTerminalWidthMode('fit')).toBe(false)

    const explicitResolved = resolveTerminalAppearance({
      snapshot: makeSnapshot(makeKakuProfile({ fontSize: 16 }), 'system'),
      terminalFontSize: 13,
      themeMode: 'light',
    })
    expect(explicitResolved.fontSize).toBe(13)
    expect(explicitResolved.autoFontSize).toBe(16)

    expect(clampTerminalScrollback(undefined)).toBe(DEFAULT_TERMINAL_SCROLLBACK)
    expect(clampTerminalScrollback(-10)).toBe(DEFAULT_TERMINAL_SCROLLBACK)
    expect(clampTerminalScrollback(200)).toBe(MIN_TERMINAL_SCROLLBACK)
    expect(clampTerminalScrollback(500_000)).toBe(MAX_TERMINAL_SCROLLBACK)
    expect(clampTerminalScrollback(15_000)).toBe(15_000)

    expect(clampTerminalLineHeight(undefined)).toBe(
      DEFAULT_TERMINAL_LINE_HEIGHT,
    )
    expect(clampTerminalLineHeight(0.5)).toBe(1)
    expect(clampTerminalLineHeight(3.2)).toBe(2)
    expect(clampTerminalLineHeight(1.25)).toBe(1.25)

    expect(isLightColor('#f7f7f5')).toBe(true)
    expect(isLightColor('#fff')).toBe(true)
    expect(isLightColor('rgb(245, 245, 240)')).toBe(true)
    expect(isLightColor('#141918')).toBe(false)
    expect(isLightColor('#16181aff')).toBe(false)
    expect(isLightColor('not-a-color')).toBe(false)
  })
})

describe('terminal-keys', () => {
  function setupHandler(
    options: {
      isMac?: boolean
      optionAsMeta?: TerminalOptionAsMeta
      selection?: string
      layoutMap?: ReadonlyMap<string, string> | null
    } = {},
  ) {
    const sent: string[] = []
    const copied: string[] = []
    let clears = 0
    let findOpens = 0
    let optionAsMeta: TerminalOptionAsMeta = options.optionAsMeta ?? 'left'
    let selection = options.selection ?? ''
    const altState = createAltModifierState()

    const handler = createTerminalKeyHandler({
      isMac: options.isMac ?? true,
      getOptionAsMeta: () => optionAsMeta,
      getLayoutMap: () => options.layoutMap ?? null,
      altState,
      hasSelection: () => selection.length > 0,
      getSelection: () => selection,
      copyText: (text) => copied.push(text),
      sendData: (data) => sent.push(data),
      clearTerminal: () => {
        clears += 1
      },
      openFind: () => {
        findOpens += 1
      },
    })

    return {
      handler,
      altState,
      sent,
      copied,
      getClears: () => clears,
      getFindOpens: () => findOpens,
      setOptionAsMeta: (next: TerminalOptionAsMeta) => {
        optionAsMeta = next
      },
      setSelection: (next: string) => {
        selection = next
      },
    }
  }

  test('preserves CJK IME composition events untouched', () => {
    const ctx = setupHandler()
    const composing = makeKeyEvent({
      key: 'k',
      metaKey: true,
      isComposing: true,
    })
    expect(ctx.handler(composing)).toBe(true)
    expect(composing.prevented).toBe(false)
    expect(ctx.getClears()).toBe(0)

    const processKey = makeKeyEvent({ key: 'Process', keyCode: 229 })
    expect(ctx.handler(processKey)).toBe(true)
    expect(ctx.sent).toEqual([])
  })

  test('supports granular Left vs Right Option-as-Meta while preserving symbol composition', () => {
    const ctx = setupHandler({ optionAsMeta: 'left' })

    // Press Left Option, then press B (macOS reports key='∫', code='KeyB', location=0).
    ctx.handler(
      makeKeyEvent({
        key: 'Alt',
        code: 'AltLeft',
        location: DOM_KEY_LOCATION_LEFT,
        altKey: true,
      }),
    )
    const leftOptB = makeKeyEvent({
      key: '∫',
      code: 'KeyB',
      location: 0,
      altKey: true,
    })
    expect(ctx.handler(leftOptB)).toBe(false)
    expect(leftOptB.prevented).toBe(true)
    expect(leftOptB.stopped).toBe(true)
    expect(ctx.sent).toEqual(['\x1bb'])

    // Keyup for the same chord must return false without sending duplicate bytes.
    const leftOptBUp = makeKeyEvent({
      type: 'keyup',
      key: '∫',
      code: 'KeyB',
      location: 0,
      altKey: true,
    })
    expect(ctx.handler(leftOptBUp)).toBe(false)
    expect(ctx.sent).toEqual(['\x1bb'])

    // Dead key (Left Option + E) and punctuation (Left Option + .) emit Meta cleanly.
    expect(
      ctx.handler(
        makeKeyEvent({ key: 'Dead', code: 'KeyE', location: 0, altKey: true }),
      ),
    ).toBe(false)
    expect(
      ctx.handler(
        makeKeyEvent({ key: '≥', code: 'Period', location: 0, altKey: true }),
      ),
    ).toBe(false)
    expect(ctx.sent).toEqual(['\x1bb', '\x1be', '\x1b.'])

    // Release Left Option, press Right Option: must compose macOS symbols instead of Meta!
    ctx.handler(
      makeKeyEvent({
        type: 'keyup',
        key: 'Alt',
        code: 'AltLeft',
        location: DOM_KEY_LOCATION_LEFT,
        altKey: false,
      }),
    )
    ctx.handler(
      makeKeyEvent({
        key: 'Alt',
        code: 'AltRight',
        location: DOM_KEY_LOCATION_RIGHT,
        altKey: true,
      }),
    )
    const rightOpt3 = makeKeyEvent({
      key: '£',
      code: 'Digit3',
      location: 0,
      altKey: true,
    })
    expect(ctx.handler(rightOpt3)).toBe(true)
    expect(rightOpt3.prevented).toBe(false)
    expect(ctx.sent).toEqual(['\x1bb', '\x1be', '\x1b.'])

    // Switching optionAsMeta to 'right' flips behavior immediately.
    ctx.setOptionAsMeta('right')
    const rightOptF = makeKeyEvent({
      key: 'ƒ',
      code: 'KeyF',
      location: 0,
      altKey: true,
    })
    expect(ctx.handler(rightOptF)).toBe(false)
    expect(ctx.sent).toEqual(['\x1bb', '\x1be', '\x1b.', '\x1bf'])

    // Direct location check + blur reset helpers.
    resetAltModifierState(ctx.altState)
    expect(
      isOptionAsMetaActive(
        'left',
        {
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          location: DOM_KEY_LOCATION_LEFT,
        },
        ctx.altState,
      ),
    ).toBe(true)
    expect(
      isOptionAsMetaActive(
        'left',
        {
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          location: DOM_KEY_LOCATION_RIGHT,
        },
        ctx.altState,
      ),
    ).toBe(false)
    expect(
      isOptionAsMetaActive(
        'both',
        {
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          location: DOM_KEY_LOCATION_RIGHT,
        },
        ctx.altState,
      ),
    ).toBe(true)
    expect(
      isOptionAsMetaActive(
        'none',
        {
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          location: DOM_KEY_LOCATION_LEFT,
        },
        ctx.altState,
      ),
    ).toBe(false)
  })

  test('maps macOS ⌘K clear, ⌘F find, ⌘←/→/⌫, ⌥←/→/⌫, ⌘C copy, ⌘V paste, and ⌘J passthrough', () => {
    const ctx = setupHandler({ optionAsMeta: 'none', selection: 'hello' })

    // ⌘K clears terminal and stops propagation so Command Palette does not open.
    const cmdK = makeKeyEvent({ key: 'k', metaKey: true })
    expect(ctx.handler(cmdK)).toBe(false)
    expect(cmdK.prevented).toBe(true)
    expect(cmdK.stopped).toBe(true)
    expect(ctx.getClears()).toBe(1)

    // Repeat ⌘K still stops propagation without redundant clears.
    const cmdKRepeat = makeKeyEvent({ key: 'k', metaKey: true, repeat: true })
    expect(ctx.handler(cmdKRepeat)).toBe(false)
    expect(cmdKRepeat.stopped).toBe(true)
    expect(ctx.getClears()).toBe(1)

    // ⌘F opens terminal find bar and stops propagation so session find doesn't fight it.
    const cmdF = makeKeyEvent({ key: 'f', metaKey: true })
    expect(ctx.handler(cmdF)).toBe(false)
    expect(cmdF.prevented).toBe(true)
    expect(cmdF.stopped).toBe(true)
    expect(ctx.getFindOpens()).toBe(1)

    // ⌘J bubbles untouched so HerdrChatView toggles Chat ↔ Terminal.
    const cmdJ = makeKeyEvent({ key: 'j', metaKey: true })
    expect(ctx.handler(cmdJ)).toBe(false)
    expect(cmdJ.prevented).toBe(false)
    expect(cmdJ.stopped).toBe(false)

    // ⌘C copies active selection; ⌘V leaves default intact for native paste.
    const cmdC = makeKeyEvent({ key: 'c', metaKey: true })
    expect(ctx.handler(cmdC)).toBe(false)
    expect(ctx.copied).toEqual(['hello'])
    const cmdV = makeKeyEvent({ key: 'v', metaKey: true })
    expect(ctx.handler(cmdV)).toBe(false)
    expect(cmdV.prevented).toBe(false)

    // ⌘←, ⌘→, ⌘⌫ line navigation/kill.
    ctx.handler(makeKeyEvent({ key: 'ArrowLeft', metaKey: true }))
    ctx.handler(makeKeyEvent({ key: 'ArrowRight', metaKey: true }))
    ctx.handler(makeKeyEvent({ key: 'Backspace', metaKey: true }))

    // ⌥←, ⌥→, ⌥⌫, ⌥Delete word navigation/kill even when optionAsMeta is 'none'.
    ctx.handler(makeKeyEvent({ key: 'ArrowLeft', altKey: true }))
    ctx.handler(makeKeyEvent({ key: 'ArrowRight', altKey: true }))
    ctx.handler(makeKeyEvent({ key: 'Backspace', altKey: true }))
    ctx.handler(makeKeyEvent({ key: 'Delete', altKey: true }))

    expect(ctx.sent).toEqual([
      '\x01',
      '\x05',
      '\x15',
      '\x1bb',
      '\x1bf',
      '\x1b\x7f',
      '\x1bd',
    ])
  })

  test('handles non-Mac Ctrl+Shift+F without hijacking Ctrl+K or Alt shortcuts', () => {
    const ctx = setupHandler({ isMac: false, optionAsMeta: 'both' })
    const ctrlShiftF = makeKeyEvent({
      key: 'F',
      ctrlKey: true,
      shiftKey: true,
    })
    expect(ctx.handler(ctrlShiftF)).toBe(false)
    expect(ctrlShiftF.prevented).toBe(true)
    expect(ctrlShiftF.stopped).toBe(true)
    expect(ctx.getFindOpens()).toBe(1)

    // Ctrl+K is untouched on non-Mac (still sent to shell as kill-to-eol).
    expect(ctx.handler(makeKeyEvent({ key: 'k', ctrlKey: true }))).toBe(true)
    expect(ctx.getClears()).toBe(0)

    // Alt modifier state resets when non-Alt event arrives.
    const state = createAltModifierState()
    updateAltModifierState(state, {
      type: 'keydown',
      key: 'Alt',
      code: 'AltLeft',
      location: DOM_KEY_LOCATION_LEFT,
      altKey: true,
    })
    expect(state.left).toBe(true)
    updateAltModifierState(state, {
      type: 'keydown',
      key: 'a',
      code: 'KeyA',
      location: 0,
      altKey: false,
    })
    expect(state.left).toBe(false)

    // Wrapper shortcut classifier matches ⌘K/⌘F on Mac and Ctrl+Shift+F on non-Mac.
    expect(
      matchTerminalWrapperShortcut(
        makeKeyEvent({ key: 'k', metaKey: true }),
        true,
      ),
    ).toBe('clear')
    expect(
      matchTerminalWrapperShortcut(
        makeKeyEvent({ key: 'f', metaKey: true }),
        true,
      ),
    ).toBe('find')
    expect(
      matchTerminalWrapperShortcut(
        makeKeyEvent({ key: 'f', ctrlKey: true, shiftKey: true }),
        false,
      ),
    ).toBe('find')
    expect(
      matchTerminalWrapperShortcut(
        makeKeyEvent({ key: 'k', metaKey: true, isComposing: true }),
        true,
      ),
    ).toBeNull()
  })

  test('respects active keyboard layout map (Dvorak/QWERTZ/AZERTY) when synthesizing Option-as-Meta', () => {
    const dvorak = new Map<string, string>([
      ['KeyN', 'b'],
      ['Period', 'v'],
      ['KeyY', 'f'],
    ])
    const ctx = setupHandler({ optionAsMeta: 'left', layoutMap: dvorak })
    ctx.handler(
      makeKeyEvent({
        key: 'Alt',
        code: 'AltLeft',
        location: DOM_KEY_LOCATION_LEFT,
        altKey: true,
      }),
    )
    // On Dvorak, physical KeyN produces 'b' (Meta+b -> \x1bb, not \x1bn).
    expect(
      ctx.handler(
        makeKeyEvent({ key: '∫', code: 'KeyN', location: 0, altKey: true }),
      ),
    ).toBe(false)
    // Shifted Dvorak Period ('v') produces \x1bV.
    expect(
      ctx.handler(
        makeKeyEvent({
          key: '◊',
          code: 'Period',
          location: 0,
          altKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe(false)
    expect(ctx.sent).toEqual(['\x1bb', '\x1bV'])
  })
})

describe('terminal-links', () => {
  test('allows only well-formed http/https URLs and rejects dangerous schemes', () => {
    expect(parseSafeTerminalLinkUrl('https://github.com/glows777/Vela')).toBe(
      'https://github.com/glows777/Vela',
    )
    expect(parseSafeTerminalLinkUrl('http://127.0.0.1:3000/health')).toBe(
      'http://127.0.0.1:3000/health',
    )
    expect(parseSafeTerminalLinkUrl('file:///etc/passwd')).toBeNull()
    expect(parseSafeTerminalLinkUrl('javascript:alert(1)')).toBeNull()
    expect(parseSafeTerminalLinkUrl('data:text/html,<h1>x</h1>')).toBeNull()
    expect(parseSafeTerminalLinkUrl('vscode://file/tmp/a.ts')).toBeNull()
    expect(parseSafeTerminalLinkUrl('mailto:dev@example.com')).toBeNull()
    expect(parseSafeTerminalLinkUrl('ftp://example.com/file')).toBeNull()
    expect(parseSafeTerminalLinkUrl('https://example.com/\nfoo')).toBeNull()
    expect(parseSafeTerminalLinkUrl('not-a-url')).toBeNull()
  })

  test('enforces strict ⌘+Click on macOS and Ctrl+Click on non-Mac', () => {
    const opened: string[] = []
    const macHandler = createTerminalWebLinkHandler({
      isMac: true,
      openUrl: (url) => {
        opened.push(url)
      },
    })

    // Plain click and Ctrl+Click do not open on macOS.
    macHandler(
      { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
      'https://velab.si',
    )
    macHandler(
      { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      'https://velab.si',
    )
    expect(opened).toEqual([])

    // ⌘+Click with disallowed scheme is rejected.
    macHandler(
      { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      'file:///Users/alice/.ssh/id_rsa',
    )
    expect(opened).toEqual([])

    // ⌘+Click with https opens safely.
    let prevented = false
    macHandler(
      {
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => {
          prevented = true
        },
      },
      'https://velab.si/docs',
    )
    expect(prevented).toBe(true)
    expect(opened).toEqual(['https://velab.si/docs'])

    // Non-Mac requires Ctrl+Click alone.
    expect(
      isTerminalLinkActivationEvent(
        { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        false,
      ),
    ).toBe(true)
    expect(
      isTerminalLinkActivationEvent(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        false,
      ),
    ).toBe(false)
  })

  test('surfaces link-opening rejections and throws via onError instead of failing silently', async () => {
    const starts: string[] = []
    const errors: Array<{ message: string; url: string }> = []
    const failingHandler = createTerminalWebLinkHandler({
      isMac: true,
      openUrl: async () => {
        throw new Error('Browser launch failed')
      },
      onOpenStart: (url) => starts.push(url),
      onError: (cause, url) => {
        errors.push({
          message: cause instanceof Error ? cause.message : String(cause),
          url,
        })
      },
    })

    failingHandler(
      { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      'https://velab.si/help',
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(starts).toEqual(['https://velab.si/help'])
    expect(errors).toEqual([
      { message: 'Browser launch failed', url: 'https://velab.si/help' },
    ])
  })
})

describe('terminal-find-bar', () => {
  test('formats match counters accurately including empty, zero, active index, and limit cap', () => {
    expect(
      formatTerminalFindCounter({
        query: '',
        resultIndex: -1,
        resultCount: 0,
        hasSearched: true,
      }),
    ).toBe('')
    expect(
      formatTerminalFindCounter({
        query: 'err',
        resultIndex: -1,
        resultCount: 0,
        hasSearched: false,
      }),
    ).toBe('')
    expect(
      formatTerminalFindCounter({
        query: 'err',
        resultIndex: -1,
        resultCount: 0,
        hasSearched: true,
      }),
    ).toBe('0 / 0')
    expect(
      formatTerminalFindCounter({
        query: 'err',
        resultIndex: 1,
        resultCount: 4,
        hasSearched: true,
      }),
    ).toBe('2 / 4')
    expect(
      formatTerminalFindCounter({
        query: 'a',
        resultIndex: -1,
        resultCount: TERMINAL_FIND_HIGHLIGHT_LIMIT,
        hasSearched: true,
      }),
    ).toBe(`${TERMINAL_FIND_HIGHLIGHT_LIMIT}+`)
  })

  test('renders adaptive light/dark find bar markup and disables nav when no matches exist', () => {
    const lightSurface = {
      raisedBackground: '#ececeb',
      borderColor: '#d9d9d7',
      foreground: '#1c2423',
      mutedForeground: '#6b7270',
      isLight: true,
    }
    const noop = () => {}

    expect(
      renderToStaticMarkup(
        createElement(TerminalFindBar, {
          open: false,
          focusSeq: 0,
          query: '',
          resultIndex: -1,
          resultCount: 0,
          hasSearched: false,
          surface: lightSurface,
          onQueryChange: noop,
          onFindNext: noop,
          onFindPrevious: noop,
          onClose: noop,
        }),
      ),
    ).toBe('')

    const withMatches = renderToStaticMarkup(
      createElement(TerminalFindBar, {
        open: true,
        focusSeq: 1,
        query: 'error',
        resultIndex: 1,
        resultCount: 7,
        hasSearched: true,
        surface: lightSurface,
        isMac: true,
        onQueryChange: noop,
        onFindNext: noop,
        onFindPrevious: noop,
        onClose: noop,
      }),
    )
    expect(withMatches).toContain('aria-label="Find in terminal"')
    expect(withMatches).toContain('data-terminal-light="true"')
    expect(withMatches).toContain('2 / 7')
    expect(withMatches).not.toContain('disabled=""')

    const noMatches = renderToStaticMarkup(
      createElement(TerminalFindBar, {
        open: true,
        focusSeq: 1,
        query: 'missing',
        resultIndex: -1,
        resultCount: 0,
        hasSearched: true,
        surface: lightSurface,
        isMac: true,
        onQueryChange: noop,
        onFindNext: noop,
        onFindPrevious: noop,
        onClose: noop,
      }),
    )
    expect(noMatches).toContain('0 / 0')
    expect(noMatches).toContain('disabled=""')
  })
})

describe('terminal-viewport-helpers', () => {
  test('cursor-aware unfitted scroll helpers keep fresh/top-cursor shells at Row 1 while bottom-pinning full TUIs', () => {
    const makeTerm = (
      rows: number,
      cursorY: number,
      nonEmptyRows: number[],
    ) => {
      const filled = new Set(nonEmptyRows)
      return {
        rows,
        buffer: {
          active: {
            cursorY,
            viewportY: 0,
            getLine: (index: number) => ({
              translateToString: () => (filled.has(index) ? 'prompt' : ''),
            }),
          },
        },
      } as Parameters<typeof computeTerminalWrapFollowScrollTop>[1]
    }

    // 1. Fresh 120x40 shell with prompt on Row 1 (cursorY = 0): stays at scrollTop 0.
    const freshShell = makeTerm(40, 0, [0])
    const wrapTop = { scrollTop: 0, clientHeight: 500, scrollHeight: 880 }
    expect(computeTerminalWrapFollowScrollTop(wrapTop, freshShell)).toBe(0)
    expect(computeTerminalWrapCursorRevealScrollTop(wrapTop, freshShell)).toBe(
      0,
    )
    expect(isViewportWrapFollowing(wrapTop, freshShell)).toBe(true)

    // Typing on Row 1 when scrolled down to blank bottom brings Row 1 back into view.
    const wrapBlankBottom = {
      scrollTop: 380,
      clientHeight: 500,
      scrollHeight: 880,
    }
    expect(
      computeTerminalWrapCursorRevealScrollTop(wrapBlankBottom, freshShell),
    ).toBe(0)

    // 2. Full 188x51 bottom-anchored TUI (cursor on Row 50, content to Row 51): pins to bottom.
    const fullTui = makeTerm(51, 49, [0, 49, 50])
    const wrapScrolledUp = {
      scrollTop: 24,
      clientHeight: 500,
      scrollHeight: 1122,
    }
    expect(computeTerminalWrapFollowScrollTop(wrapScrolledUp, fullTui)).toBe(
      622,
    )
    expect(isViewportWrapFollowing(wrapScrolledUp, fullTui)).toBe(false)
    expect(
      computeTerminalWrapCursorRevealScrollTop(wrapScrolledUp, fullTui),
    ).toBe(622)

    // 3. Top-cursor TUI (e.g. vim with cursor on Row 2 and status bar on Row 51): never hides cursor.
    const vimTop = makeTerm(51, 1, [0, 1, 50])
    expect(computeTerminalWrapFollowScrollTop(wrapTop, vimTop)).toBe(0)
    expect(computeTerminalWrapCursorRevealScrollTop(wrapTop, vimTop)).toBe(0)
  })

  test('isViewportWrapAtBottom tracks bottom proximity and non-overflowing wrappers', () => {
    expect(
      isViewportWrapAtBottom({
        scrollTop: 0,
        clientHeight: 500,
        scrollHeight: 500,
      }),
    ).toBe(true)
    expect(
      isViewportWrapAtBottom({
        scrollTop: 494,
        clientHeight: 500,
        scrollHeight: 1000,
      }),
    ).toBe(true)
    expect(
      isViewportWrapAtBottom({
        scrollTop: 420,
        clientHeight: 500,
        scrollHeight: 1000,
      }),
    ).toBe(false)
  })

  test('computeShrinkToFitFontSize fits wide PTYs without zooming up, handles 1x/2x dpr snapping, and clamps to readable floor', () => {
    // Wide 188-col PTY at 16px in a 1434px Retina pane shrinks to fit cleanly without horizontal overflow.
    const retina188 = computeShrinkToFitFontSize({
      availableWidthPx: 1434,
      cols: 188,
      baseFontSize: 16,
      advanceRatio: 0.6,
      devicePixelRatio: 2,
    })
    expect(retina188).toBe(12.5)
    expect((Math.ceil(retina188 * 0.6 * 2) / 2) * 188).toBeLessThanOrEqual(1432)

    // Non-Retina (1x) snapping guarantees cellWidth * cols <= availableWidth - 2.
    const nonRetina188 = computeShrinkToFitFontSize({
      availableWidthPx: 1434,
      cols: 188,
      baseFontSize: 16,
      advanceRatio: 0.6,
      devicePixelRatio: 1,
    })
    expect(nonRetina188).toBe(11.5)
    expect(Math.ceil(nonRetina188 * 0.6) * 188).toBeLessThanOrEqual(1432)

    // Narrow 120-col PTY already fits inside 1434px -> stays 1:1 at baseFontSize (never zooms up).
    expect(
      computeShrinkToFitFontSize({
        availableWidthPx: 1434,
        cols: 120,
        baseFontSize: 16,
        advanceRatio: 0.6,
        devicePixelRatio: 2,
      }),
    ).toBe(16)

    // Impossibly narrow pane clamps at MIN_TERMINAL_SHRINK_FONT_SIZE instead of becoming microscopic.
    expect(
      computeShrinkToFitFontSize({
        availableWidthPx: 400,
        cols: 188,
        baseFontSize: 16,
        advanceRatio: 0.6,
        devicePixelRatio: 2,
      }),
    ).toBe(MIN_TERMINAL_SHRINK_FONT_SIZE)

    expect(formatTerminalFontSize(13)).toBe('13')
    expect(formatTerminalFontSize(12.5)).toBe('12.5')
    expect(formatTerminalFontSize(12.25)).toBe('12.25')
  })

  test('isPointerOnViewportScrollbar detects both classic and macOS overlay vertical/horizontal scrollbars', () => {
    // Classic scrollbar gutter: clientWidth < rect.width and clientHeight < rect.height.
    const classic = {
      rect: { left: 100, top: 50, width: 600, height: 400 },
      clientWidth: 590,
      clientHeight: 390,
      scrollWidth: 1200,
      scrollHeight: 900,
    }
    expect(isPointerOnViewportScrollbar(classic, 695, 200)).toBe(true)
    expect(isPointerOnViewportScrollbar(classic, 300, 445)).toBe(true)
    expect(isPointerOnViewportScrollbar(classic, 300, 200)).toBe(false)

    // macOS overlay scrollbars: client size equals rect size while overflowing.
    const overlay = {
      rect: { left: 100, top: 50, width: 600, height: 400 },
      clientWidth: 600,
      clientHeight: 400,
      scrollWidth: 1200,
      scrollHeight: 900,
    }
    expect(isPointerOnViewportScrollbar(overlay, 692, 200)).toBe(true)
    expect(isPointerOnViewportScrollbar(overlay, 300, 442)).toBe(true)
    expect(isPointerOnViewportScrollbar(overlay, 300, 200)).toBe(false)

    // Non-overflowing overlay container never blocks interior clicks near edges.
    const fitting = {
      rect: { left: 100, top: 50, width: 600, height: 400 },
      clientWidth: 600,
      clientHeight: 400,
      scrollWidth: 600,
      scrollHeight: 400,
    }
    expect(isPointerOnViewportScrollbar(fitting, 692, 200)).toBe(false)
    expect(isPointerOnViewportScrollbar(fitting, 300, 442)).toBe(false)
  })

  test('captureTerminalScrollSnapshot and restoreTerminalScrollOnShow preserve scrolled-up and bottom-pinned states', () => {
    const calls: string[] = []
    const term = {
      rows: 30,
      buffer: { active: { baseY: 80, viewportY: 32 } },
      refresh: (start: number, end: number) =>
        calls.push(`refresh:${start}-${end}`),
      scrollToBottom: () => calls.push('scrollToBottom'),
      scrollToLine: (line: number) => calls.push(`scrollToLine:${line}`),
      focus: () => calls.push('focus'),
    }
    const wrap = { scrollTop: 140, scrollLeft: 64 }
    const snapshot = captureTerminalScrollSnapshot(term, wrap, false)
    expect(snapshot).toEqual({
      atBottom: false,
      viewportY: 32,
      wrapScrollTop: 140,
      wrapScrollLeft: 64,
      wrapAtBottom: false,
    })

    // Returning unfocused & unfitted preserves exact viewportY and wrap scroll offsets without yanking to bottom.
    const stick = { current: true }
    const prog = { current: null as number | null }
    wrap.scrollTop = 0
    wrap.scrollLeft = 0
    restoreTerminalScrollOnShow({
      term,
      wrap,
      saved: snapshot,
      autoFocus: false,
      fitted: false,
      stickWrapToBottom: stick,
      programmaticWrapScrollTop: prog,
      focusTerminal: () => calls.push('focusTerminal'),
      fitInteractive: () => calls.push('fitInteractive'),
      scheduleWrapBottomScroll: () => calls.push('wrapBottom'),
      scheduleSyncLayout: () => calls.push('sync'),
    })
    expect(calls).toEqual(['refresh:0-29', 'scrollToLine:32', 'sync'])
    expect(stick.current).toBe(false)
    expect(prog.current).toBe(140)
    expect(wrap).toEqual({ scrollTop: 140, scrollLeft: 64 })

    // When keep-alive preserved wrap.scrollTop already, do not leave a stale programmatic sentinel.
    calls.length = 0
    restoreTerminalScrollOnShow({
      term,
      wrap,
      saved: snapshot,
      autoFocus: false,
      fitted: false,
      stickWrapToBottom: stick,
      programmaticWrapScrollTop: prog,
      focusTerminal: () => calls.push('focusTerminal'),
      fitInteractive: () => calls.push('fitInteractive'),
      scheduleWrapBottomScroll: () => calls.push('wrapBottom'),
      scheduleSyncLayout: () => calls.push('sync'),
    })
    expect(prog.current).toBeNull()

    // Returning with autoFocus while unfitted focuses without calling fitInteractive and preserves wrap scroll + viewportY.
    calls.length = 0
    restoreTerminalScrollOnShow({
      term,
      wrap,
      saved: snapshot,
      autoFocus: true,
      fitted: false,
      stickWrapToBottom: stick,
      programmaticWrapScrollTop: prog,
      focusTerminal: () => calls.push('focusTerminal'),
      fitInteractive: () => calls.push('fitInteractive'),
      scheduleWrapBottomScroll: () => calls.push('wrapBottom'),
      scheduleSyncLayout: () => calls.push('sync'),
    })
    expect(calls).toEqual([
      'refresh:0-29',
      'scrollToLine:32',
      'sync',
      'focusTerminal',
    ])

    // Returning while fitted calls fitInteractive without touching unfocused wrapper scroll.
    calls.length = 0
    restoreTerminalScrollOnShow({
      term,
      wrap,
      saved: snapshot,
      autoFocus: true,
      fitted: true,
      stickWrapToBottom: stick,
      programmaticWrapScrollTop: prog,
      focusTerminal: () => calls.push('focusTerminal'),
      fitInteractive: () => calls.push('fitInteractive'),
      scheduleWrapBottomScroll: () => calls.push('wrapBottom'),
      scheduleSyncLayout: () => calls.push('sync'),
    })
    expect(calls).toEqual([
      'refresh:0-29',
      'fitInteractive',
      'scrollToLine:32',
      'focusTerminal',
    ])

    // Bottom-pinned unfitted return schedules bottom wrap scroll cleanly.
    calls.length = 0
    const bottomTerm = {
      ...term,
      buffer: { active: { baseY: 80, viewportY: 80 } },
    }
    const bottomSnap = captureTerminalScrollSnapshot(bottomTerm, wrap, true)
    restoreTerminalScrollOnShow({
      term: bottomTerm,
      wrap,
      saved: bottomSnap,
      autoFocus: false,
      fitted: false,
      stickWrapToBottom: stick,
      programmaticWrapScrollTop: prog,
      focusTerminal: () => calls.push('focusTerminal'),
      fitInteractive: () => calls.push('fitInteractive'),
      scheduleWrapBottomScroll: () => calls.push('wrapBottom'),
      scheduleSyncLayout: () => calls.push('sync'),
    })
    expect(calls).toEqual([
      'refresh:0-29',
      'scrollToBottom',
      'wrapBottom',
      'sync',
    ])
    expect(stick.current).toBe(true)
  })

  test('waitForTerminalAttachReady waits within deadline, falls back on timeout/error, and cancels cleanly', async () => {
    const fakeSnap: TerminalProfileSnapshot = {
      configuredApp: 'auto',
      appearanceMode: 'system',
      detectedDefaultApp: { id: 'kaku', name: 'Kaku', installed: true },
      resolvedApp: { id: 'kaku', name: 'Kaku', installed: true },
      resolutionSource: 'launchservices',
      installedApps: [{ id: 'kaku', name: 'Kaku', installed: true }],
      profile: null,
    }

    // Fast resolution within deadline returns the loaded snapshot and fontsReady: true.
    const fast = waitForTerminalAttachReady({
      getSnapshot: () => null,
      loadProfile: async () => fakeSnap,
      fontsReady: Promise.resolve(),
      fontsLoaded: false,
      profileTimeoutMs: 100,
      fontsTimeoutMs: 100,
    })
    expect(await fast.promise).toEqual({ snapshot: fakeSnap, fontsReady: true })

    // Never-resolving profile and fonts fall back cleanly at their bounded deadlines.
    const timedOut = waitForTerminalAttachReady({
      getSnapshot: () => null,
      loadProfile: () => new Promise<TerminalProfileSnapshot | null>(() => {}),
      fontsReady: new Promise<void>(() => {}),
      fontsLoaded: false,
      profileTimeoutMs: 15,
      fontsTimeoutMs: 15,
    })
    expect(await timedOut.promise).toEqual({
      snapshot: null,
      fontsReady: false,
    })

    // Cancelling an in-flight wait resolves immediately with fallback and clears timers.
    const cancelled = waitForTerminalAttachReady({
      getSnapshot: () => null,
      loadProfile: () => new Promise<TerminalProfileSnapshot | null>(() => {}),
      fontsReady: new Promise<void>(() => {}),
      fontsLoaded: false,
      profileTimeoutMs: 5_000,
      fontsTimeoutMs: 5_000,
    })
    cancelled.cancel()
    expect(await cancelled.promise).toEqual({
      snapshot: null,
      fontsReady: false,
    })

    // Rejected promises resolve safely to fallback without unhandled rejections.
    const rejected = raceWithTimeout(
      Promise.reject(new Error('ipc down')),
      100,
      'fallback',
    )
    expect(await rejected.promise).toBe('fallback')

    // Bundled font loader wait resolves before attach within deadline and tolerates timeout/error.
    const withBundled = waitForTerminalAttachReady({
      getSnapshot: () => fakeSnap,
      loadProfile: async () => fakeSnap,
      loadBundledFonts: async () => true,
      fontsReady: Promise.resolve(),
      fontsLoaded: true,
      fontsTimeoutMs: 100,
    })
    expect(await withBundled.promise).toEqual({
      snapshot: fakeSnap,
      fontsReady: true,
      bundledFontsLoaded: true,
    })

    const bundledTimeout = waitForTerminalAttachReady({
      getSnapshot: () => fakeSnap,
      loadProfile: async () => fakeSnap,
      loadBundledFonts: () => new Promise<boolean>(() => {}),
      fontsLoaded: true,
      fontsTimeoutMs: 15,
    })
    expect(await bundledTimeout.promise).toEqual({
      snapshot: fakeSnap,
      fontsReady: true,
      bundledFontsLoaded: false,
    })
  })
})

describe('terminal-fonts and Kaku weight/metric parity', () => {
  test('resolveTerminalFontWeights and resolveTerminalAppearance match Kaku Light (500/600) and Dark (400/500) + ligature toggle', () => {
    const kaku = makeKakuProfile({
      fontSize: 16,
      lineHeight: 1.28,
      lightFontWeight: 500,
      lightFontWeightBold: 600,
      darkFontWeight: 400,
      darkFontWeightBold: 500,
      fontLigatures: false,
    })
    const snapshot = makeSnapshot(kaku, 'system')

    const light = resolveTerminalAppearance({
      snapshot,
      themeMode: 'light',
    })
    expect(light.fontSize).toBe(16)
    expect(light.lineHeight).toBe(1.28)
    expect(light.fontWeight).toBe(500)
    expect(light.fontWeightBold).toBe(600)
    expect(light.fontLigatures).toBe(false)

    const dark = resolveTerminalAppearance({
      snapshot,
      themeMode: 'dark',
    })
    expect(dark.fontSize).toBe(16)
    expect(dark.lineHeight).toBe(1.28)
    expect(dark.fontWeight).toBe(400)
    expect(dark.fontWeightBold).toBe(500)
    expect(dark.fontLigatures).toBe(false)

    // Forced static light palette under dark OS still uses light weights (polarity from surface).
    const forcedLight = resolveTerminalAppearance({
      snapshot: makeSnapshot(
        makeKakuProfile({
          palette: KAKU_LIGHT_PALETTE,
          lightPalette: undefined,
          darkPalette: undefined,
          lightFontWeight: 500,
          lightFontWeightBold: 600,
          darkFontWeight: 400,
          darkFontWeightBold: 500,
        }),
        'system',
      ),
      themeMode: 'dark',
    })
    expect(forcedLight.surface.isLight).toBe(true)
    expect(forcedLight.fontWeight).toBe(500)
    expect(forcedLight.fontWeightBold).toBe(600)

    // Vela appearance mode resets weights to standard defaults and keeps ligatures enabled.
    const velaMode = resolveTerminalAppearance({
      snapshot,
      appearanceMode: 'vela',
      themeMode: 'light',
    })
    expect(velaMode.fontWeight).toBe(DEFAULT_TERMINAL_FONT_WEIGHT)
    expect(velaMode.fontWeightBold).toBe(DEFAULT_TERMINAL_FONT_WEIGHT_BOLD)
    expect(velaMode.fontLigatures).toBe(true)

    // Out-of-range weights fall back safely.
    expect(
      resolveTerminalFontWeights(
        makeKakuProfile({ fontWeight: 50, fontWeightBold: 1500 }),
        false,
      ),
    ).toEqual({
      fontWeight: DEFAULT_TERMINAL_FONT_WEIGHT,
      fontWeightBold: DEFAULT_TERMINAL_FONT_WEIGHT_BOLD,
    })
  })

  test('createTerminalBundledFontLoader deduplicates concurrent calls, reports IPC/face errors, avoids caching all-face failures, and retries cleanly', async () => {
    let fetchCalls = 0
    let mode: 'ipc-error' | 'all-faces-fail' | 'partial-success' = 'ipc-error'
    const reportedErrors: string[] = []
    const registered: Array<{
      family: string
      weight: string
      style: string
      byteLength: number
    }> = []

    const loader = createTerminalBundledFontLoader({
      onError: (message) => {
        reportedErrors.push(message)
      },
      fetchFonts: async (appId) => {
        fetchCalls += 1
        if (mode === 'ipc-error') throw new Error('transient ipc failure')
        if (appId === 'terminal') return []
        if (mode === 'all-faces-fail') {
          return [
            {
              family: 'Broken Font',
              weight: '400',
              style: 'normal',
              data: new Uint8Array([9]),
            },
          ]
        }
        return [
          {
            family: 'JetBrains Mono',
            weight: '500',
            style: 'normal',
            data: new Uint8Array([1, 2, 3]),
          },
          {
            family: 'Broken Font',
            weight: '400',
            style: 'normal',
            data: new Uint8Array([9]),
          },
        ]
      },
      createFontFace: (family, source, descriptors) => {
        const bytes = source as Uint8Array
        const face: FontFaceLike = {
          async load() {
            if (family === 'Broken Font') {
              throw new Error('corrupt glyph table')
            }
            return face
          },
        }
        return {
          async load() {
            const loaded = await face.load()
            ;(loaded as FontFaceLike & { __meta?: unknown }).__meta = {
              family,
              weight: descriptors.weight,
              style: descriptors.style,
              byteLength: bytes.byteLength,
            }
            return loaded
          },
        }
      },
      getFontSet: () => ({
        add(face) {
          const meta = (
            face as FontFaceLike & {
              __meta?: {
                family: string
                weight: string
                style: string
                byteLength: number
              }
            }
          ).__meta
          if (meta) registered.push(meta)
        },
      }),
    })

    // 1. Transient IPC failure reports actionable error and stays unsettled so retries work.
    expect(await loader.ensureLoaded('kaku')).toBe(false)
    expect(loader.isSettled('kaku')).toBe(false)
    expect(fetchCalls).toBe(1)
    expect(reportedErrors.at(-1)).toContain('transient ipc failure')

    // 2. When faces exist but ALL fail to register, report each error and do NOT permanently cache failure.
    mode = 'all-faces-fail'
    expect(await loader.ensureLoaded('kaku')).toBe(false)
    expect(loader.isSettled('kaku')).toBe(false)
    expect(fetchCalls).toBe(2)
    expect(reportedErrors.at(-1)).toContain('Broken Font')
    expect(reportedErrors.at(-1)).toContain('corrupt glyph table')

    // 3. Concurrent retry deduplicates into one IPC fetch, reports partial failure, and caches success.
    mode = 'partial-success'
    const [a, b] = await Promise.all([
      loader.ensureLoaded('kaku'),
      loader.ensureLoaded('kaku'),
    ])
    expect(a).toBe(true)
    expect(b).toBe(true)
    expect(loader.isSettled('kaku')).toBe(true)
    expect(fetchCalls).toBe(3)
    expect(registered).toEqual([
      {
        family: 'JetBrains Mono',
        weight: '500',
        style: 'normal',
        byteLength: 3,
      },
    ])
    expect(reportedErrors).toHaveLength(3)

    // 4. Subsequent calls hit the cache with zero extra IPC.
    expect(await loader.ensureLoaded('kaku')).toBe(true)
    expect(fetchCalls).toBe(3)

    // 5. Apps with zero bundled fonts settle as false cleanly with no error reported.
    expect(await loader.ensureLoaded('terminal')).toBe(false)
    expect(loader.isSettled('terminal')).toBe(true)
    expect(await loader.ensureLoaded('terminal')).toBe(false)
    expect(fetchCalls).toBe(4)
    expect(reportedErrors).toHaveLength(3)
  })

  test('refreshTerminalFontMetrics toggles identical fontFamily so xterm OptionsService triggers CharSizeService re-measure', () => {
    const writes: string[] = []
    let current = '"JetBrains Mono", monospace'
    const fakeTerm = {
      options: {
        get fontFamily() {
          return current
        },
        set fontFamily(next: string | undefined) {
          if (next !== undefined && next !== current) {
            current = next
            writes.push(next)
          }
        },
      },
    }

    refreshTerminalFontMetrics(fakeTerm, '"JetBrains Mono", monospace')
    expect(writes).toEqual([
      '"JetBrains Mono", monospace ',
      '"JetBrains Mono", monospace',
    ])
    expect(fakeTerm.options.fontFamily).toBe('"JetBrains Mono", monospace')
  })
})
