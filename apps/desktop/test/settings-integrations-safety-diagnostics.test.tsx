import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import { HarnessDiagnosticsSection } from '../src/renderer/settings/settings-integrations-diagnostics.tsx'
import { SafetyGuardsSection } from '../src/renderer/settings/settings-integrations-safety-guards.tsx'
import { formatUpdateItemLabel } from '../src/renderer/settings/settings-integrations-shared.tsx'
import { filterSettingsSearchEntries } from '../src/renderer/settings/settings-search.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import type {
  HarnessDiagnosticsFinding,
  HarnessDiagnosticsSnapshot,
  IntegrationsSnapshot,
  SafetyGuardSnapshot,
} from '../src/shared/integrations.ts'
import { FINAL_PLUMBING_DENYLIST } from './fixtures/artifacts-final-samples.ts'

const SAMPLE_SAFETY_GUARDS: SafetyGuardSnapshot = {
  version: '1.0.0',
  scriptPath: '/Users/test/.vela/guards/vela-safety-guard.mjs',
  wrapperPath: '/Users/test/.vela/guards/vela-safety-guard.sh',
  customGuardsDir: '/Users/test/.vela/guards',
  customGuardCount: 1,
  customGuardPaths: ['/Users/test/.vela/guards/custom-prod.sh'],
  trustedGuardRepos: ['/Users/test/code/trusted-app'],
  skippedUntrustedGuardPaths: [
    '/Users/test/code/untrusted-app/.vela/guards/check.mjs',
  ],
  engines: [
    {
      id: 'claude',
      title: 'Claude Code',
      path: '/Users/test/.claude/settings.json',
      state: 'installed',
      actions: ['remove'],
    },
    {
      id: 'codex',
      title: 'Codex',
      path: '/Users/test/.codex/hooks.json',
      state: 'outdated',
      actions: ['update', 'remove'],
    },
    {
      id: 'agy',
      title: 'Antigravity',
      path: '/Users/test/.gemini/config/hooks.json',
      state: 'invalid_json',
      actions: [],
      error: 'Unexpected token } in hooks.json',
    },
    {
      id: 'pi',
      title: 'Pi',
      path: '/Users/test/.pi/agent/extensions/vela-safety-guard.ts',
      state: 'unmanaged',
      actions: [],
      error: 'Unmanaged custom file at path.',
    },
    {
      id: 'vela',
      title: 'Vela',
      path: '/Users/test/.vela/extensions/vela-safety-guard.ts',
      state: 'absent',
      actions: ['install'],
    },
  ],
  hasOutdatedManaged: true,
}

const ALL_DIAG_FINDINGS: readonly HarnessDiagnosticsFinding[] = [
  {
    id: 'f1',
    severity: 'error',
    category: 'skills',
    path: '/Users/test/.agents/skills/dangling',
    code: 'skill_broken_symlink',
    params: { skill: 'dangling', target: '/missing/dir' },
  },
  {
    id: 'f2',
    severity: 'warning',
    category: 'skills',
    engine: 'pi',
    path: '/Users/test/.pi/agent/skills',
    code: 'skill_dir_unreadable',
    params: { target: 'Pi' },
  },
  {
    id: 'f3',
    severity: 'warning',
    category: 'skills',
    engine: 'claude',
    path: '/Users/test/.claude/skills',
    code: 'skill_cross_engine_drift',
    params: {
      engine: 'Claude Code',
      missingCount: 2,
      sharedCount: 5,
      sample: 'alpha, beta',
    },
  },
  {
    id: 'f4',
    severity: 'error',
    category: 'safety_guards',
    engine: 'agy',
    path: '/Users/test/.gemini/config/hooks.json',
    code: 'safety_guard_invalid_json',
    params: { engine: 'Antigravity' },
  },
  {
    id: 'f5',
    severity: 'warning',
    category: 'safety_guards',
    engine: 'codex',
    path: '/Users/test/.codex/hooks.json',
    code: 'safety_guard_outdated',
    params: { engine: 'Codex', version: '1.0.0' },
  },
  {
    id: 'f6',
    severity: 'warning',
    category: 'safety_guards',
    engine: 'pi',
    path: '/Users/test/.pi/agent/extensions/vela-safety-guard.ts',
    code: 'safety_guard_unmanaged',
    params: { engine: 'Pi' },
  },
  {
    id: 'f7',
    severity: 'warning',
    category: 'safety_guards',
    engine: 'vela',
    path: '/Users/test/.vela/extensions/vela-safety-guard.ts',
    code: 'safety_guard_absent',
    params: { engine: 'Vela' },
  },
  {
    id: 'f8',
    severity: 'warning',
    category: 'safety_guards',
    path: '/Users/test/repo/.vela/guards/check.mjs',
    code: 'safety_guard_untrusted_repo_skipped',
    params: { count: 2 },
  },
  {
    id: 'f9',
    severity: 'warning',
    category: 'integrations',
    path: '/Users/test/.agents/skills/intelligent-ui',
    code: 'integration_skill_outdated',
    params: { target: 'shared' },
  },
  {
    id: 'f10',
    severity: 'warning',
    category: 'integrations',
    engine: 'agy',
    path: '/Users/test/.gemini/config/plugins/vela-desktop-host',
    code: 'integration_hook_outdated',
    params: { engine: 'Antigravity' },
  },
  {
    id: 'f11',
    severity: 'error',
    category: 'integrations',
    engine: 'claude',
    path: '/Users/test/.claude/settings.json',
    code: 'integration_hook_invalid_json',
    params: { engine: 'Claude Code' },
  },
  {
    id: 'f12',
    severity: 'warning',
    category: 'integrations',
    engine: 'codex',
    code: 'integration_open_artifacts_outdated',
    params: { engine: 'Codex' },
  },
  {
    id: 'f13',
    severity: 'error',
    category: 'integrations',
    engine: 'claude',
    code: 'integration_open_artifacts_broken',
    params: { engine: 'Claude Code' },
  },
]

const SAMPLE_DIAGNOSTICS: HarnessDiagnosticsSnapshot = {
  checkedAt: 1_700_000_000_000,
  counts: { healthy: 4, warning: 9, error: 4 },
  engineSkillCounts: [
    {
      id: 'shared',
      title: '~/.agents/skills',
      path: '/Users/test/.agents/skills',
      exists: true,
      skillCount: 5,
      brokenSymlinkCount: 1,
    },
    {
      id: 'claude',
      title: 'Claude Code',
      path: '/Users/test/.claude/skills',
      exists: true,
      skillCount: 3,
      brokenSymlinkCount: 0,
    },
    {
      id: 'codex',
      title: 'Codex',
      path: '/Users/test/.codex/skills',
      exists: true,
      skillCount: 0,
      brokenSymlinkCount: 0,
    },
    {
      id: 'agy',
      title: 'Antigravity',
      path: '/Users/test/.gemini/antigravity-cli/skills',
      exists: false,
      skillCount: 0,
      brokenSymlinkCount: 0,
    },
    {
      id: 'pi',
      title: 'Pi',
      path: '/Users/test/.pi/agent/skills',
      exists: true,
      skillCount: 1,
      brokenSymlinkCount: 0,
    },
    {
      id: 'vela',
      title: 'Vela',
      path: '/Users/test/.vela/skills',
      exists: true,
      skillCount: 1,
      brokenSymlinkCount: 0,
    },
  ],
  findings: [...ALL_DIAG_FINDINGS],
}

const noop = () => {}

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

describe('Settings › Integrations Safety Guards & Read-Only Diagnostics UI', () => {
  test('renders SafetyGuardsSection across all 5 engine states, trusted repos, and skipped guards in en and zh-Hans', () => {
    for (const locale of ['en', 'zh-Hans'] as const) {
      applyLocalePreference(locale, locale, false)
      const t = createTranslator(locale)
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(SafetyGuardsSection, {
            snapshot: SAMPLE_SAFETY_GUARDS,
            busyKey: null,
            anyBusy: false,
            onAction: noop,
            onInstallMissing: noop,
            onSetRepoTrust: async () => ({ ok: true }),
            onPickDirectory: async () => undefined,
            defaultOpen: true,
            defaultCustomOpen: true,
            t,
          }),
        ),
      )

      expect(html).toContain('id="row-safety-guards"')
      expect(html).toContain('data-integrations-safety-guards="true"')
      expect(html).toContain('data-safety-guard-chip="claude"')
      expect(html).toContain('data-safety-guard-chip="codex"')
      expect(html).toContain('data-safety-guard-chip="agy"')
      expect(html).toContain('data-safety-guard-chip="pi"')
      expect(html).toContain('data-safety-guard-chip="vela"')
      expect(html).toContain('data-safety-guard-install-missing="true"')
      expect(html).toContain('data-safety-guard-action="vela:install"')
      expect(html).toContain('data-safety-guard-action="codex:update"')
      expect(html).toContain('data-safety-guard-action="claude:remove"')
      expect(html).toContain('Unexpected token } in hooks.json')
      expect(html).toContain('Unmanaged custom file at path.')
      expect(html).toContain('data-skipped-untrusted-guards="true"')
      expect(html).toContain('/Users/test/code/trusted-app')
      expect(html).toContain('data-trust-repo-input="true"')
      expect(html).toContain('data-trust-repo-browse="true"')
      expect(html).toContain('~/.agents/')
      expect(html).not.toContain('settings.integrations.safetyGuards.')

      for (const forbidden of FINAL_PLUMBING_DENYLIST) {
        expect(html).not.toContain(forbidden)
      }
    }
  })

  test('renders HarnessDiagnosticsSection collapsed by default and localizes all 13 finding codes in en and zh-Hans with zero ~/.agents/ mutation controls', () => {
    const coveredCodes = new Set<HarnessDiagnosticsFinding['code']>(
      ALL_DIAG_FINDINGS.map((f) => f.code),
    )
    expect(coveredCodes.size).toBe(13)

    for (const locale of ['en', 'zh-Hans'] as const) {
      applyLocalePreference(locale, locale, false)
      const t = createTranslator(locale)

      // Collapsed by default -> zero eager findings rendered.
      const collapsedHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(HarnessDiagnosticsSection, {
            onFetchDiagnostics: async () => SAMPLE_DIAGNOSTICS,
            t,
          }),
        ),
      )
      expect(collapsedHtml).toContain('id="row-harness-diagnostics"')
      expect(collapsedHtml).toContain('aria-expanded="false"')
      expect(collapsedHtml).not.toContain('data-diag-findings-list')

      // Expanded with all 13 findings -> 100% localized, zero raw keys, zero mutation buttons for ~/.agents/.
      const expandedHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(HarnessDiagnosticsSection, {
            onFetchDiagnostics: async () => SAMPLE_DIAGNOSTICS,
            initialSnapshot: SAMPLE_DIAGNOSTICS,
            defaultOpen: true,
            t,
          }),
        ),
      )
      expect(expandedHtml).toContain('data-diag-findings-list="true"')
      expect(expandedHtml).toContain('data-diag-count-healthy="4"')
      expect(expandedHtml).toContain('data-diag-count-warning="9"')
      expect(expandedHtml).toContain('data-diag-count-error="4"')
      expect(expandedHtml).toContain('data-diag-skill-dir="shared"')
      expect(expandedHtml).toContain('data-diag-rescan="true"')
      expect(expandedHtml).toContain('data-diag-copy="true"')
      expect(expandedHtml).toContain('/Users/test/.agents/skills/dangling')
      expect(expandedHtml).toContain('/Users/test/.claude/settings.json')
      expect(expandedHtml).not.toContain('settings.integrations.diagnostics.')
      expect(expandedHtml).toContain(
        locale === 'en' ? 'Shared (~/.agents)' : '共享 (~/.agents)',
      )

      for (const finding of ALL_DIAG_FINDINGS) {
        expect(expandedHtml).toContain(`data-diag-finding="${finding.id}"`)
      }

      for (const forbidden of FINAL_PLUMBING_DENYLIST) {
        expect(expandedHtml).not.toContain(forbidden)
      }
    }
  })

  test('indexes #row-safety-guards and #row-harness-diagnostics in bilingual Settings search and formats safety-guard updateAll labels cleanly', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    for (const [query, t, rowId] of [
      ['safety guards', tEn, 'row-safety-guards'],
      ['trusted repos', tEn, 'row-safety-guards'],
      ['安全守卫', tZh, 'row-safety-guards'],
      ['信任仓库', tZh, 'row-safety-guards'],
      ['diagnostics', tEn, 'row-harness-diagnostics'],
      ['symlink drift', tEn, 'row-harness-diagnostics'],
      ['跨引擎诊断', tZh, 'row-harness-diagnostics'],
      ['软链', tZh, 'row-harness-diagnostics'],
    ] as const) {
      const hits = filterSettingsSearchEntries(query, t)
      expect(
        hits.some(
          (hit) =>
            hit.entry.section === 'integrations' && hit.entry.rowId === rowId,
        ),
        `search "${query}" -> ${rowId}`,
      ).toBe(true)
    }

    const fakeSnap = {
      safetyGuards: SAMPLE_SAFETY_GUARDS,
      intelligentUi: { engines: [] },
      openArtifacts: { agents: [] },
    } as unknown as IntegrationsSnapshot

    expect(
      formatUpdateItemLabel(
        { id: 'safety-guard:codex', category: 'hooks', ok: false },
        fakeSnap,
        tEn,
      ),
    ).toBe('Codex safety guard')
    expect(
      formatUpdateItemLabel(
        { id: 'safety-guard:codex', category: 'hooks', ok: false },
        fakeSnap,
        tZh,
      ),
    ).toBe('Codex 安全守卫')
  })
})
