/**
 * Claude Code `/goal` & `/loop` incremental fold detector plus barrel exports
 * for all cross-engine ongoing work detectors (`claude`, `codex`, `agy`, `pi`,
 * `vela`) and POSIX cron math.
 */

import type {
  HerdrOngoingGoal,
  HerdrOngoingGoalCheck,
  HerdrOngoingLoop,
  HerdrOngoingState,
} from '../../shared/herdr.ts'
import {
  asObj,
  CRON_ONE_SHOT_MAX_MS,
  CRON_RECURRING_MAX_MS,
  computeNextCronMs,
  contentText,
  GOAL_ENDED_SHOWN_MS,
  GOAL_STALE_MS,
  LOOP_ROUND_MAX_MS,
  MAX_ONGOING_LINE_BYTES,
  parseTimestampMs,
  WAKEUP_MAX_MS,
  WAKEUP_SLACK_MS,
} from './ongoing-cron.ts'

export { computeNextCronMs } from './ongoing-cron.ts'
export {
  type AgyOngoingFoldState,
  type CodexOngoingFoldState,
  createAgyOngoingFoldState,
  createCodexOngoingFoldState,
  createPiOngoingFoldState,
  evaluateAgyOngoing,
  evaluateCodexOngoing,
  evaluatePiOngoing,
  evaluateVelaOngoing,
  foldAgyOngoingLine,
  foldCodexOngoingLine,
  foldPiOngoingLine,
  type PiOngoingFoldState,
  parseAgyScreenCrons,
  readCodexGoalFromSqlite,
  resolveCodexHomeFromRollout,
} from './ongoing-detect-engines.ts'

type ClaudeCronJob = {
  atMs: number
  recurring: boolean
  cron?: string
  prompt?: string
}

type ClaudePendingCall = {
  name: 'ScheduleWakeup' | 'CronCreate' | 'CronDelete'
  atMs: number
  jobId?: string
  cron?: string
  prompt?: string
}

export type ClaudeOngoingFoldState = {
  goal?: string
  goalAtMs: number
  goalSinceMs?: number
  goalChecks: HerdrOngoingGoalCheck[]
  goalCount: number
  goalEnded?: HerdrOngoingGoal
  promptAtMs: number
  wakeupDueMs?: number
  wakeupCallId?: string
  wakeupPrompt: string
  wakeupEverySec?: number
  wakeupRuns: number
  wakeupSinceMs?: number
  wakeupLastMs?: number
  crons: Map<string, ClaudeCronJob>
  pending: Map<string, ClaudePendingCall>
}

export function createClaudeOngoingFoldState(): ClaudeOngoingFoldState {
  return {
    goalAtMs: 0,
    goalChecks: [],
    goalCount: 0,
    promptAtMs: 0,
    wakeupPrompt: '',
    wakeupRuns: 0,
    crons: new Map(),
    pending: new Map(),
  }
}

const CLAUDE_CRON_SCHEDULED_RE =
  /Scheduled (recurring job|one-shot task) ([^\s(]+)/

/**
 * Byte-or-string fast pre-filter run before UTF-8 decoding / `JSON.parse` on Claude
 * JSONL transcript lines. Skips >2 MiB lines and non-pending `"tool_result"` lines
 * (which carry top-level `"type":"user"` and can contain arbitrary multi-MB file contents).
 */
export function shouldParseClaudeOngoingLine(
  raw: string | Buffer,
  pending: ReadonlyMap<string, unknown>,
): boolean {
  if (raw.length === 0 || raw.length > MAX_ONGOING_LINE_BYTES) return false

  const isToolResult =
    raw.includes('"type":"tool_result"') ||
    raw.includes('"type": "tool_result"')
  if (
    isToolResult &&
    !raw.includes('"type":"assistant"') &&
    !raw.includes('"type": "assistant"') &&
    !raw.includes('"type":"attachment"') &&
    !raw.includes('"type": "attachment"')
  ) {
    if (pending.size === 0) return false
    for (const id of pending.keys()) {
      if (raw.includes(id)) return true
    }
    return false
  }

  return (
    raw.includes('"goal_status"') ||
    raw.includes('"session_cron_carry"') ||
    raw.includes('"ScheduleWakeup"') ||
    raw.includes('"CronCreate"') ||
    raw.includes('"CronDelete"') ||
    raw.includes('"type":"user"') ||
    raw.includes('"type": "user"')
  )
}

export function foldClaudeOngoingLine(
  state: ClaudeOngoingFoldState,
  rawLine: string,
  fallbackNowMs: number,
): void {
  if (!shouldParseClaudeOngoingLine(rawLine, state.pending)) {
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
  const type = line.type

  if (type === 'user' && line.isMeta !== true) {
    const msg = asObj(line.message)
    const text = contentText(msg?.content).trim()
    if (text && !text.startsWith('<')) {
      state.promptAtMs = atMs
    }
  }

  const attachment = asObj(line.attachment)
  if (type === 'attachment' && attachment?.type === 'goal_status') {
    const condition =
      typeof attachment.condition === 'string'
        ? attachment.condition.trim()
        : ''
    const reason =
      typeof attachment.reason === 'string' ? attachment.reason.trim() : ''
    const met = attachment.met === true
    const failed = attachment.failed === true
    const sentinel = attachment.sentinel === true

    if (met || failed || !condition) {
      state.goalEnded = undefined
      if (condition && !sentinel) {
        const same = state.goal === condition
        state.goalEnded = {
          objective: condition,
          status: failed ? 'failed' : 'met',
          sinceMs: same && state.goalSinceMs ? state.goalSinceMs : atMs,
          updatedAtMs: atMs,
          checks: same ? state.goalCount + 1 : 1,
          lastCheck: { atMs, met, reason },
        }
      }
      state.goal = undefined
    } else {
      if (state.goal !== condition) {
        state.goalSinceMs = atMs
        state.goalChecks = []
        state.goalCount = 0
      }
      state.goal = condition
      state.goalEnded = undefined
      if (!sentinel) {
        state.goalCount += 1
        state.goalChecks.push({ atMs, met: false, reason })
        if (state.goalChecks.length > 5) {
          state.goalChecks.splice(0, state.goalChecks.length - 5)
        }
      }
    }
    state.goalAtMs = atMs
    return
  }

  if (type === 'attachment' && attachment?.type === 'session_cron_carry') {
    state.crons.clear()
    const tasks = Array.isArray(attachment.tasks) ? attachment.tasks : []
    for (const item of tasks) {
      const task = asObj(item)
      const id = typeof task?.id === 'string' ? task.id : ''
      if (!id) continue
      const createdAt = parseTimestampMs(task?.createdAt) ?? atMs
      const cron = typeof task?.cron === 'string' ? task.cron : undefined
      const prompt = typeof task?.prompt === 'string' ? task.prompt : undefined
      state.crons.set(id, {
        atMs: createdAt,
        recurring: task?.recurring === true,
        ...(cron ? { cron } : {}),
        ...(prompt ? { prompt } : {}),
      })
    }
    const wakeup = asObj(attachment.wakeup)
    state.wakeupDueMs = parseTimestampMs(wakeup?.scheduledFor) ?? undefined
    state.wakeupCallId = undefined
    return
  }

  const message = asObj(line.message)
  const content = Array.isArray(message?.content) ? message.content : null
  if (!content) return

  for (const item of content) {
    const block = asObj(item)
    if (!block) continue
    if (block.type === 'tool_use' && typeof block.id === 'string') {
      const input = asObj(block.input)
      const name = block.name
      if (name === 'ScheduleWakeup') {
        if (input?.stop === true) {
          state.wakeupDueMs = undefined
          state.wakeupCallId = undefined
        } else {
          const rawDelay = Number(input?.delaySeconds)
          const delaySec = Number.isFinite(rawDelay) ? rawDelay : 0
          const waitMs = Math.min(Math.max(delaySec, 60) * 1000, WAKEUP_MAX_MS)
          if (
            state.wakeupDueMs === undefined ||
            atMs > state.wakeupDueMs + LOOP_ROUND_MAX_MS ||
            state.wakeupRuns === 0
          ) {
            state.wakeupRuns = 0
            state.wakeupSinceMs = atMs
          }
          state.wakeupRuns += 1
          state.wakeupLastMs = atMs
          state.wakeupEverySec = Math.round(waitMs / 1000)
          if (typeof input?.prompt === 'string') {
            state.wakeupPrompt = input.prompt
          }
          state.wakeupDueMs = atMs + waitMs
          state.wakeupCallId = block.id
        }
        state.pending.set(block.id, { name: 'ScheduleWakeup', atMs })
      } else if (name === 'CronCreate') {
        state.pending.set(block.id, {
          name: 'CronCreate',
          atMs,
          ...(typeof input?.cron === 'string' && input.cron
            ? { cron: input.cron }
            : {}),
          ...(typeof input?.prompt === 'string' && input.prompt
            ? { prompt: input.prompt }
            : {}),
        })
      } else if (name === 'CronDelete' && typeof input?.id === 'string') {
        state.pending.set(block.id, {
          name: 'CronDelete',
          atMs,
          jobId: input.id,
        })
      }
      continue
    }

    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const call = state.pending.get(block.tool_use_id)
      if (!call) continue
      state.pending.delete(block.tool_use_id)
      const failed = block.is_error === true
      if (call.name === 'ScheduleWakeup') {
        if (failed && state.wakeupCallId === block.tool_use_id) {
          state.wakeupDueMs = undefined
          state.wakeupCallId = undefined
        }
      } else if (call.name === 'CronCreate' && !failed) {
        const match = CLAUDE_CRON_SCHEDULED_RE.exec(contentText(block.content))
        if (match?.[2]) {
          const jobId = match[2].replace(/\.$/, '')
          state.crons.set(jobId, {
            atMs: call.atMs,
            recurring: match[1] === 'recurring job',
            ...(call.cron ? { cron: call.cron } : {}),
            ...(call.prompt ? { prompt: call.prompt } : {}),
          })
        }
      } else if (call.name === 'CronDelete' && !failed && call.jobId) {
        state.crons.delete(call.jobId)
      }
    }
  }
}

export function evaluateClaudeOngoing(
  state: ClaudeOngoingFoldState,
  nowMs: number,
): HerdrOngoingState | null {
  let goal: HerdrOngoingGoal | undefined
  let goalBlocks = false
  if (state.goal && nowMs - state.goalAtMs < GOAL_STALE_MS) {
    goalBlocks = true
    const lastCheck = state.goalChecks.at(-1)
    goal = {
      objective: state.goal,
      status: 'active',
      sinceMs: state.goalSinceMs ?? state.goalAtMs,
      updatedAtMs: state.goalAtMs,
      ...(state.goalCount > 0 ? { checks: state.goalCount } : {}),
      ...(lastCheck ? { lastCheck } : {}),
    }
  } else if (
    state.goalEnded &&
    nowMs - state.goalEnded.updatedAtMs < GOAL_ENDED_SHOWN_MS &&
    !(state.promptAtMs > state.goalEnded.updatedAtMs)
  ) {
    goal = state.goalEnded
  }

  let loop: HerdrOngoingLoop | undefined
  let loopBlocks = false
  if (
    state.wakeupDueMs !== undefined &&
    nowMs < state.wakeupDueMs + WAKEUP_SLACK_MS
  ) {
    loopBlocks = true
    loop = {
      prompt: state.wakeupPrompt,
      ...(state.wakeupEverySec !== undefined
        ? { everySeconds: state.wakeupEverySec }
        : {}),
      nextAtMs: state.wakeupDueMs,
      ...(state.wakeupRuns > 0 ? { runs: state.wakeupRuns } : {}),
      sinceMs: state.wakeupSinceMs ?? state.wakeupDueMs,
      ...(state.wakeupLastMs !== undefined
        ? { lastAtMs: state.wakeupLastMs }
        : {}),
    }
  } else {
    let newest: ClaudeCronJob | undefined
    for (const job of state.crons.values()) {
      const limit = job.recurring ? CRON_RECURRING_MAX_MS : CRON_ONE_SHOT_MAX_MS
      if (nowMs - job.atMs >= limit) continue
      if (!newest || job.atMs > newest.atMs) newest = job
    }
    if (newest) {
      loopBlocks = true
      const nextAt = newest.cron ? computeNextCronMs(newest.cron, nowMs) : null
      loop = {
        prompt: newest.prompt ?? '',
        ...(newest.cron ? { cron: newest.cron } : {}),
        ...(nextAt !== null ? { nextAtMs: nextAt } : {}),
        sinceMs: newest.atMs,
      }
    }
  }

  if (!goal && !loop) return null
  return {
    ...(goal ? { goal } : {}),
    ...(loop ? { loop } : {}),
    blocksAutoSleep: goalBlocks || loopBlocks,
  }
}
