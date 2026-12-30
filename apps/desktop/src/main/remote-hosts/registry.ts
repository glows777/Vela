/**
 * Secure persistence and lifecycle registry for Remote Host Bridge entries
 * (`<userDataDir>/remote-hosts.json`, mode `0600`, atomic rename, symlink &
 * hardlink rejection).
 */

import { dirname, join, resolve } from 'node:path'
import { PRIVATE_FILE_MODE, writeJsonAtomic } from '../projects/atomic-fs.ts'
import {
  RemoteHostBridgeClient,
  type RemoteHostBridgeClientOptions,
} from './bridge-client.ts'
import {
  assertCleanMetadataField,
  createPrivateFileTokenCipher,
  createSafeStorageTokenCipher,
  createTokenCipher,
  MAX_HC_MACHINE_LENGTH,
  MAX_HOST_NAME_LENGTH,
  MAX_SERVER_ID_LENGTH,
  type PersistedCredential,
  type PersistedRemoteHostEntry,
  type PersistedRemoteHostTable,
  parsePersistedRegistryTable,
  readPrivateRegistryFile,
  type SafeStorageLike,
  type TokenCipher,
  toRemoteHostSummary,
  VALID_REMOTE_HOST_SOURCES,
} from './registry-storage.ts'
import {
  assertValidRemoteHostId,
  createDefaultRemoteHostStatus,
  deriveRemoteHostId,
  type RemoteHostCredentials,
  type RemoteHostId,
  type RemoteHostSource,
  type RemoteHostStatus,
  type RemoteHostSummary,
  type TokenStorageMode,
} from './types.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertValidBridgeToken,
} from './url-policy.ts'

export {
  createPrivateFileTokenCipher,
  createSafeStorageTokenCipher,
  createTokenCipher,
  type SafeStorageLike,
  type TokenCipher,
}

export const REMOTE_HOSTS_FILENAME = 'remote-hosts.json'

type UpsertRemoteHostInput = {
  id?: RemoteHostId
  name: string
  baseUrl: string
  serverId: string
  token: string
  source: RemoteHostSource
  hcMachine?: string
}

type UpdateRemoteHostTokenOptions = {
  baseUrl?: string
  name?: string
  hcMachine?: string
}

export type RemoteHostRegistryOptions = {
  userDataDir?: string
  filePath?: string
  cipher?: TokenCipher
  safeStorage?: SafeStorageLike
  allowPrivateFileFallback?: boolean
  now?: () => number
  clientOptions?: Partial<
    Omit<RemoteHostBridgeClientOptions, 'hostId' | 'baseUrl' | 'token'>
  >
}

export type RemoteHostRegistry = {
  readonly filePath: string
  resolveStorageMode(): Promise<TokenStorageMode>
  load(): Promise<RemoteHostSummary[]>
  listSummaries(): RemoteHostSummary[]
  getSummary(hostId: RemoteHostId): RemoteHostSummary | null
  hasHost(hostId: RemoteHostId): boolean
  getCredentials(hostId: RemoteHostId): Promise<RemoteHostCredentials | null>
  upsertHost(input: UpsertRemoteHostInput): Promise<RemoteHostSummary>
  updateToken(
    hostId: RemoteHostId,
    newToken: string,
    options?: UpdateRemoteHostTokenOptions,
  ): Promise<RemoteHostSummary>
  removeHost(hostId: RemoteHostId): Promise<boolean>
  setHostStatus(hostId: RemoteHostId, status: RemoteHostStatus): void
  getClient(hostId: RemoteHostId): RemoteHostBridgeClient | null
  getOrCreateClient(hostId: RemoteHostId): Promise<RemoteHostBridgeClient>
  connectHost(hostId: RemoteHostId): Promise<RemoteHostBridgeClient>
  disconnectHost(hostId: RemoteHostId): void
  connectAll(): Promise<PromiseSettledResult<RemoteHostBridgeClient>[]>
  subscribe(listener: (summaries: RemoteHostSummary[]) => void): () => void
  dispose(): void
}

export function createRemoteHostRegistry(
  options: RemoteHostRegistryOptions,
): RemoteHostRegistry {
  const filePath = options.filePath?.trim()
    ? resolve(options.filePath.trim())
    : options.userDataDir?.trim()
      ? resolve(join(options.userDataDir.trim(), REMOTE_HOSTS_FILENAME))
      : (() => {
          throw new TypeError(
            'createRemoteHostRegistry requires either userDataDir or filePath.',
          )
        })()

  // Resolve OS keychain lazily on first encrypt or safeStorage-decrypt so app
  // startup with zero saved remote hosts never touches macOS Keychain.
  let resolvedCipher: TokenCipher | undefined = options.cipher
  let cipherProbe: Promise<TokenCipher> | null = null
  const now = options.now ?? Date.now

  const entries = new Map<RemoteHostId, PersistedRemoteHostEntry>()
  const statuses = new Map<RemoteHostId, RemoteHostStatus>()
  const clients = new Map<RemoteHostId, RemoteHostBridgeClient>()
  const pendingClients = new Map<
    RemoteHostId,
    Promise<RemoteHostBridgeClient>
  >()
  const clientUnsubs = new Map<RemoteHostId, () => void>()
  const listeners = new Set<(summaries: RemoteHostSummary[]) => void>()

  let opQueue: Promise<unknown> = Promise.resolve()
  let disposed = false

  const assertNotDisposed = (): void => {
    if (disposed) throw new Error('RemoteHostRegistry is disposed.')
  }

  const resolveCipher = async (): Promise<TokenCipher> => {
    assertNotDisposed()
    if (resolvedCipher) return resolvedCipher
    if (!options.safeStorage) {
      if (options.allowPrivateFileFallback === false) {
        throw new Error(
          'OS keychain encryption (safeStorage) is unavailable and private-file fallback is disabled.',
        )
      }
      resolvedCipher = createPrivateFileTokenCipher()
      return resolvedCipher
    }
    if (!cipherProbe) {
      cipherProbe = createTokenCipher({
        safeStorage: options.safeStorage,
        allowPrivateFileFallback: options.allowPrivateFileFallback,
      })
        .then((cipher) => {
          if (cipher.mode === 'safeStorage') resolvedCipher = cipher
          return cipher
        })
        .finally(() => {
          cipherProbe = null
        })
    }
    const cipher = await cipherProbe
    assertNotDisposed()
    return cipher
  }

  const runExclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = opQueue.then(task, task)
    opQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const listSummaries = (): RemoteHostSummary[] => {
    const out: RemoteHostSummary[] = []
    for (const entry of entries.values()) {
      out.push(
        toRemoteHostSummary(
          entry,
          statuses.get(entry.id) ?? createDefaultRemoteHostStatus(),
        ),
      )
    }
    out.sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id))
    return out
  }

  const emitSummaries = (): void => {
    if (disposed || listeners.size === 0) return
    const snapshot = listSummaries()
    for (const listener of [...listeners]) listener(snapshot)
  }

  const persist = async (): Promise<void> => {
    const hosts = [...entries.values()].sort(
      (a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id),
    )
    const table: PersistedRemoteHostTable = {
      schemaVersion: 1,
      updatedAt: now(),
      hosts,
    }
    await writeJsonAtomic(filePath, table, {
      rootBoundary: dirname(filePath),
      mode: PRIVATE_FILE_MODE,
    })
  }

  const decryptEntryToken = async (
    entry: PersistedRemoteHostEntry,
  ): Promise<string> => {
    if (entry.credential.storage === 'private_file') {
      return assertValidBridgeToken(entry.credential.payload)
    }
    const cipher = await resolveCipher()
    if (cipher.mode !== 'safeStorage') {
      throw new Error(
        `Cannot decrypt safeStorage token for remote host "${entry.id}" because OS keychain encryption is unavailable.`,
      )
    }
    return assertValidBridgeToken(
      await cipher.decrypt(entry.credential.payload),
    )
  }

  const encryptToken = async (
    rawToken: string,
  ): Promise<PersistedCredential> => {
    const cipher = await resolveCipher()
    return {
      storage: cipher.mode,
      payload: await cipher.encrypt(assertValidBridgeToken(rawToken)),
    }
  }

  const disposeClient = (hostId: RemoteHostId): void => {
    const unsub = clientUnsubs.get(hostId)
    clientUnsubs.delete(hostId)
    unsub?.()
    const client = clients.get(hostId)
    clients.delete(hostId)
    client?.dispose()
  }

  const syncLiveClientCredentials = (
    hostId: RemoteHostId,
    token: string,
    baseUrl: string,
  ): void => {
    const liveClient = clients.get(hostId)
    if (liveClient) {
      liveClient.updateToken(token, { baseUrl })
      return
    }
    if (statuses.get(hostId)?.state === 'auth_required') {
      statuses.set(hostId, {
        ...statuses.get(hostId)!,
        state: 'disconnected',
        error: undefined,
      })
    }
  }

  const getCredentials = async (
    hostId: RemoteHostId,
  ): Promise<RemoteHostCredentials | null> => {
    assertNotDisposed()
    let entry = entries.get(hostId)
    if (!entry) return null
    let token = await decryptEntryToken(entry)
    while (!disposed && entries.get(hostId) !== entry) {
      entry = entries.get(hostId)
      if (!entry) return null
      token = await decryptEntryToken(entry)
    }
    assertNotDisposed()
    return {
      hostId: entry.id,
      name: entry.name,
      baseUrl: assertAllowedRemoteBridgeBaseUrl(entry.baseUrl),
      serverId: entry.serverId,
      token,
    }
  }

  const getOrCreateClient = async (
    hostId: RemoteHostId,
  ): Promise<RemoteHostBridgeClient> => {
    assertNotDisposed()
    const existing = clients.get(hostId)
    if (existing) return existing
    const pending = pendingClients.get(hostId)
    if (pending) return await pending

    const creation = (async () => {
      let entry = entries.get(hostId)
      if (!entry) throw new Error(`Unknown remote host "${hostId}".`)
      let token = await decryptEntryToken(entry)
      while (!disposed && entries.get(hostId) !== entry) {
        entry = entries.get(hostId)
        if (!entry) throw new Error(`Unknown remote host "${hostId}".`)
        token = await decryptEntryToken(entry)
      }
      assertNotDisposed()
      const raced = clients.get(hostId)
      if (raced) return raced
      const client = new RemoteHostBridgeClient({
        ...options.clientOptions,
        hostId: entry.id,
        baseUrl: assertAllowedRemoteBridgeBaseUrl(entry.baseUrl),
        token,
      })
      clients.set(hostId, client)
      statuses.set(hostId, client.getStatus())
      const unsub = client.on('status', (nextStatus) => {
        if (disposed || !entries.has(hostId)) return
        statuses.set(hostId, { ...nextStatus })
        emitSummaries()
      })
      clientUnsubs.set(hostId, unsub)
      return client
    })().finally(() => {
      if (pendingClients.get(hostId) === creation) {
        pendingClients.delete(hostId)
      }
    })
    pendingClients.set(hostId, creation)
    return await creation
  }

  return {
    filePath,
    async resolveStorageMode(): Promise<TokenStorageMode> {
      return (await resolveCipher()).mode
    },

    async load(): Promise<RemoteHostSummary[]> {
      assertNotDisposed()
      return await runExclusive(async () => {
        assertNotDisposed()
        const rawText = await readPrivateRegistryFile(filePath)
        const loaded =
          rawText === null ? [] : parsePersistedRegistryTable(rawText, filePath)
        const loadedIds = new Set(loaded.map((entry) => entry.id))
        for (const existingId of [...clients.keys()]) {
          if (!loadedIds.has(existingId)) disposeClient(existingId)
        }
        entries.clear()
        for (const entry of loaded) {
          entries.set(entry.id, entry)
          if (!statuses.has(entry.id)) {
            statuses.set(entry.id, createDefaultRemoteHostStatus())
          }
        }
        for (const id of [...statuses.keys()]) {
          if (!entries.has(id)) statuses.delete(id)
        }
        emitSummaries()
        return listSummaries()
      })
    },

    listSummaries,

    getSummary(hostId: RemoteHostId): RemoteHostSummary | null {
      const entry = entries.get(hostId)
      if (!entry) return null
      return toRemoteHostSummary(
        entry,
        statuses.get(hostId) ?? createDefaultRemoteHostStatus(),
      )
    },

    hasHost(hostId: RemoteHostId): boolean {
      return entries.has(hostId)
    },

    getCredentials,

    async upsertHost(input: UpsertRemoteHostInput): Promise<RemoteHostSummary> {
      assertNotDisposed()
      const name = assertCleanMetadataField(
        input.name,
        'name',
        MAX_HOST_NAME_LENGTH,
      )
      const baseUrl = assertAllowedRemoteBridgeBaseUrl(input.baseUrl)
      const serverId = assertCleanMetadataField(
        input.serverId,
        'serverId',
        MAX_SERVER_ID_LENGTH,
      )
      if (!VALID_REMOTE_HOST_SOURCES.has(input.source)) {
        throw new TypeError(
          `Invalid remote host source: ${String(input.source)}`,
        )
      }
      const hcMachine = input.hcMachine?.trim()
        ? assertCleanMetadataField(
            input.hcMachine,
            'hcMachine',
            MAX_HC_MACHINE_LENGTH,
          )
        : undefined
      const token = assertValidBridgeToken(input.token)
      const explicitId =
        input.id !== undefined ? assertValidRemoteHostId(input.id) : undefined

      return await runExclusive(async () => {
        assertNotDisposed()
        const credential = await encryptToken(token)
        assertNotDisposed()
        let existing: PersistedRemoteHostEntry | undefined
        let hostId: RemoteHostId
        if (explicitId !== undefined) {
          hostId = explicitId
          existing = entries.get(hostId)
        } else {
          existing = [...entries.values()].find((e) => e.serverId === serverId)
          hostId = existing?.id ?? deriveRemoteHostId(serverId, entries.keys())
        }

        const ts = now()
        const next: PersistedRemoteHostEntry = {
          id: hostId,
          name,
          baseUrl,
          serverId,
          source: input.source,
          ...(hcMachine
            ? { hcMachine }
            : existing?.hcMachine
              ? { hcMachine: existing.hcMachine }
              : {}),
          addedAt: existing?.addedAt ?? ts,
          updatedAt: ts,
          credential,
        }

        entries.set(hostId, next)
        if (!statuses.has(hostId)) {
          statuses.set(hostId, createDefaultRemoteHostStatus())
        }
        try {
          await persist()
        } catch (error) {
          if (existing) entries.set(hostId, existing)
          else {
            entries.delete(hostId)
            statuses.delete(hostId)
          }
          throw error
        }

        syncLiveClientCredentials(hostId, token, baseUrl)
        emitSummaries()
        return toRemoteHostSummary(
          next,
          statuses.get(hostId) ?? createDefaultRemoteHostStatus(),
        )
      })
    },

    async updateToken(
      hostId: RemoteHostId,
      newToken: string,
      updateOpts?: UpdateRemoteHostTokenOptions,
    ): Promise<RemoteHostSummary> {
      assertNotDisposed()
      const token = assertValidBridgeToken(newToken)
      const requestedBaseUrl =
        updateOpts?.baseUrl !== undefined
          ? assertAllowedRemoteBridgeBaseUrl(updateOpts.baseUrl)
          : undefined
      const requestedName =
        updateOpts?.name !== undefined
          ? assertCleanMetadataField(
              updateOpts.name,
              'name',
              MAX_HOST_NAME_LENGTH,
            )
          : undefined
      const requestedHcMachine =
        updateOpts?.hcMachine !== undefined
          ? assertCleanMetadataField(
              updateOpts.hcMachine,
              'hcMachine',
              MAX_HC_MACHINE_LENGTH,
            )
          : undefined

      return await runExclusive(async () => {
        assertNotDisposed()
        const existing = entries.get(hostId)
        if (!existing) throw new Error(`Unknown remote host "${hostId}".`)
        const baseUrl = requestedBaseUrl ?? existing.baseUrl
        const name = requestedName ?? existing.name
        const hcMachine = requestedHcMachine ?? existing.hcMachine

        const credential = await encryptToken(token)
        assertNotDisposed()
        const next: PersistedRemoteHostEntry = {
          ...existing,
          name,
          baseUrl,
          ...(hcMachine ? { hcMachine } : {}),
          updatedAt: now(),
          credential,
        }
        entries.set(hostId, next)
        try {
          await persist()
        } catch (error) {
          entries.set(hostId, existing)
          throw error
        }

        syncLiveClientCredentials(hostId, token, baseUrl)
        emitSummaries()
        return toRemoteHostSummary(
          next,
          statuses.get(hostId) ?? createDefaultRemoteHostStatus(),
        )
      })
    },

    async removeHost(hostId: RemoteHostId): Promise<boolean> {
      assertNotDisposed()
      return await runExclusive(async () => {
        assertNotDisposed()
        const existing = entries.get(hostId)
        if (!existing) return false
        entries.delete(hostId)
        try {
          await persist()
        } catch (error) {
          entries.set(hostId, existing)
          throw error
        }
        disposeClient(hostId)
        statuses.delete(hostId)
        emitSummaries()
        return true
      })
    },

    setHostStatus(hostId: RemoteHostId, status: RemoteHostStatus): void {
      if (disposed || !entries.has(hostId)) return
      statuses.set(hostId, { ...status })
      emitSummaries()
    },

    getClient: (hostId: RemoteHostId) => clients.get(hostId) ?? null,
    getOrCreateClient,

    async connectHost(hostId: RemoteHostId): Promise<RemoteHostBridgeClient> {
      const client = await getOrCreateClient(hostId)
      await client.connect()
      return client
    },

    disconnectHost(hostId: RemoteHostId): void {
      clients.get(hostId)?.disconnect()
    },

    connectAll(): Promise<PromiseSettledResult<RemoteHostBridgeClient>[]> {
      assertNotDisposed()
      return Promise.allSettled(
        [...entries.keys()].map(async (hostId) => {
          const client = await getOrCreateClient(hostId)
          await client.connect()
          return client
        }),
      )
    },

    subscribe(listener: (summaries: RemoteHostSummary[]) => void): () => void {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      listeners.clear()
      pendingClients.clear()
      for (const hostId of [...clients.keys()]) disposeClient(hostId)
      entries.clear()
      statuses.clear()
    },
  }
}
