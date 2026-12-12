import { homedir } from 'node:os'
import type {
  ChannelBinding,
  ProjectRecord,
  SessionRecord,
  VelaRuntime,
} from '@glows777/vela'
import { normalizeWorkspacePathKey } from './preferences.ts'
import { isLarkChannelEnabled } from './runtime-stream.ts'

export function isBlankSession(record: SessionRecord) {
  return (
    !record.hasStoredEntries &&
    record.leafMessageId === null &&
    record.externalSessionId === null
  )
}

export type SessionOwnership = {
  channel: 'local' | 'lark'
  chatId: string | null
  chatKind: 'group' | 'direct' | 'quick'
  projectId: string | null
  topic?: { rootId: string; threadId: string }
}

type LarkSessionScope =
  | { type: 'binding'; binding: ChannelBinding; enabled: boolean }
  | { type: 'project'; roots: ChannelBinding[] }

export function getLarkProjectIds(
  bindings: readonly ChannelBinding[],
): Set<string> {
  return new Set(
    bindings
      .filter((b) => b.channel === 'lark')
      .map((b) => b.projectId)
      .filter((id): id is string => Boolean(id)),
  )
}

/** Disabled bindings still place their sessions and projects in Lark scope. */
function resolveLarkSessionScope(
  session: SessionRecord,
  bindings: readonly ChannelBinding[],
  larkProjectIds?: ReadonlySet<string>,
): LarkSessionScope | undefined {
  const binding = bindings.find(
    (b) => b.channel === 'lark' && b.sessionId === session.id,
  )
  if (binding) {
    const root = binding.threadId
      ? bindings.find(
          (b) =>
            b.channel === 'lark' &&
            b.externalId === binding.externalId &&
            !b.threadId,
        )
      : binding
    return {
      type: 'binding',
      binding,
      enabled: binding.enabled && root?.enabled === true,
    }
  }
  if (
    !session.projectId ||
    !(larkProjectIds ?? getLarkProjectIds(bindings)).has(session.projectId)
  )
    return undefined
  return {
    type: 'project',
    roots: bindings.filter(
      (b) =>
        b.channel === 'lark' &&
        b.projectId === session.projectId &&
        !b.threadId,
    ),
  }
}

function isProjectHub(
  session: SessionRecord,
  project?: ProjectRecord,
): boolean {
  return project ? session.id === project.hubSessionId : session.kind === 'hub'
}

export function resolveSessionOwnership(
  session: SessionRecord,
  bindings: readonly ChannelBinding[],
  larkProjectIds: ReadonlySet<string>,
  projectsById?: ReadonlyMap<string, ProjectRecord>,
  pinnedWorkspaces?: readonly string[],
  workspaceCwd?: string,
): SessionOwnership | undefined {
  const scope = resolveLarkSessionScope(session, bindings, larkProjectIds)
  if (scope?.type === 'binding') {
    if (!scope.enabled) return undefined
    const { binding } = scope
    const threadId = binding.threadId
    const rootId =
      typeof binding.config?.rootId === 'string' && binding.config.rootId
        ? binding.config.rootId
        : threadId
    return {
      channel: 'lark',
      chatId: binding.externalId,
      chatKind: binding.kind,
      projectId: binding.projectId ?? session.projectId ?? null,
      ...(threadId ? { topic: { rootId: rootId ?? threadId, threadId } } : {}),
    }
  }
  const projectId = session.projectId
  const project = projectId ? projectsById?.get(projectId) : undefined
  if (scope?.type === 'project') {
    const root = scope.roots[0]
    if (!root?.enabled || !isProjectHub(session, project)) return undefined
    return {
      channel: 'lark',
      chatId: root.externalId,
      chatKind: root.kind,
      projectId,
    }
  }
  if (project?.archived || project?.config?.cliImplicit === true)
    return undefined
  if (
    !projectId &&
    pinnedWorkspaces &&
    session.location?.environment === 'local'
  ) {
    const cwd = normalizeWorkspacePathKey(workspaceCwd ?? session.location.cwd)
    // Desktop quick chats are standalone work sessions opened in the home directory.
    const quick =
      session.kind === 'work' &&
      cwd ===
        normalizeWorkspacePathKey(process.env.VELA_DESKTOP_HOME || homedir())
    if (!quick && !pinnedWorkspaces.includes(cwd)) return undefined
  }
  return {
    channel: 'local',
    chatId: projectId || null,
    chatKind: projectId ? 'direct' : 'quick',
    projectId: projectId || null,
  }
}

async function requireSession(
  runtime: VelaRuntime,
  sessionId: string,
): Promise<SessionRecord> {
  const session = await runtime.sessions.get(sessionId)
  if (!session) throw new Error(`Session ${sessionId} not found`)
  return session
}

async function requireActiveProject(
  runtime: VelaRuntime,
  projectId: string,
): Promise<ProjectRecord> {
  const project = await runtime.projects.get(projectId)
  if (!project || project.archived)
    throw new Error(`Unknown project ${projectId}`)
  return project
}

async function loadLarkSessionScope(
  runtime: VelaRuntime,
  session: SessionRecord,
): Promise<LarkSessionScope | undefined> {
  return resolveLarkSessionScope(
    session,
    await runtime.bindings.list({ channel: 'lark' }),
  )
}

export async function requireLocalSession(
  runtime: VelaRuntime,
  sessionId: string,
  expectedProjectId?: string | null,
): Promise<SessionRecord> {
  const session = await requireSession(runtime, sessionId)
  if (await loadLarkSessionScope(runtime, session)) {
    throw new Error(`Session ${sessionId} does not belong to Local`)
  }
  if (
    expectedProjectId !== undefined &&
    session.projectId !== expectedProjectId
  ) {
    throw new Error(
      `Session ${sessionId} does not belong to project ${expectedProjectId ?? 'quick'}`,
    )
  }
  if (session.projectId) await requireActiveProject(runtime, session.projectId)
  return session
}

export async function resolveMessageSource(
  runtime: VelaRuntime,
  sessionId: string,
): Promise<{ source: 'local' | 'lark'; createdAt: string }> {
  const session = await requireSession(runtime, sessionId)
  const [scope, larkEnabled] = await Promise.all([
    loadLarkSessionScope(runtime, session),
    isLarkChannelEnabled(runtime),
  ])
  if (scope?.type === 'binding') {
    if (!larkEnabled || !scope.enabled) {
      throw new Error(`Unknown or disabled Lark chat for session ${sessionId}`)
    }
  } else if (session.projectId) {
    const project = await requireActiveProject(runtime, session.projectId)
    if (
      scope &&
      (!larkEnabled ||
        !scope.roots.some((root) => root.enabled) ||
        !isProjectHub(session, project))
    ) {
      throw new Error(`Unknown or disabled Lark session ${sessionId}`)
    }
  }
  return { source: scope ? 'lark' : 'local', createdAt: session.createdAt }
}
