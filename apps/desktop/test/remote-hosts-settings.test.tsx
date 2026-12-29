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
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type { HerdrSnapshot } from '../src/shared/herdr.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import type { MobileBridgeState } from '../src/shared/mobile-bridge.ts'
import type {
  RemoteHostHcProbeResult,
  RemoteHostSummary,
  RemoteHostsEvent,
  RemoteHostUpdateTokenInput,
} from '../src/shared/remote-hosts.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __remoteHostsSettingsTest?: {
      copied: string[]
      discoverCalls: string[]
      importCalls: Array<{ machine: string; name?: string }>
      addUriCalls: Array<{ uri: string; name?: string }>
      reconnectCalls: string[]
      updateTokenCalls: Array<{
        hostId: string
        input: RemoteHostUpdateTokenInput
      }>
      removeCalls: string[]
      setHerdrMachines: (machines: HerdrSnapshot['machines']) => void
      emitHosts: (hosts: RemoteHostSummary[]) => void
      holdReconnect: (hostId: string) => void
      releaseReconnect: (hostId: string) => void
    }
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

function makeHost(
  overrides: Partial<RemoteHostSummary> & { id: string; name: string },
): RemoteHostSummary {
  const { id, name, ...rest } = overrides
  return {
    id,
    name,
    baseUrl: 'https://studio-mac.ts.net:8443',
    serverId: `srv-${id}`,
    source: 'pair_uri',
    addedAt: 1_000,
    updatedAt: 1_000,
    hasToken: true,
    tokenStorage: 'safeStorage',
    status: {
      state: 'connected',
      latencyMs: 18,
      lastConnectedAt: 1_000,
      bridgeVersion: '0.17.0',
      coreVersion: '0.17.0',
    },
    ...rest,
  }
}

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
        {
          name: 'mac-mini',
          target: 'dev@100.75.47.115',
          id: 'm1',
          host: '100.75.47.115',
          version: '0.2.0',
          state: 'connected',
          session: 'default',
          temporary: false,
          via: false,
          since_ms: 1000,
          why: null,
        },
        {
          name: 'already-by-hc',
          target: 'dev@100.75.47.116',
          id: 'm2',
          host: '100.75.47.116',
          version: '0.2.0',
          state: 'connected',
          session: 'default',
          temporary: false,
          via: false,
          since_ms: 1000,
          why: null,
        },
        {
          name: 'already-by-host',
          target: 'dev@studio-mac.ts.net',
          id: 'm3',
          host: 'studio-mac.ts.net',
          version: '0.2.0',
          state: 'connected',
          session: 'default',
          temporary: false,
          via: false,
          since_ms: 1000,
          why: null,
        },
        {
          name: 'offline-box',
          target: 'dev@100.75.47.120',
          id: 'm4',
          host: '100.75.47.120',
          version: '0.2.0',
          state: 'disconnected',
          session: 'default',
          temporary: false,
          via: false,
          since_ms: 1000,
          why: null,
        },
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

async function installRemoteHostsSettingsBridge(
  target: Page,
  options?: {
    failInitialListOnce?: boolean
    seedAuthRequiredProject?: boolean
  },
) {
  const seed: SettingsState = {
    ...initialSettings,
    theme: 'light',
    themePreset: 'mono',
  }

  return await target.addInitScript(
    ({
      initSettings,
      setupCmd,
      failInitialListOnce,
      seedAuthRequiredProject,
    }: {
      initSettings: SettingsState
      setupCmd: string
      failInitialListOnce: boolean
      seedAuthRequiredProject: boolean
    }) => {
      const copied: string[] = []
      const discoverCalls: string[] = []
      const importCalls: Array<{ machine: string; name?: string }> = []
      const addUriCalls: Array<{ uri: string; name?: string }> = []
      const reconnectCalls: string[] = []
      const updateTokenCalls: Array<{
        hostId: string
        input: RemoteHostUpdateTokenInput
      }> = []
      const removeCalls: string[] = []
      const herdrListeners = new Set<(snap: HerdrSnapshot) => void>()
      const remoteHostListeners = new Set<(event: RemoteHostsEvent) => void>()
      const heldReconnects = new Map<
        string,
        { promise: Promise<void>; resolve: () => void }
      >()
      let failList = failInitialListOnce

      let herdrSnapshot: HerdrSnapshot = {
        connection: 'connected',
        version: '0.2.0',
        coreName: 'default',
        socketPath: '/tmp/herdr-remote-hosts.sock',
        features: [],
        machines: [],
        terminals: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }

      let hosts: RemoteHostSummary[] = seedAuthRequiredProject
        ? [
            {
              id: 'studio',
              name: 'Studio Mac',
              baseUrl: 'https://studio-mac.ts.net:8443',
              serverId: 'srv-studio',
              source: 'pair_uri',
              addedAt: 1_000,
              updatedAt: 1_000,
              hasToken: true,
              tokenStorage: 'safeStorage',
              status: {
                state: 'auth_required',
                latencyMs: null,
                lastConnectedAt: 1_000,
              },
            },
          ]
        : []

      const emitHosts = (next: RemoteHostSummary[]) => {
        failList = false
        hosts = structuredClone(next)
        const payload: RemoteHostsEvent = {
          type: 'hosts_updated',
          hosts: structuredClone(hosts),
        }
        for (const listener of remoteHostListeners) listener(payload)
      }

      const mobileState: MobileBridgeState = {
        enabled: false,
        status: 'stopped',
        localBindAddress: '127.0.0.1:4747',
        port: 4747,
        serverId: 'srv-local',
        serverName: 'Local Mac',
        connectedClients: 0,
        endpoint: null,
        endpointVia: null,
        pairingUri: null,
        qrMatrix: null,
        token: 'local-token-1234',
        tailscale: {
          status: 'not_configured',
          httpsUrl: null,
          httpsPort: 8443,
          canDisable: false,
        },
        notifications: {
          barkEnabled: false,
          barkUrl: '',
          barkGroup: 'Vela',
          larkEnabled: false,
          larkWebhookUrl: '',
          larkHasSecret: false,
          notifyOnBlocked: true,
          notifyOnTurnComplete: true,
        },
      }

      window.__remoteHostsSettingsTest = {
        copied,
        discoverCalls,
        importCalls,
        addUriCalls,
        reconnectCalls,
        updateTokenCalls,
        removeCalls,
        setHerdrMachines: (machines) => {
          herdrSnapshot = {
            ...herdrSnapshot,
            machines: structuredClone(machines),
          }
          const copy = structuredClone(herdrSnapshot)
          for (const listener of herdrListeners) listener(copy)
        },
        emitHosts,
        holdReconnect: (hostId) => {
          let resolve!: () => void
          const promise = new Promise<void>((res) => {
            resolve = res
          })
          heldReconnects.set(hostId, { promise, resolve })
        },
        releaseReconnect: (hostId) => {
          const entry = heldReconnects.get(hostId)
          if (!entry) return
          heldReconnects.delete(hostId)
          entry.resolve()
        },
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => structuredClone(initSettings),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [],
        sessions: async () => [],
        messages: async () => ({ messages: [] }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        restoreUpdate: async () => null,
        terminal: async () => ({ installed: false, running: false }),
        savePreferences: async () => structuredClone(initSettings),
        copyMessageCode: async (text) => {
          copied.push(text)
        },
        onEvent: () => () => {},
        herdr: {
          getSnapshot: async () => structuredClone(herdrSnapshot),
          onSnapshot: (listener) => {
            herdrListeners.add(listener)
            return () => {
              herdrListeners.delete(listener)
            }
          },
          onNavigateTerminal: () => () => {},
          reconnect: async () => {},
          markSeen: async () => {},
          setActiveTerminal: async () => {},
          getSettings: async () => ({
            defaultAgent: 'claude',
            autoSleepMinutes: 0,
            bypassPermissionsByDefault: false,
            notifyOnTurnComplete: true,
            suppressWhenHerdrFrontmost: true,
            mutedTerminals: [],
            mutedSpaces: [],
          }),
          onTranscriptUpdate: () => () => {},
          onLivePreview: () => () => {},
          onReplySuggestions: () => () => {},
          onStepSummary: () => () => {},
          onQueueUpdate: () => () => {},
          listArchivedChats: async () => [],
          listWorktrees: async () => ({ isGitRepo: false, worktrees: [] }),
        } as unknown as DesktopBridge['herdr'],
        mobileBridge: {
          getState: async () => structuredClone(mobileState),
          refresh: async () => structuredClone(mobileState),
          setEnabled: async () => structuredClone(mobileState),
          enableTailscale: async () => structuredClone(mobileState),
          disableTailscale: async () => structuredClone(mobileState),
          rotateToken: async () => structuredClone(mobileState),
          saveNotifications: async () => structuredClone(mobileState),
          testNotification: async () => ({ ok: true }),
          onState: () => () => {},
        },
        ...(seedAuthRequiredProject
          ? {
              projects: {
                listProjects: async () => [
                  {
                    schemaVersion: 1,
                    id: 'proj-alpha',
                    slug: 'alpha',
                    hostId: 'studio',
                    hostName: 'Studio Mac',
                    name: 'Alpha Remote',
                    goal: '',
                    repos: [],
                    engineDefaults: {
                      coordinator: { engine: 'claude' },
                      defaultThread: { engine: 'claude' },
                    },
                    useAccountMemory: true,
                    p2pEnabled: false,
                    autoSleepIdleThreads: false,
                    worktreeSetupScript: '',
                    pinned: false,
                    archived: false,
                    mainTerminalAddress: null,
                    createdAt: 1_000,
                    updatedAt: 1_000,
                  },
                ],
                info: async () => ({
                  project: {
                    schemaVersion: 1,
                    id: 'proj-alpha',
                    slug: 'alpha',
                    hostId: 'studio',
                    hostName: 'Studio Mac',
                    name: 'Alpha Remote',
                    goal: '',
                    repos: [],
                    engineDefaults: {
                      coordinator: { engine: 'claude' },
                      defaultThread: { engine: 'claude' },
                    },
                    useAccountMemory: true,
                    p2pEnabled: false,
                    autoSleepIdleThreads: false,
                    worktreeSetupScript: '',
                    pinned: false,
                    archived: false,
                    mainTerminalAddress: null,
                    createdAt: 1_000,
                    updatedAt: 1_000,
                  },
                  instructions: '',
                  activeWork: '',
                  threads: [],
                  pendingProposals: [],
                  pendingP2PApprovals: [],
                  p2pGrants: [],
                  memoryFiles: [],
                }),
                routines: async () => [],
                listMessages: async () => ({
                  projectSlug: 'alpha',
                  target: 'channel',
                  messages: [],
                  hasMore: false,
                }),
                listSubscriptions: async () => ({
                  projectSlug: 'alpha',
                  subscriptions: [],
                }),
                setPresenceView: async () => ({ ok: true }),
                onEvent: () => () => {},
              } as unknown as DesktopBridge['projects'],
            }
          : {}),
        remoteHosts: {
          list: async () => {
            if (failList) {
              throw new Error(
                'Remote hosts registry failed to load: corrupt remote-hosts.json',
              )
            }
            return structuredClone(hosts)
          },
          addPairingUri: async (uri, name) => {
            addUriCalls.push({ uri, name })
            if (uri.includes('bad-host')) {
              throw new Error(
                `Refusing plaintext http://bad-host for ${uri} (token=super-secret-token-xyz987)`,
              )
            }
            const created: RemoteHostSummary = {
              id: 'studio',
              name: name || 'Studio Mac',
              baseUrl: 'https://studio-mac.ts.net:8443',
              serverId: 'srv-studio',
              source: 'pair_uri',
              addedAt: Date.now(),
              updatedAt: Date.now(),
              hasToken: true,
              tokenStorage: 'safeStorage',
              status: {
                state: 'connected',
                latencyMs: 18,
                lastConnectedAt: Date.now(),
                bridgeVersion: '0.17.0',
                coreVersion: '0.17.0',
              },
            }
            emitHosts([...hosts.filter((h) => h.id !== created.id), created])
            return structuredClone(created)
          },
          discoverFromHc: async (machine): Promise<RemoteHostHcProbeResult> => {
            discoverCalls.push(machine)
            if (machine === 'linux-box') {
              return {
                ok: false,
                machine,
                code: 'bridge_not_configured',
                message: `Remote machine "${machine}" has no ~/.vela/mobile-bridge.json config.`,
                setupHint: setupCmd,
              }
            }
            return {
              ok: true,
              machine,
              baseUrl: 'http://100.75.47.115:4747',
              via: 'tailscale-ip',
              serverId: 'srv-mac-mini',
              serverName: 'Mac Mini',
              bridgeVersion: '0.17.0',
              coreVersion: '0.17.0',
            }
          },
          importFromHc: async (machine, options) => {
            importCalls.push({ machine, name: options?.name })
            const imported: RemoteHostSummary = {
              id: 'macmini',
              name: options?.name || 'Mac Mini',
              baseUrl: 'http://100.75.47.115:4747',
              serverId: 'srv-mac-mini',
              source: 'hc_import',
              hcMachine: machine,
              addedAt: Date.now(),
              updatedAt: Date.now(),
              hasToken: true,
              tokenStorage: 'safeStorage',
              status: {
                state: 'connected',
                latencyMs: 12,
                lastConnectedAt: Date.now(),
                bridgeVersion: '0.17.0',
                coreVersion: '0.17.0',
              },
            }
            emitHosts([...hosts.filter((h) => h.id !== imported.id), imported])
            return structuredClone(imported)
          },
          reconnect: async (hostId) => {
            reconnectCalls.push(hostId)
            const gate = heldReconnects.get(hostId)
            if (gate) await gate.promise
            const target = hosts.find((h) => h.id === hostId)
            if (!target) throw new Error(`Unknown remote host "${hostId}".`)
            const updated: RemoteHostSummary = {
              ...target,
              status: {
                ...target.status,
                state: 'connected',
                latencyMs: hostId === 'studio' ? 21 : 16,
                error: undefined,
              },
            }
            emitHosts(hosts.map((h) => (h.id === hostId ? updated : h)))
            return structuredClone(updated)
          },
          updateToken: async (hostId, input) => {
            updateTokenCalls.push({ hostId, input })
            if (input.token === 'bad-tok-secret-42') {
              throw new Error(
                'Authentication failed (HTTP 401) for Bearer bad-tok-secret-42',
              )
            }
            const target = hosts.find((h) => h.id === hostId)
            if (!target) throw new Error(`Unknown remote host "${hostId}".`)
            const updated: RemoteHostSummary = {
              ...target,
              status: {
                ...target.status,
                state: 'connected',
                latencyMs: 14,
                error: undefined,
              },
            }
            emitHosts(hosts.map((h) => (h.id === hostId ? updated : h)))
            return structuredClone(updated)
          },
          remove: async (hostId) => {
            removeCalls.push(hostId)
            emitHosts(hosts.filter((h) => h.id !== hostId))
            return true
          },
          onEvent: (listener) => {
            remoteHostListeners.add(listener)
            return () => {
              remoteHostListeners.delete(listener)
            }
          },
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      initSettings: seed,
      setupCmd: HEADLESS_BRIDGE_COMMAND,
      failInitialListOnce: options?.failInitialListOnce === true,
      seedAuthRequiredProject: options?.seedAuthRequiredProject === true,
    },
  )
}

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
      await page.evaluate(() => {
        window.__remoteHostsSettingsTest?.setHerdrMachines([
          {
            name: 'linux-box',
            target: 'dev@100.75.47.110',
            id: 'm-linux',
            host: '100.75.47.110',
            version: '0.2.0',
            state: 'connected',
            session: 'default',
            temporary: false,
            via: false,
            since_ms: 1000,
            why: null,
          },
          {
            name: 'mac-mini',
            target: 'dev@100.75.47.115',
            id: 'm-mini',
            host: '100.75.47.115',
            version: '0.2.0',
            state: 'connected',
            session: 'default',
            temporary: false,
            via: false,
            since_ms: 1000,
            why: null,
          },
        ])
      })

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
      await page.evaluate(() => {
        const now = Date.now()
        window.__remoteHostsSettingsTest?.emitHosts([
          {
            id: 'studio',
            name: 'Studio Mac',
            baseUrl: 'https://studio-mac.ts.net:8443',
            serverId: 'srv-studio',
            source: 'pair_uri',
            addedAt: now,
            updatedAt: now,
            hasToken: true,
            tokenStorage: 'safeStorage',
            status: {
              state: 'disconnected',
              latencyMs: null,
              lastConnectedAt: now,
              projectsError:
                'Remote Host Bridge does not have Projects enabled (.projects-controller.lock).',
            },
          },
          {
            id: 'macmini',
            name: 'Mac Mini',
            baseUrl: 'http://100.75.47.115:4747',
            serverId: 'srv-mac-mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            addedAt: now,
            updatedAt: now,
            hasToken: true,
            tokenStorage: 'safeStorage',
            status: {
              state: 'disconnected',
              latencyMs: null,
              lastConnectedAt: now,
            },
          },
        ])
        window.__remoteHostsSettingsTest?.holdReconnect('studio')
      })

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
      await page.evaluate(() => {
        const now = Date.now()
        window.__remoteHostsSettingsTest?.emitHosts([
          {
            id: 'studio',
            name: 'Studio Mac',
            baseUrl: 'https://studio-mac.ts.net:8443',
            serverId: 'srv-studio',
            source: 'pair_uri',
            addedAt: now,
            updatedAt: now,
            hasToken: true,
            tokenStorage: 'safeStorage',
            status: {
              state: 'connected',
              latencyMs: 21,
              lastConnectedAt: now,
            },
          },
          {
            id: 'macmini',
            name: 'Mac Mini',
            baseUrl: 'http://100.75.47.115:4747',
            serverId: 'srv-mac-mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            addedAt: now,
            updatedAt: now,
            hasToken: true,
            tokenStorage: 'safeStorage',
            status: {
              state: 'auth_required',
              latencyMs: null,
              lastConnectedAt: now,
            },
          },
        ])
      })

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

      await page.evaluate(() => {
        const now = Date.now()
        window.__remoteHostsSettingsTest?.emitHosts([
          {
            id: 'studio',
            name: 'Studio Mac',
            baseUrl: 'https://studio-mac.ts.net:8443',
            serverId: 'srv-studio',
            source: 'pair_uri',
            addedAt: now,
            updatedAt: now,
            hasToken: true,
            tokenStorage: 'safeStorage',
            status: {
              state: 'auth_required',
              latencyMs: null,
              lastConnectedAt: now,
            },
          },
          {
            id: 'macmini',
            name: 'Mac Mini',
            baseUrl: 'http://100.75.47.115:4747',
            serverId: 'srv-mac-mini',
            source: 'hc_import',
            hcMachine: 'mac-mini',
            addedAt: now,
            updatedAt: now,
            hasToken: true,
            tokenStorage: 'safeStorage',
            status: {
              state: 'connected',
              latencyMs: 12,
              lastConnectedAt: now,
            },
          },
        ])
      })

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
})
