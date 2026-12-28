/**
 * Atomic, fail-closed persistence for `ProjectRpcAuthService` SHA-256 token digests
 * (`<agentDir>/.projects-rpc-tokens.json`, mode `0600`).
 *
 * Security invariants:
 * - NEVER persists plaintext `vpt_*` bearer tokens — only 64-char lowercase hex
 *   SHA-256 digests and their scoped claims (`projectId`, `projectSlug`, `threadId`,
 *   `role`, `issuedAt`, optional `expiresAt`).
 * - Enforces `O_NOFOLLOW` symlink/hardlink rejection and root-boundary containment
 *   via `atomic-fs.ts` + `paths.ts`, failing loudly on malformed or tampered files.
 */

import type { ProjectRole } from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readJsonStrict,
  writeJsonAtomic,
} from './atomic-fs.ts'
import { assertValidProjectSlug } from './paths.ts'
import {
  assertFiniteTimestamp,
  assertNonEmptyString,
  isRecord,
} from './store-schemas.ts'

const MAX_RPC_TOKENS_FILE_BYTES = 2 * 1024 * 1024
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const VALID_ROLES = new Set<ProjectRole>(['main', 'thread'])

export type ProjectScopedTokenClaims = {
  readonly tokenId: string
  readonly projectId: string
  readonly projectSlug: string
  readonly threadId: string
  readonly role: ProjectRole
  readonly issuedAt: number
  readonly expiresAt?: number
}

export type ProjectRpcTokenStorage = {
  readonly filePath: string
  readonly rootBoundary: string
}

export type StoredRpcTokenEntry = {
  readonly digest: Buffer
  readonly claims: ProjectScopedTokenClaims
}

type PersistedRpcTokenRecord = {
  digestHex: string
  claims: ProjectScopedTokenClaims
}

type PersistedRpcTokenTable = {
  schemaVersion: 1
  updatedAt: number
  tokens: PersistedRpcTokenRecord[]
}

function validatePersistedTokenRecord(
  raw: unknown,
  index: number,
  filePath: string,
): PersistedRpcTokenRecord {
  const prefix = `tokens[${index}]`
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${prefix} in ${filePath}: expected an object.`)
  }
  const digestHex = raw.digestHex
  if (typeof digestHex !== 'string' || !SHA256_HEX_RE.test(digestHex)) {
    throw new Error(
      `Invalid ${prefix}.digestHex in ${filePath}: expected a 64-character lowercase SHA-256 hex digest.`,
    )
  }
  const rawClaims = raw.claims
  if (!isRecord(rawClaims)) {
    throw new Error(
      `Invalid ${prefix}.claims in ${filePath}: expected an object.`,
    )
  }
  const tokenId = assertNonEmptyString(
    rawClaims.tokenId,
    `${prefix}.claims.tokenId`,
    filePath,
  )
  const projectId = assertNonEmptyString(
    rawClaims.projectId,
    `${prefix}.claims.projectId`,
    filePath,
  )
  const projectSlug = assertValidProjectSlug(
    assertNonEmptyString(
      rawClaims.projectSlug,
      `${prefix}.claims.projectSlug`,
      filePath,
    ),
  )
  const threadId = assertNonEmptyString(
    rawClaims.threadId,
    `${prefix}.claims.threadId`,
    filePath,
  )
  const role = rawClaims.role
  if (typeof role !== 'string' || !VALID_ROLES.has(role as ProjectRole)) {
    throw new Error(
      `Invalid ${prefix}.claims.role in ${filePath}: expected "main" or "thread".`,
    )
  }
  const issuedAt = assertFiniteTimestamp(
    rawClaims.issuedAt,
    `${prefix}.claims.issuedAt`,
    filePath,
  )
  const expiresAt =
    rawClaims.expiresAt === undefined
      ? undefined
      : assertFiniteTimestamp(
          rawClaims.expiresAt,
          `${prefix}.claims.expiresAt`,
          filePath,
        )

  return {
    digestHex,
    claims: {
      tokenId,
      projectId,
      projectSlug,
      threadId,
      role: role as ProjectRole,
      issuedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  }
}

function validatePersistedTokenFile(
  raw: unknown,
  filePath: string,
): PersistedRpcTokenRecord[] {
  if (!isRecord(raw)) {
    throw new Error(`Invalid RPC token store ${filePath}: expected an object.`)
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Unsupported RPC token store schemaVersion "${String(raw.schemaVersion)}" in ${filePath}.`,
    )
  }
  assertFiniteTimestamp(raw.updatedAt, 'updatedAt', filePath)
  if (!Array.isArray(raw.tokens)) {
    throw new Error(
      `Invalid RPC token store ${filePath}: expected "tokens" array.`,
    )
  }
  const seenIds = new Set<string>()
  const records: PersistedRpcTokenRecord[] = []
  for (let i = 0; i < raw.tokens.length; i++) {
    const record = validatePersistedTokenRecord(raw.tokens[i], i, filePath)
    if (seenIds.has(record.claims.tokenId)) {
      throw new Error(
        `Duplicate tokenId "${record.claims.tokenId}" in RPC token store ${filePath}.`,
      )
    }
    seenIds.add(record.claims.tokenId)
    records.push(record)
  }
  return records
}

export async function loadPersistedRpcTokens(
  storage: ProjectRpcTokenStorage,
): Promise<StoredRpcTokenEntry[]> {
  const records = await readJsonStrict(
    storage.filePath,
    validatePersistedTokenFile,
    {
      rootBoundary: storage.rootBoundary,
      maxBytes: MAX_RPC_TOKENS_FILE_BYTES,
    },
  )
  if (!records) return []
  return records.map((record) => ({
    digest: Buffer.from(record.digestHex, 'hex'),
    claims: record.claims,
  }))
}

export async function savePersistedRpcTokens(
  storage: ProjectRpcTokenStorage,
  entries: Iterable<StoredRpcTokenEntry>,
  nowMs: number,
): Promise<void> {
  const tokens: PersistedRpcTokenRecord[] = []
  for (const entry of entries) {
    tokens.push({
      digestHex: entry.digest.toString('hex'),
      claims: { ...entry.claims },
    })
  }
  tokens.sort((a, b) => a.claims.tokenId.localeCompare(b.claims.tokenId))
  const table: PersistedRpcTokenTable = {
    schemaVersion: 1,
    updatedAt: nowMs,
    tokens,
  }
  await writeJsonAtomic(storage.filePath, table, {
    rootBoundary: storage.rootBoundary,
    mode: PRIVATE_FILE_MODE,
  })
}
