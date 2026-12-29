/**
 * Stateless fail-closed Role & Project ACL enforcer for Vela Projects v2
 * scoped Bearer tokens (`project-token` caller).
 */

import { posix } from 'node:path'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { isMcpToolAllowedForRole, isVelaProjectToolName } from './mcp-tools.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'

export class ProjectRpcAuthError extends BridgeRpcError {
  readonly statusCode: 401 | 403

  constructor(statusCode: 401 | 403, message: string) {
    super('unauthorized', message)
    this.name = 'ProjectRpcAuthError'
    this.statusCode = statusCode
  }
}

export type ProjectRpcAuthorizeOptions = {
  isAccountMemoryEnabled?: (projectSlug: string) => Promise<boolean> | boolean
}

const THREAD_ALLOWED_METHODS = new Set<string>([
  'info',
  'threads',
  'read',
  'report',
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
  'reopen',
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

function assertOwnThreadId(
  claims: ProjectScopedTokenClaims,
  requestedThreadId: unknown,
): void {
  if (requestedThreadId === undefined) return
  if (
    typeof requestedThreadId !== 'string' ||
    requestedThreadId !== claims.threadId
  ) {
    throw new ProjectRpcAuthError(
      403,
      `Project token scoped to thread "${claims.threadId}" cannot report for thread "${String(requestedThreadId)}".`,
    )
  }
}

async function authorizeMemoryAction(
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

function authorizeLibraryAction(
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

function authorizeMessageAction(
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

/**
 * Fail-closed authorization check for a verified `project-token` caller.
 * Throws `ProjectRpcAuthError(403, ...)` on ANY cross-project, role, or
 * privileged sub-action violation.
 */
export async function authorizeProjectRpcRequest(
  claims: ProjectScopedTokenClaims,
  method: string,
  request: Record<string, unknown>,
  options?: ProjectRpcAuthorizeOptions,
): Promise<void> {
  const allowedMethods =
    claims.role === 'main'
      ? MAIN_ALLOWED_METHODS
      : claims.role === 'thread'
        ? THREAD_ALLOWED_METHODS
        : null
  if (!allowedMethods?.has(method)) {
    throw new ProjectRpcAuthError(
      403,
      `Project token with role "${claims.role}" is not authorized to invoke "projects.${method}".`,
    )
  }

  if (method === 'message') {
    authorizeMessageAction(claims, request)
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

  if (method === 'report') {
    if (claims.role !== 'thread') {
      throw new ProjectRpcAuthError(
        403,
        `Project token with role "${claims.role}" is not authorized to invoke "projects.report".`,
      )
    }
    assertOwnThreadId(claims, request.threadId)
    return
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
    await authorizeMemoryAction(claims, request, options)
    return
  }

  if (method === 'library') {
    authorizeLibraryAction(claims, request)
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

const MCP_MEMORY_MUTATING_TOOLS = new Set<string>([
  'memory_write',
  'memory_append',
  'memory_str_replace',
  'memory_delete',
])

function normalizeVirtualMemoryPathForAcl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.trim().replaceAll('\\', '/')
  if (!cleaned) return ''
  return posix.normalize(cleaned).toLowerCase()
}

/**
 * Fail-closed ACL enforcer for `vela-project-mcp` (`tools/call`) scoped tokens.
 * Throws `ProjectRpcAuthError(403, ...)` on ANY role violation, cross-project
 * claim mismatch, thread spoofing, forbidden host path, or read-only memory write.
 */
export async function authorizeProjectMcpToolCall(
  claims: ProjectScopedTokenClaims,
  toolName: string,
  args: Record<string, unknown>,
  options?: ProjectRpcAuthorizeOptions,
): Promise<void> {
  if (!isVelaProjectToolName(toolName)) {
    throw new ProjectRpcAuthError(
      403,
      `Unknown or unauthorized MCP tool "${toolName}".`,
    )
  }
  if (!isMcpToolAllowedForRole(claims.role, toolName)) {
    throw new ProjectRpcAuthError(
      403,
      `Project token with role "${claims.role}" is not authorized to invoke MCP tool "${toolName}".`,
    )
  }

  // Defense-in-depth: reject any mismatched project identifier even though schemas omit it.
  assertOwnProjectSlug(claims, args.project_slug ?? args.projectSlug, 'project')
  const rawProjectId = args.project_id ?? args.projectId
  if (rawProjectId !== undefined && rawProjectId !== claims.projectId) {
    throw new ProjectRpcAuthError(
      403,
      `Project token scoped to "${claims.projectId}" cannot access projectId "${String(rawProjectId)}".`,
    )
  }

  if (toolName === 'post_message' && claims.role === 'thread') {
    if (args.target !== undefined) {
      if (typeof args.target !== 'string' || args.target !== claims.threadId) {
        throw new ProjectRpcAuthError(
          403,
          `Thread token "${claims.threadId}" can only post_message to its own thread, not "${String(args.target)}".`,
        )
      }
    }
    return
  }

  if (toolName === 'no_reply_needed') {
    if (args.reason === 'holding_updates' && claims.role !== 'main') {
      throw new ProjectRpcAuthError(
        403,
        'Only the Coordinator can call no_reply_needed with reason "holding_updates".',
      )
    }
    return
  }

  if (toolName === 'create_thread') {
    if (args.repo_path !== undefined || args.repoPath !== undefined) {
      throw new ProjectRpcAuthError(
        403,
        'Scoped project tokens cannot pass arbitrary repo_path on create_thread; use a configured repo_id.',
      )
    }
    if (args.bypass_permissions === true || args.bypassPermissions === true) {
      throw new ProjectRpcAuthError(
        403,
        'Scoped project tokens cannot pass bypass_permissions on create_thread.',
      )
    }
    return
  }

  if (toolName === 'propose_threads' && Array.isArray(args.proposals)) {
    for (const item of args.proposals) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        if (rec.repo_path !== undefined || rec.repoPath !== undefined) {
          throw new ProjectRpcAuthError(
            403,
            'Scoped project tokens cannot pass arbitrary repo_path in propose_threads.',
          )
        }
      }
    }
    return
  }

  if (toolName === 'memory_list' || toolName === 'memory_read') {
    const rawPath = toolName === 'memory_list' ? args.path_prefix : args.path
    const norm = normalizeVirtualMemoryPathForAcl(rawPath)
    if (norm === '/account' || norm.startsWith('/account/')) {
      const enabled = options?.isAccountMemoryEnabled
        ? await options.isAccountMemoryEnabled(claims.projectSlug)
        : false
      if (!enabled) {
        throw new ProjectRpcAuthError(
          403,
          `Project "${claims.projectSlug}" does not have useAccountMemory enabled.`,
        )
      }
    }
    return
  }

  if (MCP_MEMORY_MUTATING_TOOLS.has(toolName)) {
    const norm = normalizeVirtualMemoryPathForAcl(args.path)
    if (
      norm === '/account' ||
      norm.startsWith('/account/') ||
      norm === '/channel_private/managed' ||
      norm.startsWith('/channel_private/managed/')
    ) {
      throw new ProjectRpcAuthError(
        403,
        `Scoped project tokens cannot mutate read-only memory path "${String(args.path)}".`,
      )
    }
  }
}
