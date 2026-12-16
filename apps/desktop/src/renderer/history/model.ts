import type { Session } from '../../shared/bridge.ts'
import type { WorkspaceActivity } from '../../shared/message-search.ts'
import { sessionProjectId } from '../format.ts'

export type HistoryView = 'list' | 'calendar'
export type Source = 'All sources' | 'Desktop' | 'CLI'
export type HistoryRow = {
  session: Session
  hit?: WorkspaceActivity
  timestamp: string
}
const pad = (value: number) => String(value).padStart(2, '0')
export function localDay(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
export const parseDay = (day: string) => new Date(`${day}T12:00:00`)
export const shiftDay = (d: Date, n: number) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12)
export const startMonth = (d: Date, n = 0) =>
  new Date(d.getFullYear(), d.getMonth() + n, 1, 12)
export const labelMonth = (d: Date) =>
  d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
export const countLabel = (n: number) => `${n} session${n === 1 ? '' : 's'}`
export const dotCount = (n: number) =>
  n >= 10 ? 3 : n >= 4 ? 2 : n > 0 ? 1 : 0
export const titleOf = (s: Session) => s.task || 'New session'
export const includesText = (text: string, term: string) =>
  text.toLowerCase().includes(term.toLowerCase())
export const timeOf = (d: Date) =>
  d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
export const shortDate = (d: Date) =>
  d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
export function heading(date: Date, now: Date, calendar: boolean) {
  const day = localDay(date)
  const relative =
    day === localDay(now)
      ? 'Today'
      : day === localDay(shiftDay(now, -1))
        ? 'Yesterday'
        : ''
  if (relative) return calendar ? `${relative} · ${shortDate(date)}` : relative
  if (calendar)
    return date.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    })
  if (day >= localDay(shiftDay(now, -7))) return 'Previous 7 days'
  if (day >= localDay(shiftDay(now, -30))) return 'Previous 30 days'
  return labelMonth(date)
}
export function inPeriod(day: string, period: string, month: Date, now: Date) {
  if (period === 'month') return day.slice(0, 7) === localDay(month).slice(0, 7)
  if (period === '7d' || period === '30d')
    return (
      day >= localDay(shiftDay(now, period === '7d' ? -6 : -29)) &&
      day <= localDay(now)
    )
  return day === period
}

export function historyRows(
  sessions: Session[],
  activity: WorkspaceActivity[],
  term: string,
  source: Source,
  view: HistoryView,
  month: Date,
  period: string,
  now: Date,
) {
  const allowed = sessions.filter(
    (s) => source === 'All sources' || s.source === source,
  )
  const ids = new Set(allowed.map((s) => s.sessionId))
  const days = new Map<string, Set<string>>()
  const hits = new Map<string, WorkspaceActivity>()
  for (const hit of activity) {
    if (!ids.has(hit.sessionId)) continue
    const day = localDay(new Date(hit.createdAt))
    let unique = days.get(day)
    if (!unique) {
      unique = new Set()
      days.set(day, unique)
    }
    unique.add(hit.sessionId)
    if (view === 'calendar' && !inPeriod(day, period, month, now)) continue
    const previous = hits.get(hit.sessionId)
    if (!previous || hit.createdAt > previous.createdAt)
      hits.set(hit.sessionId, hit)
  }
  const rows: HistoryRow[] = []
  for (const session of allowed) {
    const hit = hits.get(session.sessionId)
    if (!hit && (view === 'calendar' || !includesText(titleOf(session), term)))
      continue
    rows.push({
      session,
      hit,
      timestamp: view === 'calendar' && hit ? hit.createdAt : session.updatedAt,
    })
  }
  if (view === 'calendar')
    rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  const count = (range: string) => {
    const unique = new Set<string>()
    for (const [day, ids] of days)
      if (inPeriod(day, range, month, now)) for (const id of ids) unique.add(id)
    return unique.size
  }
  return { rows, days, count }
}

export type BulkActionKind = 'archive' | 'delete'

export type BulkCleanupResult = {
  kind: BulkActionKind
  succeeded: number
  skipped: number
  failed: number
  firstError?: string
}

/** Returns why a session must be skipped during bulk cleanup, or undefined when eligible. */
export function bulkCleanupSkipReason(session: Session): string | undefined {
  if (
    session.isHub ||
    session.channel !== 'local' ||
    sessionProjectId(session) !== null
  ) {
    return 'Only standalone sessions can be cleaned up in bulk.'
  }
  if (session.state === 'running' || session.state === 'queued') {
    return 'Active sessions cannot be archived or deleted in bulk.'
  }
  if (session.state === 'waiting') {
    return 'Sessions waiting for input cannot be archived or deleted in bulk.'
  }
  if (session.worktreeId) {
    return 'Worktree sessions must be archived or deleted individually.'
  }
  return undefined
}

/** Splits selected and auto-skipped visible IDs against the latest session map. */
export function partitionBulkSelection(
  selectedIds: ReadonlySet<string>,
  sessionsById: ReadonlyMap<string, Session>,
  skippedVisibleIds: ReadonlySet<string> = new Set(),
): { eligible: Session[]; skippedIds: Set<string> } {
  const eligible: Session[] = []
  const skippedIds = new Set<string>()
  for (const id of selectedIds) {
    const session = sessionsById.get(id)
    if (!session) continue
    if (bulkCleanupSkipReason(session)) skippedIds.add(id)
    else eligible.push(session)
  }
  for (const id of skippedVisibleIds) {
    if (selectedIds.has(id)) continue
    const session = sessionsById.get(id)
    if (session && bulkCleanupSkipReason(session)) skippedIds.add(id)
  }
  return { eligible, skippedIds }
}

/** Formats a concise single-line summary for a completed bulk archive or delete run. */
export function formatBulkSummary(result: BulkCleanupResult): string {
  const verb = result.kind === 'archive' ? 'Archived' : 'Deleted'
  const parts: string[] = []
  if (result.succeeded > 0)
    parts.push(`${verb} ${countLabel(result.succeeded)}.`)
  if (result.skipped > 0) {
    parts.push(
      `Skipped ${result.skipped} active or worktree ${result.skipped === 1 ? 'session' : 'sessions'}.`,
    )
  }
  if (result.failed > 0) {
    const detail = result.firstError?.trim().replace(/\.$/, '')
    parts.push(
      `Failed to ${result.kind} ${countLabel(result.failed)}${detail ? ` (${detail})` : ''}.`,
    )
  }
  return parts.join(' ') || `No sessions ${verb.toLowerCase()}.`
}
