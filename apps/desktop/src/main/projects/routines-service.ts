/**
 * Standard 5-field Cron scheduler, GitHub Webhook trigger matcher, and
 * `(no output)` silent-sentinel gate for Vela Projects v2 Routines.
 *
 * - Pure JS 5-field cron (`minute hour day-of-month month day-of-week`) with
 *   optional IANA timezone support and minute-slot deduplication.
 * - `unref()`ed scheduler timer with clean `dispose()` (`leaks=0`).
 * - Recognizes `(no output)` / empty-sentinel routine responses, marks run
 *   records `silent: true`, and suppresses BOTH Main wakeups and user
 *   notifications.
 */

import { randomUUID } from 'node:crypto'
import type {
  ProjectGitHubWebhookEvent,
  ProjectRecord,
  ProjectRoutine,
  ProjectRoutineRunRecord,
  ProjectRoutineTrigger,
} from '../../shared/projects.ts'
import type { ProjectStore } from './store.ts'
import { truncateHeadTail } from './truncation.ts'

const DEFAULT_CRON_POLL_INTERVAL_MS = 30_000
const MAX_RECENT_RUN_RECORDS = 100
const ROUTINE_SUMMARY_MAX_CHARS = 400

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

const WEEKDAY_SHORT_TO_DOW: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

// Conservative exact-sentinel check so real prose mentioning "no output" is never suppressed.
const NO_OUTPUT_SENTINEL_RE =
  /^(?:`?(?:\(no\s+output\)|\[no\s+output\]|no_output)`?\.?)$/i

type ParsedCronField = {
  readonly wildcard: boolean
  readonly values: ReadonlySet<number>
}

export type ParsedCronSchedule = {
  readonly expression: string
  readonly minute: ParsedCronField
  readonly hour: ParsedCronField
  readonly dayOfMonth: ParsedCronField
  readonly month: ParsedCronField
  readonly dayOfWeek: ParsedCronField
}

type ProjectRoutineExecutionContext = {
  project: ProjectRecord
  routine: ProjectRoutine
  triggerKind: 'cron' | 'webhook' | 'manual'
  webhookEvent?: ProjectGitHubWebhookEvent
  triggeredAt: number
}

type ProjectRoutineExecutionOutput = {
  output?: string | null
  threadId?: string
  terminalAddress?: string
}

export type ProjectRoutineExecutor = (
  context: ProjectRoutineExecutionContext,
) => Promise<ProjectRoutineExecutionOutput | string | null | undefined>

export type ProjectRoutinesServiceOptions = {
  store: ProjectStore
  executor?: ProjectRoutineExecutor | null
  /** Cron scheduler tick interval in milliseconds (`0` disables background interval; default `30_000`). */
  pollIntervalMs?: number
  now?: () => number
  idGenerator?: () => string
  onRunRecorded?: (record: ProjectRoutineRunRecord) => void
  /** Invoked ONLY for non-silent routine completions/errors (`record.silent === false`). */
  onNonSilentRun?: (
    project: ProjectRecord,
    routine: ProjectRoutine,
    record: ProjectRoutineRunRecord,
  ) => Promise<void> | void
  onError?: (error: Error) => void
}

function parseCronToken(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  normalizeDow = false,
): number {
  const lower = token.trim().toLowerCase()
  if (names && Object.hasOwn(names, lower)) {
    return names[lower]!
  }
  if (!/^\d+$/.test(lower)) {
    throw new Error(`Invalid cron value "${token}".`)
  }
  const value = Number.parseInt(lower, 10)
  const upper = normalizeDow ? 7 : max
  if (value < min || value > upper) {
    throw new Error(`Cron value ${value} out of range (${min}-${upper}).`)
  }
  return normalizeDow && value === 7 ? 0 : value
}

function parseCronField(
  raw: string,
  label: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  normalizeDow = false,
): ParsedCronField {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`Empty cron ${label} field.`)
  }
  const values = new Set<number>()
  const wildcard = trimmed === '*'
  for (const part of trimmed.split(',')) {
    const piece = part.trim()
    if (!piece) {
      throw new Error(
        `Invalid empty list entry in cron ${label} field "${raw}".`,
      )
    }
    const [rangePart, stepPart, extra] = piece.split('/')
    if (extra !== undefined) {
      throw new Error(`Invalid step syntax "${piece}" in cron ${label} field.`)
    }
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron step "${stepPart}" in ${label} field.`)
      }
      step = Number.parseInt(stepPart, 10)
      if (step <= 0) {
        throw new Error(`Cron step must be positive in ${label} field.`)
      }
    }

    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) values.add(v)
      continue
    }

    if (rangePart!.includes('-')) {
      const [startRaw, endRaw, extraDash] = rangePart!.split('-')
      if (extraDash !== undefined || !startRaw || !endRaw) {
        throw new Error(`Invalid cron range "${rangePart}" in ${label} field.`)
      }
      const start = parseCronToken(startRaw, min, max, names, normalizeDow)
      const endValRaw = endRaw.trim().toLowerCase()
      const endNum =
        normalizeDow && endValRaw === '7'
          ? 7
          : parseCronToken(endRaw, min, max, names, false)
      if (start > endNum) {
        throw new Error(
          `Cron range start (${start}) exceeds end (${endNum}) in ${label} field.`,
        )
      }
      for (let v = start; v <= endNum; v += step) {
        values.add(normalizeDow && v === 7 ? 0 : v)
      }
      continue
    }

    const single = parseCronToken(rangePart!, min, max, names, normalizeDow)
    if (stepPart !== undefined) {
      for (let v = single; v <= max; v += step) values.add(v)
    } else {
      values.add(single)
    }
  }
  return { wildcard, values }
}

/** Parses and validates a standard 5-field cron expression (`min hour dom month dow`). */
export function parseCronExpression(expression: string): ParsedCronSchedule {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour day-of-month month day-of-week).`,
    )
  }
  return {
    expression: expression.trim(),
    minute: parseCronField(fields[0]!, 'minute', 0, 59),
    hour: parseCronField(fields[1]!, 'hour', 0, 23),
    dayOfMonth: parseCronField(fields[2]!, 'day-of-month', 1, 31),
    month: parseCronField(fields[3]!, 'month', 1, 12, MONTH_NAMES),
    dayOfWeek: parseCronField(fields[4]!, 'day-of-week', 0, 6, DOW_NAMES, true),
  }
}

function extractDateParts(
  date: Date,
  timezone?: string,
): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dow: number
} {
  if (!timezone?.trim()) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      dow: date.getDay(),
    }
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone.trim(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? ''
  const rawHour = Number.parseInt(get('hour'), 10)
  return {
    year: Number.parseInt(get('year'), 10),
    month: Number.parseInt(get('month'), 10),
    day: Number.parseInt(get('day'), 10),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number.parseInt(get('minute'), 10),
    dow: WEEKDAY_SHORT_TO_DOW[get('weekday')] ?? 0,
  }
}

/** Matches a parsed 5-field cron schedule against `date` (optionally in an IANA timezone). */
export function matchesCronSchedule(
  schedule: ParsedCronSchedule,
  date: Date,
  timezone?: string,
): { matched: boolean; minuteKey: string } {
  const parts = extractDateParts(date, timezone)
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const minuteKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}@${timezone?.trim() || 'local'}`

  if (
    !schedule.minute.values.has(parts.minute) ||
    !schedule.hour.values.has(parts.hour) ||
    !schedule.month.values.has(parts.month)
  ) {
    return { matched: false, minuteKey }
  }

  const domMatch = schedule.dayOfMonth.values.has(parts.day)
  const dowMatch = schedule.dayOfWeek.values.has(parts.dow)
  const dayMatches =
    !schedule.dayOfMonth.wildcard && !schedule.dayOfWeek.wildcard
      ? domMatch || dowMatch
      : domMatch && dowMatch

  return { matched: dayMatches, minuteKey }
}

/** Recognizes the `(no output)` / empty silent sentinel for automated routines. */
export function isRoutineNoOutputSentinel(
  rawOutput: string | null | undefined,
): boolean {
  const trimmed = (rawOutput ?? '').trim()
  if (!trimmed) return true
  return NO_OUTPUT_SENTINEL_RE.test(trimmed)
}

function readNestedPayloadValue(
  payload: Record<string, unknown> | undefined,
  dottedPath: string,
): unknown {
  if (!payload) return undefined
  let cursor: unknown = payload
  for (const segment of dottedPath.split('.')) {
    if (
      !cursor ||
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      !Object.hasOwn(cursor, segment)
    ) {
      return undefined
    }
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function matchesRepoPattern(
  pattern: string,
  repo: string | undefined,
): boolean {
  if (!repo?.trim()) return false
  const target = repo.trim().toLowerCase()
  const pat = pattern.trim().toLowerCase()
  if (pat === '*' || pat === target) return true
  if (pat.endsWith('/*')) {
    return target.startsWith(pat.slice(0, -1))
  }
  return false
}

function matchesWebhookFilter(
  rawFilter: string,
  event: ProjectGitHubWebhookEvent,
): boolean {
  const clauses = rawFilter
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
  if (clauses.length === 0) return true

  const normalizedRef = event.ref?.trim() ?? ''
  const shortBranch = normalizedRef.replace(/^refs\/heads\//, '')

  for (const clause of clauses) {
    const eqIdx = clause.indexOf('=')
    if (eqIdx < 0) {
      const needle = clause.toLowerCase()
      const hay = [
        event.action ?? '',
        normalizedRef,
        shortBranch,
        ...(event.labels ?? []),
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(needle)) return false
      continue
    }
    const key = clause.slice(0, eqIdx).trim().toLowerCase()
    const expected = clause
      .slice(eqIdx + 1)
      .trim()
      .toLowerCase()
    if (key === 'action') {
      if ((event.action ?? '').trim().toLowerCase() !== expected) return false
    } else if (key === 'branch' || key === 'ref') {
      if (
        normalizedRef.toLowerCase() !== expected &&
        shortBranch.toLowerCase() !== expected
      ) {
        return false
      }
    } else if (key === 'label') {
      const hasLabel = (event.labels ?? []).some(
        (label) => label.trim().toLowerCase() === expected,
      )
      if (!hasLabel) return false
    } else {
      const val = readNestedPayloadValue(
        event.payload,
        clause.slice(0, eqIdx).trim(),
      )
      if (val === undefined || String(val).trim().toLowerCase() !== expected) {
        return false
      }
    }
  }
  return true
}

/** Matches a `routines.json` webhook trigger against an incoming GitHub webhook event. */
export function matchesGitHubWebhookTrigger(
  trigger: Extract<ProjectRoutineTrigger, { kind: 'webhook' }>,
  event: ProjectGitHubWebhookEvent,
): boolean {
  const expectedEvent = trigger.event.trim().toLowerCase()
  const actualEvent = event.event.trim().toLowerCase()
  const actualAction = event.action?.trim().toLowerCase()
  const eventMatched =
    expectedEvent === '*' ||
    expectedEvent === actualEvent ||
    expectedEvent === `${actualEvent}.*` ||
    (Boolean(actualAction) &&
      expectedEvent === `${actualEvent}.${actualAction}`)
  if (!eventMatched) return false

  if (trigger.repo && !matchesRepoPattern(trigger.repo, event.repo)) {
    return false
  }
  if (trigger.filter && !matchesWebhookFilter(trigger.filter, event)) {
    return false
  }
  return true
}

/**
 * Project Routines scheduler and GitHub Webhook dispatcher with `(no output)`
 * silent-sentinel suppression.
 */
export class ProjectRoutinesService {
  private readonly store: ProjectStore
  private executor: ProjectRoutineExecutor | null
  private readonly pollIntervalMs: number
  private readonly now: () => number
  private readonly idGenerator: () => string
  private readonly onRunRecorded?: (record: ProjectRoutineRunRecord) => void
  private readonly onNonSilentRun?: ProjectRoutinesServiceOptions['onNonSilentRun']
  private readonly onError?: (error: Error) => void

  private readonly lastFiredMinuteByRoutine = new Map<string, string>()
  private readonly recentRuns: ProjectRoutineRunRecord[] = []
  private readonly inFlightRuns = new Set<Promise<unknown>>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(options: ProjectRoutinesServiceOptions) {
    this.store = options.store
    this.executor = options.executor ?? null
    this.pollIntervalMs = Math.max(
      0,
      options.pollIntervalMs ?? DEFAULT_CRON_POLL_INTERVAL_MS,
    )
    this.now = options.now ?? Date.now
    this.idGenerator =
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.onRunRecorded = options.onRunRecorded
    this.onNonSilentRun = options.onNonSilentRun
    this.onError = options.onError
  }

  setExecutor(executor: ProjectRoutineExecutor | null): void {
    this.executor = executor
  }

  getRecentRuns(projectSlug?: string): ProjectRoutineRunRecord[] {
    if (!projectSlug) return [...this.recentRuns]
    return this.recentRuns.filter((run) => run.projectSlug === projectSlug)
  }

  start(): void {
    if (this.disposed || this.pollTimer || this.pollIntervalMs === 0) return
    this.pollTimer = setInterval(() => {
      if (!this.disposed && this.executor) {
        void this.tick().catch((cause) => {
          const err = cause instanceof Error ? cause : new Error(String(cause))
          this.onError?.(err)
        })
      }
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.inFlightRuns.size > 0) {
      await Promise.allSettled([...this.inFlightRuns])
    }
    this.lastFiredMinuteByRoutine.clear()
  }

  /** Evaluates all enabled 5-field cron routines at `date` (deduped per minute slot). */
  async tick(date = new Date(this.now())): Promise<ProjectRoutineRunRecord[]> {
    if (this.disposed || !this.executor) return []
    const projects = await this.store.listProjects({ includeArchived: false })
    const records: ProjectRoutineRunRecord[] = []

    for (const project of projects) {
      if (this.disposed) break
      const routines = await this.store.listRoutines(project.slug)
      for (const routine of routines) {
        if (this.disposed) break
        if (!routine.enabled || routine.trigger.kind !== 'cron') continue
        let match: { matched: boolean; minuteKey: string }
        try {
          const schedule = parseCronExpression(routine.trigger.expression)
          match = matchesCronSchedule(schedule, date, routine.trigger.timezone)
        } catch (cause) {
          this.onError?.(
            cause instanceof Error ? cause : new Error(String(cause)),
          )
          continue
        }
        if (!match.matched) continue
        const key = `${project.slug}:${routine.id}`
        if (this.lastFiredMinuteByRoutine.get(key) === match.minuteKey) continue
        this.lastFiredMinuteByRoutine.set(key, match.minuteKey)

        const rec = await this.executeRoutineInternal(project, routine, 'cron')
        records.push(rec)
      }
    }
    return records
  }

  /** Dispatches an incoming GitHub webhook event to all matching enabled routines. */
  async handleGitHubWebhook(
    event: ProjectGitHubWebhookEvent,
  ): Promise<ProjectRoutineRunRecord[]> {
    if (this.disposed) return []
    if (!this.executor) {
      throw new Error(
        'Cannot handle GitHub webhook routine trigger: no routine executor is configured.',
      )
    }
    const projects = await this.store.listProjects({ includeArchived: false })
    const records: ProjectRoutineRunRecord[] = []

    for (const project of projects) {
      if (this.disposed) break
      const routines = await this.store.listRoutines(project.slug)
      for (const routine of routines) {
        if (this.disposed) break
        if (!routine.enabled || routine.trigger.kind !== 'webhook') continue
        if (!matchesGitHubWebhookTrigger(routine.trigger, event)) continue
        const rec = await this.executeRoutineInternal(
          project,
          routine,
          'webhook',
          event,
        )
        records.push(rec)
      }
    }
    return records
  }

  private async requireProjectRoutine(
    slug: string,
    routineId: string,
  ): Promise<{ project: ProjectRecord; routine: ProjectRoutine }> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    const routine = (await this.store.listRoutines(project.slug)).find(
      (r) => r.id === routineId,
    )
    if (!routine) {
      throw new Error(
        `Routine "${routineId}" does not exist in project "${project.slug}".`,
      )
    }
    return { project, routine }
  }

  /** Manually runs a single routine by ID. */
  async runRoutine(
    slug: string,
    routineId: string,
    options?: {
      triggerKind?: 'cron' | 'webhook' | 'manual'
      webhookEvent?: ProjectGitHubWebhookEvent
      executor?: ProjectRoutineExecutor
    },
  ): Promise<ProjectRoutineRunRecord> {
    const { project, routine } = await this.requireProjectRoutine(
      slug,
      routineId,
    )
    return await this.executeRoutineInternal(
      project,
      routine,
      options?.triggerKind ?? 'manual',
      options?.webhookEvent,
      options?.executor,
    )
  }

  /**
   * Evaluates a routine's output string against the `(no output)` silent sentinel,
   * updates `routines.json`, records the run, and fires non-silent wake/notify hooks
   * ONLY when `silent === false`.
   */
  async recordRoutineOutput(
    slug: string,
    routineId: string,
    input: {
      triggerKind: 'cron' | 'webhook' | 'manual'
      startedAt?: number
      finishedAt?: number
      output?: string | null
      error?: string
      threadId?: string
      terminalAddress?: string
    },
  ): Promise<ProjectRoutineRunRecord> {
    const { project, routine } = await this.requireProjectRoutine(
      slug,
      routineId,
    )

    const finishedAt = input.finishedAt ?? this.now()
    const startedAt = input.startedAt ?? finishedAt
    const hasError = Boolean(input.error?.trim())
    const silent = !hasError && isRoutineNoOutputSentinel(input.output)
    const status: ProjectRoutineRunRecord['status'] = hasError
      ? 'error'
      : silent
        ? 'no_output'
        : 'ok'

    const trimmedOutput = input.output?.trim()
    const summary = hasError
      ? truncateHeadTail(input.error!.trim(), ROUTINE_SUMMARY_MAX_CHARS).text
      : silent
        ? '(no output)'
        : truncateHeadTail(trimmedOutput ?? '', ROUTINE_SUMMARY_MAX_CHARS).text

    const record: ProjectRoutineRunRecord = {
      id: `rrun_${this.idGenerator()}`,
      projectSlug: project.slug,
      routineId: routine.id,
      routineName: routine.name,
      triggerKind: input.triggerKind,
      startedAt,
      finishedAt,
      status,
      silent,
      ...(!silent && trimmedOutput ? { output: trimmedOutput } : {}),
      ...(hasError ? { error: input.error!.trim() } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.terminalAddress
        ? { terminalAddress: input.terminalAddress }
        : {}),
    }

    await this.store.upsertRoutine(project.slug, {
      ...routine,
      lastRunAt: finishedAt,
      lastRunStatus: status,
      lastRunSummary: summary,
      updatedAt: Math.max(finishedAt, routine.updatedAt + 1),
    })

    this.recentRuns.push(record)
    if (this.recentRuns.length > MAX_RECENT_RUN_RECORDS) {
      this.recentRuns.splice(0, this.recentRuns.length - MAX_RECENT_RUN_RECORDS)
    }

    this.onRunRecorded?.(record)
    if (!record.silent && this.onNonSilentRun) {
      await this.onNonSilentRun(project, routine, record)
    }
    return record
  }

  private async executeRoutineInternal(
    project: ProjectRecord,
    routine: ProjectRoutine,
    triggerKind: 'cron' | 'webhook' | 'manual',
    webhookEvent?: ProjectGitHubWebhookEvent,
    overrideExecutor?: ProjectRoutineExecutor,
  ): Promise<ProjectRoutineRunRecord> {
    const exec = overrideExecutor ?? this.executor
    if (!exec) {
      throw new Error(
        `Cannot run routine "${routine.id}" in project "${project.slug}": no routine executor is configured.`,
      )
    }
    const startedAt = this.now()
    const task = (async () => {
      try {
        const raw = await exec({
          project,
          routine,
          triggerKind,
          ...(webhookEvent ? { webhookEvent } : {}),
          triggeredAt: startedAt,
        })
        const normalized: ProjectRoutineExecutionOutput =
          typeof raw === 'string'
            ? { output: raw }
            : raw && typeof raw === 'object'
              ? raw
              : { output: '' }
        return await this.recordRoutineOutput(project.slug, routine.id, {
          triggerKind,
          startedAt,
          finishedAt: this.now(),
          output: normalized.output,
          threadId: normalized.threadId,
          terminalAddress: normalized.terminalAddress,
        })
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return await this.recordRoutineOutput(project.slug, routine.id, {
          triggerKind,
          startedAt,
          finishedAt: this.now(),
          error: message,
        })
      }
    })()

    this.inFlightRuns.add(task)
    try {
      return await task
    } finally {
      this.inFlightRuns.delete(task)
    }
  }
}
