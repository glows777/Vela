import type { Page } from 'playwright'
import { HEADLESS_BRIDGE_COMMAND } from '../../src/renderer/settings/remote-hosts-rows.tsx'
import type { DesktopBridge, SettingsState } from '../../src/shared/bridge.ts'
import type { HerdrSnapshot } from '../../src/shared/herdr.ts'
import type { MobileBridgeState } from '../../src/shared/mobile-bridge.ts'
import type {
  RemoteHostHcProbeResult,
  RemoteHostSummary,
  RemoteHostsEvent,
  RemoteHostUpdateTokenInput,
} from '../../src/shared/remote-hosts.ts'
import { initialSettings } from '../renderer-test-harness.ts'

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
      holdOp: (key: string) => void
      releaseOp: (key: string) => void
      advanceTimers: (ms: number) => void
    }
  }
}

export function makeMachine(
  name: string,
  overrides: Partial<HerdrSnapshot['machines'][number]> = {},
): HerdrSnapshot['machines'][number] {
  const host = overrides.host ?? '100.75.47.115'
  return {
    name,
    target: `dev@${host}`,
    id: `m-${name}`,
    host,
    version: '0.2.0',
    state: 'connected',
    session: 'default',
    temporary: false,
    via: false,
    since_ms: 1000,
    why: null,
    ...overrides,
  }
}

export function makeHost(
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

export async function installRemoteHostsSettingsBridge(
  target: Page,
  options?: {
    failInitialListOnce?: boolean
    seedAuthRequiredProject?: boolean
    platformOverride?: string
    failDiscoverOnce?: string
    virtualLongTimers?: boolean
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
      initialHosts,
      platformOverride,
      failDiscoverOnce,
      virtualLongTimers,
    }: {
      initSettings: SettingsState
      setupCmd: string
      failInitialListOnce: boolean
      seedAuthRequiredProject: boolean
      initialHosts: RemoteHostSummary[]
      platformOverride?: string
      failDiscoverOnce?: string
      virtualLongTimers: boolean
    }) => {
      if (platformOverride) {
        Object.defineProperty(navigator, 'platform', {
          configurable: true,
          value: platformOverride,
        })
      }
      let virtualNow = 0
      let nextTimerId = 1_000_000
      const virtualTimers = new Map<number, { due: number; fn: () => void }>()
      if (virtualLongTimers) {
        const nativeSet = window.setTimeout.bind(window)
        const nativeClear = window.clearTimeout.bind(window)
        window.setTimeout = ((
          fn: TimerHandler,
          delay?: number,
          ...args: unknown[]
        ) => {
          const ms = Number(delay ?? 0)
          if (typeof fn === 'function' && ms >= 2_000) {
            const id = nextTimerId++
            virtualTimers.set(id, {
              due: virtualNow + ms,
              fn: () => (fn as (...a: unknown[]) => void)(...args),
            })
            return id
          }
          return nativeSet(fn, delay, ...args)
        }) as typeof window.setTimeout
        window.clearTimeout = ((id?: number) => {
          if (typeof id === 'number' && virtualTimers.delete(id)) return
          nativeClear(id)
        }) as typeof window.clearTimeout
      }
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
      const heldOps = new Map<
        string,
        { promise: Promise<void>; resolve: () => void }
      >()
      let failList = failInitialListOnce
      let pendingFailDiscover = failDiscoverOnce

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

      let hosts: RemoteHostSummary[] = structuredClone(initialHosts)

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
        holdReconnect: (hostId) =>
          window.__remoteHostsSettingsTest?.holdOp(`reconnect:${hostId}`),
        releaseReconnect: (hostId) =>
          window.__remoteHostsSettingsTest?.releaseOp(`reconnect:${hostId}`),
        holdOp: (key) => {
          let resolve!: () => void
          const promise = new Promise<void>((res) => {
            resolve = res
          })
          heldOps.set(key, { promise, resolve })
        },
        releaseOp: (key) => {
          const entry = heldOps.get(key)
          if (!entry) return
          heldOps.delete(key)
          entry.resolve()
        },
        advanceTimers: (ms) => {
          virtualNow += ms
          const due = [...virtualTimers.entries()]
            .filter(([, entry]) => entry.due <= virtualNow)
            .sort((a, b) => a[1].due - b[1].due)
          for (const [id, entry] of due) {
            if (!virtualTimers.delete(id)) continue
            entry.fn()
          }
        },
      }

      const connectedHost = (
        id: string,
        name: string,
        baseUrl: string,
        serverId: string,
        source: RemoteHostSummary['source'],
        latencyMs: number,
        hcMachine?: string,
      ): RemoteHostSummary => ({
        id,
        name,
        baseUrl,
        serverId,
        source,
        ...(hcMachine ? { hcMachine } : {}),
        addedAt: Date.now(),
        updatedAt: Date.now(),
        hasToken: true,
        tokenStorage: 'safeStorage',
        status: {
          state: 'connected',
          latencyMs,
          lastConnectedAt: Date.now(),
          bridgeVersion: '0.17.0',
          coreVersion: '0.17.0',
        },
      })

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
          ? (() => {
              const alphaProject = {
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
              }
              return {
                projects: {
                  listProjects: async () => [alphaProject],
                  info: async () => ({
                    project: alphaProject,
                    instructions: '',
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
            })()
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
            const addGate = heldOps.get('addUri')
            if (addGate) await addGate.promise
            if (uri.includes('bad-host')) {
              throw new Error(
                `Refusing plaintext http://bad-host for ${uri} (token=super-secret-token-xyz987)`,
              )
            }
            const created = connectedHost(
              'studio',
              name || 'Studio Mac',
              'https://studio-mac.ts.net:8443',
              'srv-studio',
              'pair_uri',
              18,
            )
            emitHosts([...hosts.filter((h) => h.id !== created.id), created])
            return structuredClone(created)
          },
          discoverFromHc: async (machine): Promise<RemoteHostHcProbeResult> => {
            discoverCalls.push(machine)
            const gate = heldOps.get(`discover:${machine}`)
            if (gate) await gate.promise
            if (machine === 'linux-box' || pendingFailDiscover === machine) {
              if (pendingFailDiscover === machine) {
                pendingFailDiscover = undefined
              }
              return {
                ok: false,
                machine,
                code:
                  machine === 'linux-box'
                    ? 'bridge_not_configured'
                    : 'bridge_unreachable',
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
            const importGate = heldOps.get(`import:${machine}`)
            if (importGate) await importGate.promise
            const imported = connectedHost(
              'macmini',
              options?.name || 'Mac Mini',
              'http://100.75.47.115:4747',
              'srv-mac-mini',
              'hc_import',
              12,
              machine,
            )
            emitHosts([...hosts.filter((h) => h.id !== imported.id), imported])
            return structuredClone(imported)
          },
          reconnect: async (hostId) => {
            reconnectCalls.push(hostId)
            const gate = heldOps.get(`reconnect:${hostId}`)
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
            const gate = heldOps.get(`updateToken:${hostId}`)
            if (gate) await gate.promise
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
      initialHosts: options?.seedAuthRequiredProject
        ? [
            makeHost({
              id: 'studio',
              name: 'Studio Mac',
              status: {
                state: 'auth_required',
                latencyMs: null,
                lastConnectedAt: 1_000,
              },
            }),
          ]
        : [],
      platformOverride: options?.platformOverride,
      failDiscoverOnce: options?.failDiscoverOnce,
      virtualLongTimers: options?.virtualLongTimers === true,
    },
  )
}
