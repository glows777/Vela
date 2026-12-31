import { afterEach, describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import {
  formatRemoteHostEndpoint,
  HEADLESS_BRIDGE_COMMAND,
  listImportableHcMachines,
  sanitizeRemoteHostError,
} from '../src/renderer/settings/remote-hosts-rows.tsx'
import { SettingsDevices } from '../src/renderer/settings/settings-devices.tsx'
import { filterSettingsSearchEntries } from '../src/renderer/settings/settings-search.ts'
import type { HerdrSnapshot } from '../src/shared/herdr.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import {
  installRemoteHostsSettingsBridge,
  makeHost,
  makeMachine,
} from './fixtures/remote-hosts-settings-bridge.ts'
import { setupRendererHarness } from './renderer-test-harness.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

describe('Remote Hosts Settings helpers, SSR & bilingual search', () => {
  test('filterSettingsSearchEntries matches row-remote-hosts in EN and zh-Hans', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    const queries: Array<[string, ReturnType<typeof createTranslator>]> = [
      ['remote hosts', tEn],
      ['remote projects', tEn],
      ['vela://pair', tEn],
      ['远程主机', tZh],
      ['远程项目', tZh],
      ['远端主机', tZh],
    ]

    for (const [query, t] of queries) {
      const hits = filterSettingsSearchEntries(query, t)
      expect(
        hits.some(
          (hit) =>
            hit.entry.section === 'devices' &&
            hit.entry.rowId === 'row-remote-hosts',
        ),
      ).toBe(true)
    }

    // Existing Devices & Mobile search anchors remain intact.
    expect(
      filterSettingsSearchEntries('tailscale', tEn).some(
        (hit) =>
          hit.entry.section === 'devices' &&
          hit.entry.rowId === 'row-mobile-bridge',
      ),
    ).toBe(true)
    expect(
      filterSettingsSearchEntries('ssh', tEn).some(
        (hit) =>
          hit.entry.section === 'devices' && hit.entry.rowId === 'row-machines',
      ),
    ).toBe(true)
  })

  test('sanitizeRemoteHostError redacts bearer tokens, query params, JSON tokens, and pasted URIs', () => {
    const rawUri =
      'vela://pair?url=https%3A%2F%2Fbox.ts.net%3A8443&token=secret-token-abc999&name=Box'
    const sanitized = sanitizeRemoteHostError(
      new Error(
        `Error invoking remote method 'vela:remote-hosts:request': TypeError: Invalid URI ${rawUri} with Authorization: Bearer topsecret123 and {"token":"jsonsecret"} and https://user:pass@box.ts.net`,
      ),
      [rawUri],
    )
    expect(sanitized).not.toContain('secret-token-abc999')
    expect(sanitized).not.toContain('topsecret123')
    expect(sanitized).not.toContain('jsonsecret')
    expect(sanitized).not.toContain('user:pass')
    expect(sanitized).toContain('[REDACTED]')
  })

  test('formatRemoteHostEndpoint and listImportableHcMachines filter connected unpaired machines', () => {
    expect(formatRemoteHostEndpoint('https://studio-mac.ts.net:8443/')).toBe(
      'studio-mac.ts.net:8443',
    )
    expect(formatRemoteHostEndpoint('http://100.75.47.115:4747')).toBe(
      '100.75.47.115:4747',
    )

    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      version: '0.2.0',
      coreName: 'default',
      socketPath: '/tmp/hc.sock',
      features: [],
      machines: [
        makeMachine('mac-mini', { id: 'm1', host: '100.75.47.115' }),
        makeMachine('already-by-hc', { id: 'm2', host: '100.75.47.116' }),
        makeMachine('already-by-host', {
          id: 'm3',
          host: 'studio-mac.ts.net',
          target: 'dev@studio-mac.ts.net',
        }),
        makeMachine('offline-box', {
          id: 'm4',
          host: '100.75.47.120',
          state: 'disconnected',
        }),
      ],
      terminals: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }

    const existing = [
      makeHost({
        id: 'hc-1',
        name: 'Already HC',
        baseUrl: 'https://other.ts.net:8443',
        hcMachine: 'already-by-hc',
      }),
      makeHost({
        id: 'manual-1',
        name: 'Studio Mac',
        baseUrl: 'https://studio-mac.ts.net:8443',
      }),
    ]

    const candidates = listImportableHcMachines(snapshot, existing)
    expect(candidates.map((m) => m.name)).toEqual(['mac-mini'])
  })

  test('SettingsDevices SSR preserves row-machines, row-mobile-bridge, and mounts row-remote-hosts in EN and zh-Hans', () => {
    const enHtml = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(SettingsDevices, null)),
    )
    expect(enHtml).toContain('id="row-machines"')
    expect(enHtml).toContain('id="row-mobile-bridge"')
    expect(enHtml).toContain('id="row-remote-hosts"')
    expect(enHtml).toContain('Remote Hosts (Cross-Machine Projects)')
    expect(enHtml).toContain('No remote hosts connected')

    applyLocalePreference('zh-Hans', 'zh-Hans', false)
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsDevices, { highlightRowId: 'row-remote-hosts' }),
      ),
    )
    expect(zhHtml).toContain('id="row-remote-hosts"')
    expect(zhHtml).toContain('data-search-hit="true"')
    expect(zhHtml).toContain('远端主机（跨机 Projects）')
    expect(zhHtml).toContain('尚未连接远端主机')
  })
})

describe('Settings › Devices & Mobile › Remote Hosts (Electron Renderer UI)', () => {
  test('supports empty state, pairing URI paste with token redaction, hc one-click import + bridge_not_configured hint, auth_required re-auth, reconnect, remove, live events, and search jump', async () => {
    const init = await installRemoteHostsSettingsBridge(page)
    try {
      await openRenderer()
      await page.getByRole('button', { name: 'Settings' }).click()
      const nav = page.locator('nav[aria-label="Settings sections"]')

      // 1. Bilingual instant search jumps directly to #row-remote-hosts with highlight.
      const searchInput = page.locator('[data-settings-search="true"]')
      await searchInput.fill('远程项目')
      const searchHit = page.locator(
        '[data-search-result-row="row-remote-hosts"]',
      )
      await searchHit.waitFor()
      await searchHit.click()
      await page.locator('#row-remote-hosts[data-search-hit="true"]').waitFor()
      await page.locator('[data-remote-hosts-empty="true"]').waitFor()

      // 2. Manual `+ Add remote host` flow: sanitized error never echoes raw tokens, valid URI connects cleanly.
      await page
        .getByRole('button', { name: 'Add remote host', exact: true })
        .click()
      const addForm = page.locator('[data-remote-host-add-form="true"]')
      await addForm.waitFor({ state: 'visible' })
      const uriInput = addForm.getByLabel('Pairing URI')
      await uriInput.fill(
        'vela://pair?url=http%3A%2F%2Fbad-host%3A4747&token=super-secret-token-xyz987&name=Bad',
      )
      await addForm
        .getByRole('button', { name: 'Connect', exact: true })
        .click()
      const addAlert = addForm.locator('[role="alert"]')
      await addAlert.waitFor()
      const addAlertText = await addAlert.innerText()
      expect(addAlertText).toContain('[REDACTED]')
      expect(addAlertText).not.toContain('super-secret-token-xyz987')

      await uriInput.fill(
        'vela://pair?url=https%3A%2F%2Fstudio-mac.ts.net%3A8443&token=valid-secret-999&name=Studio%20Mac',
      )
      await addForm
        .getByRole('button', { name: 'Connect', exact: true })
        .click()
      const studioRow = page.locator('[data-remote-host-row="studio"]')
      await studioRow.waitFor()
      expect(await studioRow.innerText()).toContain('Studio Mac')
      expect(await studioRow.innerText()).toContain('Connected · 18 ms')
      expect(await studioRow.innerText()).toContain('studio-mac.ts.net:8443')

      // 3. Connected hc machines appear inline: unconfigured machine shows bridge_not_configured copyable hint;
      //    configured machine imports cleanly in one click.
      await page.evaluate(
        (machines) =>
          window.__remoteHostsSettingsTest?.setHerdrMachines(machines),
        [
          makeMachine('linux-box', { id: 'm-linux', host: '100.75.47.110' }),
          makeMachine('mac-mini', { id: 'm-mini', host: '100.75.47.115' }),
        ],
      )

      const linuxCandidate = page.locator(
        '[data-remote-host-hc-candidate="linux-box"]',
      )
      await linuxCandidate.waitFor()
      await linuxCandidate
        .getByRole('button', { name: 'Import', exact: true })
        .click()
      const setupHint = page.locator(
        '[data-remote-host-setup-hint="linux-box"]',
      )
      await setupHint.waitFor()
      expect(await setupHint.getAttribute('data-remote-host-probe-code')).toBe(
        'bridge_not_configured',
      )
      expect(await setupHint.innerText()).toContain(HEADLESS_BRIDGE_COMMAND)
      await setupHint.getByRole('button', { name: 'Copy', exact: true }).click()
      const copied = await page.evaluate(
        () => window.__remoteHostsSettingsTest?.copied ?? [],
      )
      expect(copied.at(-1)).toBe(HEADLESS_BRIDGE_COMMAND)

      const miniCandidate = page.locator(
        '[data-remote-host-hc-candidate="mac-mini"]',
      )
      await miniCandidate.waitFor()
      await miniCandidate
        .getByRole('button', { name: 'Import', exact: true })
        .click()
      const miniRow = page.locator('[data-remote-host-row="macmini"]')
      await miniRow.waitFor()
      expect(await miniRow.innerText()).toContain('Mac Mini')
      expect(await miniRow.innerText()).toContain('hc · mac-mini')
      expect(await miniCandidate.count()).toBe(0)

      // 4. Live REMOTE_HOSTS_EVENT updates status & projectsError diagnostic, and concurrent
      //    per-host Reconnect lets Host B reconnect while Host A's reconnect is still pending.
      await page.evaluate(
        (nextHosts) => {
          window.__remoteHostsSettingsTest?.emitHosts(nextHosts)
          window.__remoteHostsSettingsTest?.holdReconnect('studio')
        },
        [
          makeHost({
            id: 'studio',
            name: 'Studio Mac',
            status: {
              state: 'disconnected',
              latencyMs: null,
              lastConnectedAt: 1_000,
              projectsError:
                'Remote Host Bridge does not have Projects enabled (.projects-controller.lock).',
            },
          }),
          makeHost({
            id: 'macmini',
            name: 'Mac Mini',
            baseUrl: 'http://100.75.47.115:4747',
            serverId: 'srv-mac-mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            status: {
              state: 'disconnected',
              latencyMs: null,
              lastConnectedAt: 1_000,
            },
          }),
        ],
      )

      const projectsDiag = page.locator(
        '[data-remote-host-projects-error="studio"]',
      )
      await projectsDiag.waitFor()
      expect(await projectsDiag.innerText()).toContain(
        '.projects-controller.lock',
      )

      const studioReconnectBtn = studioRow.getByRole('button', {
        name: 'Reconnect',
        exact: true,
      })
      const miniReconnectBtn = miniRow.getByRole('button', {
        name: 'Reconnect',
        exact: true,
      })
      await studioReconnectBtn.click()
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-remote-host-row="studio"] button',
          )?.disabled === true,
      )
      // Host B stays enabled and reconnects immediately while Host A is still pending.
      expect(await miniReconnectBtn.isDisabled()).toBe(false)
      await miniReconnectBtn.click()
      await page
        .locator(
          '[data-remote-host-row="macmini"][data-remote-host-status="connected"]',
        )
        .waitFor()
      expect(await miniRow.innerText()).toContain('Connected · 16 ms')
      // Studio is still disconnected until its pending reconnect resolves.
      expect(await studioRow.getAttribute('data-remote-host-status')).toBe(
        'disconnected',
      )
      await page.evaluate(() => {
        window.__remoteHostsSettingsTest?.releaseReconnect('studio')
      })
      await page
        .locator(
          '[data-remote-host-row="studio"][data-remote-host-status="connected"]',
        )
        .waitFor()
      expect(await studioRow.innerText()).toContain('Connected · 21 ms')

      // Transition Mac Mini into auth_required for one-click Re-import from hc.
      await page.evaluate(
        (nextHosts) => window.__remoteHostsSettingsTest?.emitHosts(nextHosts),
        [
          makeHost({
            id: 'studio',
            name: 'Studio Mac',
            status: {
              state: 'connected',
              latencyMs: 21,
              lastConnectedAt: 1_000,
            },
          }),
          makeHost({
            id: 'macmini',
            name: 'Mac Mini',
            baseUrl: 'http://100.75.47.115:4747',
            serverId: 'srv-mac-mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            status: {
              state: 'auth_required',
              latencyMs: null,
              lastConnectedAt: 1_000,
            },
          }),
        ],
      )

      // 5. auth_required flows: one-click Re-import from linked hc machine on Mac Mini,
      //    and inline URI/token Re-authenticate with secret redaction on Studio Mac.
      await page
        .locator(
          '[data-remote-host-row="macmini"][data-remote-host-status="auth_required"]',
        )
        .waitFor()
      await miniRow
        .getByRole('button', { name: 'Re-import from hc', exact: true })
        .click()
      await page
        .locator(
          '[data-remote-host-row="macmini"][data-remote-host-status="connected"]',
        )
        .waitFor()

      await page.evaluate(
        (nextHosts) => window.__remoteHostsSettingsTest?.emitHosts(nextHosts),
        [
          makeHost({
            id: 'studio',
            name: 'Studio Mac',
            status: {
              state: 'auth_required',
              latencyMs: null,
              lastConnectedAt: 1_000,
            },
          }),
          makeHost({
            id: 'macmini',
            name: 'Mac Mini',
            baseUrl: 'http://100.75.47.115:4747',
            serverId: 'srv-mac-mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            status: {
              state: 'connected',
              latencyMs: 12,
              lastConnectedAt: 1_000,
            },
          }),
        ],
      )

      await studioRow
        .getByRole('button', { name: 'Re-authenticate', exact: true })
        .click()
      const reauthForm = page.locator('[data-remote-host-reauth="studio"]')
      await reauthForm.waitFor({ state: 'visible' })
      const reauthInput = reauthForm.getByLabel(
        'Updated pairing URI or bearer token',
      )
      await reauthInput.fill('bad-tok-secret-42')
      await reauthForm
        .getByRole('button', { name: 'Save', exact: true })
        .click()
      const reauthAlert = reauthForm.locator('[role="alert"]')
      await reauthAlert.waitFor()
      const reauthAlertText = await reauthAlert.innerText()
      expect(reauthAlertText).toContain('[REDACTED]')
      expect(reauthAlertText).not.toContain('bad-tok-secret-42')

      await reauthInput.fill(
        'vela://pair?url=https%3A%2F%2Fstudio-mac.ts.net%3A8443&token=rotated-fresh-999&name=Studio%20Mac',
      )
      await reauthForm
        .getByRole('button', { name: 'Save', exact: true })
        .click()
      await page
        .locator(
          '[data-remote-host-row="studio"][data-remote-host-status="connected"]',
        )
        .waitFor()

      // 6. Remove host opens ConfirmDialog and deletes row cleanly.
      await studioRow
        .getByRole('button', { name: 'Remove Studio Mac', exact: true })
        .click()
      const confirmBtn = page.getByRole('button', {
        name: 'Remove remote host',
        exact: true,
      })
      await confirmBtn.waitFor()
      await confirmBtn.click()
      await page.waitForFunction(
        () => !document.querySelector('[data-remote-host-row="studio"]'),
      )

      const calls = await page.evaluate(() => ({
        discover: window.__remoteHostsSettingsTest?.discoverCalls ?? [],
        imports: window.__remoteHostsSettingsTest?.importCalls ?? [],
        reconnects: window.__remoteHostsSettingsTest?.reconnectCalls ?? [],
        updateTokens: window.__remoteHostsSettingsTest?.updateTokenCalls ?? [],
        removes: window.__remoteHostsSettingsTest?.removeCalls ?? [],
      }))
      expect(calls.discover).toEqual(['linux-box', 'mac-mini'])
      expect(calls.imports).toEqual([
        { machine: 'mac-mini', name: 'Mac Mini' },
        { machine: 'mac-mini', name: 'Mac Mini' },
      ])
      expect(calls.reconnects).toEqual(['studio', 'macmini'])
      expect(calls.updateTokens).toHaveLength(2)
      expect(calls.updateTokens[1]?.input).toEqual({
        uri: 'vela://pair?url=https%3A%2F%2Fstudio-mac.ts.net%3A8443&token=rotated-fresh-999&name=Studio%20Mac',
      })
      expect(calls.removes).toEqual(['studio'])

      // Sanity: existing tab navigation stays healthy.
      await nav.locator('[data-settings-tab="general"]').click()
      await page.locator('#row-language').waitFor()
    } finally {
      await init.dispose()
    }
  }, 35_000)

  test('fails closed on initial registry load error and clears stale alert banner on live recovery', async () => {
    const init = await installRemoteHostsSettingsBridge(page, {
      failInitialListOnce: true,
    })
    try {
      await openRenderer()
      await page.getByRole('button', { name: 'Settings' }).click()
      await page.locator('[data-settings-tab="devices"]').click()
      const loadAlert = page.locator('[data-remote-hosts-alert="true"]')
      await loadAlert.waitFor()
      expect(await loadAlert.innerText()).toContain(
        'Remote hosts registry failed to load',
      )
      const addBtn = page.getByRole('button', {
        name: 'Add remote host',
        exact: true,
      })
      expect(await addBtn.isDisabled()).toBe(true)

      await page.evaluate(() => {
        window.__remoteHostsSettingsTest?.emitHosts([])
      })
      await loadAlert.waitFor({ state: 'hidden' })
      expect(await addBtn.isDisabled()).toBe(false)
    } finally {
      await init.dispose()
    }
  }, 25_000)

  test('RemoteHostStrip Open Settings jumps directly to Devices & Mobile and highlights #row-remote-hosts', async () => {
    const init = await installRemoteHostsSettingsBridge(page, {
      seedAuthRequiredProject: true,
    })
    try {
      await openRenderer()
      const projectBtn = page.getByRole('button', { name: /Alpha Remote/ })
      await projectBtn.waitFor()
      await projectBtn.click()
      const openSettingsBtn = page.locator(
        '[data-remote-host-open-settings="studio"]',
      )
      await openSettingsBtn.waitFor()
      await openSettingsBtn.click()
      await page.locator('[data-settings-devices="true"]').waitFor()
      await page.locator('#row-remote-hosts[data-search-hit="true"]').waitFor()
      await page
        .locator(
          '[data-remote-host-row="studio"][data-remote-host-status="auth_required"]',
        )
        .waitFor()
    } finally {
      await init.dispose()
    }
  }, 25_000)

  test('shows delayed macOS Keychain hint while saving credentials (never during hc probe or on non-macOS)', async () => {
    const keychainDelayMs = 2_500
    const macMachine = makeMachine('mac-mini', { id: 'm1' })
    const anyHint = page.locator('[data-remote-host-keychain-hint]')
    const hold = (k: string) =>
      page.evaluate((x) => window.__remoteHostsSettingsTest?.holdOp(x), k)
    const release = (k: string) =>
      page.evaluate((x) => window.__remoteHostsSettingsTest?.releaseOp(x), k)
    const advance = (ms: number) =>
      page.evaluate(
        (x) => window.__remoteHostsSettingsTest?.advanceTimers(x),
        ms,
      )
    const openDevices = async () => {
      await openRenderer()
      await page.getByRole('button', { name: 'Settings' }).click()
      await page.locator('[data-settings-tab="devices"]').click()
      await page.evaluate(
        (m) => window.__remoteHostsSettingsTest?.setHerdrMachines([m]),
        macMachine,
      )
    }

    const initMac = await installRemoteHostsSettingsBridge(page, {
      platformOverride: 'MacIntel',
      failDiscoverOnce: 'mac-mini',
      virtualLongTimers: true,
    })
    try {
      await openDevices()
      const importBtn = page
        .locator('[data-remote-host-hc-candidate="mac-mini"]')
        .getByRole('button', { name: 'Import', exact: true })
      await importBtn.click()
      const setupHint = page.locator('[data-remote-host-setup-hint="mac-mini"]')
      await setupHint.waitFor()

      await hold('discover:mac-mini')
      await hold('import:mac-mini')
      await importBtn.click()
      await advance(keychainDelayMs + 500)
      expect(await anyHint.count()).toBe(0)

      await release('discover:mac-mini')
      await setupHint.waitFor({ state: 'hidden' })
      await advance(keychainDelayMs - 100)
      expect(await anyHint.count()).toBe(0)
      await advance(100)
      const hcHint = page.locator('[data-remote-host-keychain-hint="mac-mini"]')
      await hcHint.waitFor()
      expect(await hcHint.innerText()).toContain(
        'Waiting for macOS Keychain approval',
      )
      await release('import:mac-mini')
      const miniRow = page.locator('[data-remote-host-row="macmini"]')
      await miniRow.waitFor()
      expect(await hcHint.count()).toBe(0)

      // Add remote host: clears hint on rejection AND on success.
      await page.getByRole('button', { name: 'Add remote host' }).click()
      const addForm = page.locator('[data-remote-host-add-form="true"]')
      const addHint = page.locator('[data-remote-host-keychain-hint="add"]')
      await hold('addUri')
      await addForm
        .getByLabel('Pairing URI')
        .fill('vela://pair?url=http%3A%2F%2Fbad-host%3A4747&token=secret-1')
      await addForm.getByRole('button', { name: 'Connect' }).click()
      await advance(keychainDelayMs)
      await addHint.waitFor()
      await release('addUri')
      await addForm.locator('[role="alert"]').waitFor()
      expect(await addHint.count()).toBe(0)

      await hold('addUri')
      await addForm
        .getByLabel('Pairing URI')
        .fill(
          'vela://pair?url=https%3A%2F%2Fstudio-mac.ts.net%3A8443&token=ok-123',
        )
      await addForm.getByRole('button', { name: 'Connect' }).click()
      await advance(keychainDelayMs)
      await addHint.waitFor()
      await release('addUri')
      await page.locator('[data-remote-host-row="studio"]').waitFor()
      expect(await addHint.count()).toBe(0)

      // Re-import from hc & Re-authenticate also show delayed macOS Keychain hint.
      const auth = {
        state: 'auth_required' as const,
        latencyMs: null,
        lastConnectedAt: 1,
      }
      await page.evaluate(
        (h) => window.__remoteHostsSettingsTest?.emitHosts(h),
        [
          makeHost({
            id: 'macmini',
            name: 'Mac Mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            status: auth,
          }),
          makeHost({ id: 'studio', name: 'Studio Mac', status: auth }),
        ],
      )
      const waitConnected = (id: string) =>
        page
          .locator(
            `[data-remote-host-row="${id}"][data-remote-host-status="connected"]`,
          )
          .waitFor()
      await hold('import:mac-mini')
      await miniRow.getByRole('button', { name: 'Re-import from hc' }).click()
      await advance(keychainDelayMs)
      await page.locator('[data-remote-host-keychain-hint="macmini"]').waitFor()
      await release('import:mac-mini')
      await waitConnected('macmini')

      const studioRow = page.locator('[data-remote-host-row="studio"]')
      await studioRow.getByRole('button', { name: 'Re-authenticate' }).click()
      const reauthForm = page.locator('[data-remote-host-reauth="studio"]')
      await reauthForm.getByLabel(/pairing URI or bearer token/i).fill('tok-1')
      await hold('updateToken:studio')
      await reauthForm.getByRole('button', { name: 'Save' }).click()
      await advance(keychainDelayMs)
      await page
        .locator('[data-remote-host-keychain-hint="reauth:studio"]')
        .waitFor()
      await release('updateToken:studio')
      await waitConnected('studio')
      expect(await anyHint.count()).toBe(0)
    } finally {
      await initMac.dispose()
    }

    const initLinux = await installRemoteHostsSettingsBridge(page, {
      platformOverride: 'Linux x86_64',
      virtualLongTimers: true,
    })
    try {
      await openDevices()
      await hold('import:mac-mini')
      await page
        .locator('[data-remote-host-hc-candidate="mac-mini"]')
        .getByRole('button', { name: 'Import' })
        .click()
      await advance(keychainDelayMs + 500)
      expect(await anyHint.count()).toBe(0)
      await release('import:mac-mini')
      await page.locator('[data-remote-host-row="macmini"]').waitFor()
    } finally {
      await initLinux.dispose()
    }
  }, 25_000)
})
