/**
 * Pluggable token cipher factories (`safeStorage` / explicit `0600` private-file
 * fallback) and hardened `O_NOFOLLOW` + `0600` file reader/schema parser for
 * `remote-hosts.json`. Strictly Electron-free via structural typing.
 */

import { constants as fsConstants } from 'node:fs'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isRecord } from '../herdr/model.ts'
import {
  assertValidRemoteHostId,
  type RemoteHostConfig,
  type RemoteHostSource,
  type RemoteHostStatus,
  type RemoteHostSummary,
  type TokenStorageMode,
} from './types.ts'
import { assertAllowedRemoteBridgeBaseUrl } from './url-policy.ts'

export const MAX_HOST_NAME_LENGTH = 128
export const MAX_SERVER_ID_LENGTH = 128
export const MAX_HC_MACHINE_LENGTH = 128

const MAX_REGISTRY_FILE_BYTES = 1024 * 1024
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in persisted host metadata
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export const VALID_REMOTE_HOST_SOURCES = new Set<RemoteHostSource>([
  'pair_uri',
  'hc_import',
  'manual',
])

/** Structural subset of Electron's async `safeStorage` so this module stays Electron-free. */
export type SafeStorageLike = {
  isAsyncEncryptionAvailable(): Promise<boolean>
  getSelectedStorageBackend?: () => string
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(
    encrypted: Buffer,
  ): Promise<{ result: string; shouldReEncrypt?: boolean }>
}

export type TokenCipher = {
  readonly mode: TokenStorageMode
  encrypt(plaintext: string): Promise<string> | string
  decrypt(ciphertext: string): Promise<string> | string
}

export type PersistedCredential = {
  storage: TokenStorageMode
  payload: string
}

export type PersistedRemoteHostEntry = RemoteHostConfig & {
  credential: PersistedCredential
}

export type PersistedRemoteHostTable = {
  schemaVersion: 1
  updatedAt: number
  hosts: PersistedRemoteHostEntry[]
}

async function isSafeStorageUsable(storage: SafeStorageLike): Promise<boolean> {
  if (!(await storage.isAsyncEncryptionAvailable())) return false
  if (
    process.platform === 'linux' &&
    typeof storage.getSelectedStorageBackend === 'function'
  ) {
    const backend = storage.getSelectedStorageBackend()
    if (backend === 'basic_text' || backend === 'unknown') return false
  }
  return true
}

/** Wraps Electron async `safeStorage` into a `TokenCipher`, or returns `null` if unavailable. */
export async function createSafeStorageTokenCipher(
  storage: SafeStorageLike,
): Promise<TokenCipher | null> {
  if (!(await isSafeStorageUsable(storage))) return null
  return {
    mode: 'safeStorage',
    async encrypt(plaintext: string): Promise<string> {
      return (await storage.encryptStringAsync(plaintext)).toString('base64')
    },
    async decrypt(ciphertext: string): Promise<string> {
      const { result } = await storage.decryptStringAsync(
        Buffer.from(ciphertext, 'base64'),
      )
      return result
    },
  }
}

/** Explicit `0600` private-file fallback cipher for headless/test environments without OS keychain. */
export function createPrivateFileTokenCipher(): TokenCipher {
  return {
    mode: 'private_file',
    encrypt(plaintext: string): string {
      return plaintext
    },
    decrypt(ciphertext: string): string {
      return ciphertext
    },
  }
}

export async function createTokenCipher(options?: {
  safeStorage?: SafeStorageLike
  allowPrivateFileFallback?: boolean
}): Promise<TokenCipher> {
  if (options?.safeStorage) {
    const secure = await createSafeStorageTokenCipher(options.safeStorage)
    if (secure) return secure
  }
  if (options?.allowPrivateFileFallback === false) {
    throw new Error(
      'OS keychain encryption (safeStorage) is unavailable and private-file fallback is disabled.',
    )
  }
  return createPrivateFileTokenCipher()
}

export function assertCleanMetadataField(
  raw: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof raw !== 'string') {
    throw new TypeError(`${label} must be a string.`)
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new TypeError(`${label} must not contain control characters.`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new TypeError(`${label} must not be empty.`)
  }
  if (trimmed.length > maxLength) {
    throw new TypeError(`${label} exceeds maximum length of ${maxLength}.`)
  }
  return trimmed
}

/**
 * Reads `remote-hosts.json` without following symlinks (`O_NOFOLLOW`), rejecting
 * non-regular files, hardlinks (`nlink > 1`), oversized files, and group/world
 * permissions (`mode & 0o077 !== 0`) on POSIX.
 */
export async function readPrivateRegistryFile(
  filePath: string,
): Promise<string | null> {
  const resolved = resolve(filePath)
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(resolved, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') {
      throw new Error(
        `Refusing to follow symbolic link at remote hosts registry ${resolved}.`,
      )
    }
    throw error
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(
        `Refusing non-regular file at remote hosts registry ${resolved}.`,
      )
    }
    if (info.nlink > 1) {
      throw new Error(
        `Refusing hard-linked file at remote hosts registry ${resolved}.`,
      )
    }
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      const octal = (info.mode & 0o777).toString(8).padStart(4, '0')
      throw new Error(
        `Refusing to read remote hosts registry ${resolved} with unsafe permissions ${octal}; expected 0600.`,
      )
    }
    if (info.size > MAX_REGISTRY_FILE_BYTES) {
      throw new Error(
        `Remote hosts registry ${resolved} exceeds maximum size of ${MAX_REGISTRY_FILE_BYTES} bytes.`,
      )
    }
    return await handle.readFile({ encoding: 'utf8' })
  } finally {
    await handle.close().catch(() => {})
  }
}

function validatePersistedEntry(
  raw: unknown,
  index: number,
  filePath: string,
): PersistedRemoteHostEntry {
  const prefix = `hosts[${index}]`
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${prefix} in ${filePath}: expected an object.`)
  }
  const id = assertValidRemoteHostId(
    assertCleanMetadataField(raw.id, `${prefix}.id`, 48),
  )
  const name = assertCleanMetadataField(
    raw.name,
    `${prefix}.name`,
    MAX_HOST_NAME_LENGTH,
  )
  const baseUrl = assertAllowedRemoteBridgeBaseUrl(
    assertCleanMetadataField(raw.baseUrl, `${prefix}.baseUrl`, 2048),
  )
  const serverId = assertCleanMetadataField(
    raw.serverId,
    `${prefix}.serverId`,
    MAX_SERVER_ID_LENGTH,
  )
  const source = raw.source
  if (
    typeof source !== 'string' ||
    !VALID_REMOTE_HOST_SOURCES.has(source as RemoteHostSource)
  ) {
    throw new Error(`Invalid ${prefix}.source in ${filePath}.`)
  }
  const hcMachine =
    raw.hcMachine === undefined
      ? undefined
      : assertCleanMetadataField(
          raw.hcMachine,
          `${prefix}.hcMachine`,
          MAX_HC_MACHINE_LENGTH,
        )
  if (typeof raw.addedAt !== 'number' || !Number.isFinite(raw.addedAt)) {
    throw new Error(`Invalid ${prefix}.addedAt in ${filePath}.`)
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    throw new Error(`Invalid ${prefix}.updatedAt in ${filePath}.`)
  }
  if (!isRecord(raw.credential)) {
    throw new Error(`Invalid ${prefix}.credential in ${filePath}.`)
  }
  const storage = raw.credential.storage
  if (storage !== 'safeStorage' && storage !== 'private_file') {
    throw new Error(`Invalid ${prefix}.credential.storage in ${filePath}.`)
  }
  const payload = raw.credential.payload
  if (typeof payload !== 'string' || !payload.trim()) {
    throw new Error(`Invalid ${prefix}.credential.payload in ${filePath}.`)
  }
  return {
    id,
    name,
    baseUrl,
    serverId,
    source: source as RemoteHostSource,
    ...(hcMachine ? { hcMachine } : {}),
    addedAt: raw.addedAt,
    updatedAt: raw.updatedAt,
    credential: { storage, payload },
  }
}

export function parsePersistedRegistryTable(
  rawText: string,
  filePath: string,
): PersistedRemoteHostEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Malformed remote hosts JSON at ${filePath}: ${detail}`)
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported remote hosts schemaVersion at ${filePath}.`)
  }
  if (!Array.isArray(parsed.hosts)) {
    throw new Error(
      `Invalid remote hosts registry ${filePath}: expected "hosts" array.`,
    )
  }
  const seen = new Set<string>()
  const entries: PersistedRemoteHostEntry[] = []
  for (let i = 0; i < parsed.hosts.length; i++) {
    const entry = validatePersistedEntry(parsed.hosts[i], i, filePath)
    if (seen.has(entry.id)) {
      throw new Error(`Duplicate remote host id "${entry.id}" in ${filePath}.`)
    }
    seen.add(entry.id)
    entries.push(entry)
  }
  return entries
}

/** Explicitly picks sanitized fields so tokens/ciphertext NEVER leak into summaries. */
export function toRemoteHostSummary(
  entry: PersistedRemoteHostEntry,
  status: RemoteHostStatus,
): RemoteHostSummary {
  return {
    id: entry.id,
    name: entry.name,
    baseUrl: entry.baseUrl,
    serverId: entry.serverId,
    source: entry.source,
    ...(entry.hcMachine ? { hcMachine: entry.hcMachine } : {}),
    addedAt: entry.addedAt,
    updatedAt: entry.updatedAt,
    status: { ...status },
    hasToken: entry.credential.payload.length > 0,
    tokenStorage: entry.credential.storage,
  }
}
