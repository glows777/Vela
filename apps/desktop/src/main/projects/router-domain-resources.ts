/**
 * Sub-action handlers (`memory`, `library`, `routines`) extracted from
 * `router-domain.ts` so every Projects RPC router module stays strictly `< 550`L.
 */

import { randomUUID } from 'node:crypto'
import type { ProjectRoutine } from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import type { ProjectsContractRequest } from '../../shared/protocol/projects-contract.ts'
import { runMemoryDream } from './memory-dream.ts'
import type { ProjectMemoryTarget } from './memory-service.ts'
import {
  ProjectRpcAuthError,
  type ProjectScopedTokenClaims,
} from './rpc-auth.ts'
import type { ProjectRuntime } from './runtime.ts'

export function resolveScopedProjectSlug(
  explicitSlug: string | undefined,
  claims: ProjectScopedTokenClaims | null,
): string {
  if (claims) {
    if (explicitSlug !== undefined && explicitSlug !== claims.projectSlug) {
      throw new ProjectRpcAuthError(
        403,
        `Project token scoped to "${claims.projectSlug}" cannot access project "${explicitSlug}".`,
      )
    }
    return claims.projectSlug
  }
  if (!explicitSlug) {
    throw new BridgeRpcError(
      'invalid_request',
      'projectSlug is required for this request.',
    )
  }
  return explicitSlug
}

function decodeLibraryContent(
  content: string,
  encoding?: 'utf8' | 'base64',
): string | Uint8Array {
  if (encoding === 'base64') return Buffer.from(content, 'base64')
  return content
}

export async function handleProjectsMemoryRpc(
  runtime: ProjectRuntime,
  req: Extract<ProjectsContractRequest, { method: 'memory' }>,
  claims: ProjectScopedTokenClaims | null,
): Promise<unknown> {
  const isAccount = req.layer === 'account'
  const slug =
    isAccount && !claims
      ? req.projectSlug
      : resolveScopedProjectSlug(req.projectSlug, claims)
  const target: ProjectMemoryTarget = isAccount
    ? { layer: 'account' }
    : { layer: 'project', slug: slug! }

  // Defense in depth: scoped project tokens can NEVER force account memory on.
  const effectiveIncludeAccount = claims
    ? req.action === 'list' || req.action === 'search' || req.action === 'lint'
      ? req.includeAccount === false
        ? false
        : undefined
      : undefined
    : 'includeAccount' in req
      ? req.includeAccount
      : undefined

  switch (req.action) {
    case 'list':
      return isAccount
        ? await runtime.memoryService.listLayerFiles({ layer: 'account' })
        : await runtime.memoryService.listFiles(slug!, {
            useAccountMemory: effectiveIncludeAccount,
          })
    case 'read':
      return await runtime.memoryService.readFile(target, req.filename, {
        touchReadAt: req.touchReadAt,
      })
    case 'search':
      return isAccount
        ? await runtime.memoryService.searchLayer(
            { layer: 'account' },
            req.query,
            req.topK,
          )
        : await runtime.memoryService.search(slug!, req.query, {
            useAccountMemory: effectiveIncludeAccount,
            topK: req.topK,
          })
    case 'save':
      return await runtime.memoryService.save(target, {
        name: req.name,
        description: req.description ?? '',
        type: req.type,
        content: req.content,
        filename: req.filename,
        sourceThreadId: claims ? claims.threadId : req.sourceThreadId,
        sources: req.sources,
      })
    case 'quickAdd':
      return await runtime.memoryService.quickAddNote(target, {
        text: req.text,
        name: req.name,
        description: req.description,
        type: req.type,
        sourceThreadId: claims ? claims.threadId : req.sourceThreadId,
      })
    case 'delete':
      return {
        deleted: await runtime.memoryService.deleteEntry(target, req.filename),
      }
    case 'lint':
      return isAccount
        ? await runtime.memoryService.lintLayer({ layer: 'account' })
        : await runtime.memoryService.lint(slug!, {
            useAccountMemory: effectiveIncludeAccount,
          })
    case 'dream':
      return await runMemoryDream(runtime.memoryService, target, {
        dryRun: req.dryRun,
      })
  }
}

export async function handleProjectsLibraryRpc(
  runtime: ProjectRuntime,
  req: Extract<ProjectsContractRequest, { method: 'library' }>,
  claims: ProjectScopedTokenClaims | null,
): Promise<unknown> {
  const slug = resolveScopedProjectSlug(req.projectSlug, claims)
  switch (req.action) {
    case 'listTree':
      return await runtime.libraryService.listTree(slug, {
        type: req.type,
        sortBy: req.sortBy,
        sortDir: req.sortDir,
        includeLinkedContents: req.includeLinkedContents,
        maxDepth: req.maxDepth,
      })
    case 'upload': {
      if (req.sourcePath !== undefined && req.content !== undefined) {
        throw new BridgeRpcError(
          'invalid_request',
          'library.upload accepts either sourcePath or content, not both.',
        )
      }
      if (req.sourcePath !== undefined) {
        return await runtime.libraryService.uploadFile(slug, {
          sourcePath: req.sourcePath,
          relativePath: req.relativePath,
          targetDir: req.targetDir,
          overwrite: req.overwrite,
        })
      }
      if (req.content === undefined || !req.relativePath) {
        throw new BridgeRpcError(
          'invalid_request',
          'library.upload requires relativePath and content (or sourcePath).',
        )
      }
      return await runtime.libraryService.uploadFile(slug, {
        relativePath: req.relativePath,
        content: decodeLibraryContent(req.content, req.encoding),
        overwrite: req.overwrite,
      })
    }
    case 'createFolder':
      return await runtime.libraryService.createFolder(slug, req.relativePath)
    case 'linkFolder':
      return await runtime.libraryService.linkLocalFolder(slug, {
        hostPath: req.hostPath,
        name: req.name,
      })
    case 'unlinkFolder':
      return {
        unlinked: await runtime.libraryService.unlinkLocalFolder(
          slug,
          req.idOrTarget,
        ),
      }
    case 'registerArtifact': {
      const sourceThreadId = claims ? claims.threadId : req.sourceThreadId
      if (!sourceThreadId) {
        throw new BridgeRpcError(
          'invalid_request',
          'library.registerArtifact requires sourceThreadId.',
        )
      }
      return await runtime.libraryService.registerArtifact(slug, {
        relativePath: req.relativePath,
        ...(req.content !== undefined
          ? { content: decodeLibraryContent(req.content, req.encoding) }
          : {}),
        ...(req.sourcePath !== undefined ? { sourcePath: req.sourcePath } : {}),
        sourceThreadId,
        sourceThreadTitle: req.sourceThreadTitle,
        description: req.description,
        overwrite: req.overwrite,
      })
    }
    case 'readFile':
      return await runtime.libraryService.readFile(slug, req.targetPath, {
        offset: req.offset,
        maxBytes: req.maxBytes,
        linkedFolderId: req.linkedFolderId,
      })
    case 'removeEntry':
      return {
        removed: await runtime.libraryService.removeEntry(slug, req.targetPath),
      }
  }
}

export async function handleProjectsRoutinesRpc(
  runtime: ProjectRuntime,
  req: Extract<ProjectsContractRequest, { method: 'routines' }>,
  claims: ProjectScopedTokenClaims | null,
): Promise<unknown> {
  const slug = resolveScopedProjectSlug(req.projectSlug, claims)
  switch (req.action) {
    case 'list': {
      const routines = await runtime.store.listRoutines(slug)
      return req.includeRecentRuns
        ? { routines, recentRuns: runtime.routines.getRecentRuns(slug) }
        : routines
    }
    case 'upsert': {
      if (req.routine.target === 'thread') {
        const project = await runtime.store.getProject(slug)
        if (!project) {
          throw new BridgeRpcError(
            'invalid_request',
            `Project "${slug}" does not exist.`,
          )
        }
        if (project.repos.length === 0) {
          throw new BridgeRpcError(
            'invalid_request',
            `Routine target "thread" requires at least one repository configured on project "${slug}". Add a repository or set target to "main".`,
          )
        }
      }
      const existing = await runtime.store.listRoutines(slug)
      const id =
        req.routine.id ?? `rtn_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      const prev = existing.find((item) => item.id === id)
      const now = Date.now()
      const record: ProjectRoutine = {
        id,
        name: req.routine.name,
        prompt: req.routine.prompt,
        enabled: req.routine.enabled,
        trigger: req.routine.trigger,
        ...(req.routine.engine ? { engine: req.routine.engine } : {}),
        ...(req.routine.target !== undefined
          ? { target: req.routine.target }
          : {}),
        ...(req.routine.notifyMain !== undefined &&
        req.routine.target !== 'main'
          ? { notifyMain: req.routine.notifyMain }
          : {}),
        ...(prev?.lastRunAt !== undefined ? { lastRunAt: prev.lastRunAt } : {}),
        ...(prev?.lastRunStatus !== undefined
          ? { lastRunStatus: prev.lastRunStatus }
          : {}),
        ...(prev?.lastRunSummary !== undefined
          ? { lastRunSummary: prev.lastRunSummary }
          : {}),
        createdAt: prev?.createdAt ?? now,
        updatedAt: Math.max(now, (prev?.updatedAt ?? 0) + 1),
      }
      await runtime.store.upsertRoutine(slug, record)
      return record
    }
    case 'delete':
      return {
        deleted: await runtime.store.removeRoutine(slug, req.routineId),
      }
    case 'runNow':
      return await runtime.routines.runRoutine(slug, req.routineId, {
        triggerKind: 'manual',
      })
  }
}

export async function handleProjectsPendingMainUpdatesRpc(
  runtime: ProjectRuntime,
  req: Extract<ProjectsContractRequest, { method: 'pendingMainUpdates' }>,
): Promise<unknown> {
  switch (req.action) {
    case 'list':
      return runtime.listPendingMainUpdates(req.projectSlug)
    case 'sync':
      return await runtime.syncPendingMainUpdatesToMain(req.projectSlug)
    case 'dismiss':
      return runtime.dismissPendingMainUpdates(req.projectSlug)
  }
}
