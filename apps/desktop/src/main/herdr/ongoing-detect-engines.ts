/**
 * Engine-specific `/goal` & `/loop` detectors for `codex` (read-only `node:sqlite`
 * `goals_1.sqlite` + rollout JSONL), `agy` (transcript cron + screen panel),
 * `pi` (`mode_change`), and `vela` (read-only events + live terminal records).
 */

import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type {
  HerdrOngoingGoal,
  HerdrOngoingGoalStatus,
  HerdrOngoingLoop,
  HerdrOngoingState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import {
  asObj,
  CODEX_COMPLETE_SHOWN_MS,
  CRON_RECURRING_MAX_MS,
  computeNextCronMs,
  GOAL_STALE_MS,
  normalizeGoalStatus,
  parseTimestampMs,
  toFiniteInt,
} from './ongoing-cron.ts'

// ---------------------------------------------------------------------------
// Codex (`goals_1.sqlite` read-only via `node:sqlite` + rollout JSONL)
// ---------------------------------------------------------------------------

export type CodexOngoingFoldState = {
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
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return
  }
  const line = asObj(parsed)
  const payload = asObj(line?.payload)
  if (payload?.type !== 'thread_goal_updated') return
  const goal = asObj(payload.goal)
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
    const abs = resolve(rolloutPath)
    const parts = abs.split(sep)
    const idx = parts.lastIndexOf('sessions')
    if (idx > 0 && parts.length - idx === 5) {
      return parts.slice(0, idx).join(sep) || sep
    }
  }
  const envHome = envCodexHome?.trim()
  if (envHome) return resolve(envHome)
  if (homeDir) return join(homeDir, '.codex')
  return null
}

/**
 * Reads a Codex thread's `/goal` row strictly read-only from `<codexHome>/goals_1.sqlite`
 * using `node:sqlite` (`DatabaseSync` with `{ readOnly: true }`). Gracefully tolerates
 * missing files, locked DBs, or missing tables (`available: false`).
 */
export function readCodexGoalFromSqlite(
  codexHome: string,
  threadId: string,
): { available: true; goal: HerdrOngoingGoal | null } | { available: false } {
  const dbPath = join(codexHome, 'goals_1.sqlite')
  if (!existsSync(dbPath)) return { available: false }

  const hasWalSidecars =
    existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`)
  let db: DatabaseSync | undefined
  try {
    if (!hasWalSidecars) {
      const uri = pathToFileURL(resolve(dbPath))
      uri.searchParams.set('mode', 'ro')
      uri.searchParams.set('immutable', '1')
      db = new DatabaseSync(uri, { readOnly: true })
    } else {
      db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1500;')
      } catch {
        // Ignore pragma restrictions on read-only handles.
      }
    }
    const stmt = db.prepare(
      'SELECT objective, status, token_budget, tokens_used, time_used_seconds, created_at_ms, updated_at_ms FROM thread_goals WHERE thread_id = ? LIMIT 1',
    )
    const row = stmt.get(threadId) as Record<string, unknown> | undefined
    if (!row || typeof row.status !== 'string') {
      return { available: true, goal: null }
    }
    const status = normalizeGoalStatus(row.status)
    const objective =
      typeof row.objective === 'string' ? row.objective.trim() : ''
    const sinceMs = toFiniteInt(row.created_at_ms) ?? 0
    const updatedAtMs = toFiniteInt(row.updated_at_ms) ?? sinceMs
    const tokenBudget = toFiniteInt(row.token_budget)
    const tokensUsed = toFiniteInt(row.tokens_used)
    const timeUsedSeconds = toFiniteInt(row.time_used_seconds)
    return {
      available: true,
      goal: {
        objective,
        status,
        sinceMs,
        updatedAtMs,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        ...(tokensUsed !== undefined ? { tokensUsed } : {}),
        ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
      },
    }
  } catch {
    return { available: false }
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
  }
}

export function evaluateCodexOngoing(
  goal: HerdrOngoingGoal | null,
  nowMs: number,
): HerdrOngoingState | null {
  if (!goal) return null
  const windowMs =
    goal.status === 'complete' ? CODEX_COMPLETE_SHOWN_MS : GOAL_STALE_MS
  if (goal.updatedAtMs > 0 && nowMs - goal.updatedAtMs >= windowMs) return null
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

export type AgyOngoingFoldState = {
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

  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return
  }
  const line = asObj(parsed)
  if (!line) return
  const atMs =
    parseTimestampMs(line.created_at ?? line.timestamp) ?? fallbackNowMs
  const content = typeof line.content === 'string' ? line.content : ''

  if (line.type === 'GENERIC' && content) {
    const started = AGY_STARTED_RE.exec(content)
    if (started?.[1] && started[2]) {
      state.crons.set(started[1], {
        taskId: started[1],
        cron: started[2].trim(),
        prompt: (started[3] ?? '').trim(),
        atMs,
        runs: 0,
      })
      return
    }
    const cancelled = AGY_CANCELLED_RE.exec(content)
    if (cancelled?.[1]) {
      state.crons.delete(cancelled[1])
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

  const toolArgs = asObj(line.args ?? line.input)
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
    state.crons.set(taskId, {
      taskId,
      cron: toolArgs.CronExpression.trim(),
      prompt: typeof toolArgs.Prompt === 'string' ? toolArgs.Prompt.trim() : '',
      atMs,
      runs: 0,
    })
  }
}

/** Parses Antigravity's visible task panel for active running cron jobs. */
export function parseAgyScreenCrons(screen: string): {
  count: number
  known: boolean
} {
  const plain = stripAnsi(screen, 'screen')
  let rows = 0
  let crons = 0
  let declaredTasks = -1
  let hasFooter = false

  for (const raw of plain.split(/\r?\n/)) {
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
  if (hasFooter && declaredTasks < 0) return { count: 0, known: true }
  return { count: 0, known: false }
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

export type PiOngoingFoldState = {
  mode?: string
  goal?: HerdrOngoingGoal
  loop?: HerdrOngoingLoop
}

export function createPiOngoingFoldState(): PiOngoingFoldState {
  return {}
}

export function foldPiOngoingLine(
  state: PiOngoingFoldState,
  rawLine: string,
  fallbackNowMs: number,
): void {
  if (!rawLine.includes('mode_change') && !rawLine.includes('loop_schedule')) {
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return
  }
  const line = asObj(parsed)
  if (!line) return
  const atMs = parseTimestampMs(line.timestamp) ?? fallbackNowMs

  if (line.type === 'mode_change') {
    state.mode = typeof line.mode === 'string' ? line.mode : undefined
    const data = asObj(line.data)
    const goalObj = asObj(data?.goal)
    const loopObj = asObj(data?.loop)

    if (goalObj) {
      const sinceMs = parseTimestampMs(goalObj.createdAt) ?? atMs
      const rawUpdated = parseTimestampMs(goalObj.updatedAt)
      const updatedAtMs =
        rawUpdated !== null && rawUpdated > atMs ? rawUpdated : atMs
      const tokenBudget = toFiniteInt(goalObj.tokenBudget)
      const tokensUsed = toFiniteInt(goalObj.tokensUsed)
      const timeUsedSeconds = toFiniteInt(goalObj.timeUsedSeconds)
      state.goal = {
        objective:
          typeof goalObj.objective === 'string' ? goalObj.objective.trim() : '',
        status: normalizeGoalStatus(goalObj.status),
        sinceMs,
        updatedAtMs,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        ...(tokensUsed !== undefined ? { tokensUsed } : {}),
        ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
      }
    } else if (state.goal && state.mode !== 'goal') {
      state.goal = {
        ...state.goal,
        status: state.goal.status === 'active' ? 'paused' : state.goal.status,
        updatedAtMs: atMs,
      }
    }

    if (loopObj) {
      const active = loopObj.active !== false && state.mode === 'loop'
      if (!active) {
        state.loop = undefined
      } else {
        const cron =
          typeof loopObj.cron === 'string' && loopObj.cron.trim()
            ? loopObj.cron.trim()
            : undefined
        const everySeconds = toFiniteInt(loopObj.everySeconds)
        const nextAtMs =
          parseTimestampMs(loopObj.nextAtMs) ??
          (cron ? (computeNextCronMs(cron, atMs) ?? undefined) : undefined)
        state.loop = {
          prompt:
            typeof loopObj.prompt === 'string' ? loopObj.prompt.trim() : '',
          ...(everySeconds !== undefined ? { everySeconds } : {}),
          ...(cron ? { cron } : {}),
          ...(nextAtMs !== undefined ? { nextAtMs } : {}),
          sinceMs: parseTimestampMs(loopObj.sinceMs) ?? atMs,
        }
      }
    } else if (state.loop && state.mode !== 'loop') {
      state.loop = undefined
    }
  }
}

export function evaluatePiOngoing(
  state: PiOngoingFoldState,
  nowMs: number,
): HerdrOngoingState | null {
  let goal: HerdrOngoingGoal | undefined
  let goalBlocks = false
  if (state.goal) {
    const windowMs =
      state.goal.status === 'complete' || state.goal.status === 'met'
        ? CODEX_COMPLETE_SHOWN_MS
        : GOAL_STALE_MS
    if (nowMs - state.goal.updatedAtMs < windowMs) {
      goal = state.goal
      goalBlocks =
        state.mode === 'goal' &&
        state.goal.status === 'active' &&
        nowMs - state.goal.updatedAtMs < GOAL_STALE_MS
    }
  }
  let loop: HerdrOngoingLoop | undefined
  let loopBlocks = false
  if (state.loop && nowMs - state.loop.sinceMs < CRON_RECURRING_MAX_MS) {
    loop = state.loop
    loopBlocks = true
  }
  if (!goal && !loop) return null
  return {
    ...(goal ? { goal } : {}),
    ...(loop ? { loop } : {}),
    blocksAutoSleep: goalBlocks || loopBlocks,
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
    if (ev.type === 'mode_change') {
      let payload: unknown
      try {
        payload = JSON.parse(ev.payloadJson)
      } catch {
        continue
      }
      const rec = asObj(payload)
      if (!rec) continue
      const synthesized = JSON.stringify({
        type: 'mode_change',
        timestamp: atMs,
        mode: rec.mode,
        data: rec.data ?? rec,
      })
      foldPiOngoingLine(piState, synthesized, atMs)
    } else if (ev.type === 'loop_scheduled' || ev.type === 'cron_scheduled') {
      let payload: unknown
      try {
        payload = JSON.parse(ev.payloadJson)
      } catch {
        continue
      }
      const rec = asObj(payload)
      if (!rec) continue
      const cron =
        typeof rec.cron === 'string' && rec.cron.trim()
          ? rec.cron.trim()
          : undefined
      const everySeconds = toFiniteInt(rec.everySeconds)
      const nextAtMs =
        parseTimestampMs(rec.nextAtMs) ??
        (cron ? (computeNextCronMs(cron, input.nowMs) ?? undefined) : undefined)
      piState.loop = {
        prompt: typeof rec.prompt === 'string' ? rec.prompt.trim() : '',
        ...(everySeconds !== undefined ? { everySeconds } : {}),
        ...(cron ? { cron } : {}),
        ...(nextAtMs !== undefined ? { nextAtMs } : {}),
        sinceMs: atMs,
      }
    } else if (ev.type === 'loop_cancelled' || ev.type === 'cron_cancelled') {
      piState.loop = undefined
    }
  }

  const fromEvents = evaluatePiOngoing(piState, input.nowMs)
  if (fromEvents) return fromEvents

  for (const [id, record] of Object.entries(input.terminal?.records ?? {})) {
    const state = record.state?.toLowerCase() ?? ''
    if (!VELA_ACTIVE_RECORD_STATES.has(state)) continue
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
