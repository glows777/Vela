import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RuntimeSettingsState } from '@glows777/vela'
import { Glob } from 'bun'
import { applyDesktopPreferences } from '../src/main/desktop-maintenance.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  applyLocalePreference,
  applyStoredLocale,
  getLocaleState,
  installLocaleSync,
  LOCALE_STORAGE_KEY,
} from '../src/renderer/i18n.tsx'
import { buildLanguageOptions } from '../src/renderer/settings/general.tsx'
import type { AppInfo, Event } from '../src/shared/bridge.ts'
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

const RUNTIME_SETTINGS: RuntimeSettingsState = {
  folder: '/tmp/vela',
  files: { config: '/tmp/vela/config.json', auth: '/tmp/vela/auth.json' },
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
      '悬浮通知',
    )
    expect(tZh('settings.general.language.system')).toBe('跟随系统')
    expect(tZh('settings.general.appearance.chatTextSize')).toBe('对话字号')
    expect(tZh('settings.general.lifecycle.stopDaemonSub')).toContain('Lark')
    expect(tZh('settings.general.files.velaFolder')).toContain('Vela')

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
