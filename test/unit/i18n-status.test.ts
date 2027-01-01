import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { I18N_DOMAINS } from '../../apps/desktop/src/shared/i18n/locales.ts'
import {
  analyzeI18n,
  formatMarkdownReport,
  formatTextReport,
  writeGeneratedFiles,
  writeRatchetFile,
} from '../../scripts/i18n-status.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function createFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'vela-i18n-status-'))
  dirs.push(root)

  const localesBase = join(root, 'apps/desktop/src/shared/i18n/locales')
  for (const locale of ['en', 'zh-Hans']) {
    for (const domain of I18N_DOMAINS) {
      writeJson(join(localesBase, locale, `${domain}.json`), {})
    }
  }

  writeJson(join(localesBase, 'en/common.json'), {
    'common.brand': 'Vela',
    'common.save': 'Save',
    'common.greet': 'Hello {name}',
    'common.files': {
      one: '{count} file',
      other: '{count} files',
    },
  })
  writeJson(join(localesBase, 'zh-Hans/common.json'), {
    'common.brand': 'Vela',
    'common.save': '保存',
    'common.greet': '你好 {name}',
    'common.files': {
      other: '{count} 个文件',
    },
  })

  mkdirSync(join(root, 'apps/desktop/src/renderer/settings'), {
    recursive: true,
  })
  writeFileSync(
    join(root, 'apps/desktop/src/renderer/settings/sample.tsx'),
    `import { useI18n } from '../i18n.tsx'
export function Sample() {
  const { t } = useI18n()
  return <button>{t('common.save')}</button>
}
`,
    'utf8',
  )

  return root
}

describe('scripts/i18n-status', () => {
  test('passes clean fixture with generated files, ratchet, text and markdown formatting', async () => {
    const root = createFixtureRepo()
    const initial = await analyzeI18n(root)
    expect(initial.errors).toEqual([])
    expect(initial.warnings).toEqual([])
    expect(initial.ios.pending).toBe(true)

    writeGeneratedFiles(initial, root)
    writeRatchetFile(initial, root)

    const checked = await analyzeI18n(root, {
      checkGenerated: true,
      checkRatchet: true,
    })
    expect(checked.errors).toEqual([])
    expect(checked.warnings).toEqual([])
    expect(checked.desktop.locales['zh-Hans'].translated).toBe(4)
    expect(checked.desktop.locales['zh-Hans'].total).toBe(4)
    expect(checked.desktop.locales['zh-Hans'].percent).toBe(100)
    expect(checked.desktop.extraction.hardcodedCount).toBe(0)

    const text = formatTextReport(checked)
    expect(text).toContain('Vela i18n Status')
    expect(text).toContain('Desktop   zh-Hans   complete')
    expect(text).toContain('iOS       zh-Hans   pending')

    const md = formatMarkdownReport(checked)
    expect(md).toContain('## Vela i18n Status')
    expect(md).toContain('| Desktop | `zh-Hans` |')
  })

  test('catches missing key, extra key, placeholder mismatch, plural mismatch, and identical warning', async () => {
    const root = createFixtureRepo()
    writeJson(
      join(root, 'apps/desktop/src/shared/i18n/locales/zh-Hans/common.json'),
      {
        'common.brand': 'Vela',
        'common.save': 'Save', // identical non-DNT -> warning
        'common.greet': '你好 {wrong}', // placeholder mismatch -> error
        // common.files missing -> error
        'common.ghost': '多余', // extra key -> error
      },
    )

    const result = await analyzeI18n(root)
    expect(
      result.errors.some((e) =>
        e.includes('zh-Hans/common.json#common.files: missing'),
      ),
    ).toBe(true)
    expect(
      result.errors.some((e) =>
        e.includes('zh-Hans/common.json#common.ghost: extra'),
      ),
    ).toBe(true)
    expect(
      result.errors.some((e) =>
        e.includes('zh-Hans/common.json#common.greet: placeholder mismatch'),
      ),
    ).toBe(true)
    expect(
      result.warnings.some((w) =>
        w.includes('zh-Hans/common.json#common.save: identical to English'),
      ),
    ).toBe(true)
    // DNT exact match ('Vela') must NOT warn.
    expect(result.warnings.some((w) => w.includes('common.brand'))).toBe(false)
  })

  test('catches missing required plural categories in en and stale generated files', async () => {
    const root = createFixtureRepo()
    const initial = await analyzeI18n(root)
    writeGeneratedFiles(initial, root)
    writeRatchetFile(initial, root)

    // Corrupt generated files -> drift detected on both barrel and per-domain type file.
    writeFileSync(
      join(root, 'apps/desktop/src/shared/i18n/types.generated.ts'),
      '// stale\n',
      'utf8',
    )
    writeFileSync(
      join(root, 'apps/desktop/src/shared/i18n/generated/common.generated.ts'),
      '// stale\n',
      'utf8',
    )
    const drifted = await analyzeI18n(root, { checkGenerated: true })
    expect(
      drifted.errors.some((e) =>
        e.includes('types.generated.ts is out of date'),
      ),
    ).toBe(true)
    expect(
      drifted.errors.some((e) =>
        e.includes('generated/common.generated.ts is out of date'),
      ),
    ).toBe(true)

    // Remove required `one` category from English plural entry.
    writeJson(
      join(root, 'apps/desktop/src/shared/i18n/locales/en/common.json'),
      {
        'common.brand': 'Vela',
        'common.save': 'Save',
        'common.greet': 'Hello {name}',
        'common.files': {
          other: '{count} files',
        },
      },
    )
    const pluralErr = await analyzeI18n(root)
    expect(
      pluralErr.errors.some((e) =>
        e.includes('missing required plural category "one" for en'),
      ),
    ).toBe(true)
  })

  test('enforces Desktop extraction ratchet ceilings and requires tightening when counts drop', async () => {
    const root = createFixtureRepo()
    const initial = await analyzeI18n(root)
    writeGeneratedFiles(initial, root)
    writeRatchetFile(initial, root)

    // Introduce a new hardcoded JSX string -> regresses settings domain from 0 -> 2.
    writeFileSync(
      join(root, 'apps/desktop/src/renderer/settings/sample.tsx'),
      `export function Sample() {
  return <button title="Save changes">Save changes</button>
}
`,
      'utf8',
    )
    const regressed = await analyzeI18n(root, { checkRatchet: true })
    expect(regressed.desktop.extraction.hardcodedCount).toBe(2)
    expect(
      regressed.errors.some((e) =>
        e.includes('Desktop domain "settings" hardcoded strings regressed'),
      ),
    ).toBe(true)

    // Record ratchet at 2, then remove hardcoded strings -> must fail until ratchet is lowered.
    writeRatchetFile(regressed, root)
    writeFileSync(
      join(root, 'apps/desktop/src/renderer/settings/sample.tsx'),
      `import { useI18n } from '../i18n.tsx'
export function Sample() {
  const { t } = useI18n()
  return <button>{t('common.save')}</button>
}
`,
      'utf8',
    )
    const staleCeiling = await analyzeI18n(root, { checkRatchet: true })
    expect(
      staleCeiling.errors.some(
        (e) =>
          e.includes(
            'Desktop hardcoded UI strings dropped below ratchet ceiling',
          ) && e.includes('--update-ratchet'),
      ),
    ).toBe(true)
    expect(
      staleCeiling.errors.some(
        (e) =>
          e.includes(
            'Desktop domain "settings" hardcoded strings dropped below ratchet ceiling',
          ) && e.includes('--update-ratchet'),
      ),
    ).toBe(true)

    // Tightening the ratchet restores green status.
    writeRatchetFile(staleCeiling, root)
    const tightened = await analyzeI18n(root, { checkRatchet: true })
    expect(tightened.errors).toEqual([])

    // Verify iOS ratchet tightening too: simulate ceiling 1 -> actual 0 fails with --update-ratchet.
    writeJson(join(root, 'scripts/i18n-ratchet.json'), {
      ...tightened.ratchet!,
      ios: { uncatalogedStrings: 1 },
    })
    const staleIos = await analyzeI18n(root, { checkRatchet: true })
    expect(
      staleIos.errors.some(
        (e) =>
          e.includes(
            'iOS uncataloged Swift UI strings dropped below ratchet ceiling',
          ) && e.includes('--update-ratchet'),
      ),
    ).toBe(true)
  })

  test('parses iOS .xcstrings catalogs and flags missing translations, specifier mismatches, and bare VelaUI Text()', async () => {
    const root = createFixtureRepo()
    const initial = await analyzeI18n(root)
    writeGeneratedFiles(initial, root)

    const xcstringsPath = join(
      root,
      'apps/mobile/Packages/VelaMobile/Sources/VelaUI/Resources/Localizable.xcstrings',
    )
    writeJson(xcstringsPath, {
      sourceLanguage: 'en',
      version: '1.0',
      strings: {
        Settings: {
          localizations: {
            en: { stringUnit: { state: 'translated', value: 'Settings' } },
            'zh-Hans': { stringUnit: { state: 'translated', value: '设置' } },
          },
        },
        'Connected to %@': {
          localizations: {
            en: {
              stringUnit: { state: 'translated', value: 'Connected to %@' },
            },
            'zh-Hans': {
              stringUnit: { state: 'translated', value: '已连接 %lld' },
            },
          },
        },
        'Untranslated label': {
          localizations: {
            en: {
              stringUnit: { state: 'translated', value: 'Untranslated label' },
            },
          },
        },
        'Non translatable': {
          shouldTranslate: false,
        },
      },
    })

    const swiftDir = join(
      root,
      'apps/mobile/Packages/VelaMobile/Sources/VelaUI',
    )
    mkdirSync(swiftDir, { recursive: true })
    writeFileSync(
      join(swiftDir, 'SampleView.swift'),
      `import SwiftUI
struct SampleView: View {
  var body: some View {
    VStack {
      Text("Bare string missing module bundle")
      Text("Settings", bundle: .module)
      Text(VelaL10n.settingsTitle)
    }
  }
}
`,
      'utf8',
    )

    const iosResult = await analyzeI18n(root)
    expect(iosResult.ios.pending).toBe(false)
    expect(iosResult.ios.totalKeys).toBe(3)
    expect(iosResult.ios.locales['zh-Hans']?.translated).toBe(2)
    expect(iosResult.ios.locales['zh-Hans']?.missing).toHaveLength(1)
    expect(
      iosResult.ios.locales['zh-Hans']?.placeholderMismatches,
    ).toHaveLength(1)
    expect(iosResult.ios.uncatalogedCount).toBe(1)
    expect(iosResult.ios.hits[0]?.reason).toBe('missing-module-bundle')
    expect(
      iosResult.errors.some((e) => e.includes('iOS zh-Hans: missing')),
    ).toBe(true)
    expect(
      iosResult.errors.some((e) =>
        e.includes('iOS zh-Hans: placeholder mismatch'),
      ),
    ).toBe(true)
  })

  test('validates Swift positional format specifiers semantically across argument positions and types', async () => {
    const root = createFixtureRepo()
    const xcstringsPath = join(
      root,
      'apps/mobile/Packages/VelaMobile/Sources/VelaUI/Resources/Localizable.xcstrings',
    )
    writeJson(xcstringsPath, {
      sourceLanguage: 'en',
      version: '1.0',
      strings: {
        'Moved %@ to %@': {
          localizations: {
            en: {
              stringUnit: { state: 'translated', value: 'Moved %@ to %@' },
            },
            'zh-Hans': {
              stringUnit: {
                state: 'translated',
                value: '已移至 %2$@：%1$@',
              },
            },
          },
        },
        'Copied %@ (%lld files)': {
          localizations: {
            en: {
              stringUnit: {
                state: 'translated',
                value: 'Copied %@ (%lld files)',
              },
            },
            'zh-Hans': {
              stringUnit: {
                state: 'translated',
                value: '已复制 %2$lld 个文件：%1$@',
              },
            },
          },
        },
        'Swapped %@ (%lld items)': {
          localizations: {
            en: {
              stringUnit: {
                state: 'translated',
                value: 'Swapped %@ (%lld items)',
              },
            },
            'zh-Hans': {
              stringUnit: {
                state: 'translated',
                value: '错误 %1$lld：%2$@',
              },
            },
          },
        },
        'Mixed %@ and %@': {
          localizations: {
            en: {
              stringUnit: { state: 'translated', value: 'Mixed %@ and %@' },
            },
            'zh-Hans': {
              stringUnit: { state: 'translated', value: '混用 %2$@ 和 %@' },
            },
          },
        },
        'Skipped %@ and %@': {
          localizations: {
            en: {
              stringUnit: { state: 'translated', value: 'Skipped %@ and %@' },
            },
            'zh-Hans': {
              stringUnit: {
                state: 'translated',
                value: '跳过 %2$@ 和 %3$@',
              },
            },
          },
        },
      },
    })

    const result = await analyzeI18n(root)
    const mismatches =
      result.ios.locales['zh-Hans']?.placeholderMismatches ?? []
    expect(mismatches.some((m) => m.includes('Moved %@ to %@'))).toBe(false)
    expect(mismatches.some((m) => m.includes('Copied %@ (%lld files)'))).toBe(
      false,
    )
    expect(mismatches.some((m) => m.includes('Swapped %@ (%lld items)'))).toBe(
      true,
    )
    expect(mismatches.some((m) => m.includes('Mixed %@ and %@'))).toBe(true)
    expect(mismatches.some((m) => m.includes('Skipped %@ and %@'))).toBe(true)
    expect(mismatches).toHaveLength(3)
  })
})
