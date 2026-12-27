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
import { BridgeRpcError } from '../../shared/protocol/methods.ts'

const TOKEN_PREFIX = 'vpt_'
const TOKEN_RANDOM_BYTES = 32
const MAX_TOKEN_LENGTH = 256
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in bearer tokens
const INVALID_TOKEN_CHARS_RE = /[\x00-\x20\x7f]/

export type ProjectScopedTokenClaims = {
  readonly tokenId: string
  readonly projectId: string
  readonly projectSlug: string
  readonly threadId: string
  readonly role: ProjectRole
  readonly issuedAt: number
  readonly expiresAt?: number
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

export class ProjectRpcAuthError extends BridgeRpcError {
  readonly statusCode: 401 | 403

  constructor(statusCode: 401 | 403, message: string) {
    super('unauthorized', message)
    this.name = 'ProjectRpcAuthError'
    this.statusCode = statusCode
  }
}

type StoredTokenEntry = {
  readonly digest: Buffer
  readonly claims: ProjectScopedTokenClaims
}

const THREAD_ALLOWED_METHODS = new Set<string>([
  'info',
  'threads',
  'read',
  'memory',
  'library',
  'instructions',
])

const MAIN_ALLOWED_METHODS = new Set<string>([
  'info',
  'threads',
  'propose',
  'spawn',
  'read',
  'steer',
  'resolve',
  'getApproval',
  'sleepThread',
  'wakeThread',
  'memory',
  'library',
  'message',
  'routines',
  'handoff',
  'instructions',
])

const THREAD_ALLOWED_MEMORY_ACTIONS = new Set<string>([
  'list',
  'read',
  'search',
  'save',
  'quickAdd',
  'lint',
])

const MAIN_ALLOWED_MEMORY_ACTIONS = new Set<string>([
  'list',
  'read',
  'search',
  'save',
  'quickAdd',
  'delete',
  'lint',
  'dream',
])

const MEMORY_MUTATING_ACTIONS = new Set<string>([
  'save',
  'quickAdd',
  'delete',
  'dream',
])

const THREAD_ALLOWED_LIBRARY_ACTIONS = new Set<string>([
  'listTree',
  'readFile',
  'registerArtifact',
])

const MAIN_ALLOWED_LIBRARY_ACTIONS = new Set<string>([
  'listTree',
  'readFile',
  'upload',
  'createFolder',
  'registerArtifact',
  'removeEntry',
])

const MAIN_ALLOWED_MESSAGE_ACTIONS = new Set<string>([
  'notify',
  'ask',
  'reply',
  'listPendingApprovals',
  'listGrants',
])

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

function assertOwnProjectSlug(
  claims: ProjectScopedTokenClaims,
  requestedSlug: unknown,
  fieldLabel: string,
): void {
  if (requestedSlug === undefined) return
  if (
    typeof requestedSlug !== 'string' ||
    requestedSlug !== claims.projectSlug
  ) {
    throw new ProjectRpcAuthError(
      403,
      `Project token scoped to "${claims.projectSlug}" cannot access ${fieldLabel} "${String(requestedSlug)}".`,
    )
  }
}

export type ProjectRpcAuthorizeOptions = {
  isAccountMemoryEnabled?: (projectSlug: string) => Promise<boolean> | boolean
}

/**
 * In-memory 256-bit scoped Bearer Token authority and fail-closed ACL enforcer.
 */
export class ProjectRpcAuthService {
  private readonly tokensById = new Map<string, StoredTokenEntry>()
  private readonly now: () => number

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now
  }

  get activeTokenCount(): number {
    return this.tokensById.size
  }

  mintToken(input: MintProjectTokenInput): MintedProjectToken {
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
    let matched: StoredTokenEntry | null = null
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
    return this.tokensById.delete(tokenId)
  }

  revokeThreadTokens(projectSlug: string, threadId: string): number {
    let removed = 0
    for (const [id, entry] of this.tokensById) {
      if (
        entry.claims.projectSlug === projectSlug &&
        entry.claims.threadId === threadId
      ) {
        this.tokensById.delete(id)
        removed++
      }
    }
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
        removed++
      }
    }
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
        removed++
      }
    }
    return removed
  }

  revokeAll(): number {
    const count = this.tokensById.size
    this.tokensById.clear()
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
    const allowedMethods =
      claims.role === 'main' ? MAIN_ALLOWED_METHODS : THREAD_ALLOWED_METHODS
    if (!allowedMethods.has(method)) {
      throw new ProjectRpcAuthError(
        403,
        `Project token with role "${claims.role}" is not authorized to invoke "projects.${method}".`,
      )
    }

    if (method === 'message') {
      this.authorizeMessageAction(claims, request)
      return
    }

    // All non-P2P methods are strictly confined to the token's bound projectSlug.
    assertOwnProjectSlug(claims, request.projectSlug, 'project')
    if (
      request.projectId !== undefined &&
      request.projectId !== claims.projectId
    ) {
      throw new ProjectRpcAuthError(
        403,
        `Project token scoped to "${claims.projectId}" cannot access projectId "${String(request.projectId)}".`,
      )
    }

    if (method === 'spawn') {
      if (request.repoPath !== undefined) {
        throw new ProjectRpcAuthError(
          403,
          'Scoped project tokens cannot pass arbitrary repoPath; specify a configured repoId.',
        )
      }
      if (request.bypassPermissions === true) {
        throw new ProjectRpcAuthError(
          403,
          'Scoped project tokens cannot pass bypassPermissions: true on spawn.',
        )
      }
      return
    }

    if (method === 'steer') {
      if (request.force === true) {
        throw new ProjectRpcAuthError(
          403,
          'Scoped project tokens cannot pass force: true on steer.',
        )
      }
      return
    }

    if (method === 'propose' && Array.isArray(request.proposals)) {
      for (const item of request.proposals) {
        if (
          item &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).repoPath !== undefined
        ) {
          throw new ProjectRpcAuthError(
            403,
            'Scoped project tokens cannot pass arbitrary repoPath in proposals; specify a configured repoId.',
          )
        }
      }
      return
    }

    if (method === 'memory') {
      await this.authorizeMemoryAction(claims, request, options)
      return
    }

    if (method === 'library') {
      this.authorizeLibraryAction(claims, request)
      return
    }

    if (method === 'routines') {
      const action = String(request.action ?? '')
      if (action !== 'list') {
        throw new ProjectRpcAuthError(
          403,
          `Scoped project tokens cannot invoke "projects.routines.${action}".`,
        )
      }
      return
    }

    if (method === 'instructions') {
      const action = String(request.action ?? '')
      if (action !== 'read') {
        throw new ProjectRpcAuthError(
          403,
          `Scoped project tokens cannot modify project instructions ("${action}").`,
        )
      }
    }
  }

  private async authorizeMemoryAction(
    claims: ProjectScopedTokenClaims,
    request: Record<string, unknown>,
    options?: ProjectRpcAuthorizeOptions,
  ): Promise<void> {
    const action = String(request.action ?? '')
    const allowed =
      claims.role === 'main'
        ? MAIN_ALLOWED_MEMORY_ACTIONS
        : THREAD_ALLOWED_MEMORY_ACTIONS
    if (!allowed.has(action)) {
      throw new ProjectRpcAuthError(
        403,
        `Project token with role "${claims.role}" is not authorized to invoke "projects.memory.${action}".`,
      )
    }
    if (request.layer === 'account' || request.includeAccount === true) {
      if (request.layer === 'account' && MEMORY_MUTATING_ACTIONS.has(action)) {
        throw new ProjectRpcAuthError(
          403,
          `Scoped project tokens cannot mutate account-layer memory ("${action}").`,
        )
      }
      const allowedAccountRead = options?.isAccountMemoryEnabled
        ? await options.isAccountMemoryEnabled(claims.projectSlug)
        : false
      if (!allowedAccountRead) {
        throw new ProjectRpcAuthError(
          403,
          `Project "${claims.projectSlug}" does not have useAccountMemory enabled.`,
        )
      }
    }
  }

  private authorizeLibraryAction(
    claims: ProjectScopedTokenClaims,
    request: Record<string, unknown>,
  ): void {
    const action = String(request.action ?? '')
    const allowed =
      claims.role === 'main'
        ? MAIN_ALLOWED_LIBRARY_ACTIONS
        : THREAD_ALLOWED_LIBRARY_ACTIONS
    if (!allowed.has(action)) {
      throw new ProjectRpcAuthError(
        403,
        `Project token with role "${claims.role}" is not authorized to invoke "projects.library.${action}".`,
      )
    }
    if (
      (action === 'upload' || action === 'registerArtifact') &&
      request.sourcePath !== undefined
    ) {
      throw new ProjectRpcAuthError(
        403,
        `Scoped project tokens cannot pass host sourcePath on "projects.library.${action}"; send inline content instead.`,
      )
    }
    if (action === 'removeEntry') {
      const target =
        typeof request.targetPath === 'string'
          ? request.targetPath.trim().toLowerCase()
          : ''
      if (target === '@linked' || target.startsWith('@linked/')) {
        throw new ProjectRpcAuthError(
          403,
          'Scoped project tokens cannot unlink or remove @linked host folders.',
        )
      }
    }
  }

  private authorizeMessageAction(
    claims: ProjectScopedTokenClaims,
    request: Record<string, unknown>,
  ): void {
    const action = String(request.action ?? '')
    if (claims.role !== 'main' || !MAIN_ALLOWED_MESSAGE_ACTIONS.has(action)) {
      throw new ProjectRpcAuthError(
        403,
        `Project token with role "${claims.role}" is not authorized to invoke "projects.message.${action}".`,
      )
    }
    if (action === 'notify' || action === 'ask' || action === 'reply') {
      assertOwnProjectSlug(claims, request.fromProjectSlug, 'sender project')
      return
    }
    if (action === 'listPendingApprovals' || action === 'listGrants') {
      assertOwnProjectSlug(claims, request.projectSlug, 'project')
    }
  }
}
