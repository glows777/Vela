import type { ProjectRecord, SessionRecord, VelaRuntime } from '@glows777/vela'
import type {
  LocalProject,
  Project,
  Session,
  TraySnapshot,
} from '../shared/bridge.ts'
import { toPendingApproval } from './runtime-approvals.ts'
import {
  getLarkProjectIds,
  probeLocalProjectChecks,
  resolveSessionOwnership,
  toDesktopSession,
} from './runtime-bridge.ts'
import { fetchLastRunSummary } from './runtime-session-history.ts'
import { isLarkChannelEnabled as isLarkEnabled } from './runtime-stream.ts'
import { buildTraySnapshot } from './tray-model.ts'

async function getLarkContext(rt: VelaRuntime) {
  const [bindings, allProjects] = await Promise.all([
    rt.bindings.list({ channel: 'lark' }),
    rt.projects.list({ includeArchived: true }),
  ])
  const projectsById = new Map<string, ProjectRecord>(
    allProjects.map((p) => [p.id, p]),
  )
  const larkProjectIds = getLarkProjectIds(bindings)
  return { bindings, projectsById, larkProjectIds }
}

export type LarkContext = Awaited<ReturnType<typeof getLarkContext>>

export async function standaloneWorkspace(
  rt: VelaRuntime,
  record: SessionRecord,
) {
  if (record.projectId || !record.worktreeId) return undefined
  const tree = await rt.worktrees.get(record.worktreeId)
  return tree?.workspaceCwd ?? tree?.repoRoot
}

export async function buildDesktopSession(
  recordOrId: SessionRecord | string,
  context: LarkContext | undefined,
  rt: VelaRuntime,
  eventSeq?: number,
  pinnedWorkspaces: readonly string[] = [],
) {
  const record =
    typeof recordOrId === 'string'
      ? await rt.sessions.get(recordOrId)
      : recordOrId
  if (!record) return undefined
  const ctx = context ?? (await getLarkContext(rt))
  const workspaceCwd = await standaloneWorkspace(rt, record)
  const ownership = resolveSessionOwnership(
    record,
    ctx.bindings,
    ctx.larkProjectIds,
    ctx.projectsById,
    pinnedWorkspaces,
    workspaceCwd,
  )
  if (!ownership) return undefined
  const isArchivedLocalThread =
    record.archived &&
    ownership.channel === 'local' &&
    Boolean(record.projectId) &&
    record.kind !== 'hub'
  if (record.archived && !isArchivedLocalThread) return undefined

  const status = await rt.sessions.status(record.id).catch(() => undefined)
  let fallbackTask: string | undefined
  if (ownership.topic && !record.name?.trim()) {
    const firstPage = await rt.sessions
      .messages({ sessionId: record.id, limit: 1 })
      .catch(() => undefined)
    fallbackTask = firstPage?.messages[0]?.text.trim() || undefined
  }
  const waitingApproval =
    record.state === 'waiting_human'
      ? (await rt.approvals.list(record.id).catch(() => []))[0]
      : undefined
  const waitingRunId = !status?.activeRunId ? waitingApproval?.runId : undefined
  const active = Boolean(status?.activeRunId || record.state === 'running')
  const lastRunSummary = active
    ? { status: 'running' }
    : await fetchLastRunSummary(rt, record, {
        active: false,
        throughSeq: eventSeq,
      })
  let hasActivity =
    active ||
    Boolean(lastRunSummary.status) ||
    record.state !== 'idle' ||
    Boolean(record.name?.trim())
  if (!hasActivity && ownership.channel === 'local' && record.kind === 'hub') {
    const firstMsg = await rt.sessions
      .messages({ sessionId: record.id, limit: 1 })
      .catch(() => undefined)
    hasActivity = (firstMsg?.messages.length ?? 0) > 0
  }
  return {
    session: {
      workspaceCwd,
      ...toDesktopSession(
        record,
        ownership,
        status,
        fallbackTask,
        lastRunSummary,
        waitingRunId,
        waitingApproval?.summary,
        hasActivity,
        waitingApproval ? toPendingApproval(waitingApproval) : undefined,
      ),
    },
    chatId: ownership.chatId,
    channel: ownership.channel,
    isUnusedLarkHub:
      ownership.channel === 'lark' &&
      !ownership.topic &&
      !status?.activeRunId &&
      record.state === 'idle' &&
      !lastRunSummary.status,
  }
}

export async function resolveSessionOwnershipFresh(
  rt: VelaRuntime,
  sessionId: string,
  pinnedWorkspaces: readonly string[] = [],
) {
  const [record, ctx] = await Promise.all([
    rt.sessions.get(sessionId),
    getLarkContext(rt),
  ])
  if (!record || record.archived) return undefined
  return resolveSessionOwnership(
    record,
    ctx.bindings,
    ctx.larkProjectIds,
    ctx.projectsById,
    pinnedWorkspaces,
    await standaloneWorkspace(rt, record),
  )
}

export async function listDesktopSessions(
  rt: VelaRuntime,
  channel: string,
  chatId?: string,
  pinnedWorkspaces: readonly string[] = [],
): Promise<Session[]> {
  const ctx = await getLarkContext(rt)
  if (channel === 'lark') {
    if (!(await isLarkEnabled(rt))) return []
    const all = await rt.sessions.list({ includeArchived: false })
    const matching = all.filter((record) => {
      const ownership = resolveSessionOwnership(
        record,
        ctx.bindings,
        ctx.larkProjectIds,
        ctx.projectsById,
      )
      return (
        ownership?.channel === 'lark' &&
        (!chatId || ownership.chatId === chatId)
      )
    })
    const built = await Promise.all(
      matching.map((record) => buildDesktopSession(record, ctx, rt)),
    )
    return built
      .filter(
        (
          entry,
        ): entry is NonNullable<
          Awaited<ReturnType<typeof buildDesktopSession>>
        > => Boolean(entry && !entry.isUnusedLarkHub),
      )
      .map((entry) => entry.session)
  }
  if (channel === 'local') {
    const all = await rt.sessions.list({ includeArchived: true })
    const matching = all.filter((record) => {
      const ownership = resolveSessionOwnership(
        record,
        ctx.bindings,
        ctx.larkProjectIds,
        ctx.projectsById,
        record.worktreeId ? undefined : pinnedWorkspaces,
      )
      if (ownership?.channel !== 'local') return false
      if (!chatId) return true
      return chatId === 'quick'
        ? ownership.chatKind === 'quick'
        : ownership.chatId === chatId
    })
    const built = await Promise.all(
      matching.map((record) =>
        buildDesktopSession(record, ctx, rt, undefined, pinnedWorkspaces),
      ),
    )
    return built
      .filter(
        (
          entry,
        ): entry is NonNullable<
          Awaited<ReturnType<typeof buildDesktopSession>>
        > => Boolean(entry),
      )
      .map((entry) => entry.session)
  }
  throw new Error(`Unknown channel: ${channel}`)
}

import { projectEngines } from './engine-selection.ts'

export async function listDesktopProjects(rt: VelaRuntime): Promise<Project[]> {
  const ctx = await getLarkContext(rt)
  const allProjects = await rt.projects.list({ includeArchived: false })
  const localProjects: LocalProject[] = []
  for (const p of allProjects) {
    if (ctx.larkProjectIds.has(p.id)) continue
    if (p.config?.cliImplicit === true) continue
    const effectiveLocation =
      p.defaultLocation ??
      (p.cwd ? { environment: 'local', cwd: p.cwd } : undefined)
    const effectiveCwd = effectiveLocation?.cwd
    if (!effectiveCwd) continue
    localProjects.push({
      id: p.id,
      channel: 'local' as const,
      cwd: effectiveCwd,
      ...(effectiveLocation ? { location: effectiveLocation } : {}),
      ...((effectiveLocation?.environment ?? 'local') === 'local'
        ? { checks: probeLocalProjectChecks(effectiveCwd) }
        : {}),
      ...(p.hubSessionId ? { hubSessionId: p.hubSessionId } : {}),
      ...projectEngines(p),
      ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
      ...(p.defaultThinkingLevel
        ? { defaultThinkingLevel: p.defaultThinkingLevel }
        : {}),
      name: p.name,
    })
  }

  const larkEnabled = await isLarkEnabled(rt)
  const larkProjects: Project[] = []
  if (larkEnabled) {
    const adapterChats = await rt.channels.chats('lark').catch(() => [])
    for (const root of ctx.bindings) {
      if (root.threadId || !root.enabled || !root.projectId) continue
      const project = ctx.projectsById.get(root.projectId)
      if (!project || project.archived) continue
      const sessionId = root.sessionId ?? project.hubSessionId
      if (!sessionId) continue
      const chatMeta = adapterChats.find((c) => c.chatId === root.externalId)
      larkProjects.push({
        id: root.externalId,
        channel: 'lark',
        ...projectEngines(project),
        defaultModel: project.defaultModel,
        defaultThinkingLevel: project.defaultThinkingLevel,
        ...(chatMeta?.name ? { name: chatMeta.name } : {}),
        sessionId,
        ...(project.defaultLocation
          ? { location: project.defaultLocation }
          : {}),
      })
    }
  }
  return [...localProjects, ...larkProjects]
}

/** Computes the current desktop TraySnapshot from visible sessions and live Lark status. */
export async function fetchDesktopTraySnapshot(
  rt: VelaRuntime,
  pinnedWorkspaces: readonly string[] = [],
): Promise<TraySnapshot> {
  const settings = await rt.settings.get()
  const larkEnabled = settings.lark.enabled
  const [localSessions, larkSessions, statuses] = await Promise.all([
    listDesktopSessions(rt, 'local', undefined, pinnedWorkspaces),
    larkEnabled ? listDesktopSessions(rt, 'lark') : Promise.resolve([]),
    larkEnabled ? rt.channels.list() : Promise.resolve([]),
  ])
  const larkStatus = statuses.find((s) => s.name === 'lark')
  const larkError = settings.lark.startupError ?? larkStatus?.error
  return buildTraySnapshot({
    sessions: [...localSessions, ...larkSessions],
    larkEnabled,
    larkConnected: Boolean(larkEnabled && larkStatus?.connected),
    ...(larkError ? { larkError } : {}),
  })
}
