/**
 * Standard 5-field Cron scheduler, GitHub Webhook trigger matcher, and
 * quiet-completion (`no_reply_needed` / empty / `(no output)`) gate for
 * Vela Projects v3 Routines.
 *
 * - Pure JS 5-field cron (`minute hour day-of-month month day-of-week`) with
 *   optional IANA timezone support and minute-slot deduplication.
 * - `unref()`ed scheduler timer with clean `dispose()` (`leaks=0`).
 * - Recognizes empty `no_reply_needed` completions and legacy `(no output)`
 *   sentinels, marks run records `silent: true`, and suppresses notifications.
 */

import { randomUUID } from 'node:crypto'
import type {
  ProjectGitHubWebhookEvent,
  ProjectRecord,
  ProjectRoutine,
  ProjectRoutineRunRecord,
  ProjectRoutineTrigger,
} from '../../shared/projects.ts'
import { matchesCronSchedule, parseCronExpression } from './cron.ts'
import type { ProjectStore } from './store.ts'
import { truncateHeadTail } from './truncation.ts'

export { matchesCronSchedule, parseCronExpression }

const DEFAULT_CRON_POLL_INTERVAL_MS = 30_000
const MAX_RECENT_RUN_RECORDS = 100
const ROUTINE_SUMMARY_MAX_CHARS = 400

// Conservative exact-sentinel check so real prose mentioning "no output" is never suppressed.
const NO_OUTPUT_SENTINEL_RE =
  /^(?:`?(?:\(no\s+output\)|\[no\s+output\]|no_output)`?\.?)$/i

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
  alreadyPostedToChannel?: boolean
}

type FinalizeRoutineRunInput = {
  triggerKind: 'cron' | 'webhook' | 'manual'
  startedAt?: number
  finishedAt?: number
  output?: string | null
  error?: string
  threadId?: string
  terminalAddress?: string
  alreadyPostedToChannel?: boolean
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
  private readonly runningRoutineKeys = new Set<string>()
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
    this.runningRoutineKeys.clear()
  }

  /** Evaluates all enabled 5-field cron routines at `date` (deduped per minute slot). */
  async tick(date = new Date(this.now())): Promise<ProjectRoutineRunRecord[]> {
    if (this.disposed || !this.executor) return []
    return this.dispatchActiveRoutines('cron', async (project, routine) => {
      if (routine.trigger.kind !== 'cron') return null
      const schedule = parseCronExpression(routine.trigger.expression)
      const match = matchesCronSchedule(
        schedule,
        date,
        routine.trigger.timezone,
      )
      if (!match.matched) return null
      const key = `${project.slug}:${routine.id}`
      if (this.runningRoutineKeys.has(key)) return null
      if (this.lastFiredMinuteByRoutine.get(key) === match.minuteKey)
        return null
      this.lastFiredMinuteByRoutine.set(key, match.minuteKey)
      return this.executeRoutineInternal(project, routine, 'cron')
    })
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
    return this.dispatchActiveRoutines('webhook', async (project, routine) => {
      if (routine.trigger.kind !== 'webhook') return null
      if (!matchesGitHubWebhookTrigger(routine.trigger, event)) return null
      return this.executeRoutineInternal(project, routine, 'webhook', event)
    })
  }

  private async dispatchActiveRoutines(
    kind: 'cron' | 'webhook',
    runRoutine: (
      project: ProjectRecord,
      routine: ProjectRoutine,
    ) => Promise<ProjectRoutineRunRecord | null>,
  ): Promise<ProjectRoutineRunRecord[]> {
    const projects = await this.store.listProjects({ includeArchived: false })
    const records: ProjectRoutineRunRecord[] = []
    const reportError = (cause: unknown) => {
      this.onError?.(cause instanceof Error ? cause : new Error(String(cause)))
    }

    for (const project of projects) {
      if (this.disposed) break
      let routines: ProjectRoutine[]
      try {
        routines = await this.store.listRoutines(project.slug)
      } catch (cause) {
        reportError(cause)
        continue
      }
      for (const routine of routines) {
        if (this.disposed) break
        if (!routine.enabled || routine.trigger.kind !== kind) continue
        try {
          const rec = await runRoutine(project, routine)
          if (rec) records.push(rec)
        } catch (cause) {
          reportError(cause)
        }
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
    input: FinalizeRoutineRunInput,
  ): Promise<ProjectRoutineRunRecord> {
    const { project, routine } = await this.requireProjectRoutine(
      slug,
      routineId,
    )
    return await this.finalizeRoutineRun(project, routine, input)
  }

  private async finalizeRoutineRun(
    project: ProjectRecord,
    routine: ProjectRoutine,
    input: FinalizeRoutineRunInput,
  ): Promise<ProjectRoutineRunRecord> {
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

    // Atomically patch ONLY lastRun metadata on the live record inside `.project-<slug>.lock`
    // so concurrent edits (`enabled: false`, `prompt`, `trigger`) are never clobbered,
    // and mid-run routine/project deletions skip cleanly without crashing.
    let updatedRoutine: ProjectRoutine | null = null
    try {
      updatedRoutine = await this.store.mutateRoutines(
        project.slug,
        (existing) => {
          const idx = existing.findIndex((item) => item.id === routine.id)
          if (idx < 0) return { result: null }
          const cur = existing[idx]!
          const patched: ProjectRoutine = {
            ...cur,
            lastRunAt: finishedAt,
            lastRunStatus: status,
            lastRunSummary: summary,
            updatedAt: Math.max(finishedAt, cur.updatedAt + 1),
          }
          const next = [...existing]
          next[idx] = patched
          return { next, result: patched }
        },
      )
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause)
      if (!msg.includes(`Project "${project.slug}" does not exist`)) {
        throw cause
      }
    }

    this.recentRuns.push(record)
    if (this.recentRuns.length > MAX_RECENT_RUN_RECORDS) {
      this.recentRuns.splice(0, this.recentRuns.length - MAX_RECENT_RUN_RECORDS)
    }

    this.onRunRecorded?.(record)
    if (
      !record.silent &&
      !(record.status === 'ok' && input.alreadyPostedToChannel === true) &&
      this.onNonSilentRun
    ) {
      await this.onNonSilentRun(project, updatedRoutine ?? routine, record)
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
    const runKey = `${project.slug}:${routine.id}`
    this.runningRoutineKeys.add(runKey)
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
        return await this.finalizeRoutineRun(project, routine, {
          triggerKind,
          startedAt,
          finishedAt: this.now(),
          output: normalized.output,
          threadId: normalized.threadId,
          terminalAddress: normalized.terminalAddress,
          ...(normalized.alreadyPostedToChannel !== undefined
            ? { alreadyPostedToChannel: normalized.alreadyPostedToChannel }
            : {}),
        })
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        const meta =
          cause && typeof cause === 'object'
            ? (cause as { threadId?: unknown; terminalAddress?: unknown })
            : undefined
        const threadId =
          typeof meta?.threadId === 'string' ? meta.threadId : undefined
        const terminalAddress =
          typeof meta?.terminalAddress === 'string'
            ? meta.terminalAddress
            : undefined
        return await this.finalizeRoutineRun(project, routine, {
          triggerKind,
          startedAt,
          finishedAt: this.now(),
          error: message,
          ...(threadId ? { threadId } : {}),
          ...(terminalAddress ? { terminalAddress } : {}),
        })
      }
    })()

    this.inFlightRuns.add(task)
    try {
      return await task
    } finally {
      this.inFlightRuns.delete(task)
      this.runningRoutineKeys.delete(runKey)
    }
  }
}
