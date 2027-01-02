/**
 * Real-Electron end-to-end test for `Settings › Integrations`:
 * mounts the real `IntegrationsService` + `registerIntegrationsIpc` + real
 * `preload/integrations.ts` bridge + real Vite renderer bundle against an
 * isolated scratch `HOME` seeded with outdated managed items and external skills.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { AGY_HOST_CONTEXT_PLUGIN_VERSION } from '../src/main/herdr/adapters/agy/host-context-hook.ts'
import type { SettingsState } from '../src/shared/bridge.ts'
import { FINAL_PLUMBING_DENYLIST } from './fixtures/artifacts-final-samples.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from './renderer-test-harness.ts'

let scratch = ''
let fakeHome = ''
let fakeUserData = ''
let app: ElectronApplication | undefined
let page: Page | undefined

function seedOutdatedHostState(home: string) {
  // 1. Legacy v1.0.0 Antigravity host plugin (managed outdated)
  const agyDir = join(home, '.gemini', 'config', 'plugins', 'vela-desktop-host')
  mkdirSync(join(agyDir, 'hooks'), { recursive: true })
  writeFileSync(
    join(agyDir, 'plugin.json'),
    `${JSON.stringify(
      {
        name: 'vela-desktop-host',
        version: '1.0.0',
        description: 'Vela Desktop host context hook (legacy)',
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  writeFileSync(
    join(agyDir, 'hooks.json'),
    '{"vela-desktop-host":{}}\n',
    'utf8',
  )
  writeFileSync(
    join(agyDir, 'hooks', 'session-start.sh'),
    '#!/bin/sh\n# managed-by: vela-desktop-host\n# version: 1.0.0\necho "{}"\n',
    'utf8',
  )

  // 2. Outdated Vela-managed shared intelligent-ui skill
  const sharedSkillDir = join(home, '.agents', 'skills', 'intelligent-ui')
  mkdirSync(sharedSkillDir, { recursive: true })
  const oldSkillContent =
    '---\nname: intelligent-ui\ndescription: Old version\n---\nold body\n'
  writeFileSync(join(sharedSkillDir, 'SKILL.md'), oldSkillContent, 'utf8')
  writeFileSync(
    join(sharedSkillDir, '.vela-skill-meta.json'),
    `${JSON.stringify(
      {
        managedBy: 'vela-desktop',
        skill: 'intelligent-ui',
        sha256: createHash('sha256')
          .update(oldSkillContent, 'utf8')
          .digest('hex'),
        appVersion: '0.14.26',
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  // 3. External hand-edited intelligent-ui skill for Claude Code (must NOT be touched by Update all)
  const externalClaudeDir = join(home, '.claude', 'skills', 'intelligent-ui')
  mkdirSync(externalClaudeDir, { recursive: true })
  writeFileSync(
    join(externalClaudeDir, 'SKILL.md'),
    '---\nname: intelligent-ui\ndescription: Custom manual skill\n---\nmanual content\n',
    'utf8',
  )

  // 4. Empty Claude settings.json so external hook shows clean install diff
  writeFileSync(join(home, '.claude', 'settings.json'), '{}\n', 'utf8')

  // 4b. Seed a broken symlink inside ~/.agents/skills and a valid local git repo + non-git dir
  // so Safety Guards & Read-Only Harness Diagnostics are exercised live end-to-end.
  const brokenTarget = join(home, 'does-not-exist-skill-target')
  const brokenLink = join(home, '.agents', 'skills', 'broken-demo')
  if (process.platform !== 'win32') {
    symlinkSync(brokenTarget, brokenLink)
  }
  mkdirSync(join(home, 'sample-git-repo', '.git'), { recursive: true })
  mkdirSync(join(home, 'sample-non-git-dir'), { recursive: true })

  // 5. Materialized internal pi telemetry script (read-only inventory)
  const velaHerdrDir = join(home, '.vela', 'herdr')
  mkdirSync(velaHerdrDir, { recursive: true })
  writeFileSync(
    join(velaHerdrDir, 'vela-pi-telemetry.mjs'),
    '// seeded internal pi telemetry helper\nexport default {}\n',
    'utf8',
  )
}

async function buildIntegrationsHarness(
  desktop: string,
  outDir: string,
  home: string,
  userDataDir: string,
) {
  const bundledSkillDest = join(outDir, 'examples', 'skills', 'intelligent-ui')
  mkdirSync(bundledSkillDest, { recursive: true })
  copyFileSync(
    resolve(desktop, '../../examples/skills/intelligent-ui/SKILL.md'),
    join(bundledSkillDest, 'SKILL.md'),
  )

  const mainEntrySrc = join(outDir, 'integrations-main.ts')
  const preloadEntrySrc = join(outDir, 'integrations-preload.ts')

  const mainCode = `
import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import { setupIntegrationsIpc } from ${JSON.stringify(join(desktop, 'src/main/integrations/ipc.ts'))}

app.whenReady().then(() => {
  const controller = setupIntegrationsIpc({
    home: ${JSON.stringify(home)},
    velaAgentDir: ${JSON.stringify(join(home, '.vela'))},
    userDataDir: ${JSON.stringify(userDataDir)},
    openArtifactsAgents: {
      listAgentIntegrations: async () => ({
        runtimeVersion: '0.32.1',
        available: true,
        agents: [
          { id: 'vela', title: 'Vela', found: true, state: 'not_installed', version: null, actions: ['install'] },
          { id: 'claude-code', title: 'Claude Code', found: true, state: 'installed', version: '0.32.1', actions: ['uninstall'] },
          { id: 'codex', title: 'Codex', found: true, state: 'not_installed', version: null, actions: ['install'] },
          { id: 'antigravity', title: 'Antigravity', found: false, state: 'not_found', version: null, actions: [] },
          { id: 'pi', title: 'Pi', found: false, state: 'not_found', version: null, actions: [] },
        ],
      }),
      manageAgentIntegration: async (id, action) => ({
        ok: true,
        id,
        action,
        snapshot: {
          runtimeVersion: '0.32.1',
          available: true,
          agents: [
            { id: 'vela', title: 'Vela', found: true, state: action === 'install' ? 'installed' : 'not_installed', version: action === 'install' ? '0.32.1' : null, actions: [action === 'install' ? 'uninstall' : 'install'] },
          ],
        },
      }),
    },
    runTerminalAction: () => undefined,
  })
  app.on('before-quit', () => controller.dispose())

  const win = new BrowserWindow({
    show: process.platform === 'linux',
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  return win.loadURL('about:blank')
})
`
  writeFileSync(mainEntrySrc, mainCode, 'utf8')

  const preloadCode = `
import { contextBridge } from 'electron'
import { createIntegrationsBridge } from ${JSON.stringify(join(desktop, 'src/preload/integrations.ts'))}

contextBridge.exposeInMainWorld('__realIntegrationsBridge', createIntegrationsBridge())
`
  writeFileSync(preloadEntrySrc, preloadCode, 'utf8')

  const velaInternalDist = resolve(desktop, '../../packages/vela/dist')
  const mainBuild = await Bun.build({
    entrypoints: [mainEntrySrc],
    outdir: outDir,
    naming: 'electron.cjs',
    target: 'node',
    format: 'cjs',
    external: ['electron'],
    plugins: [
      {
        name: 'vela-internal-alias',
        setup(build) {
          build.onResolve(
            { filter: /^@glows777\/vela\/internal\// },
            (args) => {
              const sub = args.path.slice('@glows777/vela/internal/'.length)
              const rel =
                sub === 'desktop-installation'
                  ? 'shared/desktop-installation'
                  : sub
              return { path: join(velaInternalDist, `${rel}.js`) }
            },
          )
        },
      },
    ],
  })
  if (!mainBuild.success) {
    throw new Error(mainBuild.logs.map((l) => l.message).join('\n'))
  }

  const preloadBuild = await Bun.build({
    entrypoints: [preloadEntrySrc],
    outdir: outDir,
    naming: 'preload.cjs',
    target: 'node',
    format: 'cjs',
    external: ['electron'],
  })
  if (!preloadBuild.success) {
    throw new Error(preloadBuild.logs.map((l) => l.message).join('\n'))
  }

  await Bun.write(
    join(outDir, 'index.html'),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'" />
    <link rel="stylesheet" href="main.css" />
  </head>
  <body>
    <div id="root"></div>
    <script defer src="main.js"></script>
  </body>
</html>`,
  )
}

function installIntegrationsRendererBridge(seed: {
  baseSettings: SettingsState
}) {
  if (window.top !== window) return
  const w = window as unknown as {
    __realIntegrationsBridge: unknown
    __revealedPaths: string[]
    __copiedTexts: string[]
    vela: unknown
  }
  w.__revealedPaths = []
  w.__copiedTexts = []
  let currentSettings = { ...seed.baseSettings }
  const noop = async () => {}
  const noopSub = () => () => {}

  w.vela = {
    platform: 'darwin',
    integrations: w.__realIntegrationsBridge,
    update: noop,
    restoreUpdate: async () => undefined,
    onUpdate: noopSub,
    onUpdateSnapshot: noopSub,
    onEvent: noopSub,
    channels: async () => [{ name: 'local', description: 'Local' }],
    settings: async () => currentSettings,
    terminal: async () => undefined,
    saveModel: async () => currentSettings,
    saveLark: async () => currentSettings,
    savePreferences: async (patch: Record<string, unknown>) => {
      currentSettings = { ...currentSettings, ...patch }
      return currentSettings
    },
    legacyProjects: async () => [],
    sessions: async () => [],
    connection: async () => ({ connected: true }),
    listApprovals: async () => [],
    trayState: async () => ({ needsAttention: 0, active: 0 }),
    setActiveSessions: noop,
    listDrivers: async () => [],
    revealPath: async (p: string) => {
      w.__revealedPaths.push(p)
    },
    copyMessageCode: async (text: string) => {
      w.__copiedTexts.push(text)
    },
    herdr: {
      getSnapshot: async () => ({
        connection: 'offline',
        socketPath: '/tmp/herdr.sock',
        features: [],
        herdrAppAvailable: false,
        machines: [],
        templates: [],
        docs: {},
        terminals: [],
        sessionTitles: {},
      }),
      onSnapshot: noopSub,
      reconnect: noop,
      onNavigateTerminal: noopSub,
      onTranscriptUpdate: noopSub,
      onLivePreview: noopSub,
      getSettings: async () => ({
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: false,
        injectHostContext: false,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }),
      saveSettings: async (s: unknown) => s,
    },
    openArtifacts: {
      getStatus: async () => ({
        state: 'connected',
        version: '0.4.2',
        daemonUrl: null,
        features: [],
        embedOrigins: [],
      }),
      listArtifacts: async () => [],
      reconnect: async () => ({
        state: 'connected',
        version: '0.4.2',
        daemonUrl: null,
        features: [],
        embedOrigins: [],
      }),
      onEvent: noopSub,
    },
  }
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-integrations-e2e-'))
  fakeHome = join(scratch, 'home')
  fakeUserData = join(scratch, 'user-data')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(fakeUserData, { recursive: true })
  seedOutdatedHostState(fakeHome)

  const desktop = resolve(import.meta.dir, '..')
  await ensureTestRendererBundle(desktop, scratch)
  await buildIntegrationsHarness(desktop, scratch, fakeHome, fakeUserData)

  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    env: {
      HOME: fakeHome,
      TMPDIR: scratch,
      VELA_DIR: join(fakeHome, '.vela'),
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
    args: [
      ...(process.platform === 'linux'
        ? ['--ozone-platform=headless', '--no-sandbox']
        : []),
      `--user-data-dir=${join(scratch, 'profile')}`,
      join(scratch, 'electron.cjs'),
    ],
  })
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(installIntegrationsRendererBridge, {
    baseSettings: {
      ...initialSettings,
      theme: 'light',
      themePreset: 'mono',
      locale: 'en',
      homeDir: fakeHome,
      folder: join(fakeHome, '.vela'),
      files: {
        config: join(fakeHome, '.vela', 'config.json'),
        auth: join(fakeHome, '.vela', 'auth.json'),
      },
    },
  })
  page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)
}, 90_000)

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}, 20_000)

test('Settings › Integrations E2E: startup badge, section jumps, diff preview, managed-only Update all, Replace dialog, internal scripts, and zh-Hans', async () => {
  if (!page) throw new Error('Electron window not initialized')
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)

  // 1. Startup pure-fs getBadge() lights quiet dot on Sidebar Settings (accessible name stays exact "Settings").
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
  const settingsBtn = sidebar.getByRole('button', {
    name: 'Settings',
    exact: true,
  })
  await settingsBtn.waitFor()
  await settingsBtn.locator('[data-settings-integrations-dot="true"]').waitFor()

  // 2. Open Settings -> Integrations nav badge shows "2" (intelligent-ui + agy 1.0.0; external copies excluded).
  await settingsBtn.click()
  const nav = page.getByRole('navigation', { name: 'Settings sections' })
  await nav.locator('[data-integrations-nav-badge="2"]').waitFor()

  // 3. Open Settings › Integrations directly via the 7-tab left nav.
  await nav.getByRole('button', { name: /Integrations/ }).click()
  const panel = page.locator('[data-settings-integrations="true"]')
  await panel.waitFor()

  // Verify no horizontal overflow at default 1280×800 viewport and zero plumbing strings.
  const overflow = await panel.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1,
  )
  expect(overflow).toBe(false)
  const initialText = await panel.innerText()
  for (const forbidden of FINAL_PLUMBING_DENYLIST) {
    expect(initialText).not.toContain(forbidden)
  }

  // 4. Group 2 vela-project-mcp zero-pollution disclosure + Group 3 Prompt Injection (co-located Antigravity plugin + preview).
  const projectMcpRow = panel.locator('#row-project-mcp')
  await projectMcpRow.locator('button[aria-expanded]').click()
  await projectMcpRow.locator('[data-project-mcp-engine="claude"]').waitFor()
  await projectMcpRow.locator('[data-project-mcp-engine="agy"]').waitFor()
  expect(await projectMcpRow.innerText()).toContain('0700')

  const promptCard = panel.locator('#row-host-context')
  await promptCard.locator('button[aria-expanded]').first().click()
  await promptCard.locator('[data-integration-hook="agy"]').waitFor()
  await promptCard.locator('[data-host-context-preview-toggle="true"]').click()
  await promptCard.locator('[data-host-context-preview="true"]').waitFor()
  expect(
    await promptCard.locator('[data-host-context-preview="true"]').innerText(),
  ).toContain('Vela Desktop host context')
  expect(
    await page.locator('[data-settings-agy-host-hook="true"]').count(),
  ).toBe(0)

  // 5. Group 4 External Claude hook: expand disclosure, Preview diff (Collapsible), toggle Switch on/off against real ~/.claude/settings.json.
  const extHooksCard = panel.locator('#row-hooks')
  await extHooksCard.locator('button[aria-expanded]').first().click()
  const claudeHookRow = extHooksCard.locator('[data-integration-hook="claude"]')
  await claudeHookRow.waitFor()
  await claudeHookRow.getByRole('button', { name: 'Preview diff' }).click()
  const diffPre = claudeHookRow.locator('[data-hook-diff="claude"]')
  await diffPre.waitFor()
  expect(await diffPre.innerText()).toContain('SessionStart')

  const claudeHookSwitch = claudeHookRow.locator(
    '[data-exthook-switch="claude"]',
  )
  await claudeHookSwitch.click()
  await claudeHookRow.locator('[data-hook-state="installed"]').waitFor()
  expect(
    readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf8'),
  ).toContain('SessionStart')
  await claudeHookSwitch.click()
  await claudeHookRow.locator('[data-hook-state="absent"]').waitFor()

  // 6. Managed-only Fix & update (2): upgrades agy 1.0.0 -> 1.5.0 and managed intelligent-ui skill,
  // emits floating zero-layout-shift toast, and leaves external Claude skill untouched.
  const intelligentUiCard = panel.locator(
    '[data-integrations-intelligent-ui="true"]',
  )
  const updateAllBtn = panel.locator('[data-integrations-update-all="true"]')
  expect(await updateAllBtn.innerText()).toContain('Fix & update (2)')
  await updateAllBtn.click()
  await panel
    .locator('[data-integration-hook="agy"] [data-hook-state="installed"]')
    .waitFor()
  await intelligentUiCard
    .locator('[data-skill-target="shared"] [data-skill-state="installed"]')
    .waitFor()
  await panel.locator('[data-integrations-toast="notice"]').waitFor()

  // Verify real disk upgrades & non-destructive external skill preservation.
  const agyManifest = JSON.parse(
    readFileSync(
      join(
        fakeHome,
        '.gemini',
        'config',
        'plugins',
        'vela-desktop-host',
        'plugin.json',
      ),
      'utf8',
    ),
  ) as { version: string }
  expect(agyManifest.version).toBe(AGY_HOST_CONTEXT_PLUGIN_VERSION)
  expect(
    readFileSync(
      join(fakeHome, '.claude', 'skills', 'intelligent-ui', 'SKILL.md'),
      'utf8',
    ),
  ).toContain('manual content')
  expect(
    await intelligentUiCard
      .locator(
        '[data-skill-target="claude"] [data-skill-state="external_outdated"]',
      )
      .count(),
  ).toBe(1)
  expect(
    await panel.locator('[data-integrations-vela-project="true"]').count(),
  ).toBe(0)

  // Both Sidebar quiet dot and Settings nav badge clear immediately.
  expect(
    await sidebar.locator('[data-settings-integrations-dot="true"]').count(),
  ).toBe(0)
  expect(await nav.locator('[data-integrations-nav-badge]').count()).toBe(0)

  // 7. Batch Link missing (N) symlinks absent non-native engines (agy + pi) via Slice 2 API,
  // while leaving external Claude copy protected until explicit Replace… ConfirmDialog.
  await intelligentUiCard.locator('[data-iui-link-missing="true"]').click()
  const agySkillRow = intelligentUiCard.locator('[data-skill-target="agy"]')
  await agySkillRow
    .locator('[data-skill-state="linked"], [data-skill-state="installed"]')
    .waitFor()
  if (process.platform !== 'win32') {
    expect(
      lstatSync(
        join(fakeHome, '.gemini', 'config', 'skills', 'intelligent-ui'),
      ).isSymbolicLink(),
    ).toBe(true)
  }

  // Toggle agy Switch off and back on via parent chip, verifying bidirectional sync while keeping drawer open.
  const agySkillSwitch = agySkillRow.locator('[data-iui-switch="agy"]')
  const agySkillChip = intelligentUiCard.locator('[data-iui-chip="agy"]')
  expect(await agySkillSwitch.getAttribute('aria-checked')).toBe('true')
  expect(await agySkillChip.getAttribute('data-engine-chip-state')).toBe(
    'active',
  )
  await agySkillSwitch.click()
  await agySkillRow.locator('[data-skill-state="absent"]').waitFor()
  expect(await agySkillChip.getAttribute('data-engine-chip-state')).toBe('off')
  await agySkillChip.click()
  await agySkillRow
    .locator('[data-skill-state="linked"], [data-skill-state="installed"]')
    .waitFor()
  expect(await agySkillSwitch.getAttribute('aria-checked')).toBe('true')
  expect(await agySkillRow.isVisible()).toBe(true)

  // Explicit Replace… ConfirmDialog on external Claude intelligent-ui skill replaces it atomically.
  const claudeSkillRow = intelligentUiCard.locator(
    '[data-skill-target="claude"]',
  )
  await claudeSkillRow.getByRole('button', { name: 'Replace…' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  expect(await dialog.innerText()).toContain('intelligent-ui')
  await dialog.getByRole('button', { name: 'Replace skill' }).click()
  await claudeSkillRow.locator('[data-skill-state="installed"]').waitFor()
  const claudeSkillPath = join(fakeHome, '.claude', 'skills', 'intelligent-ui')
  const replacedContent = readFileSync(
    join(claudeSkillPath, 'SKILL.md'),
    'utf8',
  )
  expect(replacedContent).not.toContain('manual content')
  expect(existsSync(join(claudeSkillPath, '.vela-skill-meta.json'))).toBe(true)

  // 8. Collapsible read-only managed scripts section stays collapsed by default and reveals existing scripts.
  const scriptsCard = panel.locator(
    '[data-integrations-managed-scripts="true"]',
  )
  expect(await scriptsCard.locator('[data-managed-script]').count()).toBe(0)
  await scriptsCard
    .getByRole('button', { name: /Internal runtime helpers/ })
    .click()
  const piRow = scriptsCard.locator('[data-managed-script="pi-telemetry"]')
  await piRow.waitFor()
  await piRow.getByRole('button', { name: 'Reveal' }).click()
  const revealed = await page.evaluate(
    () => (window as unknown as { __revealedPaths: string[] }).__revealedPaths,
  )
  expect(revealed).toEqual([
    join(fakeHome, '.vela', 'herdr', 'vela-pi-telemetry.mjs'),
  ])

  // 8b. Safety Guards 5-engine controls + Custom `.vela/guards/` Trusted Repositories add/error/revoke.
  const safetyCard = panel.locator('#row-safety-guards')
  await safetyCard.waitFor()
  await safetyCard.locator('button[aria-expanded]').first().click()
  const safetyClaudeRow = safetyCard.locator(
    '[data-safety-guard-engine="claude"]',
  )
  await safetyClaudeRow.waitFor()
  await safetyClaudeRow
    .locator('[data-safety-guard-action="claude:install"]')
    .click()
  await safetyClaudeRow
    .locator('[data-safety-guard-state="installed"]')
    .waitFor()
  expect(
    readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf8'),
  ).toContain('vela-safety-guard')

  await safetyCard.locator('[data-safety-guard-custom-toggle="true"]').click()
  const repoInput = safetyCard.locator('[data-trust-repo-input="true"]')
  await repoInput.waitFor()
  // Reject non-git dir with loud inline error.
  await repoInput.fill(join(fakeHome, 'sample-non-git-dir'))
  await safetyCard.locator('[data-trust-repo-submit="true"]').click()
  const trustError = safetyCard.locator('[data-trust-repo-error="true"]')
  await trustError.waitFor()
  expect(await trustError.innerText()).toContain('Git repository')

  // Trust real git repo root, verify row appears, then revoke cleanly.
  const sampleRepo = join(fakeHome, 'sample-git-repo')
  await repoInput.fill(sampleRepo)
  await safetyCard.locator('[data-trust-repo-submit="true"]').click()
  const trustedList = safetyCard.locator('[data-trusted-repos-list="true"]')
  await trustedList.waitFor()
  expect(await trustedList.innerText()).toContain('sample-git-repo')
  await trustedList.locator('button[data-revoke-trusted-repo]').first().click()
  await safetyCard.locator('[data-trusted-repos-empty="true"]').waitFor()

  // Remove Claude safety guard cleanly via Switch.
  await safetyClaudeRow.locator('[data-safety-guard-switch="claude"]').click()
  await safetyClaudeRow.locator('[data-safety-guard-state="absent"]').waitFor()

  // Seed Codex with invalid JSON and verify Install missing installs ONLY the 4 absent installable engines
  // without failing on Codex or modifying Codex's broken file.
  const brokenCodexPath = join(fakeHome, '.codex', 'hooks.json')
  mkdirSync(join(fakeHome, '.codex'), { recursive: true })
  writeFileSync(brokenCodexPath, '{ broken', 'utf8')
  await panel.locator('[data-integrations-refresh="true"]').click()
  await safetyCard
    .locator(
      '[data-safety-guard-engine="codex"] [data-safety-guard-state="invalid_json"]',
    )
    .waitFor()
  const installMissingBtn = safetyCard.locator(
    '[data-safety-guard-install-missing="true"]',
  )
  expect(await installMissingBtn.innerText()).toContain('(4)')
  await installMissingBtn.click()
  await safetyCard
    .locator(
      '[data-safety-guard-engine="vela"] [data-safety-guard-state="installed"]',
    )
    .waitFor()
  expect(readFileSync(brokenCodexPath, 'utf8')).toBe('{ broken')
  expect(await panel.locator('[data-integrations-toast="error"]').count()).toBe(
    0,
  )
  writeFileSync(brokenCodexPath, '{}\n', 'utf8')
  await panel.locator('[data-integrations-refresh="true"]').click()
  await safetyCard
    .locator(
      '[data-safety-guard-engine="codex"] [data-safety-guard-state="absent"]',
    )
    .waitFor()

  // 8c. Read-only Cross-Engine Diagnostics card starts collapsed, scans on expand,
  // auto-refreshes when Safety Guards mutate, re-scans, and copies home-redacted report.
  const diagCard = panel.locator('#row-harness-diagnostics')
  await diagCard.waitFor()
  expect(
    await diagCard
      .locator('[data-diag-toggle="true"]')
      .getAttribute('aria-expanded'),
  ).toBe('false')
  await diagCard.locator('[data-diag-toggle="true"]').click()
  await diagCard.locator('[data-diag-skill-dir="shared"]').waitFor()
  if (process.platform !== 'win32') {
    await diagCard
      .locator('[data-diag-finding="skills:broken:shared:broken-demo"]')
      .waitFor()
  }
  // Remove Codex safety guard while Diagnostics stays open -> Codex absent finding appears automatically!
  await diagCard
    .locator('[data-diag-finding="safety-guards:absent:codex"]')
    .waitFor()
  await safetyCard.locator('[data-safety-guard-action="codex:install"]').click()
  await diagCard
    .locator('[data-diag-finding="safety-guards:absent:codex"]')
    .waitFor({ state: 'detached' })

  await diagCard.locator('[data-diag-rescan="true"]').click()
  await diagCard.locator('[data-diag-copy="true"]').click()
  await panel.locator('[data-integrations-toast="notice"]').waitFor()
  const copiedTexts = await page.evaluate(
    () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts,
  )
  expect(copiedTexts.length).toBeGreaterThanOrEqual(1)
  const latestReport = copiedTexts[copiedTexts.length - 1]!
  expect(latestReport).toContain('Vela Desktop Harness Diagnostics (Read-Only)')
  expect(latestReport).not.toContain(fakeHome)
  expect(latestReport).toContain('~/.agents/skills')
  if (process.platform !== 'win32') {
    expect(latestReport).toContain('broken-demo')
  }
  // Verify read-only diagnostics never removed or modified the broken symlink in ~/.agents/skills.
  if (process.platform !== 'win32') {
    expect(
      lstatSync(
        join(fakeHome, '.agents', 'skills', 'broken-demo'),
      ).isSymbolicLink(),
    ).toBe(true)
  }

  // 9. Dark theme + zh-Hans localization switch renders all groups cleanly with zero overflow or plumbing leaks.
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
  })
  await nav.getByRole('button', { name: 'General' }).click()
  await page.locator('#general-language').click()
  await page.getByRole('option', { name: /简体中文/ }).click()
  await page
    .getByRole('navigation', { name: '设置分栏' })
    .getByRole('button', { name: '集成' })
    .click()
  await panel.waitFor()
  await panel.getByText('Vela 接入的 Skill').waitFor()
  const zhText = await panel.innerText()
  expect(zhText).toContain('Vela 接入的 Skill')
  expect(zhText).toContain('Vela 接入的 MCP 与插件')
  expect(zhText).toContain('Vela 注入的 Prompt')
  expect(zhText).toContain('外部终端 Hooks、命令行与内部脚本')
  expect(zhText).not.toContain('Vela Project 技能')
  for (const forbidden of FINAL_PLUMBING_DENYLIST) {
    expect(zhText).not.toContain(forbidden)
  }
  expect(
    await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1),
  ).toBe(false)

  expect(pageErrors).toEqual([])
}, 60_000)
