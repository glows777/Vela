/**
 * Fail-closed Scoped Bearer Token Registry & Role/Project ACL for Vela Projects v2
 * Control Plane RPC (Slice C3 — REDLINE).
 *
 * Security invariants:
 * - Mints cryptographically random 256-bit tokens (`vpt_<64 hex>`) bound strictly to
 *   `(projectId, projectSlug, threadId, role: 'main' | 'thread')`.
 * - Stores ONLY SHA-256 token digests in memory and verifies presented tokens with
 *   constant-time `crypto.timingSafeEqual` across active tokens (no short-circuiting).
 * - Automatic revocation by tokenId, threadId, projectSlug/projectId, or runtime dispose.
 * - Strict fail-closed ACL:
 *   - Project A tokens CANNOT access project B on ANY non-P2P endpoint.
 *   - `'thread'` role tokens CANNOT call Main-only operations (`handoff`, `propose`,
 *     `spawn`, `steer`, `resolve`, `sleepThread`, `wakeThread`, `message`, etc.).
 *   - Scoped tokens CANNOT self-approve P2P requests (`message.resolveApproval`),
 *     revoke grants, toggle `p2pEnabled`, approve human prompts (`resolveApproval`),
 *     link arbitrary host folders (`library.linkFolder`), read arbitrary host files
 *     (`library.upload` / `registerArtifact` with `sourcePath`), mutate `instructions`,
 *     mutate `routines`, or write/delete `account` memory.
 */

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import type { ProjectRole } from '../../shared/projects.ts'
import {
  authorizeProjectRpcRequest,
  ProjectRpcAuthError,
  type ProjectRpcAuthorizeOptions,
} from './rpc-auth-acl.ts'
import {
  loadPersistedRpcTokens,
  type ProjectRpcTokenStorage,
  type ProjectScopedTokenClaims,
  type StoredRpcTokenEntry,
  savePersistedRpcTokens,
} from './rpc-auth-store.ts'

const TOKEN_PREFIX = 'vpt_'
const TOKEN_RANDOM_BYTES = 32
const MAX_TOKEN_LENGTH = 256
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in bearer tokens
const INVALID_TOKEN_CHARS_RE = /[\x00-\x20\x7f]/

export {
  ProjectRpcAuthError,
  type ProjectRpcAuthorizeOptions,
  type ProjectRpcTokenStorage,
  type ProjectScopedTokenClaims,
}

export type MintProjectTokenInput = {
  projectId: string
  projectSlug: string
  threadId: string
  role: ProjectRole
  ttlMs?: number
}

export type MintedProjectToken = {
  readonly token: string
  readonly claims: ProjectScopedTokenClaims
}

export type ProjectRpcAuthOptions = {
  now?: () => number
  storage?: ProjectRpcTokenStorage | null
  onPersistError?: (error: Error) => void
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

export function extractBearerToken(
  header: string | null | undefined,
): string | null {
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

/**
 * 256-bit scoped Bearer Token authority and fail-closed ACL enforcer.
 * Stores ONLY SHA-256 digests + claims in memory and (optionally) atomically
 * persists those digests (`0600`) across controller restarts.
 */
export class ProjectRpcAuthService {
  private readonly tokensById = new Map<string, StoredRpcTokenEntry>()
  private readonly pendingStartupTokenIds = new Set<string>()
  private readonly now: () => number
  private readonly storage: ProjectRpcTokenStorage | null
  private readonly onPersistError?: (error: Error) => void
  private persistChain: Promise<void> = Promise.resolve()
  private persistPending = false
  private lastPersistError: Error | null = null
  private loadPromise: Promise<number> | null = null
  private loaded = false
  private closing = false
  private closed = false

  constructor(options?: ProjectRpcAuthOptions) {
    this.now = options?.now ?? Date.now
    this.storage = options?.storage ?? null
    this.onPersistError = options?.onPersistError
  }

  get activeTokenCount(): number {
    return this.tokensById.size
  }

  async load(): Promise<number> {
    if (!this.storage || this.closed || this.closing || this.loaded) return 0
    if (this.loadPromise) return await this.loadPromise
    const storage = this.storage
    this.loadPromise = (async () => {
      const entries = await loadPersistedRpcTokens(storage)
      if (this.closed || this.closing) return 0
      const nowMs = this.now()
      let loadedCount = 0
      let droppedExpired = false
      for (const entry of entries) {
        if (
          entry.claims.expiresAt !== undefined &&
          nowMs >= entry.claims.expiresAt
        ) {
          droppedExpired = true
          continue
        }
        if (!this.tokensById.has(entry.claims.tokenId)) {
          this.tokensById.set(entry.claims.tokenId, entry)
          this.pendingStartupTokenIds.add(entry.claims.tokenId)
          loadedCount++
        }
      }
      this.loaded = true
      if (droppedExpired) {
        this.schedulePersist()
        await this.flush()
      }
      return loadedCount
    })()
    try {
      return await this.loadPromise
    } finally {
      this.loadPromise = null
    }
  }

  listPendingStartupTokens(): ProjectScopedTokenClaims[] {
    const out: ProjectScopedTokenClaims[] = []
    for (const id of this.pendingStartupTokenIds) {
      const entry = this.tokensById.get(id)
      if (!entry) {
        this.pendingStartupTokenIds.delete(id)
        continue
      }
      out.push({ ...entry.claims })
    }
    return out
  }

  markStartupTokenVerified(tokenId: string): void {
    this.pendingStartupTokenIds.delete(tokenId)
  }

  async flush(): Promise<void> {
    if (!this.storage) return
    // If a previous background write failed and no retry is queued yet, retry once
    // before reporting failure so transient disk errors recover cleanly.
    if (this.lastPersistError && !this.persistPending && !this.closed) {
      this.schedulePersist(true)
    }
    while (this.persistPending && !this.closed) {
      await this.persistChain
    }
    await this.persistChain
    // Never clear lastPersistError here: concurrent flush() waiters must all observe
    // an unresolved persistence failure until a subsequent write actually succeeds.
    if (this.lastPersistError) {
      throw this.lastPersistError
    }
  }

  /**
   * Graceful controller shutdown: flushes pending token digest updates to disk
   * and clears in-memory verification state without revoking persisted digests.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closing = true
    try {
      await this.flush()
    } finally {
      this.closed = true
      this.persistPending = false
      this.tokensById.clear()
      this.pendingStartupTokenIds.clear()
    }
  }

  private schedulePersist(allowWhileClosing = false): void {
    if (
      !this.storage ||
      this.closed ||
      (this.closing && !allowWhileClosing) ||
      this.persistPending
    ) {
      return
    }
    this.persistPending = true
    const storage = this.storage
    this.persistChain = this.persistChain.then(async () => {
      if (!this.persistPending || this.closed) return
      this.persistPending = false
      const snapshot = [...this.tokensById.values()]
      try {
        await savePersistedRpcTokens(storage, snapshot, this.now())
        this.lastPersistError = null
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause))
        this.lastPersistError = error
        this.onPersistError?.(error)
      }
    })
  }

  mintToken(input: MintProjectTokenInput): MintedProjectToken {
    if (this.closing || this.closed) {
      throw new Error('ProjectRpcAuthService is closed and cannot mint tokens.')
    }
    if (
      !input.projectId.trim() ||
      !input.projectSlug.trim() ||
      !input.threadId.trim()
    ) {
      throw new Error(
        'mintToken requires non-empty projectId, projectSlug, and threadId.',
      )
    }
    if (input.role !== 'main' && input.role !== 'thread') {
      throw new Error(`Invalid project token role "${String(input.role)}".`)
    }
    if (
      input.ttlMs !== undefined &&
      (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)
    ) {
      throw new Error(
        `Invalid project token ttlMs "${String(input.ttlMs)}": expected a positive finite number.`,
      )
    }
    const issuedAt = this.now()
    const expiresAt =
      input.ttlMs !== undefined
        ? issuedAt + Math.max(1, input.ttlMs)
        : undefined
    const token = `${TOKEN_PREFIX}${randomBytes(TOKEN_RANDOM_BYTES).toString('hex')}`
    const claims: ProjectScopedTokenClaims = {
      tokenId: `ptok_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      projectId: input.projectId.trim(),
      projectSlug: input.projectSlug.trim(),
      threadId: input.threadId.trim(),
      role: input.role,
      issuedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    }
    this.tokensById.set(claims.tokenId, {
      digest: sha256Buffer(token),
      claims,
    })
    this.schedulePersist()
    return { token, claims }
  }

  /**
   * Constant-time SHA-256 + `timingSafeEqual` token verification.
   * Returns `null` on missing, malformed, unknown, expired, or revoked tokens.
   */
  verifyToken(
    rawToken: string | null | undefined,
  ): ProjectScopedTokenClaims | null {
    if (
      typeof rawToken !== 'string' ||
      rawToken.length < TOKEN_PREFIX.length + 16 ||
      rawToken.length > MAX_TOKEN_LENGTH ||
      INVALID_TOKEN_CHARS_RE.test(rawToken)
    ) {
      return null
    }
    const candidateDigest = sha256Buffer(rawToken)
    let matched: StoredRpcTokenEntry | null = null
    for (const entry of this.tokensById.values()) {
      if (timingSafeEqual(candidateDigest, entry.digest)) {
        matched = entry
      }
    }
    if (!matched) return null
    if (
      matched.claims.expiresAt !== undefined &&
      this.now() >= matched.claims.expiresAt
    ) {
      this.tokensById.delete(matched.claims.tokenId)
      this.pendingStartupTokenIds.delete(matched.claims.tokenId)
      this.schedulePersist()
      return null
    }
    return { ...matched.claims }
  }

  verifyBearerHeader(
    header: string | null | undefined,
  ): ProjectScopedTokenClaims | null {
    const token = extractBearerToken(header)
    if (!token) return null
    return this.verifyToken(token)
  }

  revokeToken(tokenId: string): boolean {
    const removed = this.tokensById.delete(tokenId)
    this.pendingStartupTokenIds.delete(tokenId)
    if (removed) this.schedulePersist()
    return removed
  }

  revokeThreadTokens(projectSlug: string, threadId: string): number {
    let removed = 0
    for (const [id, entry] of this.tokensById) {
      if (
        entry.claims.projectSlug === projectSlug &&
        entry.claims.threadId === threadId
      ) {
        this.tokensById.delete(id)
        this.pendingStartupTokenIds.delete(id)
        removed++
      }
    }
    if (removed > 0) this.schedulePersist()
    return removed
  }

  revokeProjectTokens(projectSlugOrId: string): number {
    let removed = 0
    for (const [id, entry] of this.tokensById) {
      if (
        entry.claims.projectSlug === projectSlugOrId ||
        entry.claims.projectId === projectSlugOrId
      ) {
        this.tokensById.delete(id)
        this.pendingStartupTokenIds.delete(id)
        removed++
      }
    }
    if (removed > 0) this.schedulePersist()
    return removed
  }

  revokeProjectRoleTokens(
    projectSlug: string,
    role: ProjectRole,
    exceptThreadId?: string,
  ): number {
    let removed = 0
    for (const [id, entry] of this.tokensById) {
      if (
        entry.claims.projectSlug === projectSlug &&
        entry.claims.role === role &&
        entry.claims.threadId !== exceptThreadId
      ) {
        this.tokensById.delete(id)
        this.pendingStartupTokenIds.delete(id)
        removed++
      }
    }
    if (removed > 0) this.schedulePersist()
    return removed
  }

  revokeAll(): number {
    const count = this.tokensById.size
    this.tokensById.clear()
    this.pendingStartupTokenIds.clear()
    if (count > 0) this.schedulePersist()
    return count
  }

  /**
   * Fail-closed authorization check for a verified `project-token` caller.
   * Throws `ProjectRpcAuthError(403, ...)` on ANY cross-project, role, or
   * privileged sub-action violation.
   */
  async authorizeRequest(
    claims: ProjectScopedTokenClaims,
    method: string,
    request: Record<string, unknown>,
    options?: ProjectRpcAuthorizeOptions,
  ): Promise<void> {
    await authorizeProjectRpcRequest(claims, method, request, options)
  }
}
