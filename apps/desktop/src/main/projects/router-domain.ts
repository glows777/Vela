/**
 * Mounts the `projects` Control Plane domain (`projectsRpcContract`) onto the
 * shared Electron-free `HostServiceRouter` (Slice C3).
 */

import {
  BridgeRpcError,
  type RpcCallerContext,
} from '../../shared/protocol/methods.ts'
import {
  type ProjectsContractRequest,
  projectsRpcContract,
} from '../../shared/protocol/projects-contract.ts'
import type {
  HostDomainHandle,
  HostServiceRouter,
} from '../protocol-router/router.ts'
import {
  handleProjectsLibraryRpc,
  handleProjectsMemoryRpc,
  handleProjectsPendingMainUpdatesRpc,
  handleProjectsRoutinesRpc,
  resolveScopedProjectSlug,
} from './router-domain-resources.ts'
import {
  ProjectRpcAuthError,
  type ProjectScopedTokenClaims,
} from './rpc-auth.ts'
import type { ProjectRuntime } from './runtime.ts'

function extractClaims(
  caller: RpcCallerContext,
  sender: unknown,
): ProjectScopedTokenClaims | null {
  if (caller !== 'project-token') return null
  if (
    !sender ||
    typeof sender !== 'object' ||
    typeof (sender as ProjectScopedTokenClaims).projectSlug !== 'string' ||
    typeof (sender as ProjectScopedTokenClaims).projectId !== 'string' ||
    typeof (sender as ProjectScopedTokenClaims).threadId !== 'string'
  ) {
    throw new ProjectRpcAuthError(
      401,
      'Missing verified scoped project token claims.',
    )
  }
  return sender as ProjectScopedTokenClaims
}

async function handleMessageRpc(
  runtime: ProjectRuntime,
  req: Extract<ProjectsContractRequest, { method: 'message' }>,
  claims: ProjectScopedTokenClaims | null,
): Promise<unknown> {
  switch (req.action) {
    case 'notify': {
      const fromSlug = resolveScopedProjectSlug(req.fromProjectSlug, claims)
      return await runtime.sendP2PMessage({
        fromProjectSlug: fromSlug,
        toProjectSlug: req.toProjectSlug,
        mode: 'notify',
        body: req.body,
        correlationId: req.correlationId,
        hop: req.hop,
        fromThreadId: claims ? claims.threadId : req.fromThreadId,
      })
    }
    case 'ask': {
      const fromSlug = resolveScopedProjectSlug(req.fromProjectSlug, claims)
      return await runtime.sendP2PMessage({
        fromProjectSlug: fromSlug,
        toProjectSlug: req.toProjectSlug,
        mode: 'ask',
        body: req.body,
        correlationId: req.correlationId,
        hop: req.hop,
        timeoutMs: req.timeoutMs,
        fromThreadId: claims ? claims.threadId : req.fromThreadId,
      })
    }
    case 'reply': {
      const fromSlug = resolveScopedProjectSlug(req.fromProjectSlug, claims)
      return await runtime.replyP2PMessage({
        fromProjectSlug: fromSlug,
        correlationId: req.correlationId,
        body: req.body,
        fromThreadId: claims ? claims.threadId : req.fromThreadId,
      })
    }
    case 'listPendingApprovals': {
      const slug = claims
        ? resolveScopedProjectSlug(req.projectSlug, claims)
        : req.projectSlug
      return await runtime.listPendingP2PApprovals(slug)
    }
    case 'resolveApproval':
      return await runtime.resolveP2PApproval(req.approvalId, req.decision)
    case 'listGrants': {
      const slug = claims
        ? resolveScopedProjectSlug(req.projectSlug, claims)
        : req.projectSlug
      return await runtime.listP2PGrants(slug)
    }
    case 'revokeGrant':
      return {
        revoked: await runtime.revokeP2PGrant(
          req.projectSlugA,
          req.projectSlugB,
        ),
      }
  }
}

async function dispatchProjectsRequest(
  runtime: ProjectRuntime,
  req: ProjectsContractRequest,
  claims: ProjectScopedTokenClaims | null,
): Promise<unknown> {
  switch (req.method) {
    case 'info': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      const project = await runtime.getProject(slug)
      if (!project) {
        throw new BridgeRpcError(
          'invalid_request',
          `Project "${slug}" does not exist.`,
        )
      }
      const [
        instructions,
        activeWork,
        threads,
        pendingProposals,
        pendingP2PApprovals,
        p2pGrants,
        memoryOverview,
        libraryOverview,
      ] = await Promise.all([
        runtime.store.readInstructions(slug),
        runtime.store.readActiveWork(slug),
        runtime.listThreads(slug),
        runtime.listProposals(slug, { pendingOnly: true }),
        runtime.listPendingP2PApprovals(slug),
        runtime.listP2PGrants(slug),
        req.includeOverview === true
          ? runtime.memoryService
              .listFiles(slug)
              .then((files) => ({ ok: true as const, files }))
              .catch((cause: unknown) => ({
                ok: false as const,
                error: cause instanceof Error ? cause.message : String(cause),
              }))
          : Promise.resolve(null),
        req.includeOverview === true
          ? runtime.libraryService
              .listTree(slug, {
                maxDepth: 1,
                includeLinkedContents: false,
              })
              .then((tree) => ({ ok: true as const, tree }))
              .catch((cause: unknown) => ({
                ok: false as const,
                error: cause instanceof Error ? cause.message : String(cause),
              }))
          : Promise.resolve(null),
      ])
      return {
        project,
        instructions,
        activeWork,
        threads,
        pendingProposals,
        pendingP2PApprovals,
        p2pGrants,
        pendingMainUpdates: runtime.listPendingMainUpdates(slug),
        ...(memoryOverview
          ? memoryOverview.ok
            ? { memoryFiles: memoryOverview.files }
            : { memoryOverviewError: memoryOverview.error }
          : {}),
        ...(libraryOverview
          ? libraryOverview.ok
            ? { libraryTree: libraryOverview.tree }
            : { libraryOverviewError: libraryOverview.error }
          : {}),
      }
    }
    case 'listProjects':
      return await runtime.listProjects({
        includeArchived: req.includeArchived,
      })
    case 'createProject':
      return await runtime.createProject({
        name: req.name,
        slug: req.slug,
        goal: req.goal,
        repos: req.repos,
        engineDefaults: req.engineDefaults,
        useAccountMemory: req.useAccountMemory,
        p2pEnabled: req.p2pEnabled,
        autoSleepIdleThreads: req.autoSleepIdleThreads,
        worktreeSetupScript: req.worktreeSetupScript,
        pinned: req.pinned,
      })
    case 'updateProject':
      return await runtime.updateProject(req.projectSlug, req.patch)
    case 'archiveProject':
      return await runtime.archiveProject(req.projectSlug)
    case 'unarchiveProject':
      return await runtime.unarchiveProject(req.projectSlug)
    case 'deleteProject':
      return await runtime.deleteProjectDetailed(req.projectSlug, {
        cleanupWorktrees: req.cleanupWorktrees,
      })
    case 'launchMain':
      return await runtime.launchMain(req.projectSlug, {
        title: req.title,
        engineOverride: req.engineOverride,
        initialPrompt: req.initialPrompt,
        bypassPermissions: req.bypassPermissions,
      })
    case 'threads': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      const threads = await runtime.listThreads(slug)
      if (!req.includeProposals) return threads
      const proposals = await runtime.listProposals(slug)
      return { projectSlug: slug, threads, proposals }
    }
    case 'propose': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.proposeThreads(slug, req.proposals, {
        summary: req.summary,
        createdByThreadId: claims ? claims.threadId : req.createdByThreadId,
        notifyMain: req.notifyMain,
      })
    }
    case 'startProposedThread':
      return await runtime.startProposedThread(
        req.projectSlug,
        req.proposalId,
        req.itemId,
        req.overrides,
      )
    case 'dismissProposedThread':
      return await runtime.dismissProposedThread(
        req.projectSlug,
        req.proposalId,
        req.itemId,
      )
    case 'startAllProposedThreads':
      return await runtime.startAllProposedThreads(
        req.projectSlug,
        req.proposalId,
        req.overrides,
      )
    case 'spawn': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.spawnThread(slug, {
        title: req.title,
        repoId: req.repoId,
        repoPath: req.repoPath,
        machine: req.machine,
        branchName: req.branchName,
        baseRef: req.baseRef,
        engineOverride: req.engineOverride,
        initialPrompt: req.initialPrompt,
        origin: claims?.role === 'main' ? 'main_spawn' : 'manual',
        notifyMain: req.notifyMain,
        runSetupScript: req.runSetupScript,
        bypassPermissions: req.bypassPermissions,
      })
    }
    case 'read': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.readThread(slug, req.threadId, {
        limit: req.limit,
        includeScreen: req.includeScreen,
        fresh: req.fresh,
      })
    }
    case 'steer': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.steerThread(slug, req.threadId, {
        text: req.text,
        force: req.force,
        wakeIfSleeping: req.wakeIfSleeping,
        notifyMain: req.notifyMain,
      })
    }
    case 'resolve': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.resolveThread(slug, req.threadId, {
        skipPendingUpdate: claims?.role === 'main',
      })
    }
    case 'report': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      let threadId: string
      if (claims) {
        if (claims.role !== 'thread') {
          throw new ProjectRpcAuthError(
            403,
            `Project token with role "${claims.role}" is not authorized to invoke "projects.report".`,
          )
        }
        if (req.threadId !== undefined && req.threadId !== claims.threadId) {
          throw new ProjectRpcAuthError(
            403,
            `Project token scoped to thread "${claims.threadId}" cannot report for thread "${req.threadId}".`,
          )
        }
        threadId = claims.threadId
      } else {
        if (!req.threadId) {
          throw new BridgeRpcError(
            'invalid_request',
            'threadId is required for this request.',
          )
        }
        threadId = req.threadId
      }
      const project = await runtime.getProject(slug)
      if (!project) {
        throw new BridgeRpcError(
          'invalid_request',
          `Project "${slug}" does not exist.`,
        )
      }
      if (project.archived) {
        throw new BridgeRpcError(
          'invalid_request',
          `Project "${project.slug}" is archived. Unarchive it before reporting to Main.`,
        )
      }
      return await runtime.reportThreadToMain(slug, threadId, req.summary)
    }
    case 'reopen': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.reopenThread(slug, req.threadId)
    }
    case 'cleanupWorktree':
      return await runtime.cleanupThreadWorktree(
        req.projectSlug,
        req.threadId,
        {
          force: req.force,
          deleteBranch: req.deleteBranch,
        },
      )
    case 'getApproval': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.getThreadApproval(slug, req.threadId, {
        probeUnreported: req.probeUnreported,
      })
    }
    case 'resolveApproval':
      return await runtime.resolveThreadApproval(
        req.projectSlug,
        req.threadId,
        {
          expectedVersion: req.expectedVersion,
          promptFingerprint: req.promptFingerprint,
          expectedForegroundPid: req.expectedForegroundPid,
          expectedTurn: req.expectedTurn,
          expectedPromptKey: req.expectedPromptKey,
          action: req.action,
          allowUnreported: req.allowUnreported,
        },
      )
    case 'adoptTerminal':
      return await runtime.adoptTerminal(req.projectSlug, req.terminalAddress, {
        title: req.title,
        repoId: req.repoId,
      })
    case 'sleepThread': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.sleepThread(slug, req.threadId, {
        manual: req.manual,
        reclaimZeroPty: req.reclaimZeroPty,
      })
    }
    case 'wakeThread': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.wakeThread(slug, req.threadId)
    }
    case 'memory':
      return await handleProjectsMemoryRpc(runtime, req, claims)
    case 'library':
      return await handleProjectsLibraryRpc(runtime, req, claims)
    case 'message':
      return await handleMessageRpc(runtime, req, claims)
    case 'routines':
      return await handleProjectsRoutinesRpc(runtime, req, claims)
    case 'handoff': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      return await runtime.handoffMain(slug, {
        engine: req.engine,
        model: req.model,
        effort: req.effort,
        reason: req.reason,
        title: req.title,
        deliveryMode: req.deliveryMode,
      })
    }
    case 'instructions': {
      const slug = resolveScopedProjectSlug(req.projectSlug, claims)
      if (req.action === 'read') {
        return {
          projectSlug: slug,
          content: await runtime.store.readInstructions(slug),
        }
      }
      await runtime.store.writeInstructions(slug, req.content)
      return { projectSlug: slug, saved: true, length: req.content.length }
    }
    case 'pendingMainUpdates':
      return await handleProjectsPendingMainUpdatesRpc(runtime, req)
  }
}

const REDACTED_RPC_ENV_KEYS = new Set([
  'VELA_PROJECT_TOKEN',
  'sessionBundle',
  'mcpToken',
  'authorization',
  'Authorization',
])
const BRIDGE_RESTRICTED_LIBRARY_ACTIONS = new Set([
  'linkFolder',
  'unlinkFolder',
])

/**
 * Fail-closed Bridge security boundary for desktop-only local host filesystem
 * operations nested under `projects.library` (`linkFolder`, `unlinkFolder`,
 * arbitrary host `sourcePath` reads on `upload`/`registerArtifact`, and
 * unlinking `@linked` folders via `removeEntry`).
 */
function assertBridgeAllowedProjectsRequest(
  method: string,
  request: Record<string, unknown>,
): void {
  if (method !== 'library') return
  const action = typeof request.action === 'string' ? request.action : ''
  if (BRIDGE_RESTRICTED_LIBRARY_ACTIONS.has(action)) {
    throw new BridgeRpcError(
      'unauthorized',
      `Method 'projects.library.${action}' is restricted to local-electron-only.`,
    )
  }
  if (
    (action === 'upload' || action === 'registerArtifact') &&
    request.sourcePath !== undefined
  ) {
    throw new BridgeRpcError(
      'unauthorized',
      `Passing host 'sourcePath' to 'projects.library.${action}' is restricted to local-electron-only; send inline content instead.`,
    )
  }
  if (action === 'removeEntry') {
    const target =
      typeof request.targetPath === 'string'
        ? request.targetPath.trim().toLowerCase()
        : ''
    if (target === '@linked' || target.startsWith('@linked/')) {
      throw new BridgeRpcError(
        'unauthorized',
        "Removing '@linked' host folders via 'projects.library.removeEntry' is restricted to local-electron-only.",
      )
    }
  }
}

/**
 * Defense-in-depth boundary sanitizer: strips secret per-process bearer tokens
 * (`VELA_PROJECT_TOKEN`) from all serialized RPC responses and live Bridge events
 * so spawned Worker or handed-off Main credentials can never leak over the wire.
 */
export function redactProjectRpcSecrets<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => redactProjectRpcSecrets(item)) as T
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const sanitized: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (REDACTED_RPC_ENV_KEYS.has(key)) continue
    sanitized[key] = redactProjectRpcSecrets(entry)
  }
  return sanitized as T
}

export function registerProjectsDomain(
  router: HostServiceRouter,
  runtime: ProjectRuntime,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: projectsRpcContract,
      preAuthorize: ({ method, caller, rawRequest }) => {
        if (caller === 'bridge') {
          assertBridgeAllowedProjectsRequest(method, rawRequest)
        }
      },
      handler: async (req, ctx) => {
        if (ctx.caller === 'bridge') {
          assertBridgeAllowedProjectsRequest(
            req.method,
            req as unknown as Record<string, unknown>,
          )
        }
        const claims = extractClaims(ctx.caller, ctx.sender)
        return redactProjectRpcSecrets(
          await dispatchProjectsRequest(runtime, req, claims),
        )
      },
    },
    options,
  )
}
