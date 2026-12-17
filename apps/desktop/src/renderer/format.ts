import type { Message, Project, Session } from '../shared/bridge.ts'
import { hasSessionDraft } from './session/branch-drafts.ts'
import {
  type DisplayMessage,
  groupNativeReplies,
} from './session/native-replies.ts'
import type { Snapshot } from './store-state.ts'

export const stateWord = {
  running: 'Working',
  queued: 'Working',
  unstarted: 'Not started',
  waiting: 'Needs you',
  done: 'Done',
  stopped: 'Stopped',
} as const

export function displayState(session: Session) {
  return session.channel === 'local' &&
    session.blank &&
    session.state === 'done'
    ? 'unstarted'
    : session.state
}

export const isSessionRunning = (session?: Pick<Session, 'state'>): boolean =>
  session?.state === 'running' || session?.state === 'queued'

export function stoppableRunId(
  session?: Pick<Session, 'state' | 'runId' | 'waitingRunId'>,
): string | undefined {
  if (!session) return undefined
  if (isSessionRunning(session)) return session.runId
  if (session.state === 'waiting') return session.waitingRunId
  return undefined
}

export const providerOf = (ref?: string) =>
  ref?.includes('/') ? ref.slice(0, ref.indexOf('/')) : ''

/** The bot speaks for the app, never as a person; each Lark composer says so. */
export const larkGroupComposer =
  'Vela posts it in the group as the bot, signed Vela app. It does not post as you.'

export const larkTopicComposer =
  'Vela posts it in this topic as the bot, signed Vela app. It does not post as you.'

/** Home starts a session here: a Lark project opens a topic in its group. */
export const larkStartHint = (name: string) =>
  `Vela opens a topic in ${name} for it, started by you.`

export const projectTag = (project?: Project) =>
  project?.channel === 'lark' ? 'Lark' : 'Local'

/**
 * A Lark group Vela cannot name (Lark is off, or the bot cannot read it) shows a short label
 * that still tells groups apart; the full chat ID stays in tooltips and Settings.
 */
export const projectName = (project: Project) =>
  project.channel === 'lark'
    ? (project.name ?? `Lark group ${project.id.slice(-6)}`)
    : project.name

export const projectIsUnnamed = (project: Project) =>
  project.channel === 'lark' && !project.name

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path

export function shortHomePath(path: string, homeDir?: string): string {
  if (!homeDir) return path
  const normalized = homeDir.replace(/\/+$/, '')
  if (!normalized) return path
  if (path === normalized) return '~'
  return path.startsWith(`${normalized}/`)
    ? `~${path.slice(normalized.length)}`
    : path
}

export function formatClock(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  return new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(ts)
}

export function formatShortTime(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const ref = new Date(now)
  if (
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
  ) {
    return formatClock(iso)
  }
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(ts)
}

export function formatApprovalAge(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const ref = new Date(now)
  const startOf = (date: Date) =>
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  const dayDiff = Math.round((startOf(ref) - startOf(d)) / 86_400_000)
  if (dayDiff === 0) return formatClock(iso)
  if (dayDiff === 1) return 'Yesterday'
  if (dayDiff > 1) return `${formatShortTime(iso, now)} · ${dayDiff}d ago`
  return formatShortTime(iso, now)
}

export function formatFullTime(iso: string): string | undefined {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return undefined
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(ts)
}

export function isKeyError(message: string, errorKind?: string): boolean {
  if (errorKind === 'auth') return true
  if (errorKind && errorKind !== 'failed' && errorKind !== 'unknown') {
    return false
  }
  return /(api[\s_-]?key|unauthorized|authentication|invalid[\s_-]?credential|invalid.*key|\b401\b)/i.test(
    message,
  )
}

const newestFirst = (one: Session, other: Session) =>
  other.updatedAt.localeCompare(one.updatedAt)

function unusedSession(session: Session) {
  return (
    session.channel === 'local' &&
    session.projectId === null &&
    session.blank === true &&
    !session.task.trim() &&
    !session.hasActivity &&
    session.state === 'done' &&
    !hasSessionDraft(session.sessionId)
  )
}

/** Retain a new blank session while selected or drafted, without deleting any history. */
export function visibleSession(session: Session, activeId?: string) {
  return session.sessionId === activeId || !unusedSession(session)
}

const started = (session: Session) =>
  session.channel === 'local' || session.topic !== undefined

/** Desktop `Project.id` owning a session (`chatId` for Lark, `projectId` for Local, `null` for Quick chat). */
export const sessionProjectId = (session: Session): string | null =>
  session.channel === 'lark'
    ? (session.chatId ?? session.projectId)
    : session.projectId

export function projectSessions(
  snapshot: Snapshot,
  project: Project,
): Session[] {
  return Object.values(snapshot.sessions)
    .filter(
      (session) =>
        session.channel === project.channel &&
        sessionProjectId(session) === project.id &&
        started(session),
    )
    .sort(newestFirst)
}

/** A session's messages without the replies the failure card already states. */
export function visibleMessages(
  snapshot: Pick<Snapshot, 'messages' | 'hidden'>,
  sessionId: string,
): DisplayMessage[] {
  return groupNativeReplies(
    (snapshot.messages[sessionId] ?? []).filter(
      (message) => !snapshot.hidden[message.id],
    ),
  )
}

export function groupThreads(threads: readonly Session[]) {
  const active = threads
    .filter((session) => !session.archived)
    .sort(newestFirst)
  const resolved = threads
    .filter((session) => session.archived === true)
    .sort(newestFirst)
  const activeGroups = [
    {
      label: 'Needs you',
      sessions: active.filter((session) => session.state === 'waiting'),
    },
    {
      label: 'Working',
      sessions: active.filter(
        (session) => session.state === 'running' || session.state === 'queued',
      ),
    },
    {
      label: 'Ready for review',
      sessions: active.filter(
        (session) =>
          displayState(session) === 'done' || session.state === 'stopped',
      ),
    },
    {
      label: 'Not started',
      sessions: active.filter(
        (session) => displayState(session) === 'unstarted',
      ),
    },
  ].filter((group) => group.sessions.length > 0)
  return {
    activeCount: active.length,
    activeGroups,
    resolved,
  }
}

const isProjectSession = (session: Session): boolean =>
  session.chatKind !== 'quick' && sessionProjectId(session) !== null

export function needsYou(snapshot: Snapshot): Session[] {
  return Object.values(snapshot.sessions)
    .filter(
      (session) =>
        !session.archived &&
        isProjectSession(session) &&
        session.state === 'waiting',
    )
    .sort(newestFirst)
}

export function recentSessions(snapshot: Snapshot): Session[] {
  return Object.values(snapshot.sessions)
    .filter(
      (session) =>
        started(session) &&
        visibleSession(session) &&
        !session.archived &&
        isProjectSession(session) &&
        session.state !== 'waiting' &&
        !(
          session.isHub &&
          !session.task &&
          !session.hasActivity &&
          (snapshot.messages[session.sessionId]?.length ?? 0) === 0
        ),
    )
    .sort(newestFirst)
}

export const projectOf = (
  snapshot: Snapshot,
  session: Session,
): Project | undefined => {
  const pid = sessionProjectId(session)
  if (!pid) return undefined
  return snapshot.projects.find(
    (project) => project.id === pid && project.channel === session.channel,
  )
}

/** The Home picker defaults to the most recently active project, or the first project. */
export function defaultHomePick(snapshot: Snapshot): string {
  const latest = Object.values(snapshot.sessions)
    .filter((session) => !session.archived && isProjectSession(session))
    .sort(newestFirst)[0]
  if (latest) {
    const proj = projectOf(snapshot, latest)
    if (proj) return proj.id
  }
  return snapshot.projects[0]?.id ?? ''
}

type TimelineItem =
  | { kind: 'message'; at: string; message: Message }
  | { kind: 'session'; at: string; session: Session }

/**
 * Lark group conversation timeline, placing each topic session card at its root message.
 */
export function projectTimeline(
  snapshot: Snapshot,
  project: Extract<Project, { channel: 'lark' }>,
): TimelineItem[] {
  const items: TimelineItem[] = []
  const roots = new Map<string, Session>()
  for (const session of projectSessions(snapshot, project)) {
    if (session.topic) roots.set(session.topic.rootId, session)
  }
  for (const message of visibleMessages(snapshot, project.sessionId)) {
    const session = roots.get(message.id)
    if (session) items.push({ kind: 'session', at: message.createdAt, session })
    else items.push({ kind: 'message', at: message.createdAt, message })
  }
  return items
}

const COUNT_WORDS = [
  'No',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
]

/** A small count as a capitalised word for headlines ("Two things need you"). */
export function countWord(count: number): string {
  return COUNT_WORDS[count] ?? String(count)
}

/** `3 projects`, `1 project`. */
export function plural(count: number, word: string): string {
  return `${count} ${count === 1 ? word : `${word}s`}`
}
