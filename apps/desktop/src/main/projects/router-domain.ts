/**
 * Mounts the `projects` Control Plane domain (`projectsRpcContract`) onto the
 * shared Electron-free `HostServiceRouter` (Slice C3).
 */

import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import {
  type ProjectsContractRequest,
  projectsRpcContract,
} from '../../shared/protocol/projects-contract.ts'
import { validatePutPayload } from '../herdr/commands.ts'
import type {
  HostDomainHandle,
  HostServiceRouter,
} from '../protocol-router/router.ts'
import {
  handleProjectsLibraryRpc,
  handleProjectsMemoryRpc,
  handleProjectsRoutinesRpc,
  requireProjectSlug,
} from './router-domain-resources.ts'
import type { ProjectRuntime } from './runtime.ts'

async function handleMessageRpc(
  runtime: ProjectRuntime,
  req: Extract<ProjectsContractRequest, { method: 'message' }>,
): Promise<unknown> {
  switch (req.action) {
    case 'notify': {
      const fromSlug = requireProjectSlug(req.fromProjectSlug)
      return await runtime.sendP2PMessage({
        fromProjectSlug: fromSlug,
        toProjectSlug: req.toProjectSlug,
        mode: 'notify',
        body: req.body,
        correlationId: req.correlationId,
        hop: req.hop,
        fromThreadId: req.fromThreadId,
      })
    }
    case 'ask': {
      const fromSlug = requireProjectSlug(req.fromProjectSlug)
      return await runtime.sendP2PMessage({
        fromProjectSlug: fromSlug,
        toProjectSlug: req.toProjectSlug,
        mode: 'ask',
        body: req.body,
        correlationId: req.correlationId,
        hop: req.hop,
        timeoutMs: req.timeoutMs,
        fromThreadId: req.fromThreadId,
      })
    }
    case 'reply': {
      const fromSlug = requireProjectSlug(req.fromProjectSlug)
      return await runtime.replyP2PMessage({
        fromProjectSlug: fromSlug,
        correlationId: req.correlationId,
        body: req.body,
        fromThreadId: req.fromThreadId,
      })
    }
    case 'listPendingApprovals':
      return await runtime.listPendingP2PApprovals(req.projectSlug)
    case 'resolveApproval':
      return await runtime.resolveP2PApproval(req.approvalId, req.decision)
    case 'listGrants':
      return await runtime.listP2PGrants(req.projectSlug)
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
): Promise<unknown> {
  switch (req.method) {
    case 'info': {
      const slug = requireProjectSlug(req.projectSlug)
      const project = await runtime.getProject(slug)
      if (!project) {
        throw new BridgeRpcError(
          'invalid_request',
          `Project "${slug}" does not exist.`,
        )
      }
      const [
        instructions,
        threads,
        pendingProposals,
        pendingP2PApprovals,
        p2pGrants,
        pendingDecisions,
        memoryOverview,
        libraryOverview,
        activeWork,
      ] = await Promise.all([
        runtime.store.readInstructions(slug),
        runtime.listThreads(slug),
        runtime
          .listProposals(slug)
          .then((all) =>
            all.filter(
              (p) =>
                p.status === 'pending' ||
                p.items.some((item) => item.status === 'failed'),
            ),
          ),
        runtime.listPendingP2PApprovals(slug),
        runtime.listP2PGrants(slug),
        runtime.listPendingDecisions(slug),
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
        runtime.readActiveWorkProjection(slug).catch(() => undefined),
      ])
      return {
        project,
        instructions,
        threads,
        pendingProposals,
        pendingP2PApprovals,
        p2pGrants,
        pendingDecisions,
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
        ...(activeWork ? { activeWork } : {}),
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
      const slug = requireProjectSlug(req.projectSlug)
      const threads = await runtime.listThreads(slug)
      if (!req.includeProposals) return threads
      const proposals = await runtime.listProposals(slug)
      return { projectSlug: slug, threads, proposals }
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
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.spawnThread(slug, {
        title: req.title,
        repoId: req.repoId,
        repoPath: req.repoPath,
        machine: req.machine,
        branchName: req.branchName,
        baseRef: req.baseRef,
        engineOverride: req.engineOverride,
        initialPrompt: req.initialPrompt,
        rootMessageId: req.rootMessageId,
        origin: 'manual',
        runSetupScript: req.runSetupScript,
        bypassPermissions: req.bypassPermissions,
      })
    }
    case 'read': {
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.readThread(slug, req.threadId, {
        limit: req.limit,
        includeScreen: req.includeScreen,
        fresh: req.fresh,
      })
    }
    case 'steer': {
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.steerThread(slug, req.threadId, {
        text: req.text,
        force: req.force,
        wakeIfSleeping: req.wakeIfSleeping,
      })
    }
    case 'resolve': {
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.resolveThread(slug, req.threadId)
    }
    case 'reopen': {
      const slug = requireProjectSlug(req.projectSlug)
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
    case 'inspectCleanableLandedWorktrees': {
      const slug = requireProjectSlug(req.projectSlug)
      return {
        projectSlug: slug,
        ...(await runtime.inspectCleanableLandedWorktrees(slug)),
      }
    }
    case 'cleanupLandedWorktrees': {
      const slug = requireProjectSlug(req.projectSlug)
      return {
        projectSlug: slug,
        ...(await runtime.cleanupLandedWorktrees(slug)),
      }
    }
    case 'flushMemoryAndCompact': {
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.flushMemoryAndCompact(slug, {
        requestCoordinatorFlush: req.requestCoordinatorFlush,
      })
    }
    case 'getApproval': {
      const slug = requireProjectSlug(req.projectSlug)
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
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.sleepThread(slug, req.threadId, {
        manual: req.manual,
        reclaimZeroPty: req.reclaimZeroPty,
      })
    }
    case 'wakeThread': {
      const slug = requireProjectSlug(req.projectSlug)
      return await runtime.wakeThread(slug, req.threadId)
    }
    case 'memory':
      return await handleProjectsMemoryRpc(runtime, req)
    case 'library':
      return await handleProjectsLibraryRpc(runtime, req)
    case 'message':
      return await handleMessageRpc(runtime, req)
    case 'routines':
      return await handleProjectsRoutinesRpc(runtime, req)
    case 'handoff': {
      const slug = requireProjectSlug(req.projectSlug)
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
      const slug = requireProjectSlug(req.projectSlug)
      if (req.action === 'read') {
        return {
          projectSlug: slug,
          content: await runtime.store.readInstructions(slug),
        }
      }
      await runtime.store.writeInstructions(slug, req.content)
      return { projectSlug: slug, saved: true, length: req.content.length }
    }
    case 'listMessages':
      return await runtime.listMessages(req.projectSlug, req.target, {
        limit: req.limit,
        beforeMessageId: req.beforeMessageId,
        aroundMessageId: req.aroundMessageId,
      })
    case 'sendMessage': {
      if (req.attachments) {
        for (const att of req.attachments) {
          validatePutPayload(att.dataBase64)
        }
      }
      const msgOpts = {
        quoteMessageId: req.quoteMessageId,
        attachedOutputs: req.attachedOutputs,
        attachments: req.attachments,
        deliveryMode: req.deliveryMode,
      }
      return req.target === 'channel'
        ? await runtime.sendChannelMessage(
            req.projectSlug,
            req.content,
            msgOpts,
          )
        : await runtime.sendThreadMessage(
            req.projectSlug,
            req.target,
            req.content,
            msgOpts,
          )
    }
    case 'submitProjectDecision':
      return await runtime.submitDecision(
        req.projectSlug,
        req.messageId,
        req.selections,
      )
    case 'stopTurn':
      return await runtime.stopTurn(req.projectSlug, req.target)
    case 'promoteQueuedMessage':
      return await runtime.promoteQueuedMessage(
        req.projectSlug,
        req.target,
        req.itemId,
      )
    case 'cancelQueuedMessage':
      return await runtime.cancelQueuedMessage(
        req.projectSlug,
        req.target,
        req.itemId,
      )
    case 'listRewindPoints':
      return await runtime.listRewindPoints(req.projectSlug, req.target)
    case 'previewRewind':
      return await runtime.previewRewind(
        req.projectSlug,
        req.target,
        req.messageId,
      )
    case 'rewindMessage':
      return await runtime.rewindMessage(
        req.projectSlug,
        req.target,
        req.messageId,
        req.mode,
      )
    case 'listSubscriptions':
      return await runtime.listSubscriptions(req.projectSlug, req.threadId)
    case 'setPresenceView':
      return await runtime.setPresenceView(req.projectSlug, {
        view: req.view,
        threadId: req.threadId,
        hasMainDraft: req.hasMainDraft,
      })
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
  if (typeof value === 'string') {
    if (value.startsWith('mcp_servers.vela_project=')) {
      return 'mcp_servers.vela_project=[redacted]' as T
    }
    if (/Bearer\s+vpt_[A-Za-z0-9_-]+/i.test(value)) {
      return value.replace(
        /Bearer\s+vpt_[A-Za-z0-9_-]+/gi,
        'Bearer [redacted]',
      ) as T
    }
    return value
  }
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
        return redactProjectRpcSecrets(
          await dispatchProjectsRequest(runtime, req),
        )
      },
    },
    options,
  )
}
