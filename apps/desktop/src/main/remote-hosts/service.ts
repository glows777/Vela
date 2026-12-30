/**
 * Electron-free service & IPC dispatcher for `REMOTE_HOSTS_REQUEST`
 * (`list`, `addPairingUri`, `discoverFromHc`, `importFromHc`, `reconnect`,
 * `updateToken`, `remove`).
 *
 * Security invariant: auth tokens NEVER cross back across IPC in either return
 * values or thrown/returned error messages.
 */

import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
} from '../../shared/herdr.ts'
import {
  assertValidRemoteHostId,
  type RemoteHostHcProbeResult,
  type RemoteHostId,
  type RemoteHostSummary,
  type RemoteHostsBridge,
  type RemoteHostUpdateTokenInput,
} from '../../shared/remote-hosts.ts'
import { isRecord } from '../herdr/model.ts'
import {
  BRIDGE_SETUP_HINT,
  discoverRemoteHostViaHc,
  RemoteHostDiscoveryError,
  verifyRemoteBridgeHealth,
} from './hc-discover.ts'
import type { RemoteHostRegistry } from './registry.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertValidBridgeToken,
  formatSanitizedBridgeError,
  parsePairingUri,
  sanitizeBridgeError,
} from './url-policy.ts'

export type RemoteHostsHerdrSource = {
  getSnapshot(): Pick<HerdrSnapshot, 'machines'>
  machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult>
}

export type RemoteHostsServiceOptions = {
  registry: RemoteHostRegistry
  getHerdrClient?: () => RemoteHostsHerdrSource | undefined
  fetchFn?: typeof fetch
  healthTimeoutMs?: number
  discoverTimeoutSec?: number
}

export type RemoteHostsService = Omit<RemoteHostsBridge, 'onEvent'>

const INITIAL_CONNECT_WAIT_MS = 1_500

async function connectHostBounded(
  registry: RemoteHostRegistry,
  hostId: RemoteHostId,
  maxWaitMs = INITIAL_CONNECT_WAIT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      registry.connectHost(hostId).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function assertOptionalString(
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string.`)
  }
  return value
}

function assertOptionalPort(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 65_535
  ) {
    throw new RangeError('port must be an integer in [1, 65535].')
  }
  return value
}

export function createRemoteHostsService(
  options: RemoteHostsServiceOptions,
): RemoteHostsService {
  const { registry } = options

  const lookupMachineMetadata = (
    machine: string,
  ): { machineHost?: string; machineTarget?: string } => {
    const machines = options.getHerdrClient?.()?.getSnapshot().machines ?? []
    const found = machines.find((m) => m.name === machine)
    return {
      ...(found?.host ? { machineHost: found.host } : {}),
      ...(found?.target ? { machineTarget: found.target } : {}),
    }
  }

  const probeHcMachine = (machine: string, port?: number) => {
    const herdrClient = options.getHerdrClient?.()
    const { machineHost, machineTarget } = lookupMachineMetadata(machine)
    return discoverRemoteHostViaHc({
      machine,
      machineHost,
      machineTarget,
      port,
      timeoutSec: options.discoverTimeoutSec,
      healthTimeoutMs: options.healthTimeoutMs,
      machineExec: herdrClient
        ? (opts) => herdrClient.machineExec(opts)
        : undefined,
      fetchFn: options.fetchFn,
    })
  }

  return {
    async list(): Promise<RemoteHostSummary[]> {
      return registry.listSummaries()
    },

    async addPairingUri(
      uri: string,
      name?: string,
    ): Promise<RemoteHostSummary> {
      if (typeof uri !== 'string' || !uri.trim()) {
        throw new TypeError('Pairing URI must be a non-empty string.')
      }
      let parsedToken: string | undefined
      try {
        const parsed = parsePairingUri(uri)
        parsedToken = parsed.token
        const health = await verifyRemoteBridgeHealth({
          baseUrl: parsed.baseUrl,
          token: parsed.token,
          fetchFn: options.fetchFn,
          timeoutMs: options.healthTimeoutMs,
        })
        const resolvedName =
          name?.trim() || parsed.name || health.serverName || 'Remote Host'
        const saved = await registry.upsertHost({
          name: resolvedName,
          baseUrl: parsed.baseUrl,
          serverId: health.serverId,
          token: parsed.token,
          source: 'pair_uri',
        })
        await connectHostBounded(registry, saved.id)
        return registry.getSummary(saved.id) ?? saved
      } catch (error) {
        throw sanitizeBridgeError(error, [parsedToken])
      }
    },

    async discoverFromHc(
      machine: string,
      port?: number,
    ): Promise<RemoteHostHcProbeResult> {
      try {
        if (typeof machine !== 'string' || !machine.trim()) {
          throw new RemoteHostDiscoveryError(
            'invalid_machine',
            'hc machine name must be a non-empty string.',
          )
        }
        const discovered = await probeHcMachine(machine, port)
        const existing = registry
          .listSummaries()
          .find((entry) => entry.serverId === discovered.serverId)
        return {
          ok: true,
          machine: discovered.hcMachine,
          baseUrl: discovered.baseUrl,
          via: discovered.via,
          serverId: discovered.serverId,
          serverName: discovered.serverName,
          bridgeVersion: discovered.health.bridgeVersion,
          coreVersion: discovered.health.coreVersion,
          ...(existing ? { alreadyImportedHostId: existing.id } : {}),
        }
      } catch (error) {
        if (error instanceof RemoteHostDiscoveryError) {
          const includeHint =
            error.code === 'bridge_not_configured' ||
            error.code === 'no_endpoint' ||
            error.code === 'bridge_unreachable'
          return {
            ok: false,
            machine,
            code: error.code,
            message: formatSanitizedBridgeError(error),
            ...(includeHint ? { setupHint: BRIDGE_SETUP_HINT } : {}),
          }
        }
        return {
          ok: false,
          machine,
          code: 'exec_failed',
          message: formatSanitizedBridgeError(error),
        }
      }
    },

    async importFromHc(
      machine: string,
      importOpts?: { name?: string; port?: number },
    ): Promise<RemoteHostSummary> {
      if (typeof machine !== 'string' || !machine.trim()) {
        throw new TypeError('hc machine name must be a non-empty string.')
      }
      let discoveredToken: string | undefined
      try {
        const discovered = await probeHcMachine(machine, importOpts?.port)
        discoveredToken = discovered.token
        const saved = await registry.upsertHost({
          name: importOpts?.name?.trim() || discovered.serverName,
          baseUrl: discovered.baseUrl,
          serverId: discovered.serverId,
          token: discovered.token,
          source: 'hc_import',
          hcMachine: discovered.hcMachine,
        })
        await connectHostBounded(registry, saved.id)
        return registry.getSummary(saved.id) ?? saved
      } catch (error) {
        throw sanitizeBridgeError(error, [discoveredToken])
      }
    },

    async reconnect(hostId: RemoteHostId): Promise<RemoteHostSummary> {
      const validId = assertValidRemoteHostId(hostId)
      if (!registry.hasHost(validId)) {
        throw new Error(`Unknown remote host "${validId}".`)
      }
      let secret: string | undefined
      try {
        secret = (await registry.getCredentials(validId))?.token
        const client = await registry.getOrCreateClient(validId)
        await client.reconnect()
        const summary = registry.getSummary(validId)
        if (!summary) {
          throw new Error(
            `Remote host "${validId}" was removed while reconnecting.`,
          )
        }
        return summary
      } catch (error) {
        throw sanitizeBridgeError(error, [secret])
      }
    },

    async updateToken(
      hostId: RemoteHostId,
      input: RemoteHostUpdateTokenInput,
    ): Promise<RemoteHostSummary> {
      const validId = assertValidRemoteHostId(hostId)
      const existing = registry.getSummary(validId)
      if (!existing) {
        throw new Error(`Unknown remote host "${validId}".`)
      }
      let nextToken: string | undefined
      try {
        let nextBaseUrl: string
        let nextName: string | undefined
        if (input.uri !== undefined) {
          const parsed = parsePairingUri(input.uri)
          nextToken = parsed.token
          nextBaseUrl =
            input.baseUrl !== undefined
              ? assertAllowedRemoteBridgeBaseUrl(input.baseUrl)
              : parsed.baseUrl
          nextName = input.name?.trim() || undefined
        } else if (input.token !== undefined) {
          nextToken = assertValidBridgeToken(input.token)
          nextBaseUrl =
            input.baseUrl !== undefined
              ? assertAllowedRemoteBridgeBaseUrl(input.baseUrl)
              : existing.baseUrl
          nextName = input.name?.trim() || undefined
        } else {
          throw new TypeError(
            'updateToken requires either a token or a pairing URI.',
          )
        }

        await verifyRemoteBridgeHealth({
          baseUrl: nextBaseUrl,
          token: nextToken,
          expectedServerId: existing.serverId,
          fetchFn: options.fetchFn,
          timeoutMs: options.healthTimeoutMs,
        })
        const updated = await registry.updateToken(validId, nextToken, {
          baseUrl: nextBaseUrl,
          ...(nextName ? { name: nextName } : {}),
        })
        await connectHostBounded(registry, validId)
        return registry.getSummary(validId) ?? updated
      } catch (error) {
        throw sanitizeBridgeError(error, [nextToken, input.token])
      }
    },

    async remove(hostId: RemoteHostId): Promise<boolean> {
      const validId = assertValidRemoteHostId(hostId)
      return await registry.removeHost(validId)
    },
  }
}

/**
 * Electron-free startup loader + fail-closed request guard for
 * `REMOTE_HOSTS_REQUEST`. If `registry.load()` fails (e.g. corrupt JSON,
 * symlink, or unsafe file permissions), records `loadError` and rejects all
 * subsequent IPC requests loudly so a later write can never silently overwrite
 * persisted remote host credentials.
 */
export function createGuardedRemoteHostsHandler(options: {
  registry: RemoteHostRegistry
  service: RemoteHostsService
  autoConnect?: boolean
  isDisposed?: () => boolean
  onError?: (context: string, error: Error) => void
}): {
  readonly ready: Promise<void>
  handleRequest(request: unknown): Promise<unknown>
} {
  let loadError: Error | null = null

  const ready = options.registry
    .load()
    .then(() => {
      if (options.isDisposed?.() || options.autoConnect === false) return
      void options.registry.connectAll().catch((error) => {
        options.onError?.('remote-hosts:connectAll', sanitizeBridgeError(error))
      })
    })
    .catch((error) => {
      const sanitized = sanitizeBridgeError(error)
      loadError = sanitized
      options.onError?.('remote-hosts:load', sanitized)
    })

  return {
    ready,
    async handleRequest(request: unknown): Promise<unknown> {
      await ready
      if (loadError) {
        throw new Error(
          `Remote hosts registry failed to load: ${loadError.message}`,
        )
      }
      return await dispatchRemoteHostsRequest(options.service, request)
    },
  }
}

/** Validates and dispatches an untrusted IPC payload to `RemoteHostsService`. */
export function dispatchRemoteHostsRequest(
  service: RemoteHostsService,
  request: unknown,
): Promise<unknown> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Remote Hosts IPC request.')
  }
  switch (request.method) {
    case 'list':
      return service.list()
    case 'addPairingUri':
      if (typeof request.uri !== 'string') {
        throw new TypeError('addPairingUri requires a uri string.')
      }
      return service.addPairingUri(
        request.uri,
        assertOptionalString(request.name, 'name'),
      )
    case 'discoverFromHc':
      if (typeof request.machine !== 'string') {
        throw new TypeError('discoverFromHc requires a machine string.')
      }
      return service.discoverFromHc(
        request.machine,
        assertOptionalPort(request.port),
      )
    case 'importFromHc':
      if (typeof request.machine !== 'string') {
        throw new TypeError('importFromHc requires a machine string.')
      }
      return service.importFromHc(request.machine, {
        name: assertOptionalString(request.name, 'name'),
        port: assertOptionalPort(request.port),
      })
    case 'reconnect':
      if (typeof request.hostId !== 'string') {
        throw new TypeError('reconnect requires a hostId string.')
      }
      return service.reconnect(request.hostId)
    case 'updateToken':
      if (typeof request.hostId !== 'string') {
        throw new TypeError('updateToken requires a hostId string.')
      }
      return service.updateToken(request.hostId, {
        token: assertOptionalString(request.token, 'token'),
        uri: assertOptionalString(request.uri, 'uri'),
        baseUrl: assertOptionalString(request.baseUrl, 'baseUrl'),
        name: assertOptionalString(request.name, 'name'),
      })
    case 'remove':
      if (typeof request.hostId !== 'string') {
        throw new TypeError('remove requires a hostId string.')
      }
      return service.remove(request.hostId)
    default:
      throw new Error(`Unsupported Remote Hosts IPC method: ${request.method}`)
  }
}
