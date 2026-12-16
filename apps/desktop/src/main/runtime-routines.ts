import type { SessionRecord, TimerRecord, VelaRuntime } from '@glows777/vela'
import type { Request, Routine } from '../shared/bridge.ts'
import {
  localRoutineInstant,
  nextOccurrence,
  routineLocalTime,
  routineTimezone,
} from '../shared/routine-time.ts'

const localCreator = { id: 'local-user', name: 'You' }
const larkCreator = { id: 'vela-app', name: 'Vela app' }

function formatRoutineScheduleText(timer: TimerRecord): string {
  if ('at' in timer.schedule) {
    const ms = Date.parse(timer.schedule.at)
    return Number.isFinite(ms)
      ? routineLocalTime(ms, timer.timezone)
      : timer.schedule.at
  }
  return timer.schedule.days?.length
    ? `${timer.schedule.days.join(',')} at ${timer.schedule.time}`
    : `Daily at ${timer.schedule.time}`
}

function formatRoutineTarget(
  channel: string,
  timer: TimerRecord,
  session?: SessionRecord,
): string {
  if (channel === 'lark' || timer.channel === 'lark') {
    if (!session || session.kind === 'hub') return 'Group channel'
    return `Topic: ${session.name?.trim() || 'Untitled'}`
  }
  if (!session) return 'Project default'
  if (session.kind === 'hub') return 'Project default'
  return `Session: ${session.name?.trim() || 'Untitled'}`
}

function toDesktopRoutine(
  channel: string,
  timer: TimerRecord,
  sessionsById: ReadonlyMap<string, SessionRecord>,
  larkTopicRootBySession?: ReadonlyMap<string, string>,
): Routine {
  const zone = routineTimezone(timer.timezone)
  const session = timer.sessionId
    ? sessionsById.get(timer.sessionId)
    : undefined
  const target = formatRoutineTarget(channel, timer, session)
  const isLark = channel === 'lark' || timer.channel === 'lark'
  const rootId = isLark
    ? timer.sessionId
      ? larkTopicRootBySession?.get(timer.sessionId)
      : undefined
    : timer.sessionId && session?.kind !== 'hub'
      ? timer.sessionId
      : undefined
  let nextRun: string | null = null
  if (timer.nextFireAt) {
    const ms = Date.parse(timer.nextFireAt)
    if (Number.isFinite(ms)) nextRun = routineLocalTime(ms, zone)
  } else {
    const nextMs = nextOccurrence(timer.schedule, Date.now(), zone)
    if (nextMs !== undefined) nextRun = routineLocalTime(nextMs, zone)
  }
  return {
    id: timer.id,
    message: timer.message,
    schedule: timer.schedule,
    creator: {
      id: timer.creatorId ?? localCreator.id,
      name: timer.creatorName ?? localCreator.name,
    },
    timezone: zone,
    scheduleText: formatRoutineScheduleText(timer),
    target,
    ...(rootId ? { rootId } : {}),
    nextRun,
  }
}

async function buildLarkTopicRootMap(
  runtime: VelaRuntime,
  channel: string,
  chatId: string,
): Promise<Map<string, string> | undefined> {
  if (channel !== 'lark') return undefined
  const bindings = await runtime.bindings.list({ channel: 'lark' })
  const roots = new Map<string, string>()
  for (const binding of bindings) {
    if (
      binding.externalId !== chatId ||
      !binding.enabled ||
      !binding.threadId ||
      !binding.sessionId
    ) {
      continue
    }
    const configured =
      typeof binding.config?.rootId === 'string' && binding.config.rootId
        ? binding.config.rootId
        : undefined
    roots.set(binding.sessionId, configured ?? binding.threadId)
  }
  return roots
}

async function resolveRoutineScope(
  runtime: VelaRuntime,
  channel: string,
  chatId: string,
): Promise<{
  projectId: string
  hubSessionId: string | null
  rootBindingId?: string
  effectiveLarkTimezone?: string
}> {
  const bindings = await runtime.bindings.list({ channel: 'lark' })
  if (channel === 'local') {
    const project = await runtime.projects.get(chatId)
    if (
      !project ||
      project.archived ||
      bindings.some((b) => b.projectId === project.id)
    ) {
      throw new Error(`Unknown project ${chatId}`)
    }
    return { projectId: project.id, hubSessionId: project.hubSessionId }
  }
  const root = bindings.find(
    (b) =>
      b.channel === channel &&
      b.externalId === chatId &&
      !b.threadId &&
      b.enabled,
  )
  if (!root?.projectId) throw new Error('Unknown or disabled channel target')
  const project = await runtime.projects.get(root.projectId)
  if (!project || project.archived) {
    throw new Error('Unknown or disabled channel target')
  }
  return {
    projectId: root.projectId,
    hubSessionId: root.sessionId ?? project.hubSessionId ?? null,
    rootBindingId: root.id,
    effectiveLarkTimezone:
      typeof root.config?.effectiveTimezone === 'string'
        ? root.config.effectiveTimezone
        : undefined,
  }
}

function normalizeDesktopRoutineSchedule(
  schedule:
    | { at: string }
    | {
        time: string
        days?: ('mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun')[]
      },
  zone: string,
) {
  if (!('at' in schedule)) return schedule
  const at = localRoutineInstant(schedule.at, zone)
  const atMs = Date.parse(at)
  if (!Number.isFinite(atMs) || atMs <= Date.now()) {
    throw new Error('A one-off routine must be in the future')
  }
  return { at }
}

function resolveDesktopRoutineTimezone(
  projectConfig: Record<string, unknown> | null | undefined,
  channel: string,
  effectiveLarkTimezone?: string,
  larkSettings?: Record<string, unknown>,
): string {
  return routineTimezone(
    (typeof projectConfig?.timezone === 'string'
      ? projectConfig.timezone
      : undefined) ??
      (channel === 'lark'
        ? (effectiveLarkTimezone ??
          (typeof larkSettings?.timezone === 'string'
            ? larkSettings.timezone
            : undefined))
        : undefined),
  )
}

/** Handles desktop Routine CRUD RPCs via `runtime.timers`. */
export async function handleDesktopRoutineRequest(
  runtime: VelaRuntime,
  larkSettings: Record<string, unknown> | undefined,
  request: Extract<
    Request,
    {
      method: 'listRoutines' | 'createRoutine' | 'editRoutine' | 'cancelRoutine'
    }
  >,
) {
  switch (request.method) {
    case 'listRoutines': {
      const initialScope = await resolveRoutineScope(
        runtime,
        request.channel,
        request.chatId,
      )
      const timers = await runtime.timers.list({
        projectId: initialScope.projectId,
        kind: 'routine',
        enabledOnly: true,
      })
      const refreshedScope =
        request.channel === 'lark'
          ? await resolveRoutineScope(runtime, request.channel, request.chatId)
          : initialScope
      const project = await runtime.projects.get(refreshedScope.projectId)
      const timezone = resolveDesktopRoutineTimezone(
        project?.config,
        request.channel,
        refreshedScope.effectiveLarkTimezone,
        larkSettings,
      )
      const [sessionList, larkRoots] = await Promise.all([
        runtime.sessions.list({ projectId: refreshedScope.projectId }),
        buildLarkTopicRootMap(runtime, request.channel, request.chatId),
      ])
      const byId = new Map(sessionList.map((s) => [s.id, s]))
      return {
        timezone,
        routines: timers.map((t) =>
          toDesktopRoutine(request.channel, t, byId, larkRoots),
        ),
      }
    }
    case 'createRoutine': {
      if (request.channel !== 'local' && request.channel !== 'lark') {
        throw new Error(`Unsupported routine channel ${request.channel}`)
      }
      const initialScope = await resolveRoutineScope(
        runtime,
        request.channel,
        request.target.chatId,
      )
      // Trigger daemon config refresh & Lark timezone validation before resolving schedule.
      await runtime.timers.list({
        projectId: initialScope.projectId,
        kind: 'routine',
        enabledOnly: true,
      })
      const { projectId, hubSessionId, effectiveLarkTimezone } =
        request.channel === 'lark'
          ? await resolveRoutineScope(
              runtime,
              request.channel,
              request.target.chatId,
            )
          : initialScope
      let sessionId: string | null = hubSessionId
      let targetThreadId: string | undefined
      if (request.channel === 'lark') {
        if (request.target.rootId) {
          const bindings = await runtime.bindings.list({ channel: 'lark' })
          const topicBinding = bindings.find(
            (b) =>
              b.externalId === request.target.chatId &&
              b.enabled &&
              b.threadId &&
              (b.threadId === request.target.rootId ||
                b.config?.rootId === request.target.rootId ||
                b.sessionId === request.target.rootId),
          )
          if (!topicBinding?.sessionId) {
            throw new Error('Unknown or disabled channel target')
          }
          sessionId = topicBinding.sessionId
          targetThreadId = topicBinding.threadId ?? undefined
        }
        if (!sessionId) throw new Error('Unknown or disabled channel target')
      } else if (request.target.rootId) {
        const targetSession = await runtime.sessions.get(request.target.rootId)
        if (!targetSession || targetSession.projectId !== projectId) {
          throw new Error('Unknown or disabled session target')
        }
        sessionId = targetSession.id
      }

      const project = await runtime.projects.get(projectId)
      const zone = resolveDesktopRoutineTimezone(
        project?.config,
        request.channel,
        effectiveLarkTimezone,
        larkSettings,
      )
      const schedule = normalizeDesktopRoutineSchedule(
        request.input.schedule,
        zone,
      )
      const isLark = request.channel === 'lark'
      const creator = isLark ? larkCreator : localCreator
      const timer = await runtime.timers.createRoutine({
        projectId,
        sessionId,
        channel: isLark ? 'lark' : null,
        ...(isLark
          ? {
              target: {
                channel: 'lark',
                externalChatId: request.target.chatId,
                ...(targetThreadId ? { threadId: targetThreadId } : {}),
              },
            }
          : {}),
        creatorId: creator.id,
        creatorName: creator.name,
        message: request.input.message,
        schedule,
        timezone: zone,
      })
      const [sessionList, larkRoots] = await Promise.all([
        runtime.sessions.list({ projectId }),
        buildLarkTopicRootMap(runtime, request.channel, request.target.chatId),
      ])
      return toDesktopRoutine(
        request.channel,
        timer,
        new Map(sessionList.map((s) => [s.id, s])),
        larkRoots,
      )
    }
    case 'editRoutine': {
      const { projectId } = await resolveRoutineScope(
        runtime,
        request.channel,
        request.chatId,
      )
      const existing = (
        await runtime.timers.list({ projectId, kind: 'routine' })
      ).find((t) => t.id === request.id)
      if (!existing) return undefined
      const zone = routineTimezone(existing.timezone)
      const schedule =
        request.input.schedule === undefined
          ? undefined
          : normalizeDesktopRoutineSchedule(request.input.schedule, zone)
      const updated = await runtime.timers.update(request.id, {
        ...(request.input.message !== undefined
          ? { message: request.input.message }
          : {}),
        ...(schedule ? { schedule } : {}),
      })
      if (!updated) return undefined
      const [sessionList, larkRoots] = await Promise.all([
        runtime.sessions.list({ projectId }),
        buildLarkTopicRootMap(runtime, request.channel, request.chatId),
      ])
      return toDesktopRoutine(
        request.channel,
        updated,
        new Map(sessionList.map((s) => [s.id, s])),
        larkRoots,
      )
    }
    case 'cancelRoutine': {
      const { projectId } = await resolveRoutineScope(
        runtime,
        request.channel,
        request.chatId,
      )
      return runtime.timers.delete(request.id, { projectId, kind: 'routine' })
    }
  }
}
