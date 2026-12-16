import { existsSync, realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import type {
  ExternalAppTarget,
  MemoryLintReport,
  MemoryNote,
  Request,
} from '../shared/bridge.ts'
import type { EngineChoice } from '../shared/engine.ts'
import {
  openFolderInExternalApp,
  readDatabaseSize,
} from './desktop-maintenance.ts'
import {
  applySessionEngine,
  projectEngines,
  resolveGlobalDefaultDriver,
  workerConfig,
} from './engine-selection.ts'
import { toLocalProject } from './local-project.ts'
import { loadPreferences, normalizeWorkspacePathKey } from './preferences.ts'
import {
  listDesktopApprovals,
  resolveDesktopApproval,
} from './runtime-approvals.ts'
import { getLarkProjectIds, toDesktopSession } from './runtime-bridge.ts'
import { standaloneTitle, standaloneWorkspace } from './runtime-listing.ts'
import {
  cloneDesktopSession,
  exportDesktopSession,
  inspectDesktopSessionSummary,
  runDesktopSessionCommand,
  setDesktopSessionModel,
  setDesktopSessionThinkingLevel,
} from './runtime-session-actions.ts'
import {
  requireLocalSession,
  resolveMessageSource,
} from './runtime-session-scope.ts'
import { handleBranchRequest } from './session-branching.ts'
import { previewSessionCheckout } from './session-worktree.ts'

type RuntimeMemoryEntry = Awaited<
  ReturnType<VelaRuntime['memory']['list']>
>[number]

export type OwnerRequest = Extract<
  Request,
  {
    method:
      | 'branchInfo'
      | 'forkPreview'
      | 'branchAction'
      | 'listMemory'
      | 'getMemory'
      | 'saveMemory'
      | 'deleteMemory'
      | 'lintMemory'
      | 'listEnvironments'
      | 'saveEnvironment'
      | 'deleteEnvironment'
      | 'restartEnvironment'
      | 'hostCatalog'
      | 'getProjectInstructions'
      | 'saveProjectInstructions'
      | 'getProjectUsage'
      | 'updateProject'
      | 'inspectSession'
      | 'compactSession'
      | 'previewWorktree'
      | 'sessionDiff'
      | 'listDrivers'
      | 'driverModels'
      | 'applySessionEngine'
      | 'setSessionModel'
      | 'setSessionThinkingLevel'
      | 'runSessionCommand'
      | 'exportSession'
      | 'cloneSession'
      | 'revealPath'
      | 'databaseSize'
      | 'openFolderInApp'
      | 'listApprovals'
      | 'resolveApproval'
  }
>

export function isOwnerRequestMethod(method: Request['method']): boolean {
  switch (method) {
    case 'branchInfo':
    case 'forkPreview':
    case 'branchAction':
    case 'listMemory':
    case 'getMemory':
    case 'saveMemory':
    case 'deleteMemory':
    case 'lintMemory':
    case 'listEnvironments':
    case 'saveEnvironment':
    case 'deleteEnvironment':
    case 'restartEnvironment':
    case 'hostCatalog':
    case 'getProjectInstructions':
    case 'saveProjectInstructions':
    case 'getProjectUsage':
    case 'updateProject':
    case 'inspectSession':
    case 'compactSession':
    case 'previewWorktree':
    case 'sessionDiff':
    case 'listDrivers':
    case 'driverModels':
    case 'applySessionEngine':
    case 'setSessionModel':
    case 'setSessionThinkingLevel':
    case 'runSessionCommand':
    case 'exportSession':
    case 'cloneSession':
    case 'revealPath':
    case 'databaseSize':
    case 'openFolderInApp':
    case 'listApprovals':
    case 'resolveApproval':
      return true
    default:
      return false
  }
}

function toMemoryNote(
  entry: RuntimeMemoryEntry,
  projectId: string | null = null,
): MemoryNote {
  return {
    filename: basename(entry.filePath),
    name: entry.name,
    description: entry.description,
    type: entry.type,
    content: entry.content,
    filePath: entry.filePath,
    projectId,
    ...(entry.lastWriteAt !== undefined
      ? { lastWriteAt: entry.lastWriteAt }
      : {}),
    ...(entry.lastReadAt !== undefined ? { lastReadAt: entry.lastReadAt } : {}),
    ...(entry.sources ? { sources: entry.sources } : {}),
  }
}

function canonicalizeExistingOrResolve(rawPath: string): string {
  const abs = resolve(rawPath)
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  const tail: string[] = []
  let cur = abs
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
    if (existsSync(cur)) {
      try {
        return resolve(realpathSync(cur), ...tail)
      } catch {
        return abs
      }
    }
  }
}

export function isAllowedRevealPath(
  targetPath: string,
  allowedRoots: readonly string[],
): boolean {
  const trimmed = targetPath.trim()
  if (!trimmed || !isAbsolute(trimmed)) return false
  const resolvedTarget = canonicalizeExistingOrResolve(trimmed)
  for (const rawRoot of allowedRoots) {
    const rootTrimmed = rawRoot.trim()
    if (!rootTrimmed || !isAbsolute(rootTrimmed)) continue
    const resolvedRoot = canonicalizeExistingOrResolve(rootTrimmed)
    if (resolvedRoot === '/') return true
    if (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
    ) {
      return true
    }
  }
  return false
}

async function resolveAllowedRevealPath(
  rt: VelaRuntime,
  userDataDir: string,
  targetPath: string,
): Promise<string> {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : ''
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error(
      'Only absolute Vela, project, or workspace paths can be revealed',
    )
  }
  const [settings, projects, sessions, bindings] = await Promise.all([
    rt.settings.get(),
    rt.projects.list({ includeArchived: false }),
    rt.sessions.list({ includeArchived: false }),
    rt.bindings.list({ channel: 'lark' }),
  ])
  const larkIds = getLarkProjectIds(bindings)
  const prefs = loadPreferences(userDataDir)
  const allowedRoots: string[] = [
    settings.folder,
    ...(prefs.pinnedWorkspaces ?? []),
  ]
  for (const project of projects) {
    if (larkIds.has(project.id)) continue
    const cwd = project.defaultLocation?.cwd ?? project.cwd
    if (cwd) allowedRoots.push(cwd)
  }
  for (const session of sessions) {
    if (session.projectId === null && session.location?.cwd) {
      allowedRoots.push(session.location.cwd)
    }
  }
  if (!isAllowedRevealPath(trimmed, allowedRoots)) {
    throw new Error(
      'Cannot reveal a path outside Vela, project, or workspace folders',
    )
  }
  return canonicalizeExistingOrResolve(trimmed)
}

async function resolveAllowedWorkspaceDir(
  rt: VelaRuntime,
  userDataDir: string,
  targetPath: string,
): Promise<string> {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : ''
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error(
      'Only absolute local project or workspace folders can be opened',
    )
  }
  const [projects, sessions, bindings] = await Promise.all([
    rt.projects.list({ includeArchived: false }),
    rt.sessions.list({ includeArchived: false }),
    rt.bindings.list({ channel: 'lark' }),
  ])
  const larkIds = getLarkProjectIds(bindings)
  const prefs = loadPreferences(userDataDir)
  const allowedRoots: string[] = [...(prefs.pinnedWorkspaces ?? [])]
  for (const project of projects) {
    if (larkIds.has(project.id)) continue
    if (
      project.defaultLocation &&
      project.defaultLocation.environment !== 'local'
    ) {
      continue
    }
    const cwd = project.defaultLocation?.cwd ?? project.cwd
    if (cwd) allowedRoots.push(cwd)
  }
  for (const session of sessions) {
    if (
      session.projectId === null &&
      session.location?.cwd &&
      (!session.location.environment ||
        session.location.environment === 'local')
    ) {
      allowedRoots.push(session.location.cwd)
    }
  }
  if (!isAllowedRevealPath(trimmed, allowedRoots)) {
    throw new Error('Cannot open a folder outside project or workspace folders')
  }
  let canonical: string
  let info: Awaited<ReturnType<typeof stat>>
  try {
    canonical = await realpath(trimmed)
    info = await stat(canonical)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Folder does not exist on this computer')
    }
    throw error
  }
  if (!info.isDirectory()) {
    throw new Error(
      'Only existing local project or workspace folders can be opened',
    )
  }
  if (!isAllowedRevealPath(canonical, allowedRoots)) {
    throw new Error('Cannot open a folder outside project or workspace folders')
  }
  return canonical
}

export async function resolveSessionEngineDefaults(
  rt: VelaRuntime,
  userDataDir: string,
  cwd: string | undefined,
  environment = 'local',
): Promise<EngineChoice> {
  const ws = cwd ? resolveWorkspaceSessionDefaults(userDataDir, cwd) : {}
  if (ws.driver || ws.model || environment !== 'local') return ws
  const globalDefault = await resolveGlobalDefaultDriver(rt, userDataDir)
  return globalDefault ? { ...ws, driver: globalDefault } : ws
}

export function resolveWorkspaceSessionDefaults(
  userDataDir: string,
  cwd: string | undefined,
): EngineChoice {
  if (!cwd?.trim()) return {}
  const prefs = loadPreferences(userDataDir).workspacePreferences
  if (!prefs) return {}
  const key = normalizeWorkspacePathKey(cwd)
  const match = (key ? prefs[key] : undefined) ?? prefs[cwd.trim()]
  if (!match) return {}
  return {
    ...(match.defaultDriver ? { driver: match.defaultDriver } : {}),
    ...(match.defaultThinkingLevel
      ? { thinkingLevel: match.defaultThinkingLevel }
      : {}),
    ...(match.defaultModel && match.defaultModel !== 'default'
      ? { model: match.defaultModel }
      : {}),
  }
}

async function resolveOwnerProjectId(
  rt: VelaRuntime,
  desktopProjectId: string,
): Promise<string> {
  const [project, bindings] = await Promise.all([
    rt.projects.get(desktopProjectId),
    rt.bindings.list({ channel: 'lark' }),
  ])
  const larkRoot = bindings.find(
    (b) => !b.threadId && b.enabled && b.externalId === desktopProjectId,
  )
  if (larkRoot?.projectId) {
    const bound = await rt.projects.get(larkRoot.projectId)
    if (!bound || bound.archived) {
      throw new Error(`Unknown project ${desktopProjectId}`)
    }
    return bound.id
  }
  const larkIds = getLarkProjectIds(bindings)
  if (!project || project.archived || larkIds.has(project.id)) {
    throw new Error(`Unknown project ${desktopProjectId}`)
  }
  return project.id
}

async function requireLocalProject(rt: VelaRuntime, projectId: string) {
  const [project, bindings] = await Promise.all([
    rt.projects.get(projectId),
    rt.bindings.list({ channel: 'lark' }),
  ])
  const larkIds = getLarkProjectIds(bindings)
  if (!project || project.archived || larkIds.has(project.id)) {
    throw new Error(`Unknown project ${projectId}`)
  }
  return project
}

export async function handleDesktopOwnerRequest(
  rt: VelaRuntime,
  userDataDir: string,
  request: OwnerRequest,
  revealFile: (resolvedPath: string) => void,
  openFolder: (
    resolvedPath: string,
    target: ExternalAppTarget,
  ) => Promise<void> = openFolderInExternalApp,
): Promise<unknown> {
  switch (request.method) {
    case 'branchInfo':
    case 'forkPreview':
    case 'branchAction':
      return handleBranchRequest(rt, request)
    case 'sessionDiff':
      await resolveMessageSource(rt, request.sessionId)
      return rt.sessions.diff(request.sessionId, request.options)
    case 'previewWorktree':
      return previewSessionCheckout(rt, request.sessionId)
    case 'listMemory': {
      const desktopPid = request.projectId ?? null
      const runtimePid =
        desktopPid === null ? null : await resolveOwnerProjectId(rt, desktopPid)
      const list = await rt.memory.list(runtimePid)
      return list.map((entry) => toMemoryNote(entry, desktopPid))
    }
    case 'getMemory': {
      const desktopPid = request.projectId ?? null
      const runtimePid =
        desktopPid === null ? null : await resolveOwnerProjectId(rt, desktopPid)
      const entry = await rt.memory.get(request.filename, runtimePid)
      return entry ? toMemoryNote(entry, desktopPid) : null
    }
    case 'saveMemory': {
      const desktopPid = request.options?.projectId ?? null
      const runtimePid =
        desktopPid === null ? null : await resolveOwnerProjectId(rt, desktopPid)
      return rt.memory.save(request.entry, {
        ...request.options,
        projectId: runtimePid,
      })
    }
    case 'deleteMemory': {
      const desktopPid = request.projectId ?? null
      const runtimePid =
        desktopPid === null ? null : await resolveOwnerProjectId(rt, desktopPid)
      return rt.memory.delete(request.filename, runtimePid)
    }
    case 'lintMemory': {
      const desktopPid = request.projectId ?? null
      const runtimePid =
        desktopPid === null ? null : await resolveOwnerProjectId(rt, desktopPid)
      const reports = await rt.memory.lint(runtimePid)
      return reports.map(
        (report): MemoryLintReport => ({
          entry: toMemoryNote(report.entry, desktopPid),
          issues: report.issues,
        }),
      )
    }
    case 'listEnvironments':
      return rt.environments.list()
    case 'saveEnvironment':
      await rt.environments.save(
        request.name,
        request.definition,
        request.options,
      )
      return
    case 'deleteEnvironment':
      await rt.environments.delete(request.name)
      return
    case 'restartEnvironment':
      await rt.environments.restart(request.name, request.options)
      return
    case 'hostCatalog':
      return rt.environments.catalog()
    case 'getProjectInstructions': {
      const runtimePid = await resolveOwnerProjectId(rt, request.projectId)
      return rt.projects.getInstructions(runtimePid)
    }
    case 'saveProjectInstructions': {
      const runtimePid = await resolveOwnerProjectId(rt, request.projectId)
      return rt.projects.saveInstructions(runtimePid, request.content)
    }
    case 'getProjectUsage': {
      const runtimePid = await resolveOwnerProjectId(rt, request.projectId)
      return rt.projects.usage(runtimePid)
    }
    case 'updateProject': {
      const runtimeId = await resolveOwnerProjectId(rt, request.projectId)
      const lark = runtimeId !== request.projectId
      const patch = request.patch
      if (
        lark &&
        (patch.name !== undefined ||
          patch.archived !== undefined ||
          patch.defaultEnvironment !== undefined)
      )
        throw Error('Lark manages the group identity and environment')
      const project = lark
        ? await rt.projects.get(runtimeId)
        : await requireLocalProject(rt, runtimeId)
      if (!project) throw Error('Unknown project')
      let trimmedName: string | undefined
      if (patch.name !== undefined) {
        trimmedName = patch.name.trim()
        if (!trimmedName) {
          throw new Error('Project name cannot be empty')
        }
      }
      let nextLocation: NonNullable<typeof project.defaultLocation> | undefined
      if (patch.defaultEnvironment !== undefined) {
        const nextEnv = patch.defaultEnvironment?.trim() || 'local'
        if (nextEnv === 'local') {
          if (!project.cwd) {
            throw new Error(
              'Cannot switch a container-only project to Local without a host folder',
            )
          }
          nextLocation = { environment: 'local', cwd: project.cwd }
        } else {
          const envs = await rt.environments.list()
          if (!envs.some((env) => env.name === nextEnv)) {
            throw new Error(`Unknown environment "${nextEnv}"`)
          }
          nextLocation = {
            environment: nextEnv,
            cwd:
              project.defaultLocation?.environment === nextEnv
                ? project.defaultLocation.cwd
                : '/workspace',
          }
        }
      }
      const updated = await rt.projects.update(project.id, {
        ...(patch.defaultDriver ? { defaultDriver: patch.defaultDriver } : {}),
        ...(patch.workerEngine
          ? { config: workerConfig(project, patch.workerEngine) }
          : {}),
        ...(trimmedName !== undefined ? { name: trimmedName } : {}),
        ...(patch.defaultModel !== undefined
          ? { defaultModel: patch.defaultModel }
          : {}),
        ...(patch.defaultThinkingLevel !== undefined
          ? { defaultThinkingLevel: patch.defaultThinkingLevel }
          : {}),
        ...(nextLocation !== undefined
          ? { defaultLocation: nextLocation }
          : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      })
      if (patch.defaultDriver && updated.hubSessionId) {
        const hub = await rt.sessions.get(updated.hubSessionId)
        if (
          hub &&
          hub.leafMessageId === null &&
          hub.externalSessionId === null &&
          hub.state === 'idle'
        ) {
          await rt.sessions.setDriver(hub.id, patch.defaultDriver, {
            model: updated.defaultModel,
            thinkingLevel: updated.defaultThinkingLevel,
          })
        }
      }
      if (lark) {
        const bindings = await rt.bindings.list({ channel: 'lark' })
        const root = bindings.find(
          (b) =>
            !b.threadId &&
            b.enabled &&
            b.externalId === request.projectId &&
            b.projectId === updated.id,
        )
        const chats = await rt.channels.chats('lark').catch(() => [])
        const chatMeta = chats.find((c) => c.chatId === request.projectId)
        return {
          id: request.projectId,
          channel: 'lark',
          sessionId: root?.sessionId ?? updated.hubSessionId,
          ...(chatMeta?.name ? { name: chatMeta.name } : {}),
          ...projectEngines(updated),
          defaultModel: updated.defaultModel,
          defaultThinkingLevel: updated.defaultThinkingLevel,
          location: updated.defaultLocation,
        }
      }
      return toLocalProject(updated)
    }
    case 'inspectSession':
      return inspectDesktopSessionSummary(rt, request.sessionId)
    case 'compactSession': {
      await requireLocalSession(rt, request.sessionId)
      const result = await rt.sessions.compact(
        request.sessionId,
        request.instructions,
      )
      return Boolean(result)
    }
    case 'listDrivers':
      return rt.drivers.list()
    case 'driverModels':
      return rt.drivers.models(request.driver, {
        sessionId: request.sessionId,
        refresh: request.refresh,
      })
    case 'applySessionEngine': {
      const result = await applySessionEngine(
        rt,
        request.sessionId,
        request.choice,
        request.handoff,
      )
      return {
        ...toDesktopSession(
          result.record,
          result.ownership,
          undefined,
          result.ownership.chatKind === 'quick'
            ? await standaloneTitle(rt, result.record)
            : undefined,
        ),
        workspaceCwd: await standaloneWorkspace(rt, result.record),
      }
    }
    case 'setSessionModel':
      return setDesktopSessionModel(rt, request.sessionId, request.modelRef)
    case 'setSessionThinkingLevel':
      return setDesktopSessionThinkingLevel(
        rt,
        request.sessionId,
        request.level,
      )
    case 'runSessionCommand':
      return runDesktopSessionCommand(rt, request.sessionId, request.input)
    case 'exportSession':
      return exportDesktopSession(
        rt,
        request.sessionId,
        request.format,
        request.outputPath,
      )
    case 'cloneSession':
      return cloneDesktopSession(rt, request.sessionId)
    case 'revealPath': {
      const resolved = await resolveAllowedRevealPath(
        rt,
        userDataDir,
        request.path,
      )
      revealFile(resolved)
      return
    }
    case 'databaseSize':
      return readDatabaseSize((await rt.settings.get()).folder)
    case 'openFolderInApp': {
      if (request.target !== 'editor' && request.target !== 'terminal') {
        throw new Error('Unsupported application target')
      }
      const resolved = await resolveAllowedWorkspaceDir(
        rt,
        userDataDir,
        request.path,
      )
      await openFolder(resolved, request.target)
      return
    }
    case 'listApprovals':
      return listDesktopApprovals(rt, request.sessionId)
    case 'resolveApproval':
      return resolveDesktopApproval(rt, request.input)
  }
}
