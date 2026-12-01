import { routineLocalTime, routineTimezone } from '../shared/routine-time.ts'
import type { ChannelAdapter } from './channels.ts'
import type {
  ChannelBindingStore,
  ProjectStore,
  SessionStatusInfo,
  SessionStoreControl,
} from './domain.ts'
import type { TimerRecord, TimerScheduler } from './timers.ts'

export type ControlShortcut = 'stop' | 'restart' | 'status' | 'timers'

/**
 * Parses direct Runtime control shortcuts (`!stop`, `!restart`, `!status`, `!timers`).
 * Legacy `!routines` is intentionally not supported in v0.9.
 */
export function parseControlShortcut(
  text: string,
): ControlShortcut | undefined {
  const trimmed = text.trim()
  switch (trimmed) {
    case '!stop':
      return 'stop'
    case '!restart':
      return 'restart'
    case '!status':
      return 'status'
    case '!timers':
      return 'timers'
    default:
      return undefined
  }
}

interface ShortcutTarget {
  stopSession(sessionId: string): Promise<boolean>
  restartSession(sessionId: string): Promise<void>
  sessionStatus(sessionId: string): SessionStatusInfo
  listTimers(filter: {
    projectId?: string
    sessionId?: string
    enabledOnly?: boolean
  }): TimerRecord[]
  getSession?: (
    id: string,
  ) => { id: string; kind: string; name: string | null } | undefined
  getProject?: (
    id: string,
  ) => { id: string; hubSessionId: string | null } | undefined
  defaultTimezone?: string
}

function formatTimerSchedule(timer: TimerRecord): string {
  if ('at' in timer.schedule) {
    const ms = Date.parse(timer.schedule.at)
    const label = Number.isFinite(ms)
      ? routineLocalTime(ms, timer.timezone)
      : timer.schedule.at
    return `once ${label}`
  }
  const days = timer.schedule.days?.length
    ? timer.schedule.days.join(',')
    : 'daily'
  return `${days} ${timer.schedule.time}`
}

function formatTimerTarget(
  runtime: ShortcutTarget,
  timer: TimerRecord,
): string {
  const session = timer.sessionId
    ? runtime.getSession?.(timer.sessionId)
    : undefined
  if (session) {
    if (session.kind === 'hub') return 'group'
    if (session.kind === 'chat') return 'direct'
    if (session.kind === 'topic') {
      return session.name ? `topic "${session.name}"` : `topic ${session.id}`
    }
    return session.name ? `session "${session.name}"` : `session ${session.id}`
  }
  if (timer.projectId) {
    const project = runtime.getProject?.(timer.projectId)
    return project?.hubSessionId ? 'group' : 'project'
  }
  return timer.sessionId ? `session ${timer.sessionId}` : 'direct'
}

async function executeControlShortcut(
  runtime: ShortcutTarget,
  input: {
    command: ControlShortcut
    sessionId: string
    projectId?: string | null
  },
): Promise<{ text: string; stopped?: boolean }> {
  switch (input.command) {
    case 'stop': {
      const stopped = await runtime.stopSession(input.sessionId)
      return {
        stopped,
        text: stopped ? 'Stopped active run.' : 'No run is currently active.',
      }
    }
    case 'restart': {
      await runtime.restartSession(input.sessionId)
      return { text: 'Restarted with a fresh session.' }
    }
    case 'status': {
      const info = runtime.sessionStatus(input.sessionId)
      const lines = [
        `Session: ${info.session.id} (${info.session.state})`,
        `Model: ${info.session.model ?? 'default'} (${info.session.thinkingLevel ?? 'default'})`,
        `Tokens: in=${info.usage.inputTokens}, out=${info.usage.outputTokens}, cache_read=${info.usage.cacheReadTokens}`,
        `Pending approvals: ${info.pendingApprovals}, running jobs: ${info.runningJobs}`,
      ]
      return { text: lines.join('\n') }
    }
    case 'timers': {
      const timers = runtime
        .listTimers({
          ...(input.projectId
            ? { projectId: input.projectId }
            : { sessionId: input.sessionId }),
          enabledOnly: true,
        })
        .filter((timer) => timer.enabled && timer.nextFireAt !== null)
      if (!timers.length) return { text: 'No active timers.' }
      const deploymentZone = routineTimezone(runtime.defaultTimezone)
      const lines = timers.map((timer) => {
        const scheduleText = formatTimerSchedule(timer)
        const targetText = formatTimerTarget(runtime, timer)
        const creatorText = timer.creatorName ?? timer.creatorId ?? 'assistant'
        const nextText = routineLocalTime(
          Date.parse(timer.nextFireAt!),
          deploymentZone,
        )
        return `- [${timer.kind}] ${timer.id}: "${timer.message}" | schedule: ${scheduleText} (${timer.timezone}) | target: ${targetText} | creator: ${creatorText} | next: ${nextText} (${deploymentZone})`
      })
      return { text: lines.join('\n') }
    }
  }
}

export function executeRuntimeShortcut(
  deps: {
    projects: ProjectStore
    sessions: SessionStoreControl
    bindings: ChannelBindingStore
    channels: ReadonlyMap<string, ChannelAdapter>
    timers: TimerScheduler
    stopSession: (sessionId: string) => Promise<boolean>
    restartSession: (sessionId: string) => Promise<void>
  },
  input: {
    command: ControlShortcut
    sessionId: string
    projectId?: string | null
    channel?: string
  },
): Promise<{ text: string; stopped?: boolean }> {
  const project = input.projectId
    ? deps.projects.get(input.projectId)
    : undefined
  const projectZone =
    typeof project?.config?.timezone === 'string' &&
    project.config.timezone.trim()
      ? project.config.timezone.trim()
      : undefined
  const invokingChannelZone = input.channel
    ? deps.channels.get(input.channel)?.timezone
    : undefined
  const binding = invokingChannelZone
    ? undefined
    : deps.bindings
        .list({ enabledOnly: true })
        .find((b) =>
          input.projectId
            ? b.projectId === input.projectId
            : b.sessionId === input.sessionId,
        )
  const defaultTimezone =
    projectZone ??
    invokingChannelZone ??
    (binding ? deps.channels.get(binding.channel)?.timezone : undefined)
  return executeControlShortcut(
    {
      stopSession: deps.stopSession,
      restartSession: deps.restartSession,
      sessionStatus: (sid) => deps.sessions.status(sid),
      listTimers: (filter) => deps.timers.list(filter),
      getSession: (sid) => deps.sessions.get(sid),
      getProject: (pid) => deps.projects.get(pid),
      defaultTimezone,
    },
    input,
  )
}
