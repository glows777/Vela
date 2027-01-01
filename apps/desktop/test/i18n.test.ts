import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Glob } from 'bun'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  checkSharedIosCatalog,
  compileSharedIosCatalog,
  syncSharedIosCatalog,
} from '../../../scripts/i18n-ios-sync.ts'
import {
  analyzeI18n,
  writeGeneratedFiles,
} from '../../../scripts/i18n-status.ts'
import { applyDesktopPreferences } from '../src/main/desktop-maintenance.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  applyDesktopBridgeEvent,
  applyDirectModelsConfig,
  snapshot as desktopStoreSnapshot,
} from '../src/renderer/desktop-store.ts'
import {
  applyLocalePreference,
  applyStoredLocale,
  getLocaleState,
  I18nProvider,
  installLocaleSync,
  LOCALE_STORAGE_KEY,
} from '../src/renderer/i18n.tsx'
import { MemoryLintBanner } from '../src/renderer/memory/memory-lint-banner.tsx'
import { About } from '../src/renderer/settings/about.tsx'
import { buildLanguageOptions } from '../src/renderer/settings/general.tsx'
import { HerdrMachinesSection } from '../src/renderer/settings/herdr-machines-section.tsx'
import {
  renderRichText,
  richToken,
} from '../src/renderer/settings/rich-text.tsx'
import type { AppInfo, Event, SettingsState } from '../src/shared/bridge.ts'
import type { HerdrSnapshot } from '../src/shared/herdr.ts'
import {
  createCatalogTranslator,
  createFormatters,
  createTranslator,
  DEFAULT_LOCALE,
  getLocaleFallbackChain,
  I18N_DOMAINS,
  isLocalePreference,
  isSupportedLocale,
  LOCALE_COVERAGE,
  LOCALE_SPEC_LIST,
  LOCALE_SPECS,
  type LocaleCoverageSnapshot,
  type LocaleSpec,
  type MessageKey,
  type MessageParamsMap,
  normalizeBcp47ToSupportedLocale,
  resolveLocale,
  resolveSystemLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '../src/shared/i18n/index.ts'
import type { DirectModelsConfigState } from '../src/shared/models-config.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  applyLocalePreference('en', 'en', false)
})

const TEST_APP_INFO: AppInfo = {
  name: 'Vela',
  version: '0.0.0-test',
  coreVersion: '0.0.0-test',
  electronVersion: '0.0.0',
  nodeVersion: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  isPackaged: false,
  links: {
    website: 'https://velab.si',
    repository: 'https://github.com/glows777/Vela',
    issues: 'https://github.com/glows777/Vela/issues',
  },
}

const RUNTIME_SETTINGS: DirectModelsConfigState = {
  folder: '/tmp/vela',
  files: { config: '/tmp/vela/config.json', auth: '/tmp/vela/auth.json' },
  defaultDriver: 'vela',
  setup: { required: false },
  providers: [],
}

describe('shared/i18n locales & BCP-47 resolution', () => {
  test('registry metadata and guards match supported locales', () => {
    expect(SUPPORTED_LOCALES).toEqual(['en', 'zh-Hans'])
    expect(DEFAULT_LOCALE).toBe('en')
    expect(I18N_DOMAINS).toHaveLength(9)
    const specs: readonly LocaleSpec[] = LOCALE_SPEC_LIST
    expect(specs.map((s) => s.autonym)).toEqual(['English', '简体中文'])
    const sampleKey: MessageKey = 'common.count.items'
    const sampleParams: MessageParamsMap['common.count.items'] = { count: 2 }
    expect(createTranslator('en')(sampleKey, sampleParams)).toBe('2 items')
    expect(LOCALE_SPECS['zh-Hans'].htmlLang).toBe('zh-Hans')
    expect(getLocaleFallbackChain('zh-Hans')).toEqual(['zh-Hans', 'en'])
    expect(getLocaleFallbackChain('en')).toEqual(['en'])

    expect(isSupportedLocale('en')).toBe(true)
    expect(isSupportedLocale('zh-Hans')).toBe(true)
    expect(isSupportedLocale('system')).toBe(false)
    expect(isSupportedLocale('ja')).toBe(false)

    expect(isLocalePreference('system')).toBe(true)
    expect(isLocalePreference('en')).toBe(true)
    expect(isLocalePreference('zh-Hans')).toBe(true)
    expect(isLocalePreference('zh-CN')).toBe(false)
    expect(isLocalePreference(null)).toBe(false)
  })

  test('normalizes BCP-47 and POSIX tags cleanly with Traditional Chinese fallthrough', () => {
    for (const tag of [
      'zh',
      'zh-CN',
      'zh_CN',
      'zh_CN.UTF-8',
      'zh-SG',
      'zh-Hans',
      'zh-Hans-CN',
      'zh-Hans-SG',
      'zh-Hans-US',
      'ZH-HANS-CN',
    ]) {
      expect(normalizeBcp47ToSupportedLocale(tag)).toBe('zh-Hans')
    }
    for (const tag of ['en', 'en-US', 'en-GB', 'en_AU.UTF-8']) {
      expect(normalizeBcp47ToSupportedLocale(tag)).toBe('en')
    }
    for (const tag of [
      'zh-Hant',
      'zh-Hant-TW',
      'zh-Hant-CN',
      'zh-TW',
      'zh-HK',
      'zh-MO',
      'fr-FR',
      'ja-JP',
      '',
      undefined,
    ]) {
      expect(normalizeBcp47ToSupportedLocale(tag)).toBeUndefined()
    }

    expect(resolveSystemLocale(['fr-FR', 'zh-Hans-CN', 'en-US'])).toBe(
      'zh-Hans',
    )
    expect(resolveSystemLocale(['zh-Hant-TW', 'en-US'])).toBe('en')
    expect(resolveSystemLocale(['de-DE', 'ja-JP'])).toBe('en')
    expect(resolveSystemLocale('zh-CN')).toBe('zh-Hans')
    expect(resolveSystemLocale(undefined)).toBe('en')

    expect(resolveLocale('en', ['zh-CN'])).toBe('en')
    expect(resolveLocale('zh-Hans', ['en-US'])).toBe('zh-Hans')
    expect(resolveLocale('system', ['zh-SG'])).toBe('zh-Hans')
    expect(resolveLocale(undefined, ['zh-CN'])).toBe('zh-Hans')
  })
})

describe('shared/i18n translator & formatters', () => {
  test('translates production catalogs with Glossary 4A alignment, interpolation, and plurals', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    expect(tEn('common.status.needsYou')).toBe('Needs you')
    expect(tZh('common.status.needsYou')).toBe('待你确认')
    expect(tEn('settings.general.notifications.styleOption.hud')).toBe(
      'Floating card',
    )
    expect(tZh('settings.general.notifications.styleOption.hud')).toBe(
      '悬浮卡片',
    )
    expect(tZh('settings.general.language.system')).toBe('跟随系统')
    expect(tZh('settings.general.appearance.chatTextSize')).toBe('对话字号')
    expect(tZh('settings.mobile.larkDesc')).toContain('Lark')
    expect(tZh('settings.about.dataDirLabel')).toBe('数据目录')

    expect(tEn('settings.general.language.fallbackHint', { percent: 64 })).toBe(
      '64% translated — untranslated text falls back to English.',
    )
    expect(tZh('settings.general.language.fallbackHint', { percent: 64 })).toBe(
      '已翻译 64%，未翻译部分将回退至英文。',
    )

    expect(tEn('common.count.items', { count: 0 })).toBe('0 items')
    expect(tEn('common.count.items', { count: 1 })).toBe('1 item')
    expect(tEn('common.count.items', { count: 3 })).toBe('3 items')
    expect(tZh('common.count.items', { count: 1 })).toBe('1 项')
    expect(tZh('common.count.items', { count: 5 })).toBe('5 项')
  })

  test('fallback chain falls back to en, skips empty entries, never leaks raw keys, and avoids double interpolation', () => {
    const t = createCatalogTranslator('zh-Hans', {
      en: {
        'demo.onlyEn': 'Fallback text',
        'demo.emptyZh': 'Non-empty English',
        'demo.interp': 'Hello {a} and {b}',
        'demo.plural': { one: 'One file ({count})', other: '{count} files' },
      },
      'zh-Hans': {
        'demo.emptyZh': '',
        'demo.interp': '你好 {a} 与 {b}',
      },
    })

    expect(t('demo.onlyEn')).toBe('Fallback text')
    expect(t('demo.emptyZh')).toBe('Non-empty English')
    expect(t('demo.missingEverywhere')).toBe('')
    expect(t('demo.interp', { a: '{b}', b: 'world' })).toBe('你好 {b} 与 world')
    expect(t('demo.plural', { count: 1 })).toBe('One file (1)')
    expect(t('demo.plural', { count: 4 })).toBe('4 files')
  })

  test('createFormatters wraps Intl date, relative time, number, percent, and collator', () => {
    const fmtEn = createFormatters('en')
    const fmtZh = createFormatters('zh-Hans')
    expect(createFormatters('en')).toBe(fmtEn)

    const sample = new Date('2026-12-22T14:30:00Z')
    expect(fmtEn.clock(sample).length).toBeGreaterThan(0)
    expect(fmtEn.shortDate(sample)).toContain('Dec')
    expect(fmtZh.shortDate(sample)).toContain('12')
    expect(fmtEn.fullDate(sample).length).toBeGreaterThan(0)
    expect(fmtEn.dateTime(sample, { year: 'numeric' })).toBe('2026')
    expect(fmtEn.clock('not-a-date')).toBe('')

    expect(fmtEn.relativeTime(-1, 'day')).toBe('yesterday')
    expect(fmtZh.relativeTime(-1, 'day')).toBe('昨天')
    expect(fmtEn.number(12345)).toBe('12,345')
    expect(fmtEn.percent(0.85)).toBe('85%')
    expect(fmtEn.compare('file2', 'file10')).toBeLessThan(0)
    expect(fmtEn.collator.compare('a', 'b')).toBeLessThan(0)
  })
})

describe('preferences & applyDesktopPreferences locale persistence', () => {
  test('persists explicit locale, omits default system, and ignores invalid values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-i18n-prefs-'))
    dirs.push(dir)

    expect(loadPreferences(dir).locale).toBeUndefined()

    const savedZh = savePreferences({ locale: 'zh-Hans' }, dir)
    expect(savedZh.locale).toBe('zh-Hans')
    expect(loadPreferences(dir).locale).toBe('zh-Hans')

    const mergedExplicit = applyDesktopPreferences(
      RUNTIME_SETTINGS,
      dir,
      TEST_APP_INFO,
      ['en-US'],
    )
    expect(mergedExplicit.locale).toBe('zh-Hans')
    expect(mergedExplicit.resolvedLocale).toBe('zh-Hans')

    // Invalid patch value preserves current valid locale instead of corrupting it.
    const invalidPatch = savePreferences({ locale: 'klingon' as never }, dir)
    expect(invalidPatch.locale).toBe('zh-Hans')

    // Switching back to system omits `locale` on disk and resolves from systemLanguages.
    const savedSystem = savePreferences({ locale: 'system' }, dir)
    expect(savedSystem.locale).toBeUndefined()
    expect(loadPreferences(dir).locale).toBeUndefined()

    const mergedSystemZh = applyDesktopPreferences(
      RUNTIME_SETTINGS,
      dir,
      TEST_APP_INFO,
      ['zh-Hans-CN', 'en-US'],
    )
    expect(mergedSystemZh.locale).toBe('system')
    expect(mergedSystemZh.resolvedLocale).toBe('zh-Hans')

    const mergedSystemEn = applyDesktopPreferences(
      RUNTIME_SETTINGS,
      dir,
      TEST_APP_INFO,
      ['fr-FR'],
    )
    expect(mergedSystemEn.locale).toBe('system')
    expect(mergedSystemEn.resolvedLocale).toBe('en')

    // Invalid value written directly on disk is ignored cleanly.
    writeFileSync(
      join(dir, 'desktop-preferences.json'),
      JSON.stringify({ locale: 'zh-CN', theme: 'system' }),
    )
    expect(loadPreferences(dir).locale).toBeUndefined()
  })
})

describe('renderer i18n hot-switching & quiet mode (1A)', () => {
  test('buildLanguageOptions hides percentages at 100% and shows · XX% below 100%', () => {
    const tEn = createTranslator('en')
    const completeOptions = buildLanguageOptions(tEn, LOCALE_COVERAGE)
    expect(completeOptions).toEqual([
      { value: 'system', label: 'System' },
      { value: 'en', label: 'English' },
      { value: 'zh-Hans', label: '简体中文' },
    ])

    const partialCoverage: Record<SupportedLocale, LocaleCoverageSnapshot> = {
      en: LOCALE_COVERAGE.en,
      'zh-Hans': {
        ...LOCALE_COVERAGE['zh-Hans'],
        translated: 64,
        total: 100,
        percent: 64,
      },
    }
    const partialOptions = buildLanguageOptions(tEn, partialCoverage)
    expect(partialOptions).toEqual([
      { value: 'system', label: 'System' },
      { value: 'en', label: 'English' },
      { value: 'zh-Hans', label: '简体中文 · 64%' },
    ])
  })

  test('applyStoredLocale and installLocaleSync sync DOM lang, localStorage, and IPC events', () => {
    const store = new Map<string, string>()
    const origDocument = globalThis.document
    const origStorage = globalThis.localStorage
    const fakeDoc = { documentElement: { lang: 'en' } }
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    }
    Object.defineProperty(globalThis, 'document', {
      value: fakeDoc,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'localStorage', {
      value: fakeStorage,
      configurable: true,
    })

    try {
      store.set(LOCALE_STORAGE_KEY, 'zh-Hans')
      const restored = applyStoredLocale()
      expect(restored).toEqual({ preference: 'zh-Hans', locale: 'zh-Hans' })
      expect(fakeDoc.documentElement.lang).toBe('zh-Hans')

      let handler: ((event: Event) => void) | undefined
      const unsub = installLocaleSync((listener) => {
        handler = listener
        return () => {
          handler = undefined
        }
      })
      handler?.({
        type: 'locale_changed',
        locale: 'system',
        resolvedLocale: 'en',
      })
      expect(getLocaleState()).toEqual({ preference: 'system', locale: 'en' })
      expect(fakeDoc.documentElement.lang).toBe('en')
      expect(store.has(LOCALE_STORAGE_KEY)).toBe(false)

      handler?.({
        type: 'locale_changed',
        locale: 'zh-Hans',
        resolvedLocale: 'zh-Hans',
      })
      expect(getLocaleState()).toEqual({
        preference: 'zh-Hans',
        locale: 'zh-Hans',
      })
      expect(fakeDoc.documentElement.lang).toBe('zh-Hans')
      expect(store.get(LOCALE_STORAGE_KEY)).toBe('zh-Hans')
      unsub()
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: origDocument,
        configurable: true,
      })
      Object.defineProperty(globalThis, 'localStorage', {
        value: origStorage,
        configurable: true,
      })
    }
  })

  test('desktop-store preserves zh-Hans across locale_changed followed by applyDirectModelsConfig', () => {
    const origDocument = globalThis.document
    const origStorage = globalThis.localStorage
    const store = new Map<string, string>()
    const fakeDoc = {
      documentElement: {
        lang: '',
        dataset: {} as Record<string, string>,
        style: {
          setProperty() {},
          removeProperty() {},
        },
        classList: {
          add() {},
          remove() {},
        },
      },
    }
    Object.defineProperty(globalThis, 'document', {
      value: fakeDoc,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
      configurable: true,
    })

    const initialSettings: SettingsState = {
      folder: '/tmp/vela',
      files: {
        config: '/tmp/vela/config.json',
        auth: '/tmp/vela/auth.json',
        models: '/tmp/vela/models.json',
      },
      setup: { state: 'ready' },
      providers: [],
      locale: 'en',
      resolvedLocale: 'en',
      theme: 'system',
      chatTextSize: 'default',
      reducedMotion: false,
      sidebarCollapsed: false,
      notificationsMuted: false,
      notificationStyle: 'hud',
      pinnedWorkspaces: [],
      homeDir: '/tmp',
      appInfo: {
        name: 'Vela',
        version: '0.14.29',
        sdkVersion: '0.14.29',
        runtime: 'desktop',
        packaged: false,
        platform: 'darwin',
        arch: 'arm64',
        electron: '45.3.2',
        node: '24.0.0',
      },
    }

    try {
      applyDesktopBridgeEvent({ type: 'settings', value: initialSettings })
      expect(getLocaleState()).toEqual({ preference: 'en', locale: 'en' })
      expect(fakeDoc.documentElement.lang).toBe('en')

      applyDesktopBridgeEvent({
        type: 'locale_changed',
        locale: 'zh-Hans',
        resolvedLocale: 'zh-Hans',
      })
      expect(desktopStoreSnapshot.settings?.locale).toBe('zh-Hans')
      expect(desktopStoreSnapshot.settings?.resolvedLocale).toBe('zh-Hans')
      expect(getLocaleState()).toEqual({
        preference: 'zh-Hans',
        locale: 'zh-Hans',
      })
      expect(fakeDoc.documentElement.lang).toBe('zh-Hans')

      // Mounting Settings > Models merges direct config and must NOT snap locale back to 'en'.
      applyDirectModelsConfig({
        folder: '/tmp/vela',
        files: initialSettings.files,
        setup: { state: 'ready' },
        model: {
          provider: 'openai',
          id: 'gpt-5',
          label: 'openai/gpt-5',
          thinking: true,
          source: 'catalog',
        },
        thinkingLevel: 'medium',
        providers: [],
      })
      expect(desktopStoreSnapshot.settings?.locale).toBe('zh-Hans')
      expect(desktopStoreSnapshot.settings?.resolvedLocale).toBe('zh-Hans')
      expect(desktopStoreSnapshot.settings?.model?.label).toBe('openai/gpt-5')
      expect(getLocaleState()).toEqual({
        preference: 'zh-Hans',
        locale: 'zh-Hans',
      })
      expect(fakeDoc.documentElement.lang).toBe('zh-Hans')
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: origDocument,
        configurable: true,
      })
      Object.defineProperty(globalThis, 'localStorage', {
        value: origStorage,
        configurable: true,
      })
    }
  })

  test('static prompt cache boundary: core system prompts never reference desktop UI locale', async () => {
    const promptDir = resolve(
      import.meta.dir,
      '../../../packages/vela/src/driver/prompt',
    )
    for await (const rel of new Glob('**/*.ts').scan(promptDir)) {
      const content = await Bun.file(join(promptDir, rel)).text()
      expect(content).not.toMatch(
        /\b(?:resolvedLocale|vela:locale|shared\/i18n|LOCALE_SPECS)\b/,
      )
    }
  })
})

describe('Slice 5 Projects & Settings localization (Glossary 4A)', () => {
  test('settings and projects catalogs align with Glossary 4A terms and pluralization', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    // All 7 canonical Settings tabs strictly match Glossary 4A.
    expect([
      tZh('settings.sections.general'),
      tZh('settings.sections.appearance'),
      tZh('settings.sections.notifications'),
      tZh('settings.sections.agents'),
      tZh('settings.sections.devices'),
      tZh('settings.sections.integrations'),
      tZh('settings.sections.about'),
    ]).toEqual([
      '通用',
      '外观与终端',
      '通知',
      '代理与模型',
      '设备与移动端',
      '集成',
      '关于与数据',
    ])

    // Projects Glossary terms.
    expect(tZh('projects.settings.mainSession')).toBe('主会话')
    expect(tZh('projects.settings.workerThreads')).toBe('子线程')
    expect(tZh('projects.settings.nav.memory')).toBe('记忆')
    expect(tZh('projects.settings.nav.routines')).toBe('定时唤醒')
    expect(tZh('settings.clusters.workspace')).toBe('工作区与连接')
    expect(tZh('settings.mobile.enableBridge')).toBe('启用宿主桥接')

    // Plurals across en and zh-Hans.
    expect(tEn('projects.memory.heroMeta', { count: 1 })).toContain('1 note')
    expect(tEn('projects.memory.heroMeta', { count: 3 })).toContain('3 notes')
    expect(tZh('projects.memory.heroMeta', { count: 3 })).toContain('3 条记忆')
    expect(tEn('settings.herdr.machines.liveTerminals', { count: 1 })).toBe(
      '1 live terminal',
    )
    expect(tEn('settings.herdr.machines.liveTerminals', { count: 4 })).toBe(
      '4 live terminals',
    )
    expect(tZh('settings.herdr.machines.liveTerminals', { count: 4 })).toBe(
      '4 个活跃终端',
    )
    expect(tEn('settings.mobile.statusRunningClients', { count: 1 })).toBe(
      '1 iPhone connected',
    )
    expect(tZh('settings.mobile.statusRunningClients', { count: 2 })).toBe(
      '已连接 2 台 iPhone',
    )
  })

  test('renderRichText preserves inline JSX nodes across repeated tokens and word-order changes', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    const enHtml = renderToStaticMarkup(
      createElement(
        'p',
        null,
        renderRichText(
          tEn('projects.setup.filesHint', {
            configFile: richToken('config'),
            authFile: richToken('auth'),
          }),
          {
            config: createElement('code', null, 'config.json'),
            auth: createElement('code', null, 'auth.json'),
          },
        ),
      ),
    )
    expect(enHtml).toBe(
      '<p>The model goes in <code>config.json</code> and the key in <code>auth.json</code>. Settings › General shows the folder.</p>',
    )

    const zhMcpHtml = renderToStaticMarkup(
      createElement(
        'span',
        null,
        renderRichText(
          tZh('settings.integrations.mcp.projectMcpDesc', {
            dirMode: richToken('dirMode'),
            secretMode: richToken('secretMode'),
          }),
          {
            dirMode: createElement('code', null, '0700'),
            secretMode: createElement('code', null, '0600'),
          },
        ),
      ),
    )
    expect(zhMcpHtml).toContain('<code>0700</code> 临时会话包')
    expect(zhMcpHtml).toContain('（<code>0600</code> 作用域令牌）')

    const repeatedHtml = renderToStaticMarkup(
      createElement(
        'span',
        null,
        renderRichText(
          `Use ${richToken('pi')} and (${richToken('pi')}/Vela) safely.`,
          {
            pi: createElement('code', null, 'pi'),
          },
        ),
      ),
    )
    expect(repeatedHtml).toBe(
      '<span>Use <code>pi</code> and (<code>pi</code>/Vela) safely.</span>',
    )
  })

  test('renders Memory lint banner in zh-Hans under I18nProvider', () => {
    const zhLint = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans', preference: 'zh-Hans' },
        createElement(MemoryLintBanner, {
          issues: [{ key: '1', name: 'conventions.md', message: 'Stale path' }],
        }),
      ),
    )
    expect(zhLint).toContain('记忆检查（1）')
  })

  test('localizes About tagline and Herdr machine connection badges in zh-Hans without raw enum leaks', () => {
    const baseSettings: SettingsState = {
      folder: '/tmp/vela',
      files: { config: '/tmp/vela/config.json', auth: '/tmp/vela/auth.json' },
      providers: [],
      setup: { required: false },
      theme: 'light',
      chatTextSize: 'default',
      appInfo: {
        name: 'Vela',
        version: '0.14.21',
        sdkVersion: '0.13.4',
        description: 'An AI coworker for your group chat.',
        copyright: 'Copyright © 2026 glows777',
        license: 'MIT',
        homepage: 'https://velab.si',
        repository: 'https://github.com/glows777/Vela',
        electron: '45.3.2',
        chrome: '146.0.0.0',
        node: '24.0.0',
        platform: 'darwin',
        arch: 'arm64',
      },
    }

    const aboutZh = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans', preference: 'zh-Hans' },
        createElement(About, { settings: baseSettings }),
      ),
    )
    expect(aboutZh).toContain('多引擎协作项目与编程代理工作台')
    expect(aboutZh).not.toContain('An AI coworker for your group chat.')

    const aboutDefaultZh = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans', preference: 'zh-Hans' },
        createElement(About, {
          settings: {
            ...baseSettings,
            appInfo: {
              ...baseSettings.appInfo!,
              description:
                'Multi-engine workspace for Projects and coding agents',
            },
          },
        }),
      ),
    )
    expect(aboutDefaultZh).toContain('多引擎协作项目与编程代理工作台')
    expect(aboutDefaultZh).not.toContain(
      'Multi-engine workspace for Projects and coding agents',
    )

    const aboutCustomZh = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans', preference: 'zh-Hans' },
        createElement(About, {
          settings: {
            ...baseSettings,
            appInfo: { ...baseSettings.appInfo!, description: 'Custom fork.' },
          },
        }),
      ),
    )
    expect(aboutCustomZh).toContain('Custom fork.')

    const disabledSnapshot: HerdrSnapshot = {
      connection: 'disabled',
      socketPath: null,
      version: null,
      coreName: null,
      features: [],
      terminals: [],
      machines: [
        {
          name: 'buildbox',
          target: 'dev@buildbox',
          id: 'm1',
          host: 'buildbox',
          version: '0.4.0',
          state: 'disconnected',
          session: null,
          temporary: false,
        },
      ],
      docs: {},
    }

    const machinesZh = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-Hans', preference: 'zh-Hans' },
        createElement(HerdrMachinesSection, {
          snapshot: disabledSnapshot,
          connected: false,
          localLive: 0,
          liveCounts: new Map(),
          copiedId: null,
          onCopy: () => {},
          onError: () => {},
        }),
      ),
    )
    expect(machinesZh).toContain('本机')
    expect(machinesZh).toContain('已禁用')
    expect(machinesZh).not.toContain('>disabled<')
    expect(machinesZh).toContain('离线')
    expect(machinesZh).not.toContain('>disconnected<')
  })
})

describe('shared domain i18n single-source iOS .xcstrings compiler', () => {
  function setupSharedIosFixture(opts: {
    enCommon: Record<string, unknown>
    zhCommon: Record<string, unknown>
    manifestEntries: readonly unknown[]
    existingXcstrings: Record<string, unknown>
  }): { root: string; xcPath: string } {
    const root = mkdtempSync(join(tmpdir(), 'vela-i18n-shared-ios-'))
    dirs.push(root)
    const i18nDir = join(root, 'apps/desktop/src/shared/i18n')
    const enDir = join(i18nDir, 'locales/en')
    const zhDir = join(i18nDir, 'locales/zh-Hans')
    const iosResDir = join(
      root,
      'apps/mobile/Packages/VelaMobile/Sources/VelaUI/Resources',
    )
    mkdirSync(enDir, { recursive: true })
    mkdirSync(zhDir, { recursive: true })
    mkdirSync(iosResDir, { recursive: true })

    for (const domain of I18N_DOMAINS) {
      writeFileSync(
        join(enDir, `${domain}.json`),
        JSON.stringify(domain === 'common' ? opts.enCommon : {}, null, 2),
      )
      writeFileSync(
        join(zhDir, `${domain}.json`),
        JSON.stringify(domain === 'common' ? opts.zhCommon : {}, null, 2),
      )
    }

    writeFileSync(
      join(i18nDir, 'shared-ios-manifest.json'),
      JSON.stringify(
        {
          target:
            'apps/mobile/Packages/VelaMobile/Sources/VelaUI/Resources/Localizable.xcstrings',
          entries: opts.manifestEntries,
        },
        null,
        2,
      ),
    )

    const xcPath = join(iosResDir, 'Localizable.xcstrings')
    writeFileSync(
      xcPath,
      `${JSON.stringify(
        {
          sourceLanguage: 'en',
          strings: opts.existingXcstrings,
          version: '1.0',
        },
        null,
        2,
      )}\n`,
    )
    return { root, xcPath }
  }

  test('compiles plain, parameterized, reordered multi-placeholder, and plural shared keys while preserving iOS-native entries', async () => {
    const { root, xcPath } = setupSharedIosFixture({
      enCommon: {
        'common.status.working': 'Working',
        'common.copy.moved': 'Moved {file} to {dest}',
        'common.copy.summary': 'Moved {file} ({count} files)',
        'common.count.items': { one: '{count} item', other: '{count} items' },
      },
      zhCommon: {
        'common.status.working': '工作中',
        'common.copy.moved': '已移至 {dest}：{file}',
        'common.copy.summary': '已移动 {count} 个文件：{file}',
        'common.count.items': { other: '{count} 项' },
      },
      manifestEntries: [
        'common.status.working',
        {
          desktopKey: 'common.copy.moved',
          placeholders: { file: '%@', dest: '%@' },
        },
        {
          desktopKey: 'common.copy.summary',
          placeholders: { file: '%@', count: '%lld' },
        },
        {
          desktopKey: 'common.count.items',
          placeholders: { count: '%lld' },
        },
      ],
      existingXcstrings: {
        'iOS Native Only': {
          localizations: {
            en: {
              stringUnit: { state: 'translated', value: 'iOS Native Only' },
            },
            'zh-Hans': {
              stringUnit: { state: 'translated', value: '仅限 iOS 原生' },
            },
          },
        },
        Working: {
          comment: 'Preserved entry comment',
          localizations: {
            en: { stringUnit: { state: 'translated', value: 'Working' } },
            'zh-Hans': { stringUnit: { state: 'translated', value: '旧文案' } },
          },
        },
      },
    })

    // Drift detected before sync.
    const before = checkSharedIosCatalog(root)
    expect(before.errors.length).toBe(1)
    expect(before.errors[0]).toContain('out of date')

    const synced = syncSharedIosCatalog(root)
    expect(synced.errors).toEqual([])
    expect(synced.changed).toBe(true)
    expect(synced.compiledCount).toBe(4)
    expect(synced.nativePreservedCount).toBe(1)

    const written = JSON.parse(readFileSync(xcPath, 'utf8')) as {
      strings: Record<string, Record<string, unknown>>
    }
    expect(Object.keys(written.strings)).toEqual([
      '%lld items',
      'Moved %@ (%lld files)',
      'Moved %@ to %@',
      'Working',
      'iOS Native Only',
    ])
    expect(written.strings.Working).toEqual({
      comment: 'Preserved entry comment',
      localizations: {
        en: { stringUnit: { state: 'translated', value: 'Working' } },
        'zh-Hans': { stringUnit: { state: 'translated', value: '工作中' } },
      },
    })
    expect(written.strings['Moved %@ to %@']).toEqual({
      localizations: {
        en: {
          stringUnit: { state: 'translated', value: 'Moved %@ to %@' },
        },
        'zh-Hans': {
          stringUnit: { state: 'translated', value: '已移至 %2$@：%1$@' },
        },
      },
    })
    expect(written.strings['Moved %@ (%lld files)']).toEqual({
      localizations: {
        en: {
          stringUnit: { state: 'translated', value: 'Moved %@ (%lld files)' },
        },
        'zh-Hans': {
          stringUnit: {
            state: 'translated',
            value: '已移动 %2$lld 个文件：%1$@',
          },
        },
      },
    })
    expect(written.strings['%lld items']).toEqual({
      localizations: {
        en: {
          variations: {
            plural: {
              one: { stringUnit: { state: 'translated', value: '%lld item' } },
              other: {
                stringUnit: { state: 'translated', value: '%lld items' },
              },
            },
          },
        },
        'zh-Hans': {
          variations: {
            plural: {
              other: { stringUnit: { state: 'translated', value: '%lld 项' } },
            },
          },
        },
      },
    })
    // iOS-native key preserved untouched.
    expect(written.strings['iOS Native Only']).toBeDefined()

    // Integrated check: writeGeneratedFiles + analyzeI18n(checkGenerated: true)
    // must pass end-to-end with positional specifiers (%2$@, %1$@ and %2$lld, %1$@).
    const initial = await analyzeI18n(root)
    writeGeneratedFiles(initial, root)
    const checked = await analyzeI18n(root, { checkGenerated: true })
    expect(checked.errors).toEqual([])
    expect(checked.ios.pending).toBe(false)
    expect(checked.ios.locales['zh-Hans']?.placeholderMismatches).toEqual([])

    // Check passes with zero errors and second sync is a no-op.
    expect(checkSharedIosCatalog(root).errors).toEqual([])
    expect(syncSharedIosCatalog(root).changed).toBe(false)
  })

  test('fails loudly on missing manifest when invoked directly or required by analyzeI18n', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-i18n-no-manifest-'))
    dirs.push(root)
    const localesDir = join(root, 'apps/desktop/src/shared/i18n/locales')
    for (const locale of ['en', 'zh-Hans']) {
      for (const domain of I18N_DOMAINS) {
        mkdirSync(join(localesDir, locale), { recursive: true })
        writeFileSync(join(localesDir, locale, `${domain}.json`), '{}\n')
      }
    }

    expect(compileSharedIosCatalog(root).errors[0]).toContain(
      'Missing shared iOS i18n manifest',
    )
    const initial = await analyzeI18n(root)
    writeGeneratedFiles(initial, root)
    const strictCheck = await analyzeI18n(root, {
      checkGenerated: true,
      requireSharedIosManifest: true,
    })
    expect(
      strictCheck.errors.some((e) =>
        e.includes('Missing shared iOS i18n manifest'),
      ),
    ).toBe(true)
  })

  test('fails loudly on missing desktop keys, unmapped or unused placeholders, and duplicate iOS keys', () => {
    const { root } = setupSharedIosFixture({
      enCommon: {
        'common.dupA': 'Close',
        'common.dupB': 'Close',
        'common.needsParam': 'Open {name}',
      },
      zhCommon: {
        'common.dupA': '关闭',
        'common.dupB': '关闭',
        'common.needsParam': '打开 {name}',
      },
      manifestEntries: [
        'common.missingKey',
        'common.dupA',
        'common.dupB',
        { desktopKey: 'common.needsParam', placeholders: { extra: '%@' } },
      ],
      existingXcstrings: {},
    })

    const compiled = compileSharedIosCatalog(root)
    expect(compiled.errors.join('\n')).toContain('common.missingKey')
    expect(compiled.errors.join('\n')).toContain('duplicate target iOS key')
    expect(compiled.errors.join('\n')).toContain('missing Swift placeholder')
    expect(compiled.errors.join('\n')).toContain('unused placeholder')
  })
})
