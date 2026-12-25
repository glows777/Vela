import type {
  ModelInfo,
  ProjectRecord,
  SessionRecord,
  ThinkingLevel,
  VelaRuntime,
  WorktreeRecord,
} from '@glows777/vela'
import type {
  LocalProject,
  Message,
  Project,
  Session,
  TraySnapshot,
} from '../shared/bridge.ts'
import type {
  HerdrContextUsage,
  HerdrTranscriptCandidate,
} from '../shared/herdr.ts'
import type { HerdrModelChoice } from '../shared/herdr-model.ts'
import { stripUiTurnContract } from '../shared/intelligent-ui/ui-turn-contract.ts'
import { firstMessageTitle } from '../shared/local-submit.ts'
import {
  isValidVelaSessionId,
  normalizeSessionTitle,
} from './herdr/parsers/normalize.ts'
import { mergeVelaNotices, parseVelaContextUsage } from './herdr/vela-remote.ts'
import { toLocalProject } from './local-project.ts'
import { toPendingApproval } from './runtime-approvals.ts'
import {
  type DesktopClientIdTracker,
  fetchDesktopMessages,
  getLarkProjectIds,
  resolveSessionOwnership,
  submitDesktopMessage,
  toDesktopSession,
} from './runtime-bridge.ts'
import { fetchLastRunSummary } from './runtime-session-history.ts'
import { requireLocalSession } from './runtime-session-scope.ts'
import { isLarkChannelEnabled as isLarkEnabled } from './runtime-stream.ts'
import { buildTraySnapshot } from './tray-model.ts'

export async function getLarkContext(rt: VelaRuntime) {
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
  worktreesById?: ReadonlyMap<string, WorktreeRecord>,
) {
  if (record.projectId || !record.worktreeId) return undefined
  const tree = worktreesById
    ? worktreesById.get(record.worktreeId)
    : await rt.worktrees.get(record.worktreeId)
  return tree?.workspaceCwd ?? tree?.repoRoot
}

async function loadStandaloneWorktrees(
  rt: VelaRuntime,
  records: readonly SessionRecord[],
): Promise<ReadonlyMap<string, WorktreeRecord> | undefined> {
  if (
    typeof rt.worktrees?.list !== 'function' ||
    !records.some((r) => !r.projectId && Boolean(r.worktreeId))
  ) {
    return undefined
  }
  const trees = await rt.worktrees
    .list({ includeArchived: true })
    .catch(() => undefined)
  return trees ? new Map(trees.map((t) => [t.id, t])) : undefined
}

export async function firstTitles(rt: VelaRuntime, records: SessionRecord[]) {
  const sessionIds = records
    .filter(
      (r) => !r.projectId && !r.archived && !r.name?.trim() && r.leafMessageId,
    )
    .map((r) => r.id)
  if (!sessionIds.length) return new Map<string, string>()
  const rows = await rt.sessions.activity({ sessionIds, firstUserOnly: true })
  return new Map(rows.map((r) => [r.sessionId, firstMessageTitle(r.preview)]))
}

export async function standaloneTitle(
  rt: VelaRuntime,
  record: SessionRecord,
  titles?: ReadonlyMap<string, string>,
) {
  if (record.name?.trim()) return
  if (!record.leafMessageId)
    return record.hasStoredEntries ? 'Untitled conversation' : undefined
  return (
    (titles ?? (await firstTitles(rt, [record]))).get(record.id) ||
    'Untitled conversation'
  )
}

/** Resolves a local Vela CLI session's display title (`session.name` or first user message) via daemon RPC. */
export async function fetchDesktopSessionTitle(
  rt: VelaRuntime,
  sessionId: string,
): Promise<string | undefined> {
  const record = await rt.sessions.get(sessionId)
  if (!record) return undefined
  const named = record.name?.trim()
  if (named) return named
  if (!record.leafMessageId) return undefined
  const rows = await rt.sessions.activity({
    sessionIds: [record.id],
    firstUserOnly: true,
  })
  const preview = rows.find((r) => r.sessionId === record.id)?.preview
  return preview ? normalizeSessionTitle(preview) : undefined
}

const MAX_VELA_CANDIDATE_TITLE_CHARS = 120
const MAX_LOCAL_VELA_NOTICES = 50
const INITIAL_NOTICE_SCAN_LIMIT = 100
const MAX_NOTICE_SCAN_LIMIT = 1000
const LOCAL_VELA_NOTICE_TYPES = [
  'notify',
  'session_reset',
  'branch_changed',
] as const

async function fetchLocalVelaNotices(
  rt: VelaRuntime,
  sessionId: string,
): Promise<Message[]> {
  let limit = INITIAL_NOTICE_SCAN_LIMIT
  while (true) {
    const events = await rt.events.list({
      sessionId,
      types: LOCAL_VELA_NOTICE_TYPES,
      order: 'desc',
      limit,
    })
    const collected: Message[] = []
    let hitReset = false
    for (const event of events) {
      if (
        event.type === 'session_reset' ||
        (event.type === 'branch_changed' && event.navigation)
      ) {
        hitReset = true
        break
      }
      if (event.type !== 'notify' || !event.message.trim()) continue
      collected.push({
        id: `notify:${event.seq}`,
        sessionId,
        role: 'system',
        text: event.message,
        createdAt: event.timestamp,
      })
      if (collected.length >= MAX_LOCAL_VELA_NOTICES) break
    }
    if (
      hitReset ||
      collected.length >= MAX_LOCAL_VELA_NOTICES ||
      events.length < limit ||
      limit >= MAX_NOTICE_SCAN_LIMIT
    ) {
      return collected.reverse()
    }
    limit = Math.min(limit * 2, MAX_NOTICE_SCAN_LIMIT)
  }
}

/** Fetches a local Vela CLI session page plus best-effort model, thinking, usage, and notice metadata. */
export async function fetchLocalVelaSessionMessages(
  rt: VelaRuntime,
  input: Parameters<typeof fetchDesktopMessages>[1],
  clientIdsByMessage: Pick<DesktopClientIdTracker, 'getForMessage'>,
): Promise<{
  messages: Message[]
  prevCursor?: string
  model?: string
  effort?: string
  contextUsage?: HerdrContextUsage
}> {
  const isRecentPage = !input.before && !input.cursor && !input.after
  const [page, inspect, notices] = await Promise.all([
    fetchDesktopMessages(rt, input, clientIdsByMessage),
    rt.sessions
      .inspect(input.sessionId, { includeEntries: false })
      .catch(() => undefined),
    isRecentPage
      ? fetchLocalVelaNotices(rt, input.sessionId)
      : Promise.resolve<Message[]>([]),
  ])
  const model = inspect?.modelInfo?.ref?.trim() || undefined
  const effort = inspect?.thinkingLevel?.trim() || undefined
  const contextUsage = parseVelaContextUsage(inspect?.usage)
  const messages = mergeVelaNotices(page.messages, notices, {
    minCreatedAt: page.prevCursor
      ? page.messages[0]?.createdAt || undefined
      : undefined,
  })
  return {
    messages,
    ...(page.prevCursor ? { prevCursor: page.prevCursor } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }
}

/** Lists recent standalone local Vela CLI sessions for the Herdr `Bind transcript` picker. */
export async function listLocalVelaCandidates(
  rt: VelaRuntime,
  cwd: string,
  limit: number,
): Promise<HerdrTranscriptCandidate[]> {
  if (limit <= 0) return []
  const trimmedCwd = cwd.trim()
  const [summaries, sessions, bindings] = await Promise.all([
    rt.sessions.listSummaries({
      projectId: null,
      ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
      excludeChannels: true,
    }),
    rt.sessions.list({ projectId: null, includeArchived: false }),
    rt.bindings.list(),
  ])
  const boundSessionIds = new Set(
    bindings
      .map((binding) => binding.sessionId)
      .filter((id): id is string => Boolean(id)),
  )
  const eligibleIds = new Set(
    sessions
      .filter(
        (session) =>
          session.driver === 'vela' &&
          session.projectId === null &&
          (session.kind === 'chat' || session.kind === 'work') &&
          !session.archived &&
          (!session.location || session.location.environment === 'local') &&
          !boundSessionIds.has(session.id),
      )
      .map((session) => session.id),
  )
  const capped = Math.min(Math.trunc(limit), 50)
  return summaries
    .filter((item) => !item.archived && eligibleIds.has(item.id))
    .map((item) => {
      const single = stripUiTurnContract(
        item.name?.trim() || item.firstMessage?.trim() || '',
      )
        .replace(/\s+/g, ' ')
        .trim()
      const title =
        single.length > MAX_VELA_CANDIDATE_TITLE_CHARS
          ? `${single.slice(0, MAX_VELA_CANDIDATE_TITLE_CHARS - 1)}…`
          : single || undefined
      const updatedAtMs = Date.parse(item.updatedAt)
      return {
        engine: 'vela' as const,
        sessionId: item.id,
        path: item.id,
        ...(title ? { title } : {}),
        ...(Number.isFinite(updatedAtMs) ? { updatedAtMs } : {}),
      }
    })
    .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    .slice(0, capped)
}

const VELA_THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

function velaEffortsForModel(model: ModelInfo): string[] {
  if (model.reasoning === false) return ['off']
  if (model.reasoning === undefined) return [...VELA_THINKING_LEVELS]
  return VELA_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/** Lists configured local Vela models via daemon RPC without spawning a `vela` subprocess. */
export async function listLocalVelaModels(
  rt: VelaRuntime,
): Promise<HerdrModelChoice[]> {
  const models = await rt.models()
  const seen = new Set<string>()
  const choices: HerdrModelChoice[] = []
  for (const model of models) {
    if (!model.ref || seen.has(model.ref)) continue
    seen.add(model.ref)
    const name = model.name?.trim()
    const label =
      name && name !== model.ref ? `${name} · ${model.provider}` : model.ref
    choices.push({
      id: model.ref,
      label,
      efforts: velaEffortsForModel(model),
    })
  }
  return choices
}

/**
 * Deletes a temporary local Vela `/btw` side-chat fork after verifying standalone ownership.
 * Never passes `{ force: true }` so dirty-worktree guards stay intact.
 * Returns `true` when deleted or already absent; returns `false` on ownership mismatch.
 */
export async function deleteLocalVelaSideSession(
  rt: VelaRuntime,
  id: string,
  parentSessionId: string,
): Promise<boolean> {
  if (
    !isValidVelaSessionId(id) ||
    !isValidVelaSessionId(parentSessionId) ||
    id.toLowerCase() === parentSessionId.toLowerCase()
  ) {
    return false
  }
  const record = await rt.sessions.get(id)
  if (!record) return true
  if (
    record.parentSessionId !== parentSessionId ||
    record.projectId !== null ||
    record.driver !== 'vela' ||
    (record.kind !== 'chat' && record.kind !== 'work') ||
    (record.location !== null && record.location.environment !== 'local')
  ) {
    return false
  }
  const bindings = await rt.bindings.list()
  if (bindings.some((binding) => binding.sessionId === id)) {
    return false
  }
  await rt.sessions.delete(id)
  return true
}

/** Resolves a local Vela session's active workspace directory (worktree, session location, or project). */
export async function resolveLocalSessionWorkspaceCwd(
  rt: VelaRuntime,
  sessionId: string,
): Promise<string> {
  const session = await requireLocalSession(rt, sessionId)
  if (session.worktreeId) {
    const tree = await rt.worktrees.get(session.worktreeId)
    if (tree && tree.status === 'active') {
      if (tree.environment && tree.environment !== 'local') {
        throw new Error(
          `Workspace inspector is not available for ${tree.environment} worktree sessions`,
        )
      }
      const treePath = tree.path?.trim()
      if (treePath) return treePath
    }
  }
  if (session.location) {
    if (
      session.location.environment &&
      session.location.environment !== 'local'
    ) {
      throw new Error(
        `Workspace inspector is not available for ${session.location.environment} sessions`,
      )
    }
    const locCwd = session.location.cwd?.trim()
    if (locCwd) return locCwd
  }
  if (session.projectId) {
    const project = await rt.projects.get(session.projectId)
    if (project) {
      if (project.defaultLocation) {
        if (
          project.defaultLocation.environment &&
          project.defaultLocation.environment !== 'local'
        ) {
          throw new Error(
            `Workspace inspector is not available for ${project.defaultLocation.environment} project sessions`,
          )
        }
        const defaultCwd = project.defaultLocation.cwd?.trim()
        if (defaultCwd) return defaultCwd
      }
      const projectCwd = project.cwd?.trim()
      if (projectCwd) return projectCwd
    }
  }
  throw new Error(`Session ${sessionId} has no local workspace directory`)
}

export function createDesktopHerdrVelaHelpers(getRuntime: () => VelaRuntime) {
  return {
    listModels: () => listLocalVelaModels(getRuntime()),
    deleteSideSession: (id: string, parentSessionId: string) =>
      deleteLocalVelaSideSession(getRuntime(), id, parentSessionId),
    forkSession: async (input: {
      sessionId: string
      entryId?: string
      position: 'before' | 'at'
    }): Promise<{ cancelled: boolean; sessionId?: string }> => {
      const rt = getRuntime()
      const res = input.entryId
        ? await rt.sessions.fork(input.sessionId, input.entryId, {
            position: input.position,
          })
        : await rt.sessions.clone(input.sessionId)
      return {
        cancelled: res.cancelled,
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
      }
    },
  }
}
export async function buildDesktopSession(
  recordOrId: SessionRecord | string,
  context: LarkContext | undefined,
  rt: VelaRuntime,
  eventSeq?: number,
  pinnedWorkspaces: readonly string[] = [],
  titles?: ReadonlyMap<string, string>,
  worktreesById?: ReadonlyMap<string, WorktreeRecord>,
) {
  const record =
    typeof recordOrId === 'string'
      ? await rt.sessions.get(recordOrId)
      : recordOrId
  if (!record) return undefined
  const ctx = context ?? (await getLarkContext(rt))
  const workspaceCwd = await standaloneWorkspace(rt, record, worktreesById)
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

  const status =
    record.state === 'idle' || record.state === 'stopped'
      ? undefined
      : await rt.sessions.status(record.id).catch(() => undefined)
  let fallbackTask: string | undefined
  if (ownership.chatKind === 'quick')
    fallbackTask = await standaloneTitle(rt, record, titles)
  if (ownership.topic && !record.name?.trim()) {
    const firstPage = await rt.sessions
      .messages({ sessionId: record.id, limit: 1 })
      .catch(() => undefined)
    fallbackTask =
      stripUiTurnContract(firstPage?.messages[0]?.text ?? '').trim() ||
      undefined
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
  throughSeq?: number,
  sharedCtx?: LarkContext,
  larkAlreadyEnabled?: boolean,
): Promise<Session[]> {
  if (channel === 'lark') {
    const [ctx, enabled] = await Promise.all([
      sharedCtx ? Promise.resolve(sharedCtx) : getLarkContext(rt),
      larkAlreadyEnabled ? Promise.resolve(true) : isLarkEnabled(rt),
    ])
    if (!enabled) return []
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
    const worktreesById = await loadStandaloneWorktrees(rt, matching)
    const built = await Promise.all(
      matching.map((record) =>
        buildDesktopSession(
          record,
          ctx,
          rt,
          throughSeq,
          [],
          undefined,
          worktreesById,
        ),
      ),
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
    const [ctx, all] = await Promise.all([
      sharedCtx ? Promise.resolve(sharedCtx) : getLarkContext(rt),
      rt.sessions.list({ includeArchived: true }),
    ])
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
    const [titles, worktreesById] = await Promise.all([
      firstTitles(rt, matching),
      loadStandaloneWorktrees(rt, matching),
    ])
    const built = await Promise.all(
      matching.map((record) =>
        buildDesktopSession(
          record,
          ctx,
          rt,
          throughSeq,
          pinnedWorkspaces,
          titles,
          worktreesById,
        ),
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

import type { SupportedLocale } from '../shared/i18n/index.ts'
import { projectEngines } from './engine-selection.ts'

export async function listDesktopProjects(rt: VelaRuntime): Promise<Project[]> {
  const [ctx, larkEnabled] = await Promise.all([
    getLarkContext(rt),
    isLarkEnabled(rt),
  ])
  const localProjects: LocalProject[] = []
  for (const p of ctx.projectsById.values()) {
    if (p.archived) continue
    if (ctx.larkProjectIds.has(p.id)) continue
    if (p.config?.cliImplicit === true) continue
    const local = toLocalProject(p)
    if (local.cwd) localProjects.push(local)
  }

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
  throughSeq?: number,
  locale?: SupportedLocale,
): Promise<TraySnapshot> {
  const [settings, ctx] = await Promise.all([
    rt.settings.get(),
    getLarkContext(rt),
  ])
  const larkEnabled = settings.lark.enabled
  const [localSessions, larkSessions, statuses] = await Promise.all([
    listDesktopSessions(
      rt,
      'local',
      undefined,
      pinnedWorkspaces,
      throughSeq,
      ctx,
    ),
    larkEnabled
      ? listDesktopSessions(rt, 'lark', undefined, [], throughSeq, ctx, true)
      : Promise.resolve([]),
    larkEnabled ? rt.channels.list() : Promise.resolve([]),
  ])
  const larkStatus = statuses.find((s) => s.name === 'lark')
  const larkError = settings.lark.startupError ?? larkStatus?.error
  return buildTraySnapshot({
    sessions: [...localSessions, ...larkSessions],
    larkEnabled,
    larkConnected: Boolean(larkEnabled && larkStatus?.connected),
    ...(larkError ? { larkError } : {}),
    ...(locale ? { locale } : {}),
  })
}

export type SubmitSessionWakeFn = (
  sessionId: string,
  text: string,
) => Promise<'delivered' | 'resumed'>

/** Submits a wake message from Open Artifacts into an existing local Vela session. */
export function createLocalSessionWakeSubmitter(
  getRuntime: () => VelaRuntime | undefined,
  clientIdTracker: DesktopClientIdTracker,
): SubmitSessionWakeFn {
  return async (sessionId, text) => {
    const rt = getRuntime()
    if (!rt) throw new Error('Vela daemon is disconnected')
    const status = await rt.sessions.status(sessionId).catch(() => undefined)
    await submitDesktopMessage(rt, false, clientIdTracker, {
      method: 'submit',
      channel: 'local',
      message: { sessionId, text },
    })
    return status?.activeRunId ? 'delivered' : 'resumed'
  }
}
