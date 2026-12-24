import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeSettingsState } from '@glows777/vela'
import {
  applyDesktopPreferences,
  type ExternalAppRunner,
  openFolderInExternalApp,
  partitionExtraOpenFolderRoots,
  tryHandleLocalRequest,
  validateAllowedExistingDirectory,
} from '../src/main/desktop-maintenance.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  detectInstalledNerdFont,
  detectTerminalApps,
  extractLaunchServicesTerminalBundleId,
} from '../src/main/terminal-profile/detect.ts'
import {
  loadAppBundledFonts,
  parseBundledFontFilename,
} from '../src/main/terminal-profile/fonts.ts'
import {
  resolveTerminalBundledFonts,
  resolveTerminalProfileSnapshot,
} from '../src/main/terminal-profile/index.ts'
import {
  parseKakuConfig,
  parseWezTermConfig,
  stripLuaComments,
} from '../src/main/terminal-profile/parsers-lua.ts'
import {
  parseITerm2Plist,
  parseTerminalAppPlist,
} from '../src/main/terminal-profile/parsers-macos.ts'
import {
  parseAlacrittyConfig,
  parseGhosttyConfig,
  parseKittyConfig,
} from '../src/main/terminal-profile/parsers-text.ts'
import {
  type PlistValue,
  parseXmlPlist,
} from '../src/main/terminal-profile/plist.ts'
import {
  beginTerminalPrefSave,
  finishTerminalPrefSave,
} from '../src/renderer/store-snapshot.ts'
import {
  ensureTerminalProfile,
  formatTerminalProfileSummary,
  resolveExternalTerminalName,
} from '../src/renderer/terminal-profile-store.ts'
import type { AppInfo, TerminalProfileSnapshot } from '../src/shared/bridge.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeFakeMacFs(appNames: readonly string[]) {
  const root = makeTempDir('vela-term-mac-')
  const appsDir = join(root, 'Applications')
  const home = join(root, 'home')
  const fontsDir = join(home, 'Library', 'Fonts')
  mkdirSync(appsDir, { recursive: true })
  mkdirSync(fontsDir, { recursive: true })
  for (const appName of appNames) {
    mkdirSync(join(appsDir, appName), { recursive: true })
  }
  return { root, appsDir, home, fontsDir }
}

const TEST_APP_INFO: AppInfo = {
  name: 'Vela',
  version: '0.14.16',
  sdkVersion: '0.14.16',
  description: 'Test',
  copyright: '',
  license: 'MIT',
  homepage: 'https://velab.si',
  repository: 'https://github.com/glows777/Vela',
  electron: '45.0.0',
  chrome: '130.0.0',
  node: '22.0.0',
  platform: 'darwin',
  arch: 'arm64',
}

describe('terminal detection (macOS LaunchServices / env / Linux)', () => {
  test('resolves macOS preference -> LaunchServices shell-script/.command -> $TERM_PROGRAM -> Terminal.app', async () => {
    const { appsDir, home } = makeFakeMacFs([
      'Kaku.app',
      'Ghostty.app',
      'iTerm.app',
      'Terminal.app',
    ])

    // 1. LaunchServices `com.apple.terminal.shell-script` wins over `$TERM_PROGRAM`.
    const lsShellPlist: PlistValue = {
      LSHandlers: [
        {
          LSHandlerContentType: 'com.apple.terminal.shell-script',
          LSHandlerRoleAll: 'fun.tw93.kaku',
        },
      ],
    }
    const viaLs = await detectTerminalApps('auto', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: { TERM_PROGRAM: 'ghostty' },
      readPlistFile: async () => lsShellPlist,
    })
    expect(viaLs.resolvedApp.id).toBe('kaku')
    expect(viaLs.resolvedApp.bundleId).toBe('fun.tw93.kaku')
    expect(viaLs.resolutionSource).toBe('launchservices')
    expect(viaLs.installedApps.map((a) => a.id)).toEqual([
      'kaku',
      'ghostty',
      'iterm2',
      'terminal',
    ])

    // 2. Explicit preference overrides LaunchServices while preserving `detectedDefaultApp`.
    const viaPref = await detectTerminalApps('ghostty', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: {},
      readPlistFile: async () => lsShellPlist,
    })
    expect(viaPref.resolvedApp.id).toBe('ghostty')
    expect(viaPref.resolutionSource).toBe('preference')
    expect(viaPref.detectedDefaultApp.id).toBe('kaku')

    // 3. Uninstalled preference falls back cleanly to LaunchServices default.
    const viaMissingPref = await detectTerminalApps('wezterm', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: {},
      readPlistFile: async () => lsShellPlist,
    })
    expect(viaMissingPref.resolvedApp.id).toBe('kaku')
    expect(viaMissingPref.resolutionSource).toBe('launchservices')

    // 4. `.command` handler works when `shell-script` is absent.
    const lsCommandPlist: PlistValue = {
      LSHandlers: [
        {
          LSHandlerContentTag: 'command',
          LSHandlerContentTagClass: 'public.filename-extension',
          LSHandlerRoleAll: 'com.mitchellh.ghostty',
        },
      ],
    }
    expect(extractLaunchServicesTerminalBundleId(lsCommandPlist)).toBe(
      'com.mitchellh.ghostty',
    )
    const viaCmd = await detectTerminalApps('auto', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: {},
      readPlistFile: async () => lsCommandPlist,
    })
    expect(viaCmd.resolvedApp.id).toBe('ghostty')
    expect(viaCmd.resolutionSource).toBe('launchservices')

    // 5. Unknown/non-allowlisted LaunchServices bundle ID is ignored; falls through to `$TERM_PROGRAM`.
    const viaEnv = await detectTerminalApps('auto', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: { TERM_PROGRAM: 'iTerm.app' },
      readPlistFile: async () => ({
        LSHandlers: [
          {
            LSHandlerContentType: 'com.apple.terminal.shell-script',
            LSHandlerRoleAll: 'com.evil.untrusted',
          },
        ],
      }),
    })
    expect(viaEnv.resolvedApp.id).toBe('iterm2')
    expect(viaEnv.resolutionSource).toBe('env')

    // 6. Falls back to Terminal.app when neither LaunchServices nor `$TERM_PROGRAM` matches.
    const viaFallback = await detectTerminalApps('auto', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: {},
      readPlistFile: async () => ({ LSHandlers: [] }),
    })
    expect(viaFallback.resolvedApp.id).toBe('terminal')
    expect(viaFallback.resolutionSource).toBe('fallback')
  })

  test('resolves Linux $TERMINAL -> xdg-terminals.list -> allowlist fallback', async () => {
    const root = makeTempDir('vela-term-linux-')
    const home = join(root, 'home')
    const cfgDir = join(home, '.config')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(
      join(cfgDir, 'xdg-terminals.list'),
      '# default terminal\ncom.mitchellh.ghostty.desktop\n',
    )
    const fakeBins: Record<string, string> = {
      ghostty: '/usr/bin/ghostty',
      kitty: '/usr/bin/kitty',
      xterm: '/usr/bin/xterm',
    }
    const findExecutableOnPath = (bin: string) => fakeBins[bin]

    const viaEnv = await detectTerminalApps('auto', {
      platform: 'linux',
      home,
      env: { TERMINAL: '/usr/bin/kitty' },
      findExecutableOnPath,
    })
    expect(viaEnv.resolvedApp.id).toBe('kitty')
    expect(viaEnv.resolutionSource).toBe('env')

    const viaXdg = await detectTerminalApps('auto', {
      platform: 'linux',
      home,
      env: {},
      findExecutableOnPath,
    })
    expect(viaXdg.resolvedApp.id).toBe('ghostty')
    expect(viaXdg.resolutionSource).toBe('xdg')
  })

  test('detects installed Nerd Font symbols statically from injected font directories', () => {
    const dir = makeTempDir('vela-fonts-')
    expect(detectInstalledNerdFont({ fontDirs: [dir] })).toBeUndefined()

    writeFileSync(join(dir, 'SymbolsNerdFontMono-Regular.ttf'), '')
    expect(detectInstalledNerdFont({ fontDirs: [dir] })).toBe(
      'Symbols Nerd Font Mono',
    )

    const dir2 = makeTempDir('vela-fonts-2-')
    writeFileSync(join(dir2, 'JetBrainsMonoNerdFont-Regular.ttf'), '')
    expect(detectInstalledNerdFont({ fontDirs: [dir2] })).toBe(
      'JetBrainsMono Nerd Font',
    )
  })
})

describe('static read-only terminal config parsers', () => {
  test('Kaku Lua parser inherits Kaku Light/Dark adaptive palettes, fonts, cursor, Option-as-Meta, and never executes Lua', () => {
    const sentinel = join(makeTempDir('vela-kaku-sec-'), 'pwned')
    const userLua = `
      -- Malicious code that MUST never execute:
      os.execute('touch ${sentinel}')
      -- config.color_scheme = 'Dracula'
      --[[
        config.font_size = 99
      ]]
      config.font = wezterm.font_with_fallback({
        { family = 'Maple Mono', weight = 'Medium' },
        'PingFang SC',
      })
      config.font_size = 15
      config.line_height = 1.32
      config.default_cursor_style = 'BlinkingBar'
      config.scrollback_lines = 12000
      config.color_scheme = wezterm.gui.get_appearance():find('Dark') and 'Kaku Dark' or 'Kaku Light'
      config.send_composed_key_when_left_alt_is_pressed = false
      config.send_composed_key_when_right_alt_is_pressed = true
    `
    expect(stripLuaComments(userLua)).not.toContain('Dracula')
    expect(stripLuaComments(userLua)).not.toContain('99')

    const parsed = parseKakuConfig({
      userConfig: { path: '/fixture/kaku.lua', content: userLua },
    })
    expect(existsSync(sentinel)).toBe(false)
    expect(parsed.sourceAppId).toBe('kaku')
    expect(parsed.fontFamilies).toEqual(['Maple Mono', 'PingFang SC'])
    expect(parsed.fontSize).toBe(15)
    expect(parsed.lineHeight).toBe(1.32)
    expect(parsed.cursorStyle).toBe('bar')
    expect(parsed.cursorBlink).toBe(true)
    expect(parsed.scrollback).toBe(12_000)
    expect(parsed.optionAsMeta).toBe('left')
    expect(parsed.colorSchemeName).toBe('Kaku Light / Kaku Dark')
    expect(parsed.lightPalette?.background).toBe('#fffcf0')
    expect(parsed.lightPalette?.foreground).toBe('#100f0f')
    expect(parsed.darkPalette?.background).toBe('#15141b')
    expect(parsed.darkPalette?.cursor).toBe('#8e6ad9')
    expect(parsed.darkPalette?.brightBlue).toBe('#90c9e6')
    expect(parsed.palette).toBeUndefined()

    // Explicit static user scheme switches off adaptive palettes and merges `config.colors`.
    const staticOverride = parseKakuConfig({
      userConfig: {
        path: '/fixture/kaku-light.lua',
        content: `
          config.color_scheme = 'Kaku Light'
          config.colors = { background = '#FAF8EE' }
          config.send_composed_key_when_right_alt_is_pressed = false
        `,
      },
    })
    expect(staticOverride.colorSchemeName).toBe('Kaku Light')
    expect(staticOverride.palette?.background).toBe('#faf8ee')
    expect(staticOverride.palette?.red).toBe('#af3029')
    expect(staticOverride.lightPalette).toBeUndefined()
    expect(staticOverride.darkPalette).toBeUndefined()
    expect(staticOverride.optionAsMeta).toBe('both')
  })

  test('WezTerm Lua parser handles adaptive appearance, custom color_schemes, and static table return', () => {
    const lua = `
      local wezterm = require 'wezterm'
      local function scheme_for_appearance(appearance)
        if appearance:find 'Dark' then
          return 'Tokyo Night'
        else
          return 'Tokyo Night Day'
        end
      end
      return {
        font = wezterm.font('JetBrains Mono'),
        font_size = 13.5,
        default_cursor_style = 'SteadyUnderline',
        scrollback_lines = 8000,
        color_scheme = scheme_for_appearance(wezterm.gui.get_appearance()),
        send_composed_key_when_left_alt_is_pressed = true,
        send_composed_key_when_right_alt_is_pressed = true,
      }
    `
    const parsed = parseWezTermConfig({
      path: '/fixture/wezterm.lua',
      content: lua,
    })
    expect(parsed.fontFamilies).toEqual(['JetBrains Mono'])
    expect(parsed.fontSize).toBe(13.5)
    expect(parsed.cursorStyle).toBe('underline')
    expect(parsed.cursorBlink).toBe(false)
    expect(parsed.scrollback).toBe(8000)
    expect(parsed.optionAsMeta).toBe('none')
    expect(parsed.lightPalette?.background).toBe('#e1e2e7')
    expect(parsed.darkPalette?.background).toBe('#1a1b26')

    // Direct `if ... get_appearance():find('Dark') then config.color_scheme = ... else ... end`
    // must keep BOTH lightPalette and darkPalette instead of freezing on the `else` scheme.
    const ifElseWezTerm = parseWezTermConfig({
      path: '/fixture/wezterm-ifelse.lua',
      content: `
        local wezterm = require 'wezterm'
        local config = wezterm.config_builder()
        if wezterm.gui.get_appearance():find('Dark') then
          config.color_scheme = 'Catppuccin Mocha'
        else
          config.color_scheme = 'Catppuccin Latte'
        end
        return config
      `,
    })
    expect(ifElseWezTerm.palette).toBeUndefined()
    expect(ifElseWezTerm.colorSchemeName).toBe(
      'Catppuccin Latte / Catppuccin Mocha',
    )
    expect(ifElseWezTerm.darkPalette?.background).toBe('#1e1e2e')
    expect(ifElseWezTerm.lightPalette?.background).toBe('#eff1f5')

    // Same `if/else` adaptive scheme in Kaku user config preserves adaptive palettes.
    const ifElseKaku = parseKakuConfig({
      userConfig: {
        path: '/fixture/kaku-ifelse.lua',
        content: `
          if wezterm.gui.get_appearance():find('Dark') then
            config.color_scheme = 'Catppuccin Mocha'
          else
            config.color_scheme = 'Catppuccin Latte'
          end
        `,
      },
    })
    expect(ifElseKaku.palette).toBeUndefined()
    expect(ifElseKaku.colorSchemeName).toBe(
      'Catppuccin Latte / Catppuccin Mocha',
    )
    expect(ifElseKaku.darkPalette?.background).toBe('#1e1e2e')
    expect(ifElseKaku.lightPalette?.background).toBe('#eff1f5')
  })

  test('Kaku bundled parser ignores config.window_frame font/font_size IIFE and resolves local font fallback stack', () => {
    const bundledLua = `
      local function build_font_config(is_light)
        local font = wezterm.font_with_fallback({
          { family = 'JetBrains Mono', weight = 'Regular' },
          { family = 'PingFang SC', weight = 'Regular' },
          'Apple Symbols',
          'Apple Color Emoji',
        })
        local font_rules = {
          {
            intensity = 'Bold',
            font = wezterm.font({ family = 'Ignored Rule Font' }),
          },
        }
        return font, font_rules
      end
      do
        local font, font_rules = build_font_config(false)
        config.font = font
        config.font_rules = font_rules
      end
      config.font_size = get_font_size()
      config.line_height = 1.28
      config.window_frame = (function()
        return {
          font = wezterm.font({ family = 'JetBrains Mono', weight = 'Bold' }),
          font_size = 14.0,
        }
      end)()
    `
    const parsed = parseKakuConfig({
      bundledConfig: {
        path: '/Applications/Kaku.app/Contents/Resources/kaku.lua',
        content: bundledLua,
      },
    })
    expect(parsed.fontFamilies).toEqual([
      'JetBrains Mono',
      'PingFang SC',
      'Apple Symbols',
      'Apple Color Emoji',
    ])
    expect(parsed.fontSize).toBeUndefined()
    expect(parsed.lineHeight).toBe(1.28)
  })

  test('Ghostty parser handles adaptive themes, custom theme files, palette overrides, and path traversal guard', () => {
    const themeDir = makeTempDir('vela-ghostty-themes-')
    writeFileSync(
      join(themeDir, 'CustomWarm'),
      `
        background = #fffaf0
        foreground = #222222
        palette = 0=#111111
        palette = 1=#cc3333
      `,
    )
    const outsideFile = join(themeDir, '..', 'outside-secret')
    const config = `
      # Ghostty fixture
      font-family = Menlo
      font-family =
      font-family = JetBrains Mono
      font-family = PingFang SC
      font-size = 14
      adjust-cell-height = 20%
      theme = light:CustomWarm,dark:Catppuccin Mocha
      cursor-style = bar
      cursor-style-blink = false
      macos-option-as-alt = left
      cursor-color = #ff8800
      palette = 2=#22aa44
    `
    const parsed = parseGhosttyConfig({
      files: [{ path: '/fixture/ghostty/config', content: config }],
      themeDirs: [themeDir],
      readText: (p) => {
        if (p === join(themeDir, 'CustomWarm')) {
          return 'background = #fffaf0\nforeground = #222222\npalette = 1=#cc3333'
        }
        if (p === outsideFile) return 'background = #badbad'
        return null
      },
    })
    expect(parsed.fontFamilies).toEqual(['JetBrains Mono', 'PingFang SC'])
    expect(parsed.fontSize).toBe(14)
    expect(parsed.lineHeight).toBe(1.2)
    expect(parsed.cursorStyle).toBe('bar')
    expect(parsed.cursorBlink).toBe(false)
    expect(parsed.optionAsMeta).toBe('left')
    expect(parsed.lightPalette?.background).toBe('#fffaf0')
    expect(parsed.lightPalette?.green).toBe('#22aa44')
    expect(parsed.lightPalette?.cursor).toBe('#ff8800')
    expect(parsed.darkPalette?.background).toBe('#1e1e2e')
    expect(parsed.darkPalette?.cursor).toBe('#ff8800')

    // Path traversal theme name MUST NOT read outside themeDir.
    const traversal = parseGhosttyConfig({
      files: [
        {
          path: '/fixture/ghostty/config',
          content: 'theme = ../outside-secret',
        },
      ],
      themeDirs: [themeDir],
      readText: () => 'background = #badbad',
    })
    expect(traversal.palette).toBeUndefined()
  })

  test('iTerm2 plist parser resolves Default Bookmark Guid, fonts, sRGB colors, cursor, and Option keys', () => {
    const plist: PlistValue = {
      'Default Bookmark Guid': 'guid-main',
      'New Bookmarks': [
        { Guid: 'guid-other', Name: 'Ignored', 'Normal Font': 'Courier 10' },
        {
          Guid: 'guid-main',
          Name: 'Vela Custom',
          'Normal Font': 'JetBrainsMono-Regular 14',
          'Use Non-ASCII Font': true,
          'Non Ascii Font': 'PingFang SC 14',
          'Vertical Spacing': 1.15,
          'Cursor Type': 1,
          'Blinking Cursor': true,
          'Scrollback Lines': 15000,
          'Option Key Sends': 2,
          'Right Option Key Sends': 0,
          'Background Color': {
            'Red Component': 0.1,
            'Green Component': 0.12,
            'Blue Component': 0.15,
          },
          'Foreground Color': {
            'Red Component': 0.9,
            'Green Component': 0.9,
            'Blue Component': 0.88,
          },
          'Ansi 1 Color': {
            'Red Component': 1,
            'Green Component': 0,
            'Blue Component': 0,
          },
          'Ansi 12 Color': {
            'Red Component': 0.2,
            'Green Component': 0.6,
            'Blue Component': 1,
          },
        },
      ],
    }
    const parsed = parseITerm2Plist(
      plist,
      '/fixture/com.googlecode.iterm2.plist',
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.fontFamilies).toEqual(['JetBrains Mono', 'PingFang SC'])
    expect(parsed!.fontSize).toBe(14)
    expect(parsed!.lineHeight).toBe(1.15)
    expect(parsed!.cursorStyle).toBe('bar')
    expect(parsed!.cursorBlink).toBe(true)
    expect(parsed!.scrollback).toBe(15000)
    expect(parsed!.optionAsMeta).toBe('left')
    expect(parsed!.colorSchemeName).toBe('Vela Custom')
    expect(parsed!.palette?.background).toBe('#1a1f26')
    expect(parsed!.palette?.red).toBe('#ff0000')
    expect(parsed!.palette?.brightBlue).toBe('#3399ff')
  })

  test('Terminal.app XML1 + NSKeyedArchiver parser decodes Font, NSColor, cursor, and Option-as-Meta', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Default Window Settings</key>
  <string>Pro</string>
  <key>LastTerminalStartTime</key>
  <date>2026-12-11T03:12:27Z</date>
  <key>Window Settings</key>
  <dict>
    <key>Pro</key>
    <dict>
      <key>Font</key>
      <data>Rk9OVA==</data>
      <key>BackgroundColor</key>
      <data>Qkc=</data>
      <key>TextColor</key>
      <data>Rkc=</data>
      <key>CursorType</key>
      <integer>0</integer>
      <key>CursorBlink</key>
      <true/>
      <key>useOptionAsMetaKey</key>
      <true/>
    </dict>
  </dict>
</dict>
</plist>`
    const parsedPlist = parseXmlPlist(xml)
    const decodeArchive = async (buf: Buffer): Promise<PlistValue | null> => {
      const tag = buf.toString('utf8')
      if (tag === 'FONT') {
        return {
          $top: { root: { CF$UID: 1 } },
          $objects: [
            '$null',
            { NSName: { CF$UID: 2 }, NSSize: 13 },
            'SFMono-Regular',
          ],
        }
      }
      if (tag === 'BG') {
        return {
          $top: { root: { CF$UID: 1 } },
          $objects: [
            '$null',
            { NSRGB: Buffer.from('0.05 0.06 0.08\0').toString('base64') },
          ],
        }
      }
      if (tag === 'FG') {
        return {
          $top: { root: { CF$UID: 1 } },
          $objects: [
            '$null',
            { NSWhite: Buffer.from('0.95 1\0').toString('base64') },
          ],
        }
      }
      return null
    }

    const profile = await parseTerminalAppPlist(
      parsedPlist,
      '/fixture/com.apple.Terminal.plist',
      decodeArchive,
    )
    expect(profile).not.toBeNull()
    expect(profile!.fontFamilies).toEqual(['SF Mono'])
    expect(profile!.fontSize).toBe(13)
    expect(profile!.cursorStyle).toBe('block')
    expect(profile!.cursorBlink).toBe(true)
    expect(profile!.optionAsMeta).toBe('both')
    expect(profile!.colorSchemeName).toBe('Pro')
    expect(profile!.palette?.background).toBe('#0d0f14')
    expect(profile!.palette?.foreground).toBe('#f2f2f2')
  })

  test('Kitty and Alacritty parsers extract fonts, colors, cursor, scrollback, and Option-as-Meta safely', () => {
    const kittyDir = makeTempDir('vela-kitty-')
    const kitty = parseKittyConfig({
      path: join(kittyDir, 'kitty.conf'),
      configDir: kittyDir,
      content: `
        font_family Fira Code
        font_size 13.5
        modify_font cell_height 125%
        cursor_shape beam
        cursor_blink_interval 0
        scrollback_lines 20000
        macos_option_as_alt left
        include current-theme.conf
        include ../escape.conf
      `,
      readText: (target) => {
        if (target === join(kittyDir, 'current-theme.conf')) {
          return 'background #101418\nforeground #e6edf3\ncolor1 #ff7b72\n'
        }
        return 'background #ff00ff'
      },
    })
    expect(kitty.fontFamilies).toEqual(['Fira Code'])
    expect(kitty.fontSize).toBe(13.5)
    expect(kitty.lineHeight).toBe(1.25)
    expect(kitty.cursorStyle).toBe('bar')
    expect(kitty.cursorBlink).toBe(false)
    expect(kitty.scrollback).toBe(20000)
    expect(kitty.optionAsMeta).toBe('left')
    expect(kitty.palette?.background).toBe('#101418')
    expect(kitty.palette?.red).toBe('#ff7b72')

    const alacritty = parseAlacrittyConfig({
      path: '/fixture/alacritty.toml',
      content: `
        [font]
        size = 13
        [font.normal]
        family = "IBM Plex Mono"
        [cursor.style]
        shape = "Underline"
        blinking = "On"
        [scrolling]
        history = 15000
        [window]
        option_as_alt = "OnlyLeft"
        [colors.primary]
        background = "#181818"
        foreground = "#eeeeee"
        [colors.normal]
        green = "#00cc66"
        [colors.bright]
        blue = "#66aaff"
      `,
    })
    expect(alacritty.fontFamilies).toEqual(['IBM Plex Mono'])
    expect(alacritty.fontSize).toBe(13)
    expect(alacritty.cursorStyle).toBe('underline')
    expect(alacritty.cursorBlink).toBe(true)
    expect(alacritty.scrollback).toBe(15000)
    expect(alacritty.optionAsMeta).toBe('left')
    expect(alacritty.palette?.background).toBe('#181818')
    expect(alacritty.palette?.green).toBe('#00cc66')
    expect(alacritty.palette?.brightBlue).toBe('#66aaff')
  })

  test('Warp resolves cleanly with graceful null profile fallback', async () => {
    const { appsDir, home } = makeFakeMacFs(['Warp.app', 'Terminal.app'])
    const snapshot = await resolveTerminalProfileSnapshot({
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      fontDirs: [],
      configuredApp: 'warp',
      readPlistFile: async () => null,
    })
    expect(snapshot.resolvedApp.id).toBe('warp')
    expect(snapshot.profile).toBeNull()
    expect(formatTerminalProfileSummary(snapshot, 'system')).toContain('Warp')
    expect(formatTerminalProfileSummary(snapshot, 'vela')).toContain('Vela')
  })
})

describe('external folder open, preferences, and local IPC wiring', () => {
  test('openFolderInExternalApp launches resolved bundleId with strict argv and falls back to Terminal.app', async () => {
    const { appsDir, home } = makeFakeMacFs(['Kaku.app', 'Terminal.app'])
    const calls: { command: string; args: readonly string[] }[] = []
    const weirdDir = '/fixture/folder with spaces; $(touch pwned)'

    const runner: ExternalAppRunner = async (command, args) => {
      calls.push({ command, args })
    }
    await openFolderInExternalApp(weirdDir, 'terminal', {
      platform: 'darwin',
      defaultTerminal: 'kaku',
      run: runner,
      terminalOptions: {
        home,
        macAppDirs: [appsDir],
        readPlistFile: async () => null,
      },
    })
    expect(calls).toEqual([
      { command: '/usr/bin/open', args: ['-b', 'fun.tw93.kaku', weirdDir] },
    ])

    // If Kaku launch fails, falls back cleanly to `com.apple.Terminal`.
    calls.length = 0
    await openFolderInExternalApp(weirdDir, 'terminal', {
      platform: 'darwin',
      defaultTerminal: 'kaku',
      run: async (command, args) => {
        calls.push({ command, args })
        if (args[1] === 'fun.tw93.kaku') {
          throw new Error('Unable to find application')
        }
      },
      terminalOptions: {
        home,
        macAppDirs: [appsDir],
        readPlistFile: async () => null,
      },
    })
    expect(calls).toEqual([
      { command: '/usr/bin/open', args: ['-b', 'fun.tw93.kaku', weirdDir] },
      {
        command: '/usr/bin/open',
        args: ['-b', 'com.apple.Terminal', weirdDir],
      },
    ])
  })

  test('preferences persist defaultTerminal and terminalAppearance and getTerminalProfile works online/offline', async () => {
    const root = makeTempDir('vela-term-prefs-')
    const userDataDir = join(root, 'userdata')
    const agentDir = join(root, 'agent')
    const herdrSpaceDir = join(root, 'herdr-space')
    const outsideDir = join(root, 'outside')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(herdrSpaceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    savePreferences(
      {
        defaultTerminal: 'kaku',
        terminalAppearance: 'vela',
        terminalFontSize: 13,
        terminalWidthMode: 'wrap',
      },
      userDataDir,
    )
    expect(loadPreferences(userDataDir)).toMatchObject({
      defaultTerminal: 'kaku',
      terminalAppearance: 'vela',
      terminalFontSize: 13,
      terminalWidthMode: 'wrap',
    })

    // Out-of-range font size patch preserves the existing valid setting.
    savePreferences({ terminalFontSize: 99 }, userDataDir)
    expect(loadPreferences(userDataDir).terminalFontSize).toBe(13)

    const runtimeSettings: RuntimeSettingsState = {
      folder: agentDir,
      files: {
        config: join(agentDir, 'config.json'),
        auth: join(agentDir, 'auth.json'),
      },
      setup: { required: false },
      lark: {
        appId: '',
        appSecretSaved: false,
        chats: [],
        envExpression: false,
        enabled: false,
        loaded: false,
      },
      providers: [],
    }
    const merged = applyDesktopPreferences(
      runtimeSettings,
      userDataDir,
      TEST_APP_INFO,
      [],
    )
    expect(merged.defaultTerminal).toBe('kaku')
    expect(merged.terminalAppearance).toBe('vela')
    expect(merged.terminalFontSize).toBe(13)
    expect(merged.terminalWidthMode).toBe('wrap')

    // Resetting to defaults omits optional keys on disk and exposes defaults in SettingsState.
    savePreferences(
      {
        defaultTerminal: 'auto',
        terminalAppearance: 'system',
        terminalFontSize: null,
        terminalWidthMode: 'shrink',
      },
      userDataDir,
    )
    expect(loadPreferences(userDataDir).defaultTerminal).toBeUndefined()
    expect(loadPreferences(userDataDir).terminalAppearance).toBeUndefined()
    expect(loadPreferences(userDataDir).terminalFontSize).toBeUndefined()
    expect(loadPreferences(userDataDir).terminalWidthMode).toBeUndefined()
    const mergedDefault = applyDesktopPreferences(
      runtimeSettings,
      userDataDir,
      TEST_APP_INFO,
      [],
    )
    expect(mergedDefault.defaultTerminal).toBe('auto')
    expect(mergedDefault.terminalAppearance).toBe('system')
    expect(mergedDefault.terminalFontSize).toBeUndefined()
    expect(mergedDefault.terminalWidthMode).toBe('shrink')

    // `getTerminalProfile` is always handled locally (both online and offline).
    const stubSnapshot: TerminalProfileSnapshot = {
      configuredApp: 'auto',
      appearanceMode: 'system',
      detectedDefaultApp: {
        id: 'kaku',
        name: 'Kaku',
        bundleId: 'fun.tw93.kaku',
        installed: true,
      },
      resolvedApp: {
        id: 'kaku',
        name: 'Kaku',
        bundleId: 'fun.tw93.kaku',
        installed: true,
      },
      resolutionSource: 'launchservices',
      installedApps: [
        {
          id: 'kaku',
          name: 'Kaku',
          bundleId: 'fun.tw93.kaku',
          installed: true,
        },
      ],
      profile: {
        sourceAppId: 'kaku',
        sourceAppName: 'Kaku',
        configPaths: [],
        fontFamilies: ['JetBrains Mono'],
        nerdFontFamily: 'Symbols Nerd Font Mono',
        colorSchemeName: 'Kaku Light / Kaku Dark',
        optionAsMeta: 'left',
      },
    }
    expect(resolveExternalTerminalName(stubSnapshot)).toBe('Kaku')
    expect(resolveExternalTerminalName(null)).toBe('Terminal')
    expect(formatTerminalProfileSummary(stubSnapshot, 'system')).toBe(
      'JetBrains Mono + Symbols Nerd Font Mono · Kaku Light / Kaku Dark · Left ⌥ Meta',
    )

    const opened: Array<{ dir: string; target: string }> = []
    for (const disconnected of [false, true]) {
      const res = await tryHandleLocalRequest(
        { method: 'getTerminalProfile' },
        {
          disconnected,
          agentDir,
          userDataDir,
          appInfo: TEST_APP_INFO,
          lastRuntimeSettings: runtimeSettings,
          cachedLocalProjectRoots: [],
          extraOpenFolderRoots: [herdrSpaceDir],
          copyText: () => {},
          openExternalUrl: async () => {},
          chooseFolder: async () => undefined,
          chooseFiles: async () => [],
          revealFile: () => {},
          getTerminalProfile: async () => stubSnapshot,
          onPreferencesSaved: () => {},
        },
      )
      expect(res).toEqual({ handled: true, value: stubSnapshot })
    }

    // Offline `openFolderInApp` honors extra local Herdr space root while still blocking outside dirs.
    await tryHandleLocalRequest(
      { method: 'openFolderInApp', path: herdrSpaceDir, target: 'terminal' },
      {
        disconnected: true,
        agentDir,
        userDataDir,
        appInfo: TEST_APP_INFO,
        lastRuntimeSettings: runtimeSettings,
        cachedLocalProjectRoots: [],
        extraOpenFolderRoots: [herdrSpaceDir],
        copyText: () => {},
        openExternalUrl: async () => {},
        chooseFolder: async () => undefined,
        chooseFiles: async () => [],
        revealFile: () => {},
        openFolder: async (dir, target) => {
          opened.push({ dir, target })
        },
        onPreferencesSaved: () => {},
      },
    )
    expect(opened).toEqual([
      { dir: realpathSync(herdrSpaceDir), target: 'terminal' },
    ])

    await expect(
      tryHandleLocalRequest(
        { method: 'openFolderInApp', path: outsideDir, target: 'terminal' },
        {
          disconnected: true,
          agentDir,
          userDataDir,
          appInfo: TEST_APP_INFO,
          lastRuntimeSettings: runtimeSettings,
          cachedLocalProjectRoots: [],
          extraOpenFolderRoots: [herdrSpaceDir],
          copyText: () => {},
          openExternalUrl: async () => {},
          chooseFolder: async () => undefined,
          chooseFiles: async () => [],
          revealFile: () => {},
          openFolder: async () => {},
          onPreferencesSaved: () => {},
        },
      ),
    ).rejects.toThrow(/outside/i)
  })

  test('partitionExtraOpenFolderRoots restricts bare $HOME to exact match only and rejects root /', async () => {
    const fakeHome = makeTempDir('vela-fake-home-')
    const secretSubdir = join(fakeHome, 'secret')
    mkdirSync(secretSubdir)
    const prevDesktopHome = process.env.VELA_DESKTOP_HOME
    process.env.VELA_DESKTOP_HOME = fakeHome
    try {
      const part = partitionExtraOpenFolderRoots(['/', fakeHome])
      expect(part.prefixRoots).toEqual([])
      expect(part.exactOnlyRoots).toEqual([realpathSync(fakeHome)])

      const resolvedHome = await validateAllowedExistingDirectory(
        fakeHome,
        part.prefixRoots,
        'outside',
        part.exactOnlyRoots,
      )
      expect(resolvedHome).toBe(realpathSync(fakeHome))

      await expect(
        validateAllowedExistingDirectory(
          secretSubdir,
          part.prefixRoots,
          'outside',
          part.exactOnlyRoots,
        ),
      ).rejects.toThrow(/outside/)
    } finally {
      if (prevDesktopHome === undefined) delete process.env.VELA_DESKTOP_HOME
      else process.env.VELA_DESKTOP_HOME = prevDesktopHome
    }
  })

  test('ensureTerminalProfile waits for in-flight preference save and drops stale pre-save responses', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window
    const makeSnap = (
      id: 'kaku' | 'ghostty',
      configured: 'auto' | 'ghostty',
    ): TerminalProfileSnapshot => ({
      configuredApp: configured,
      appearanceMode: 'system',
      detectedDefaultApp: {
        id: 'kaku',
        name: 'Kaku',
        bundleId: 'fun.tw93.kaku',
        installed: true,
      },
      resolvedApp:
        id === 'ghostty'
          ? {
              id: 'ghostty',
              name: 'Ghostty',
              bundleId: 'com.mitchellh.ghostty',
              installed: true,
            }
          : {
              id: 'kaku',
              name: 'Kaku',
              bundleId: 'fun.tw93.kaku',
              installed: true,
            },
      resolutionSource: configured === 'auto' ? 'launchservices' : 'preference',
      installedApps: [],
      profile: null,
    })

    let persisted: 'auto' | 'ghostty' = 'auto'
    let callCount = 0
    let resolveSlowStale: ((snap: TerminalProfileSnapshot) => void) | undefined
    ;(globalThis as { window?: unknown }).window = {
      vela: {
        getTerminalProfile: () => {
          callCount += 1
          if (callCount === 1) {
            return new Promise<TerminalProfileSnapshot>((resolve) => {
              resolveSlowStale = resolve
            })
          }
          return Promise.resolve(
            persisted === 'ghostty'
              ? makeSnap('ghostty', 'ghostty')
              : makeSnap('kaku', 'auto'),
          )
        },
      },
    }

    try {
      // Kick off a slow pre-save fetch (#1) that has not resolved yet.
      const slowInitial = ensureTerminalProfile({ defaultTerminal: 'auto' })

      // Meanwhile, user switches default terminal to Ghostty (optimistic save begins).
      beginTerminalPrefSave()
      const pendingEnsure = ensureTerminalProfile({
        defaultTerminal: 'ghostty',
      })
      await new Promise((r) => setTimeout(r, 25))
      persisted = 'ghostty'
      finishTerminalPrefSave()

      const updated = await pendingEnsure
      expect(updated?.configuredApp).toBe('ghostty')
      expect(updated?.resolvedApp.id).toBe('ghostty')

      // Now the slow pre-save response (#1) arrives late — monotonic sequence guard MUST drop it!
      resolveSlowStale?.(makeSnap('kaku', 'auto'))
      await slowInitial
      const afterLateStale = await ensureTerminalProfile({
        defaultTerminal: 'ghostty',
      })
      expect(afterLateStale?.configuredApp).toBe('ghostty')
      expect(afterLateStale?.resolvedApp.id).toBe('ghostty')
      expect(callCount).toBeGreaterThanOrEqual(2)
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = prevWindow
      }
    }
  })
})

describe('app-bundled terminal fonts and Lua typography weights', () => {
  test('parseBundledFontFilename parses Kaku JetBrainsMono weights, italics, and SymbolsNerdFontMono while rejecting non-fonts', () => {
    expect(parseBundledFontFilename('JetBrainsMono-Regular.ttf')).toEqual({
      family: 'JetBrains Mono',
      weight: '400',
      style: 'normal',
    })
    expect(parseBundledFontFilename('JetBrainsMono-Medium.ttf')).toEqual({
      family: 'JetBrains Mono',
      weight: '500',
      style: 'normal',
    })
    expect(parseBundledFontFilename('JetBrainsMono-SemiBold.ttf')).toEqual({
      family: 'JetBrains Mono',
      weight: '600',
      style: 'normal',
    })
    expect(parseBundledFontFilename('JetBrainsMono-BoldItalic.otf')).toEqual({
      family: 'JetBrains Mono',
      weight: '700',
      style: 'italic',
    })
    expect(parseBundledFontFilename('JetBrainsMono-Light.woff2')).toEqual({
      family: 'JetBrains Mono',
      weight: '300',
      style: 'normal',
    })
    expect(parseBundledFontFilename('SymbolsNerdFontMono-Regular.ttf')).toEqual(
      {
        family: 'Symbols Nerd Font Mono',
        weight: '400',
        style: 'normal',
      },
    )
    expect(parseBundledFontFilename('JetBrainsMono-OFL.txt')).toBeNull()
    expect(parseBundledFontFilename('README.md')).toBeNull()
  })

  test('loadAppBundledFonts enforces realpath bundle confinement, regular-file check, byte caps, and face count cap', async () => {
    const { root, appsDir, home } = makeFakeMacFs(['Kaku.app'])
    const kakuAppPath = join(appsDir, 'Kaku.app')
    const resourcesDir = join(kakuAppPath, 'Contents', 'Resources')
    const fontsDir = join(resourcesDir, 'fonts')
    const outsideDir = join(root, 'outside-secret')
    mkdirSync(fontsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    // Valid bundled Kaku font files.
    writeFileSync(join(fontsDir, 'JetBrainsMono-Regular.ttf'), 'TTF-REG')
    writeFileSync(join(fontsDir, 'JetBrainsMono-Medium.ttf'), 'TTF-MED')
    writeFileSync(join(fontsDir, 'JetBrainsMono-SemiBold.ttf'), 'TTF-SB')
    writeFileSync(join(fontsDir, 'SymbolsNerdFontMono-Regular.ttf'), 'TTF-NERD')
    // Non-font license file must be ignored.
    writeFileSync(join(fontsDir, 'JetBrainsMono-OFL.txt'), 'SIL OFL')
    // Non-regular directory disguised with `.ttf` extension must be rejected.
    mkdirSync(join(fontsDir, 'JetBrainsMono-Bold.ttf'))
    // Symlink escaping `<app.path>/Contents/Resources` must be rejected.
    const secretFont = join(outsideDir, 'Secret-Light.ttf')
    writeFileSync(secretFont, 'SECRET-FONT-BYTES')
    symlinkSync(secretFont, join(fontsDir, 'JetBrainsMono-Light.ttf'))
    // Oversized file must be rejected when exceeding `maxFileBytes`.
    writeFileSync(
      join(fontsDir, 'JetBrainsMono-ExtraBold.ttf'),
      Buffer.alloc(2048, 0x41),
    )

    const loaded = loadAppBundledFonts({
      app: {
        id: 'kaku',
        name: 'Kaku',
        bundleId: 'fun.tw93.kaku',
        path: kakuAppPath,
        installed: true,
      },
      requestedFamilies: ['JetBrains Mono', 'PingFang SC'],
      nerdFontFamily: 'Symbols Nerd Font Mono',
      maxFileBytes: 1024,
    })

    expect(
      loaded.map(({ family, weight, style, data }) => ({
        family,
        weight,
        style,
        text: new TextDecoder().decode(data),
        isPlainUint8Array: data.constructor === Uint8Array,
      })),
    ).toEqual([
      {
        family: 'JetBrains Mono',
        weight: '400',
        style: 'normal',
        text: 'TTF-REG',
        isPlainUint8Array: true,
      },
      {
        family: 'JetBrains Mono',
        weight: '500',
        style: 'normal',
        text: 'TTF-MED',
        isPlainUint8Array: true,
      },
      {
        family: 'JetBrains Mono',
        weight: '600',
        style: 'normal',
        text: 'TTF-SB',
        isPlainUint8Array: true,
      },
      {
        family: 'Symbols Nerd Font Mono',
        weight: '400',
        style: 'normal',
        text: 'TTF-NERD',
        isPlainUint8Array: true,
      },
    ])

    // Face count cap is strictly respected and prioritizes core upright weights + symbol font
    // even when a bundle ships >8 variants whose extra/italic filenames sort alphabetically first.
    const capped = loadAppBundledFonts({
      app: {
        id: 'kaku',
        name: 'Kaku',
        bundleId: 'fun.tw93.kaku',
        path: kakuAppPath,
        installed: true,
      },
      requestedFamilies: ['JetBrains Mono'],
      maxFaces: 2,
    })
    expect(capped.map((f) => `${f.family}:${f.weight}:${f.style}`)).toEqual([
      'JetBrains Mono:400:normal',
      'JetBrains Mono:500:normal',
    ])

    const manyVariantsApp = join(appsDir, 'Ghostty.app')
    const manyFontsDir = join(manyVariantsApp, 'Contents', 'Resources', 'fonts')
    mkdirSync(manyFontsDir, { recursive: true })
    for (const file of [
      'JetBrainsMono-BoldItalic.ttf',
      'JetBrainsMono-ExtraBold.ttf',
      'JetBrainsMono-ExtraBoldItalic.ttf',
      'JetBrainsMono-ExtraLight.ttf',
      'JetBrainsMono-ExtraLightItalic.ttf',
      'JetBrainsMono-Italic.ttf',
      'JetBrainsMono-Light.ttf',
      'JetBrainsMono-LightItalic.ttf',
      'JetBrainsMono-Medium.ttf',
      'JetBrainsMono-Regular.ttf',
      'JetBrainsMono-SemiBold.ttf',
      'SymbolsNerdFontMono-Regular.ttf',
    ]) {
      writeFileSync(join(manyFontsDir, file), file)
    }
    const prioritized = loadAppBundledFonts({
      app: {
        id: 'ghostty',
        name: 'Ghostty',
        bundleId: 'com.mitchellh.ghostty',
        path: manyVariantsApp,
        installed: true,
      },
      requestedFamilies: ['JetBrains Mono'],
      nerdFontFamily: 'Symbols Nerd Font Mono',
    })
    expect(prioritized).toHaveLength(8)
    const prioritizedKeys = prioritized.map(
      (f) => `${f.family}:${f.weight}:${f.style}`,
    )
    expect(prioritizedKeys.slice(0, 4)).toEqual([
      'JetBrains Mono:400:normal',
      'JetBrains Mono:500:normal',
      'JetBrains Mono:600:normal',
      'Symbols Nerd Font Mono:400:normal',
    ])

    // Symlinked `Contents/Resources` escaping the `.app` bundle is rejected.
    const escapedResourcesApp = join(appsDir, 'Kitty.app')
    mkdirSync(join(escapedResourcesApp, 'Contents'), { recursive: true })
    const outsideResources = join(outsideDir, 'fake-resources')
    mkdirSync(join(outsideResources, 'fonts'), { recursive: true })
    writeFileSync(
      join(outsideResources, 'fonts', 'JetBrainsMono-Regular.ttf'),
      'OUTSIDE',
    )
    symlinkSync(
      outsideResources,
      join(escapedResourcesApp, 'Contents', 'Resources'),
    )
    expect(
      loadAppBundledFonts({
        app: {
          id: 'kitty',
          name: 'Kitty',
          bundleId: 'net.kovidgoyal.kitty',
          path: escapedResourcesApp,
          installed: true,
        },
      }),
    ).toEqual([])

    // Homebrew Cask-style symlinked `.app` whose `Contents/Resources/fonts` stays inside the
    // real `.app` bundle continues to work cleanly.
    const caskLinkApp = join(appsDir, 'KakuCask.app')
    symlinkSync(kakuAppPath, caskLinkApp)
    expect(
      loadAppBundledFonts({
        app: {
          id: 'kaku',
          name: 'Kaku',
          bundleId: 'fun.tw93.kaku',
          path: caskLinkApp,
          installed: true,
        },
        requestedFamilies: ['JetBrains Mono'],
        maxFileBytes: 1024,
      }).map((f) => `${f.family}:${f.weight}`),
    ).toEqual([
      'JetBrains Mono:400',
      'JetBrains Mono:500',
      'JetBrains Mono:600',
      'Symbols Nerd Font Mono:400',
    ])

    // Entire `fonts/` directory symlinked outside `Contents/Resources` is rejected.
    const escapedApp = join(appsDir, 'WezTerm.app')
    mkdirSync(join(escapedApp, 'Contents', 'Resources'), { recursive: true })
    symlinkSync(outsideDir, join(escapedApp, 'Contents', 'Resources', 'fonts'))
    expect(
      loadAppBundledFonts({
        app: {
          id: 'wezterm',
          name: 'WezTerm',
          bundleId: 'com.github.wez.wezterm',
          path: escapedApp,
          installed: true,
        },
      }),
    ).toEqual([])

    // `resolveTerminalBundledFonts` resolves allowlisted app cleanly and rejects invalid IDs.
    const resolved = await resolveTerminalBundledFonts('kaku', {
      platform: 'darwin',
      home,
      macAppDirs: [appsDir],
      env: {},
      readPlistFile: async () => null,
    })
    expect(resolved.map((f) => `${f.family}:${f.weight}`)).toContain(
      'JetBrains Mono:500',
    )
    expect(resolved.map((f) => `${f.family}:${f.weight}`)).toContain(
      'Symbols Nerd Font Mono:400',
    )

    // `tryHandleLocalRequest` validates `appId` at IPC boundary and rejects path-like input.
    const userDataDir = join(root, 'userdata')
    const agentDir = join(root, 'agent')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    const runtimeSettings: RuntimeSettingsState = {
      folder: agentDir,
      files: {
        config: join(agentDir, 'config.json'),
        auth: join(agentDir, 'auth.json'),
      },
      setup: { required: false },
      lark: {
        appId: '',
        appSecretSaved: false,
        chats: [],
        envExpression: false,
        enabled: false,
        loaded: false,
      },
      providers: [],
    }

    const ipcRes = await tryHandleLocalRequest(
      { method: 'getTerminalBundledFonts', appId: 'kaku' },
      {
        disconnected: true,
        agentDir,
        userDataDir,
        appInfo: TEST_APP_INFO,
        lastRuntimeSettings: runtimeSettings,
        cachedLocalProjectRoots: [],
        copyText: () => {},
        openExternalUrl: async () => {},
        chooseFolder: async () => undefined,
        chooseFiles: async () => [],
        revealFile: () => {},
        getTerminalBundledFonts: async () => loaded,
        onPreferencesSaved: () => {},
      },
    )
    expect(ipcRes).toEqual({ handled: true, value: loaded })

    await expect(
      tryHandleLocalRequest(
        {
          method: 'getTerminalBundledFonts',
          appId: '../etc/passwd' as unknown as 'kaku',
        },
        {
          disconnected: false,
          agentDir,
          userDataDir,
          appInfo: TEST_APP_INFO,
          lastRuntimeSettings: runtimeSettings,
          cachedLocalProjectRoots: [],
          copyText: () => {},
          openExternalUrl: async () => {},
          chooseFolder: async () => undefined,
          chooseFiles: async () => [],
          revealFile: () => {},
          onPreferencesSaved: () => {},
        },
      ),
    ).rejects.toThrow(/Unsupported terminal application id/)
  })

  test('Lua parser extracts Kaku adaptive Light/Dark weights, harfbuzz ligatures, and custom WezTerm weights', () => {
    const kakuBundled = `
      local function build_font_config(is_light)
        local base_weight = is_light and 'Medium' or 'Regular'
        local bold_weight = is_light and 'SemiBold' or 'Medium'
        local font = wezterm.font_with_fallback({
          { family = 'JetBrains Mono', weight = base_weight },
          { family = 'PingFang SC', weight = base_weight },
        })
        return font, {}
      end
      do
        local font = build_font_config(false)
        config.font = font
      end
      config.line_height = 1.28
      config.harfbuzz_features = { 'calt=0', 'clig=0', 'liga=0' }
    `
    const kakuParsed = parseKakuConfig({
      bundledConfig: {
        path: '/Applications/Kaku.app/Contents/Resources/kaku.lua',
        content: kakuBundled,
      },
      userConfig: {
        path: '/fixture/kaku.lua',
        content: 'config.font_size = 16',
      },
    })
    expect(kakuParsed.fontFamilies).toEqual(['JetBrains Mono', 'PingFang SC'])
    expect(kakuParsed.fontSize).toBe(16)
    expect(kakuParsed.lineHeight).toBe(1.28)
    expect(kakuParsed.lightFontWeight).toBe(500)
    expect(kakuParsed.lightFontWeightBold).toBe(600)
    expect(kakuParsed.darkFontWeight).toBe(400)
    expect(kakuParsed.darkFontWeightBold).toBe(500)
    expect(kakuParsed.fontLigatures).toBe(false)

    // User custom font overrides Kaku's managed JetBrains Mono adaptive weights.
    const kakuCustom = parseKakuConfig({
      bundledConfig: {
        path: '/Applications/Kaku.app/Contents/Resources/kaku.lua',
        content: kakuBundled,
      },
      userConfig: {
        path: '/fixture/kaku-custom.lua',
        content: `
          config.font = wezterm.font_with_fallback({
            { family = 'Maple Mono', weight = 'Medium' },
          })
          config.harfbuzz_features = { 'calt=1', 'liga=1' }
        `,
      },
    })
    expect(kakuCustom.fontFamilies).toEqual(['Maple Mono'])
    expect(kakuCustom.fontWeight).toBe(500)
    expect(kakuCustom.lightFontWeight).toBeUndefined()
    expect(kakuCustom.darkFontWeight).toBeUndefined()
    expect(kakuCustom.fontLigatures).toBe(true)

    // WezTerm static weights and Bold font_rules.
    const wez = parseWezTermConfig({
      path: '/fixture/wezterm.lua',
      content: `
        config.font = wezterm.font('JetBrains Mono', { weight = 'Medium' })
        config.font_rules = {
          {
            intensity = 'Bold',
            font = wezterm.font({ family = 'JetBrains Mono', weight = 'SemiBold' }),
          },
        }
        config.harfbuzz_features = { 'calt=0', 'liga=0' }
      `,
    })
    expect(wez.fontWeight).toBe(500)
    expect(wez.fontWeightBold).toBe(600)
    expect(wez.fontLigatures).toBe(false)
  })
})
