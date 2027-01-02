import { afterEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildLicenseManifest,
  DESKTOP_OUTPUT_REL,
  IOS_OUTPUT_REL,
  normalizeCanonicalHttpsUrl,
  parseDirectGoRequires,
  parseDirectSpmPackages,
  renderDesktopLicensesModule,
  renderIosLicensesJson,
  runGenerateLicenses,
} from '../../../scripts/generate-licenses.ts'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import { About } from '../src/renderer/settings/about.tsx'
import {
  buildLicenseCategoryCounts,
  filterOpenSourceLicenses,
} from '../src/renderer/settings/open-source-licenses-dialog.tsx'
import { filterSettingsSearchEntries } from '../src/renderer/settings/settings-search.ts'
import type { SettingsState } from '../src/shared/bridge.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import {
  OPEN_SOURCE_LICENSES,
  SPECIAL_THANKS,
} from '../src/shared/open-source-licenses.generated.ts'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

const ABOUT_TEST_SETTINGS: SettingsState = {
  folder: '/tmp/vela-licenses-test',
  files: {
    config: '/tmp/vela-licenses-test/config.json',
    auth: '/tmp/vela-licenses-test/auth.json',
  },
  locale: 'en',
  theme: 'light',
  chatTextSize: 'default',
  model: 'anthropic/claude-sonnet-4-5',
  providers: [],
  appInfo: {
    name: 'Vela',
    version: '0.19.0',
    sdkVersion: '0.15.0',
    description: 'Multi-engine workspace for Projects and coding agents',
    copyright: 'Copyright © 2026 glows777',
    license: 'MIT',
    homepage: 'https://velab.si',
    repository: 'https://github.com/glows777/Vela',
    electron: '45.3.2',
    chrome: '134.0.0',
    node: '22.18.0',
    platform: 'darwin',
    arch: 'arm64',
  },
}

const tempRoots: string[] = []

function createTempRepoSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-licenses-drift-'))
  tempRoots.push(dir)

  const filesToCopy = [
    'packages/vela/package.json',
    'apps/desktop/package.json',
    'apps/desktop/native/screen-host/go.mod',
    'apps/mobile/Packages/VelaMobile/Package.swift',
    'apps/mobile/Packages/VelaMobile/Package.resolved',
    DESKTOP_OUTPUT_REL,
    IOS_OUTPUT_REL,
  ]
  for (const rel of filesToCopy) {
    const dest = join(dir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(join(REPO_ROOT, rel), dest)
  }

  cpSync(
    join(REPO_ROOT, 'apps/desktop/src/assets/fonts'),
    join(dir, 'apps/desktop/src/assets/fonts'),
    { recursive: true },
  )
  cpSync(
    join(REPO_ROOT, 'apps/mobile/Vela/Art'),
    join(dir, 'apps/mobile/Vela/Art'),
    { recursive: true },
  )

  // Symlink read-only local node_modules so the offline generator resolves installed packages.
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'))
  for (const ws of [
    'apps/desktop/node_modules',
    'packages/vela/node_modules',
  ]) {
    const src = join(REPO_ROOT, ws)
    if (existsSync(src)) {
      symlinkSync(src, join(dir, ws))
    }
  }

  return dir
}

afterEach(() => {
  applyLocalePreference('en', 'en', false)
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Open-Source Licenses generator & deterministic --check gate', () => {
  test('normalizeCanonicalHttpsUrl canonicalizes repository shorthands and rejects unsafe schemes', () => {
    expect(
      normalizeCanonicalHttpsUrl('git+https://github.com/glows777/Vela.git'),
    ).toBe('https://github.com/glows777/Vela')
    expect(normalizeCanonicalHttpsUrl('github:eemeli/yaml')).toBe(
      'https://github.com/eemeli/yaml',
    )
    expect(normalizeCanonicalHttpsUrl('lukeed/clsx')).toBe(
      'https://github.com/lukeed/clsx',
    )
    expect(
      normalizeCanonicalHttpsUrl(
        'https://github.com/openartifactsai/open-artifacts#readme',
      ),
    ).toBe('https://github.com/openartifactsai/open-artifacts')
    expect(normalizeCanonicalHttpsUrl('javascript:alert(1)')).toBeUndefined()
    expect(normalizeCanonicalHttpsUrl('file:///etc/passwd')).toBeUndefined()
    expect(normalizeCanonicalHttpsUrl('')).toBeUndefined()
  })

  test('parseDirectGoRequires extracts direct modules and excludes // indirect lines', () => {
    const sample = `
module example.com/test

require (
	github.com/pion/webrtc/v4 v4.1.4
	github.com/ebitengine/purego v0.11.1
)

require (
	github.com/google/uuid v1.6.0 // indirect
)
`
    expect(parseDirectGoRequires(sample)).toEqual([
      { module: 'github.com/ebitengine/purego', version: 'v0.11.1' },
      { module: 'github.com/pion/webrtc/v4', version: 'v4.1.4' },
    ])
  })

  test('parseDirectSpmPackages extracts canonical direct SwiftPM packages', () => {
    const sample = `
dependencies: [
    .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", "1.18.0"..<"1.19.0"),
    .package(url: "https://github.com/stasel/WebRTC", from: "153.0.0"),
]
`
    expect(parseDirectSpmPackages(sample)).toEqual([
      {
        identity: 'swiftterm',
        url: 'https://github.com/migueldeicaza/SwiftTerm',
        declaredVersion: '1.18.0',
      },
      {
        identity: 'webrtc',
        url: 'https://github.com/stasel/WebRTC',
        declaredVersion: '153.0.0',
      },
    ])
  })

  test('buildLicenseManifest is deterministic, skips workspace self-dep, and ships non-empty verbatim texts', () => {
    const first = buildLicenseManifest(REPO_ROOT)
    const second = buildLicenseManifest(REPO_ROOT)

    expect(renderDesktopLicensesModule(first)).toBe(
      renderDesktopLicensesModule(second),
    )
    expect(renderIosLicensesJson(first)).toBe(renderIosLicensesJson(second))

    const ids = new Set(first.desktop.map((entry) => entry.id))
    expect(ids.size).toBe(first.desktop.length)
    expect(first.desktop.some((entry) => entry.name === '@glows777/vela')).toBe(
      false,
    )

    const categories = new Set(first.desktop.map((entry) => entry.category))
    expect(categories).toEqual(new Set(['desktop', 'core', 'native', 'fonts']))

    for (const entry of [...first.desktop, ...first.ios]) {
      expect(entry.version.length).toBeGreaterThan(0)
      expect(entry.license.length).toBeGreaterThan(0)
      expect(entry.licenseText.trim().length).toBeGreaterThan(40)
      if (entry.url) {
        expect(entry.url.startsWith('https://')).toBe(true)
      }
    }

    expect(first.ios.map((entry) => entry.name)).toEqual([
      'Barlow',
      'SwiftTerm',
      'Textual',
      'WebRTC',
    ])
    const iosBarlow = first.ios.find((entry) => entry.name === 'Barlow')
    expect(iosBarlow?.license).toBe('OFL-1.1')
    expect(iosBarlow?.licenseText).toContain(
      'SIL OPEN FONT LICENSE Version 1.1',
    )

    // Verify embedded Apache-2.0 text (used by Go module purego) is byte-identical to official ASF text.
    const purego = first.desktop.find(
      (entry) => entry.name === 'github.com/ebitengine/purego',
    )
    const officialApache2 = readFileSync(
      join(REPO_ROOT, 'apps/desktop/node_modules/@openartifactsai/cli/LICENSE'),
      'utf8',
    )
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .trim()
    expect(purego?.licenseText).toBe(officialApache2)

    expect(first.specialThanks.map((item) => item.id)).toEqual([
      'pi',
      'herdrCore',
      'alma',
    ])
  })

  test('runGenerateLicenses --check catches both output and input-source drift and fails loudly on uncurated dependencies', () => {
    const clean = runGenerateLicenses({ repoRoot: REPO_ROOT, checkOnly: true })
    expect(clean.ok).toBe(true)
    expect(clean.driftedFiles).toEqual([])

    const sandbox = createTempRepoSandbox()
    expect(runGenerateLicenses({ repoRoot: sandbox, checkOnly: true }).ok).toBe(
      true,
    )

    // Input-source drift: bump a pinned Go module version in go.mod -> Desktop output drifts.
    const goModFile = join(sandbox, 'apps/desktop/native/screen-host/go.mod')
    const originalGoMod = readFileSync(goModFile, 'utf8')
    writeFileSync(
      goModFile,
      originalGoMod.replace('purego v0.11.1', 'purego v0.12.0'),
      'utf8',
    )
    const goDrift = runGenerateLicenses({ repoRoot: sandbox, checkOnly: true })
    expect(goDrift.ok).toBe(false)
    expect(goDrift.driftedFiles).toEqual([DESKTOP_OUTPUT_REL])

    // Fail loudly when an uncurated direct Go module is added instead of emitting silent fallback text.
    writeFileSync(
      goModFile,
      originalGoMod.replace(
        'github.com/ebitengine/purego v0.11.1',
        'github.com/ebitengine/purego v0.11.1\n\tgithub.com/example/uncurated v1.0.0',
      ),
      'utf8',
    )
    expect(() =>
      runGenerateLicenses({ repoRoot: sandbox, checkOnly: true }),
    ).toThrow(/missing curated license metadata for direct Go module/)
    writeFileSync(goModFile, originalGoMod, 'utf8')

    // Input-source drift: bump a pinned SwiftPM version in Package.resolved -> iOS output drifts.
    const resolvedFile = join(
      sandbox,
      'apps/mobile/Packages/VelaMobile/Package.resolved',
    )
    const originalResolved = readFileSync(resolvedFile, 'utf8')
    writeFileSync(
      resolvedFile,
      originalResolved.replace('"version" : "1.18.0"', '"version" : "1.18.9"'),
      'utf8',
    )
    const spmDrift = runGenerateLicenses({ repoRoot: sandbox, checkOnly: true })
    expect(spmDrift.ok).toBe(false)
    expect(spmDrift.driftedFiles).toEqual([IOS_OUTPUT_REL])
    writeFileSync(resolvedFile, originalResolved, 'utf8')

    // Output drift: mutate generated Desktop & iOS manifests directly.
    const desktopFile = join(sandbox, DESKTOP_OUTPUT_REL)
    writeFileSync(
      desktopFile,
      `${readFileSync(desktopFile, 'utf8')}\n// drift\n`,
      'utf8',
    )
    const iosFile = join(sandbox, IOS_OUTPUT_REL)
    writeFileSync(iosFile, '{}\n', 'utf8')
    const bothDrift = runGenerateLicenses({
      repoRoot: sandbox,
      checkOnly: true,
    })
    expect(bothDrift.ok).toBe(false)
    expect(bothDrift.driftedFiles).toEqual([DESKTOP_OUTPUT_REL, IOS_OUTPUT_REL])
  })
})

describe('Open-Source Licenses Desktop filtering, About wiring & bilingual search', () => {
  test('filterOpenSourceLicenses & buildLicenseCategoryCounts filter by name, SPDX, description, and category', () => {
    const allCounts = buildLicenseCategoryCounts(OPEN_SOURCE_LICENSES, '')
    expect(allCounts.total).toBe(OPEN_SOURCE_LICENSES.length)
    expect(allCounts.byCategory.desktop).toBeGreaterThan(0)
    expect(allCounts.byCategory.core).toBeGreaterThan(0)
    expect(allCounts.byCategory.native).toBeGreaterThan(0)
    expect(allCounts.byCategory.fonts).toBe(3)

    const fontOnly = filterOpenSourceLicenses(OPEN_SOURCE_LICENSES, '', 'fonts')
    expect(fontOnly.map((e) => e.license)).toEqual([
      'OFL-1.1',
      'OFL-1.1',
      'OFL-1.1',
    ])

    const bySpdx = filterOpenSourceLicenses(
      OPEN_SOURCE_LICENSES,
      'BSD-3-Clause',
      null,
    )
    expect(bySpdx.some((entry) => entry.name === 'diff')).toBe(true)

    const byNameAndCategory = filterOpenSourceLicenses(
      OPEN_SOURCE_LICENSES,
      'pion webrtc/v4',
      'native',
    )
    expect(byNameAndCategory.map((e) => e.name)).toEqual([
      'github.com/pion/webrtc/v4',
    ])

    const byDescriptionToken = filterOpenSourceLicenses(
      OPEN_SOURCE_LICENSES,
      'pion webrtc',
      'native',
    )
    expect(byDescriptionToken.length).toBeGreaterThanOrEqual(2)

    expect(SPECIAL_THANKS.map((item) => item.name)).toEqual([
      'pi',
      'herdr-core',
      'yetone/alma',
    ])
  })

  test('About renders colophon link and #row-open-source in EN and zh-Hans, indexed by bilingual Settings search', () => {
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(About, {
          settings: ABOUT_TEST_SETTINGS,
          highlightRowId: 'row-open-source',
        }),
      ),
    )
    expect(enHtml).toContain('data-about-open-source-link="true"')
    expect(enHtml).toContain('id="row-open-source"')
    expect(enHtml).toContain('data-search-hit="true"')
    expect(enHtml).toContain('Open-source licenses')
    expect(enHtml).toContain('Open-source licenses &amp; acknowledgements')
    expect(enHtml).toContain(`${OPEN_SOURCE_LICENSES.length} direct packages`)

    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(About, { settings: ABOUT_TEST_SETTINGS }),
      ),
    )
    expect(zhHtml).toContain('开源许可与致谢')
    expect(zhHtml).toContain(`${OPEN_SOURCE_LICENSES.length} 个直接依赖`)

    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')
    for (const [query, translator] of [
      ['open-source licenses', tEn],
      ['spdx', tEn],
      ['开源许可', tZh],
      ['致谢', tZh],
    ] as const) {
      const hits = filterSettingsSearchEntries(query, translator)
      expect(
        hits.some(
          (hit) =>
            hit.entry.section === 'about' &&
            hit.entry.rowId === 'row-open-source',
        ),
      ).toBe(true)
    }
  })
})
