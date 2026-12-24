import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import type {
  ChannelBinding,
  ProjectRecord,
  SessionRecord,
  SessionStatusInfo,
  VelaRuntime,
} from '@glows777/vela'
import type {
  LarkSubmit,
  LocalProject,
  LocalSubmit,
  PendingApproval,
  Request,
  Session,
} from '../shared/bridge.ts'
import { usesNativeReceipts } from '../shared/engine.ts'
import { hasUiTurnContract } from '../shared/intelligent-ui/ui-turn-contract.ts'
import type { CheckoutPreview } from '../shared/worktree.ts'
import { toLocalProject } from './local-project.ts'
import { probeLocalProjectChecks } from './project-checks.ts'
import { toPendingApproval } from './runtime-approvals.ts'
import * as attachmentStore from './runtime-attachments.ts'
import { mapLocalRuntimeEvent } from './runtime-events.ts'
import {
  DesktopClientIdTracker,
  fetchDesktopMessages,
  toDesktopMessage,
} from './runtime-history.ts'
import {
  fetchLastRunSummary,
  type LastRunSummary,
} from './runtime-session-history.ts'
import {
  getLarkProjectIds,
  isBlankSession,
  requireLocalSession,
  resolveSessionOwnership,
  type SessionOwnership,
} from './runtime-session-scope.ts'
import { nameFirstDesktopMessage, sessionNaming } from './session-title.ts'
import { checkCheckoutConfirmation } from './session-worktree.ts'

export {
  DesktopClientIdTracker,
  fetchDesktopMessages,
  getLarkProjectIds,
  mapLocalRuntimeEvent,
  probeLocalProjectChecks,
  resolveSessionOwnership,
  toDesktopMessage,
}

function mapSessionState(
  session: SessionRecord,
  status?: SessionStatusInfo,
  lastRunStatus?: string | null,
): Session['state'] {
  if (status?.activeRunId || session.state === 'running') return 'running'
  if (session.state === 'waiting_human') return 'waiting'
  if (
    session.state === 'stopped' ||
    lastRunStatus === 'stopped' ||
    lastRunStatus === 'failed' ||
    lastRunStatus === 'interrupted'
  ) {
    return 'stopped'
  }
  return 'done'
}

export function toDesktopSession(
  session: SessionRecord,
  ownership: SessionOwnership,
  status?: SessionStatusInfo,
  fallbackTask?: string,
  lastRun?: string | LastRunSummary | null,
  waitingRunId?: string | null,
  waitingSummary?: string | null,
  hasActivity?: boolean,
  pendingApproval?: PendingApproval,
): Session {
  const lastRunStatus =
    typeof lastRun === 'string' || lastRun == null ? lastRun : lastRun.status
  const active = Boolean(status?.activeRunId || session.state === 'running')
  const computedHasActivity =
    Boolean(hasActivity || session.hasStoredEntries) ||
    active ||
    Boolean(lastRunStatus) ||
    session.state !== 'idle' ||
    Boolean(session.name?.trim())
  const rawFailure =
    !active && typeof lastRun === 'object' && lastRun !== null
      ? lastRun.failure
      : undefined
  const lastFailure =
    rawFailure && ownership.channel !== 'local'
      ? (({ retryText: _omit, ...rest }) => rest)(rawFailure)
      : rawFailure
  const effectiveWaitingRunId = !status?.activeRunId
    ? (waitingRunId ?? undefined)
    : undefined
  const effectiveWaitingReason =
    waitingSummary?.trim() ||
    (session.waitingReason && session.waitingReason !== 'approval'
      ? session.waitingReason
      : undefined)
  return {
    channel: ownership.channel,
    ...(ownership.chatKind === 'quick' && {
      source: session.kind === 'chat' ? ('CLI' as const) : ('Desktop' as const),
    }),
    sessionId: session.id,
    engine: {
      driver: session.driver,
      model: session.model ?? undefined,
      thinkingLevel: session.thinkingLevel ?? undefined,
    },
    blank: isBlankSession(session),
    ...(session.worktreeId ? { worktreeId: session.worktreeId } : {}),
    ...(!session.projectId &&
    !session.worktreeId &&
    isBlankSession(session) &&
    session.location?.environment === 'local'
      ? {
          canAttachWorktree: probeLocalProjectChecks(session.location.cwd)
            .hasGit,
        }
      : {}),
    chatId: ownership.chatId,
    chatKind: ownership.chatKind,
    projectId: ownership.projectId,
    ...(ownership.topic ? { topic: ownership.topic } : {}),
    ...(ownership.channel === 'local' && session.kind === 'hub'
      ? { isHub: true }
      : {}),
    ...(computedHasActivity ? { hasActivity: true } : {}),
    ...(session.archived ? { archived: true } : {}),
    ...(session.location ? { location: session.location } : {}),
    task: session.name?.trim() || fallbackTask || '',
    state: mapSessionState(session, status, lastRunStatus),
    requester:
      ownership.channel === 'lark'
        ? { id: 'lark', name: 'Lark' }
        : { id: 'local-user', name: 'You' },
    updatedAt: session.updatedAt,
    ...(effectiveWaitingReason
      ? { waitingReason: effectiveWaitingReason }
      : {}),
    ...(effectiveWaitingRunId ? { waitingRunId: effectiveWaitingRunId } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    ...(status?.activeRunId ? { runId: status.activeRunId } : {}),
    ...(lastFailure ? { lastFailure } : {}),
  }
}

function resolveLocalTargetSession(
  target: { sessionId?: string; chatId?: string; rootId?: string },
  projects: readonly ProjectRecord[],
  sessions: readonly SessionRecord[],
  bindings: readonly ChannelBinding[],
  larkProjectIds: ReadonlySet<string>,
): SessionRecord | undefined {
  const projectsById = new Map(projects.map((p) => [p.id, p]))
  if (target.sessionId) {
    const direct = sessions.find((s) => s.id === target.sessionId)
    if (!direct) return undefined
    const ownership = resolveSessionOwnership(
      direct,
      bindings,
      larkProjectIds,
      projectsById,
    )
    if (ownership?.channel !== 'local') return undefined
    if (target.chatId !== undefined) {
      if (target.chatId === 'quick') {
        if (direct.projectId !== null) return undefined
      } else if (direct.projectId !== target.chatId) {
        return undefined
      }
    }
    return direct
  }
  const project = target.chatId
    ? projects.find(
        (p) =>
          p.id === target.chatId && !p.archived && !larkProjectIds.has(p.id),
      )
    : undefined
  if (!project) return undefined
  if (target.rootId) {
    return sessions.find(
      (s) =>
        s.id === target.rootId &&
        (s.projectId === project.id || s.id === project.hubSessionId),
    )
  }
  if (project.hubSessionId) {
    return sessions.find((s) => s.id === project.hubSessionId)
  }
  return sessions.find((s) => s.projectId === project.id && !s.archived)
}

const larkAuthor = { id: 'vela-app', name: 'Vela app' }

function validateLocalText(raw: string, hasAttachments = false): string {
  const trimmed = raw.trim()
  if (!trimmed && !hasAttachments) throw new Error('Message text is required')
  if (trimmed.length > 100_000) {
    throw new Error('Message is too long (max 100000 characters)')
  }
  return trimmed
}

const openProjectLocksByRuntime = new WeakMap<
  VelaRuntime,
  Map<string, Promise<LocalProject>>
>()

function resolveWorkspaceCwd(raw?: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return process.env.VELA_DESKTOP_HOME || homedir()
  let canonical: string
  try {
    canonical = realpathSync(trimmed)
    if (!statSync(canonical).isDirectory()) {
      throw new Error('Workspace must be an existing directory')
    }
  } catch {
    throw new Error('Workspace must be an existing directory')
  }
  return canonical
}

export async function createDesktopSession(
  runtime: VelaRuntime,
  input: {
    projectId?: string | null
    name?: string
    cwd?: string
    model?: string | null
    driver?: string
    thinkingLevel?: string | null
    environment?: string
  },
  wsDefaults: {
    driver?: string
    model?: string
    thinkingLevel?: string
  } = {},
): Promise<Session> {
  const useWsDefaults =
    !input.projectId &&
    (!input.driver || input.driver === (wsDefaults.driver ?? 'vela'))
  const mergedDriver =
    input.driver ?? (useWsDefaults ? wsDefaults.driver : undefined)
  const rawModel =
    input.model !== undefined
      ? input.model
      : useWsDefaults
        ? wsDefaults.model
        : undefined
  const model = rawModel === null ? null : rawModel?.trim() || undefined
  const thinkingLevel =
    input.thinkingLevel !== undefined
      ? input.thinkingLevel
      : useWsDefaults
        ? wsDefaults.thinkingLevel
        : undefined
  const projectId = input.projectId ?? null
  const name = input.name?.trim() || undefined
  const environment = input.environment?.trim() || 'local'
  if (projectId) {
    const bindings = await runtime.bindings.list({ channel: 'lark' })
    const larkProjectIds = getLarkProjectIds(bindings)
    const project = await runtime.projects.get(projectId)
    if (!project || project.archived || larkProjectIds.has(project.id)) {
      throw new Error(`Unknown project ${projectId}`)
    }
    const created = await runtime.sessions.create({
      projectId: project.id,
      kind: 'work',
      driver: mergedDriver,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(name ? { name } : {}),
    })
    const finalRecord =
      model === null || thinkingLevel === null
        ? await runtime.sessions.setDriver(created.id, created.driver, {
            model: model === undefined ? created.model : model,
            thinkingLevel:
              thinkingLevel === undefined
                ? created.thinkingLevel
                : thinkingLevel,
          })
        : created
    return toDesktopSession(finalRecord, {
      channel: 'local',
      chatId: project.id,
      chatKind: 'direct',
      projectId: project.id,
    })
  }

  const created = await runtime.sessions.create({
    projectId: null,
    kind: 'work',
    location:
      environment === 'local'
        ? {
            environment: 'local',
            cwd: resolveWorkspaceCwd(input.cwd),
          }
        : (() => {
            if (input.cwd?.trim() && input.cwd.trim() !== '/workspace') {
              throw new Error(
                'Docker environments run in /workspace and cannot mount a local workspace folder.',
              )
            }
            return { environment, cwd: '/workspace' }
          })(),
    driver: mergedDriver,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(name ? { name } : {}),
  })
  return toDesktopSession(created, {
    channel: 'local',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
  })
}

async function hydrateLocalDesktopSession(
  runtime: VelaRuntime,
  session: SessionRecord,
  throughSeq?: number,
): Promise<Session> {
  const ownership: SessionOwnership = {
    channel: 'local',
    chatId: session.projectId || null,
    chatKind: session.projectId ? 'direct' : 'quick',
    projectId: session.projectId || null,
  }
  const status = await runtime.sessions
    .status(session.id)
    .catch(() => undefined)
  const waitingApproval =
    session.state === 'waiting_human'
      ? (await runtime.approvals.list(session.id).catch(() => []))[0]
      : undefined
  const waitingRunId = !status?.activeRunId ? waitingApproval?.runId : undefined
  const active = Boolean(status?.activeRunId || session.state === 'running')
  const summary = active
    ? { status: 'running' }
    : await fetchLastRunSummary(runtime, session, { active: false, throughSeq })
  return toDesktopSession(
    session,
    ownership,
    status,
    undefined,
    summary,
    waitingRunId,
    waitingApproval?.summary,
    undefined,
    waitingApproval ? toPendingApproval(waitingApproval) : undefined,
  )
}

export async function renameDesktopSession(
  runtime: VelaRuntime,
  input: { sessionId: string; name: string },
  throughSeq?: number,
): Promise<Session | undefined> {
  const naming = sessionNaming(runtime)
  const intent = Symbol()
  naming.set(input.sessionId, intent)
  try {
    const session = await requireLocalSession(runtime, input.sessionId)
    const renamed = await runtime.sessions.rename(
      session.id,
      input.name.trim() || null,
    )
    return hydrateLocalDesktopSession(runtime, renamed, throughSeq)
  } finally {
    if (naming.get(input.sessionId) === intent) naming.delete(input.sessionId)
  }
}

export async function setDesktopSessionArchived(
  runtime: VelaRuntime,
  input: { sessionId: string; archived: boolean },
  throughSeq?: number,
): Promise<Session | undefined> {
  const checked = await requireLocalSession(runtime, input.sessionId)
  if (checked.kind === 'hub')
    throw new Error('Cannot archive a project Main session')
  const updated = await runtime.sessions.setArchived(checked.id, input.archived)
  return hydrateLocalDesktopSession(runtime, updated, throughSeq)
}

export async function ensureLocalProjectHub(
  runtime: VelaRuntime,
  input: { projectId: string },
): Promise<LocalProject | undefined> {
  const bindings = await runtime.bindings.list({ channel: 'lark' })
  const project = await runtime.projects.get(input.projectId)
  if (
    !project ||
    project.archived ||
    getLarkProjectIds(bindings).has(project.id)
  ) {
    return undefined
  }
  const ensured = (await runtime.projects.ensureHub(project.id)) ?? project
  return toLocalProject(ensured)
}

export async function deleteDesktopSession(
  runtime: VelaRuntime,
  input: { sessionId: string; confirmed?: CheckoutPreview },
): Promise<boolean> {
  const session = await requireLocalSession(runtime, input.sessionId)
  if (session.worktreeId && !input.confirmed)
    throw Error('Review the worktree before deleting this session.')
  const force = input.confirmed
    ? await checkCheckoutConfirmation(runtime, session.id, input.confirmed)
    : false
  const status = await runtime.sessions
    .status(session.id)
    .catch(() => undefined)
  if (status?.activeRunId || (status?.runningJobs ?? 0) > 0) {
    await runtime.stop(
      session.id,
      'Session deleted',
      status?.activeRunId ? { expectedRunId: status.activeRunId } : undefined,
    )
  }
  return runtime.sessions.delete(session.id, { force })
}

export async function removeDesktopProject(
  runtime: VelaRuntime,
  input: { projectId: string },
): Promise<boolean> {
  const bindings = await runtime.bindings.list({ channel: 'lark' })
  const larkProjectIds = getLarkProjectIds(bindings)
  const project = await runtime.projects.get(input.projectId)
  if (!project || project.archived || larkProjectIds.has(project.id)) {
    throw new Error(`Unknown project ${input.projectId}`)
  }
  return runtime.projects.remove(project.id, { deleteSessions: true })
}

export async function submitDesktopMessage(
  runtime: VelaRuntime,
  loadLark: boolean,
  clientIdTracker: DesktopClientIdTracker,
  request: Extract<Request, { method: 'submit' }>,
  defaultDriver?: string,
) {
  if (
    request.channel === 'local' &&
    'text' in request.message &&
    !('chatId' in request.message)
  ) {
    const msg = request.message as LocalSubmit
    const hasAttachments = Boolean(
      msg.attachments?.length || msg.images?.length,
    )
    const text = validateLocalText(msg.text, hasAttachments)
    const prepared = await attachmentStore.prepareDesktopAttachments(
      msg.attachments,
      msg.images,
    )
    let session: SessionRecord
    let createdSession = false
    let resolvedProjectId: string | null = msg.projectId ?? null
    if (msg.sessionId) {
      session = await requireLocalSession(runtime, msg.sessionId, msg.projectId)
      resolvedProjectId = session.projectId ?? null
    } else if (resolvedProjectId) {
      const bindings = await runtime.bindings.list({ channel: 'lark' })
      const project = await runtime.projects.get(resolvedProjectId)
      if (
        !project ||
        project.archived ||
        getLarkProjectIds(bindings).has(project.id)
      ) {
        throw new Error(`Unknown project ${resolvedProjectId}`)
      }
      const ensured = project.hubSessionId
        ? project
        : ((await runtime.projects.ensureHub(project.id)) ?? project)
      const hub = ensured.hubSessionId
        ? await runtime.sessions.get(ensured.hubSessionId)
        : undefined
      if (hub && !hub.archived) {
        session = hub
      } else {
        const existingSessions = await runtime.sessions.list({
          projectId: project.id,
          includeArchived: false,
        })
        const existing = existingSessions.find((s) => s.kind !== 'hub')
        createdSession = !existing
        session =
          existing ??
          (await runtime.sessions.create({
            projectId: project.id,
            kind: 'work',
          }))
      }
    } else {
      createdSession = true
      session = await runtime.sessions.create({
        projectId: null,
        kind: 'work',
        location: {
          environment: 'local',
          cwd: resolveWorkspaceCwd(msg.cwd),
        },
        driver: msg.driver ?? defaultDriver,
        thinkingLevel: msg.thinkingLevel,
        ...(msg.model?.trim() ? { model: msg.model.trim() } : {}),
      })
    }

    const stored = await attachmentStore.storeDesktopAttachments(runtime, {
      sessionId: session.id,
      projectId: resolvedProjectId,
      prepared,
      cleanupSessionOnFailure: createdSession,
    })

    const native =
      usesNativeReceipts(session.driver) ||
      (session.driver === 'pi' && stored.steerImages.length > 0)
    const clientMessageId =
      msg.clientMessageId ?? (native ? crypto.randomUUID() : undefined)
    let steerRunId: string | undefined
    if (
      msg.expectedLeafId === undefined &&
      session.kind !== 'hub' &&
      !stored.hasNonImageFiles
    ) {
      const status = await runtime.sessions
        .status(session.id)
        .catch(() => undefined)
      if (native) {
        // Runtime rechecks the run and owns any queue fallback for this same inbox item.
        steerRunId = status?.activeRunId ?? undefined
      } else if (status?.activeRunId) {
        const steerImages =
          stored.steerImages.length > 0 ? stored.steerImages : undefined
        const cancelSteerTrack =
          !steerImages && msg.clientMessageId
            ? clientIdTracker.trackSteer(session.id, text, msg.clientMessageId)
            : undefined
        try {
          if (session.driver === 'vela' && steerImages)
            await runtime.steer(session.id, text, steerImages, {
              clientMessageId,
            })
          else
            await runtime.steer(
              session.id,
              text,
              steerImages?.map(({ data, mimeType }) => ({ data, mimeType })),
            )
        } catch (error) {
          cancelSteerTrack?.()
          throw error
        }
        attachmentStore.releaseApprovedAttachmentPaths(prepared)
        return {
          outcome: 'posted' as const,
          sessionId: session.id,
          messageId: msg.clientMessageId ?? session.id,
        }
      }
    }

    const res = await runtime.prompt(session.id, {
      autoTitle: !resolvedProjectId && !hasUiTurnContract(text),
      ...(msg.expectedLeafId !== undefined && {
        expectedLeafId: msg.expectedLeafId,
      }),
      ...(msg.worktree ? { worktree: true } : {}),
      text,
      ...(stored.promptAttachments.length > 0
        ? { attachments: stored.promptAttachments }
        : {}),
      ...(steerRunId ? { steerRunId } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
      dedupeKey: clientMessageId,
      source: 'user',
      metadata: resolvedProjectId ? { projectId: resolvedProjectId } : {},
    })
    attachmentStore.releaseApprovedAttachmentPaths(prepared)
    if (!native && msg.clientMessageId && res.inserted) {
      clientIdTracker.trackPrompt(res.eventId, msg.clientMessageId)
    }
    if (res.inserted) {
      await nameFirstDesktopMessage(
        runtime,
        session,
        text || msg.attachments?.[0]?.name || 'Attachment session',
      )
    }
    return {
      outcome: 'posted' as const,
      sessionId: session.id,
      messageId: res.eventId,
    }
  }

  if (request.channel === 'lark' && 'chatId' in request.message) {
    if (!loadLark) throw new Error('Lark is not available in this app')
    const input: LarkSubmit = request.message
    const prepared = await attachmentStore.prepareDesktopAttachments(
      input.attachments,
    )
    const stored = await attachmentStore.storeDesktopAttachments(runtime, {
      sessionId: 'sessionId' in input ? input.sessionId : null,
      projectId: null,
      prepared,
    })
    const larkText =
      input.text.trim() ||
      (stored.promptAttachments.length > 0
        ? `[Attached: ${stored.promptAttachments.map((att) => att.name).join(', ')}]`
        : '')
    const receipt = await runtime.channels.submit('lark', {
      chatId: input.chatId,
      text: larkText,
      author: larkAuthor,
      ...(stored.promptAttachments.length > 0
        ? { attachments: stored.promptAttachments }
        : {}),
      ...(input.clientMessageId
        ? { clientMessageId: input.clientMessageId }
        : {}),
      ...('newTopic' in input
        ? { newTopic: input.newTopic }
        : { sessionId: input.sessionId }),
    })
    attachmentStore.releaseApprovedAttachmentPaths(prepared)
    return receipt
  }

  throw new Error('Invalid channel message')
}

async function stopSessionIfMatchesRun(
  runtime: VelaRuntime,
  sessionId: string,
  runId: string,
): Promise<boolean> {
  const status = await runtime.sessions.status(sessionId).catch(() => undefined)
  const canStopWaiting =
    status?.session.state === 'waiting_human' &&
    (await runtime.approvals.list(sessionId).catch(() => [])).some(
      (a) => a.runId === runId,
    )
  if (
    (!status?.activeRunId || status.activeRunId !== runId) &&
    !canStopWaiting
  ) {
    return false
  }
  return runtime.stop(sessionId, 'Stopped by user', { expectedRunId: runId })
}

export async function stopDesktopTarget(
  runtime: VelaRuntime,
  request: Extract<Request, { method: 'stop' }>,
): Promise<boolean> {
  if (request.channel === 'local') {
    const bindings = await runtime.bindings.list({ channel: 'lark' })
    const target = resolveLocalTargetSession(
      request.target,
      await runtime.projects.list({ includeArchived: true }),
      await runtime.sessions.list({ includeArchived: true }),
      bindings,
      getLarkProjectIds(bindings),
    )
    return target
      ? stopSessionIfMatchesRun(runtime, target.id, request.runId)
      : false
  }
  if (request.channel === 'lark') {
    if (!request.target.chatId) return false
    const bindings = await runtime.bindings.list({ channel: 'lark' })
    const rootBinding = bindings.find(
      (b) => b.externalId === request.target.chatId && !b.threadId && b.enabled,
    )
    if (!rootBinding) return false
    let sessionId: string | undefined
    if (request.target.rootId) {
      const topicBinding = bindings.find(
        (b) =>
          b.externalId === request.target.chatId &&
          b.enabled &&
          b.threadId &&
          (b.threadId === request.target.rootId ||
            b.config?.rootId === request.target.rootId),
      )
      sessionId = topicBinding?.sessionId ?? undefined
    } else {
      sessionId =
        rootBinding.sessionId ??
        (rootBinding.projectId
          ? ((await runtime.projects.get(rootBinding.projectId))
              ?.hubSessionId ?? undefined)
          : undefined)
    }
    return sessionId
      ? stopSessionIfMatchesRun(runtime, sessionId, request.runId)
      : false
  }
  return false
}

export async function openLocalDesktopProject(
  runtime: VelaRuntime,
  input: { cwd: string; name?: string; environment?: string },
  defaultDriver?: string,
): Promise<LocalProject> {
  const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
  if (!rawCwd) throw new Error('Folder path is required')
  const requestedEnv = input.environment?.trim() || 'local'
  let canonicalCwd: string
  try {
    canonicalCwd = realpathSync(rawCwd)
    if (!statSync(canonicalCwd).isDirectory()) {
      throw new Error('Project must be an existing directory')
    }
  } catch {
    throw new Error('Project must be an existing directory')
  }

  let locks = openProjectLocksByRuntime.get(runtime)
  if (!locks) {
    locks = new Map()
    openProjectLocksByRuntime.set(runtime, locks)
  }
  const inflight = locks.get(canonicalCwd)
  if (inflight) return inflight

  const opening = (async (): Promise<LocalProject> => {
    const bindings = await runtime.bindings.list({ channel: 'lark' })
    const larkProjectIds = getLarkProjectIds(bindings)
    const allProjects = await runtime.projects.list({ includeArchived: false })
    const existing = allProjects.find(
      (p) => p.cwd === canonicalCwd && !larkProjectIds.has(p.id),
    )
    const trimmedName = input.name?.trim()
    if (existing && existing.config?.cliImplicit !== true) {
      const ensured = existing.hubSessionId
        ? existing
        : ((await runtime.projects.ensureHub(existing.id)) ?? existing)
      return toLocalProject(ensured, canonicalCwd)
    }
    let defaultLocation: { environment: string; cwd: string } = {
      environment: 'local',
      cwd: canonicalCwd,
    }
    if (requestedEnv !== 'local') {
      const envs = await runtime.environments.list()
      if (!envs.some((env) => env.name === requestedEnv)) {
        throw new Error(`Unknown environment "${requestedEnv}"`)
      }
      defaultLocation = { environment: requestedEnv, cwd: '/workspace' }
    }
    const name =
      trimmedName || existing?.name || basename(canonicalCwd) || canonicalCwd
    const created = await runtime.projects.create({
      name,
      cwd: canonicalCwd,
      defaultLocation,
      ...(requestedEnv === 'local' && defaultDriver ? { defaultDriver } : {}),
    })
    return toLocalProject(created, canonicalCwd)
  })()

  locks.set(canonicalCwd, opening)
  try {
    return await opening
  } finally {
    if (locks.get(canonicalCwd) === opening) locks.delete(canonicalCwd)
  }
}
