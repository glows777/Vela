/**
 * Engine-specific `/goal` & `/loop` detectors for `codex` (read-only `node:sqlite`
 * `goals_1.sqlite` + rollout JSONL), `agy` (transcript cron + screen panel),
 * `pi` (`mode_change`), and `vela` (read-only events + live terminal records).
 */

import { join, resolve, sep } from 'node:path'
import type {
  HerdrOngoingGoal,
  HerdrOngoingGoalStatus,
  HerdrOngoingLoop,
  HerdrOngoingState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import {
  CODEX_COMPLETE_SHOWN_MS,
  CRON_RECURRING_MAX_MS,
  computeNextCronMs,
  GOAL_STALE_MS,
  normalizeGoalStatus,
  parseJsonRecord,
  parseTimestampMs,
  toFiniteInt,
} from './ongoing-cron.ts'
import { asRecord } from './parsers/normalize.ts'
import { withReadonlySqliteFile, withReadonlyVelaDb } from './sqlite-ro.ts'

// ---------------------------------------------------------------------------
// Codex (`goals_1.sqlite` read-only via `node:sqlite` + rollout JSONL)
// ---------------------------------------------------------------------------

type CodexOngoingFoldState = {
  status?: HerdrOngoingGoalStatus
  objective?: string
  atMs: number
}

export function createCodexOngoingFoldState(): CodexOngoingFoldState {
  return { atMs: 0 }
}

export function foldCodexOngoingLine(
  state: CodexOngoingFoldState,
  rawLine: string,
  fallbackNowMs: number,
): void {
  if (!rawLine.includes('thread_goal')) return
  const line = parseJsonRecord(rawLine)
  const payload = asRecord(line?.payload)
  if (payload?.type !== 'thread_goal_updated') return
  const goal = asRecord(payload.goal)
  state.status = goal?.status ? normalizeGoalStatus(goal.status) : undefined
  state.objective =
    typeof goal?.objective === 'string' ? goal.objective.trim() : undefined
  state.atMs = parseTimestampMs(line?.timestamp) ?? fallbackNowMs
}

export function resolveCodexHomeFromRollout(
  rolloutPath: string | undefined,
  envCodexHome?: string,
  homeDir?: string,
): string | null {
  if (rolloutPath) {
    const parts = resolve(rolloutPath).split(sep)
    const idx = parts.lastIndexOf('sessions')
    if (idx > 0 && parts.length - idx === 5) {
      return parts.slice(0, idx).join(sep) || sep
    }
  }
  const envHome = envCodexHome?.trim()
  if (envHome) return resolve(envHome)
  return homeDir ? join(homeDir, '.codex') : null
}

function buildGoalFromFields(
  obj: Record<string, unknown>,
  sinceMs: number,
  updatedAtMs: number,
  budgetKeys: readonly [string, string, string],
): HerdrOngoingGoal {
  const tokenBudget = toFiniteInt(obj[budgetKeys[0]])
  const tokensUsed = toFiniteInt(obj[budgetKeys[1]])
  const timeUsedSeconds = toFiniteInt(obj[budgetKeys[2]])
  return {
    objective: typeof obj.objective === 'string' ? obj.objective.trim() : '',
    status: normalizeGoalStatus(obj.status),
    sinceMs,
    updatedAtMs,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
  }
}

/**
 * Reads a Codex thread's `/goal` row strictly read-only from `<codexHome>/goals_1.sqlite`
 * using `node:sqlite`. Gracefully tolerates missing files, locked DBs, or missing tables.
 */
export function readCodexGoalFromSqlite(
  codexHome: string,
  threadId: string,
): { available: true; goal: HerdrOngoingGoal | null } | { available: false } {
  try {
    const result = withReadonlySqliteFile(
      join(codexHome, 'goals_1.sqlite'),
      (db) => {
        const row = db
          .prepare(
            'SELECT objective, status, token_budget, tokens_used, time_used_seconds, created_at_ms, updated_at_ms FROM thread_goals WHERE thread_id = ? LIMIT 1',
          )
          .get(threadId) as Record<string, unknown> | undefined
        if (!row || typeof row.status !== 'string') return null
        const sinceMs = toFiniteInt(row.created_at_ms) ?? 0
        return buildGoalFromFields(
          row,
          sinceMs,
          toFiniteInt(row.updated_at_ms) ?? sinceMs,
          ['token_budget', 'tokens_used', 'time_used_seconds'],
        )
      },
      { immutableWhenNoWal: true },
    )
    return result === undefined
      ? { available: false }
      : { available: true, goal: result }
  } catch {
    return { available: false }
  }
}

const goalWindowMs = (status: HerdrOngoingGoalStatus) =>
  status === 'complete' || status === 'met'
    ? CODEX_COMPLETE_SHOWN_MS
    : GOAL_STALE_MS

export function evaluateCodexOngoing(
  goal: HerdrOngoingGoal | null,
  nowMs: number,
): HerdrOngoingState | null {
  if (!goal) return null
  if (
    goal.updatedAtMs > 0 &&
    nowMs - goal.updatedAtMs >= goalWindowMs(goal.status)
  ) {
    return null
  }
  return {
    goal,
    blocksAutoSleep:
      goal.status === 'active' &&
      (goal.updatedAtMs <= 0 || nowMs - goal.updatedAtMs < GOAL_STALE_MS),
  }
}

// ---------------------------------------------------------------------------
// Antigravity (`agy`) Transcript Cron + Screen Task Panel Detector
// ---------------------------------------------------------------------------

type AgyCronJob = {
  taskId: string
  cron: string
  prompt: string
  atMs: number
  runs: number
  lastAtMs?: number
}

type AgyOngoingFoldState = {
  crons: Map<string, AgyCronJob>
}

export function createAgyOngoingFoldState(): AgyOngoingFoldState {
  return { crons: new Map() }
}

const AGY_STARTED_RE =
  /task id: (\S+)\s*\nTask Description: Cron: (.+?), Prompt: ([\s\S]*?)(?:\nTask logs are available at:|$)/
const AGY_CANCELLED_RE = /^Task "([^"]+)" cancelled\./m
const AGY_MSG_RE =
  /\[Message\] timestamp=(\S+) sender=(\S+) [^\n]*?content=([^\n]*)/g
const AGY_ITER_RE = /\(iteration (\d+)\)\s*$/
const AGY_RESTARTED_MARKER =
  '[Notice] All your subagents and background tasks have been stopped'
const AGY_TASK_ROW_RE = /^[●○◉◌•]\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s/
const AGY_CRON_ROW_RE = /\]\s+cron\b/i
const AGY_ROW_ENDED_RE = /\b(?:completed|cancell?ed|failed|killed|stopped)\s*$/i
const AGY_TASKS_COUNT_RE = /\b(\d+) task\(s\)/

export function foldAgyOngoingLine(
  state: AgyOngoingFoldState,
  rawLine: string,
  fallbackNowMs: number,
): void {
  if (
    !rawLine.includes('Task Description: Cron:') &&
    !rawLine.includes(' cancelled.') &&
    !rawLine.includes('sender=') &&
    !rawLine.includes('CronExpression') &&
    !rawLine.includes(AGY_RESTARTED_MARKER)
  ) {
    return
  }

  const line = parseJsonRecord(rawLine)
  if (!line) return
  const atMs =
    parseTimestampMs(line.created_at ?? line.timestamp) ?? fallbackNowMs
  const content = typeof line.content === 'string' ? line.content : ''

  const setCron = (taskId: string, cron: string, prompt: string) =>
    state.crons.set(taskId, { taskId, cron, prompt, atMs, runs: 0 })

  if (line.type === 'GENERIC' && content) {
    const started = AGY_STARTED_RE.exec(content)
    if (started?.[1] && started[2]) {
      setCron(started[1], started[2].trim(), (started[3] ?? '').trim())
    } else {
      const cancelled = AGY_CANCELLED_RE.exec(content)
      if (cancelled?.[1]) state.crons.delete(cancelled[1])
    }
    return
  }

  if (line.type === 'SYSTEM_MESSAGE' && content) {
    if (content.includes(AGY_RESTARTED_MARKER)) {
      state.crons.clear()
      return
    }
    for (const match of content.matchAll(AGY_MSG_RE)) {
      const taskId = match[2]!
      const body = match[3] ?? ''
      const job = state.crons.get(taskId)
      if (!job) continue
      if (body.startsWith('Cron schedule completed')) {
        state.crons.delete(taskId)
        continue
      }
      const iter = AGY_ITER_RE.exec(body)
      if (iter?.[1]) {
        job.runs = Number(iter[1])
        job.lastAtMs = parseTimestampMs(match[1]) ?? atMs
      }
    }
    return
  }

  const toolArgs = asRecord(line.args ?? line.input)
  if (
    typeof toolArgs?.CronExpression === 'string' &&
    toolArgs.CronExpression.trim()
  ) {
    const taskId =
      typeof line.task_id === 'string'
        ? line.task_id
        : typeof line.id === 'string'
          ? line.id
          : `schedule-${atMs}`
    setCron(
      taskId,
      toolArgs.CronExpression.trim(),
      typeof toolArgs.Prompt === 'string' ? toolArgs.Prompt.trim() : '',
    )
  }
}

/** Parses Antigravity's visible task panel for active running cron jobs. */
export function parseAgyScreenCrons(screen: string): {
  count: number
  known: boolean
} {
  let rows = 0
  let crons = 0
  let declaredTasks = -1
  let hasFooter = false

  for (const raw of stripAnsi(screen, 'screen').split(/\r?\n/)) {
    const line = raw.replace(/[│┃║]/g, '').trim()
    if (!line) continue
    if (AGY_TASK_ROW_RE.test(line)) {
      rows += 1
      if (AGY_CRON_ROW_RE.test(line) && !AGY_ROW_ENDED_RE.test(line)) {
        crons += 1
      }
      continue
    }
    if (line.startsWith('? for shortcuts')) hasFooter = true
    const m = AGY_TASKS_COUNT_RE.exec(line)
    if (m?.[1]) declaredTasks = Number(m[1])
  }

  if (declaredTasks >= 0 && declaredTasks > rows) {
    return { count: 0, known: false }
  }
  if (rows > 0) return { count: crons, known: true }
  return { count: 0, known: hasFooter && declaredTasks < 0 }
}

export function evaluateAgyOngoing(
  state: AgyOngoingFoldState,
  screenCheck: { count: number; known: boolean },
  nowMs: number,
): HerdrOngoingState | null {
  const ordered = [...state.crons.values()].sort((a, b) =>
    a.atMs !== b.atMs ? a.atMs - b.atMs : a.taskId.localeCompare(b.taskId),
  )
  const live = screenCheck.known
    ? screenCheck.count > 0
      ? ordered.slice(Math.max(0, ordered.length - screenCheck.count))
      : []
    : ordered.filter((job) => nowMs - job.atMs < CRON_RECURRING_MAX_MS)

  let picked: AgyCronJob | undefined
  let pickedNext: number | null = null
  for (const job of live) {
    const next = computeNextCronMs(job.cron, nowMs)
    if (
      !picked ||
      (next !== null && (pickedNext === null || next < pickedNext))
    ) {
      picked = job
      pickedNext = next
    }
  }
  if (!picked) return null

  return {
    loop: {
      prompt: picked.prompt,
      cron: picked.cron,
      ...(pickedNext !== null ? { nextAtMs: pickedNext } : {}),
      ...(picked.runs > 0 ? { runs: picked.runs } : {}),
      sinceMs: picked.atMs,
      ...(picked.lastAtMs !== undefined ? { lastAtMs: picked.lastAtMs } : {}),
    },
    blocksAutoSleep: true,
  }
}

// ---------------------------------------------------------------------------
// `pi` & `vela` (`mode_change` + scheduled loop markers / terminal records)
// ---------------------------------------------------------------------------

type PiOngoingFoldState = {
  mode?: string
  goal?: HerdrOngoingGoal
  loop?: HerdrOngoingLoop
}

export function createPiOngoingFoldState(): PiOngoingFoldState {
  return {}
}

function buildPiLoop(
  obj: Record<string, unknown>,
  sinceMs: number,
  cronRefMs: number,
): HerdrOngoingLoop {
  const cron =
    typeof obj.cron === 'string' && obj.cron.trim()
      ? obj.cron.trim()
      : undefined
  const everySeconds = toFiniteInt(obj.everySeconds)
  const nextAtMs =
    parseTimestampMs(obj.nextAtMs) ??
    (cron ? (computeNextCronMs(cron, cronRefMs) ?? undefined) : undefined)
  return {
    prompt: typeof obj.prompt === 'string' ? obj.prompt.trim() : '',
    ...(everySeconds !== undefined ? { everySeconds } : {}),
    ...(cron ? { cron } : {}),
    ...(nextAtMs !== undefined ? { nextAtMs } : {}),
    sinceMs,
  }
}

function applyPiModeChange(
  state: PiOngoingFoldState,
  mode: unknown,
  data: Record<string, unknown> | null,
  atMs: number,
): void {
  state.mode = typeof mode === 'string' ? mode : undefined
  const goalObj = asRecord(data?.goal)
  const loopObj = asRecord(data?.loop)

  if (goalObj) {
    const rawUpdated = parseTimestampMs(goalObj.updatedAt)
    state.goal = buildGoalFromFields(
      goalObj,
      parseTimestampMs(goalObj.createdAt) ?? atMs,
      rawUpdated !== null && rawUpdated > atMs ? rawUpdated : atMs,
      ['tokenBudget', 'tokensUsed', 'timeUsedSeconds'],
    )
  } else if (state.goal && state.mode !== 'goal') {
    state.goal = {
      ...state.goal,
      status: state.goal.status === 'active' ? 'paused' : state.goal.status,
      updatedAtMs: atMs,
    }
  }

  if (loopObj) {
    state.loop =
      loopObj.active !== false && state.mode === 'loop'
        ? buildPiLoop(loopObj, parseTimestampMs(loopObj.sinceMs) ?? atMs, atMs)
        : undefined
  } else if (state.loop && state.mode !== 'loop') {
    state.loop = undefined
  }
}

export function foldPiOngoingLine(
  state: PiOngoingFoldState,
  rawLine: string,
  fallbackNowMs: number,
): void {
  if (!rawLine.includes('mode_change') && !rawLine.includes('loop_schedule')) {
    return
  }
  const line = parseJsonRecord(rawLine)
  if (line?.type === 'mode_change') {
    applyPiModeChange(
      state,
      line.mode,
      asRecord(line.data),
      parseTimestampMs(line.timestamp) ?? fallbackNowMs,
    )
  }
}

export function evaluatePiOngoing(
  state: PiOngoingFoldState,
  nowMs: number,
): HerdrOngoingState | null {
  let goal: HerdrOngoingGoal | undefined
  let goalBlocks = false
  if (
    state.goal &&
    nowMs - state.goal.updatedAtMs < goalWindowMs(state.goal.status)
  ) {
    goal = state.goal
    goalBlocks =
      state.mode === 'goal' &&
      state.goal.status === 'active' &&
      nowMs - state.goal.updatedAtMs < GOAL_STALE_MS
  }
  const loop =
    state.loop && nowMs - state.loop.sinceMs < CRON_RECURRING_MAX_MS
      ? state.loop
      : undefined
  if (!goal && !loop) return null
  return {
    ...(goal ? { goal } : {}),
    ...(loop ? { loop } : {}),
    blocksAutoSleep: goalBlocks || Boolean(loop),
  }
}

export function readVelaSessionEvents(
  agentDir: string,
  sessionId: string,
): Array<{ type: string; payloadJson: string; createdAt: string }> {
  try {
    return (
      withReadonlyVelaDb(agentDir, (db) => {
        const rows = db
          .prepare(
            "SELECT type, payload_json, created_at FROM events WHERE session_id = ? AND type IN ('mode_change', 'loop_scheduled', 'cron_scheduled', 'loop_cancelled', 'cron_cancelled') ORDER BY seq ASC",
          )
          .all(sessionId) as Array<Record<string, unknown>>
        return rows
          .filter((r) => typeof r.type === 'string')
          .map((r) => ({
            type: r.type as string,
            payloadJson:
              typeof r.payload_json === 'string' ? r.payload_json : '{}',
            createdAt: typeof r.created_at === 'string' ? r.created_at : '',
          }))
      }) ?? []
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error(
        `[HerdrOngoingService] Failed reading Vela events for session ${sessionId}:`,
        error,
      )
    }
    return []
  }
}

const VELA_ACTIVE_RECORD_STATES = new Set([
  'working',
  'running',
  'scheduled',
  'active',
])

/**
 * Inspects `vela` session events/records (from read-only `vela.db` events or
 * live `herdr-core` terminal records) for active `/goal`, `mode_change`, or
 * scheduled `/loop` markers without writing to or altering `vela.db`.
 */
export function evaluateVelaOngoing(input: {
  events?: ReadonlyArray<{
    type: string
    payloadJson: string
    createdAt: string
  }>
  terminal?: Pick<HerdrTerminal, 'records'>
  nowMs: number
}): HerdrOngoingState | null {
  const piState = createPiOngoingFoldState()
  for (const ev of input.events ?? []) {
    const atMs = parseTimestampMs(ev.createdAt) ?? input.nowMs
    if (ev.type === 'loop_cancelled' || ev.type === 'cron_cancelled') {
      piState.loop = undefined
      continue
    }
    const rec = parseJsonRecord(ev.payloadJson)
    if (!rec) continue
    if (ev.type === 'mode_change') {
      applyPiModeChange(piState, rec.mode, asRecord(rec.data) ?? rec, atMs)
    } else if (ev.type === 'loop_scheduled' || ev.type === 'cron_scheduled') {
      piState.loop = buildPiLoop(rec, atMs, input.nowMs)
    }
  }

  const fromEvents = evaluatePiOngoing(piState, input.nowMs)
  if (fromEvents) return fromEvents

  for (const [id, record] of Object.entries(input.terminal?.records ?? {})) {
    if (!VELA_ACTIVE_RECORD_STATES.has(record.state?.toLowerCase() ?? '')) {
      continue
    }
    const label =
      `${id} ${record.title ?? ''} ${record.msg ?? ''}`.toLowerCase()
    if (/\b(?:loop|cron|schedule|goal)\b/.test(label)) {
      return {
        loop: {
          prompt: record.msg?.trim() || record.title?.trim() || id,
          sinceMs: input.nowMs,
        },
        blocksAutoSleep: true,
      }
    }
  }
  return null
}
