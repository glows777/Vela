/**
 * Vela CLI (`/btw` & `/side`) read-only forked and stateless summary (`--no-session`)
 * side-chat builders, NDJSON output parser, and first/follow-up turn runners for
 * `HerdrSideChatService`. Kept free of `electron` imports for direct Bun unit testing.
 */

import type {
  HerdrSideChatAskResult,
  HerdrSideChatVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { asRecord, isValidVelaSessionId } from './parsers/normalize.ts'
import type { SideChatCleanupRecord } from './side-chat-cleanup.ts'
import {
  buildFollowUpSideQuestionPrompt,
  buildSideQuestionPrompt,
  buildSummarySideQuestionPrompt,
  clampSideAnswer,
  type SideChatExchangeSummary,
} from './side-chat-engines.ts'
import {
  type CommandRunResult,
  localEnvVar,
  type SideChatCommandRunner,
  sideChatFail,
} from './side-chat-io.ts'

export type VelaSideParseResult =
  | { ok: true; answer: string; copyId: string | null }
  | {
      ok: false
      message: string
      copyId: string | null
      hadStructuredError: boolean
    }

export type VelaSideServiceOptions = {
  velaAgentDir?: string
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  readTranscriptSummary?: (address: string) => Promise<string>
}

export type VelaSideRunnerHost = {
  runCommand: SideChatCommandRunner
  trackCleanup: (record: SideChatCleanupRecord) => () => void
  cleanupRecord: (record: SideChatCleanupRecord | null) => Promise<void>
  readTranscriptSummary?: (address: string) => Promise<string>
  saveThread: (extra: {
    cwd: string
    via: HerdrSideChatVia
    copyId: string
    cleanup: SideChatCleanupRecord | null
    answer: string
  }) => string | null
}

const VELA_READ_ONLY_TOOLS = 'read,grep,find,ls'
const VELA_SUMMARY_TURNS = 12
const VELA_SUMMARY_CHARS = 8_000
const VELA_BUSY_FORK_RE =
  /is running; wait for it to finish or stop it before forking/i

export function buildVelaForkArgv(parentSessionId: string): string[] {
  return [
    'vela',
    '--fork',
    parentSessionId,
    '-p',
    '--mode',
    'json',
    '--no-extensions',
    '--no-approve',
    '-t',
    VELA_READ_ONLY_TOOLS,
  ]
}

export function buildVelaResumeArgv(copyId: string): string[] {
  return [
    'vela',
    '--session',
    copyId,
    '-p',
    '--mode',
    'json',
    '--no-extensions',
    '--no-approve',
    '-t',
    VELA_READ_ONLY_TOOLS,
  ]
}

export function buildVelaNoSessionArgv(): string[] {
  return [
    'vela',
    '--no-session',
    '-p',
    '--mode',
    'json',
    '--no-extensions',
    '--no-approve',
    '-t',
    VELA_READ_ONLY_TOOLS,
  ]
}

export function buildVelaEnv(agentDir?: string): Record<string, string> {
  return agentDir ? { VELA_DIR: agentDir } : {}
}

function clampVelaSummary(text: string): string {
  if (text.length <= VELA_SUMMARY_CHARS) return text
  return `… [earlier turns omitted]\n\n${text.slice(-VELA_SUMMARY_CHARS)}`
}

/** Formats recent user/assistant messages (+ optional prior side Q/A) into a bounded summary. */
export function formatVelaTranscriptSummary(
  messages: readonly { role: string; text: string }[],
  priorExchanges?: readonly SideChatExchangeSummary[],
): string {
  const turns = messages
    .filter(
      (msg) =>
        (msg.role === 'user' || msg.role === 'assistant') &&
        msg.text.trim().length > 0,
    )
    .slice(-VELA_SUMMARY_TURNS)
    .map((msg) => {
      const speaker = msg.role === 'user' ? 'User' : 'Assistant'
      return `${speaker}: ${msg.text.trim()}`
    })

  if (priorExchanges?.length) {
    for (const ex of priorExchanges) {
      turns.push(`Prior side Q: ${ex.question.trim()}`)
      turns.push(`Prior side A: ${ex.answer.trim()}`)
    }
  }
  return clampVelaSummary(turns.join('\n\n'))
}

function appendSummaryExchanges(
  baseSummary: string,
  priorExchanges: readonly SideChatExchangeSummary[],
): string {
  const parts: string[] = []
  if (baseSummary.trim()) parts.push(baseSummary.trim())
  for (const ex of priorExchanges) {
    parts.push(`Prior side Q: ${ex.question.trim()}`)
    parts.push(`Prior side A: ${ex.answer.trim()}`)
  }
  return clampVelaSummary(parts.join('\n\n'))
}

function firstMeaningfulStderrLine(stderr: string): string | null {
  for (const rawLine of stderr.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed) return trimmed
  }
  return null
}

function checkVelaSideRunOutcome(
  res: CommandRunResult,
  parsed: VelaSideParseResult,
  label: string,
): HerdrSideChatAskResult | null {
  if (res.aborted) {
    return sideChatFail('side_question_cancelled', 'Side question cancelled.')
  }
  if (res.timedOut) {
    return sideChatFail('side_question_timeout', 'Side question timed out.')
  }
  if (!parsed.ok && parsed.hadStructuredError) {
    return sideChatFail('side_question_failed', parsed.message)
  }
  if (res.code !== 0) {
    const detail = firstMeaningfulStderrLine(res.stderr)
    return sideChatFail(
      'side_question_failed',
      detail ??
        (!parsed.ok
          ? parsed.message
          : `${label} failed${res.code !== null ? ` (exit ${res.code})` : ''}.`),
    )
  }
  if (!parsed.ok) {
    return sideChatFail('side_question_failed', parsed.message)
  }
  return null
}

function extractVelaAssistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (rec?.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text)
    }
  }
  return parts.join('').trim()
}

/**
 * Parses NDJSON stdout emitted by `vela -p --mode json` (`packages/vela/src/cli/print-mode.ts`):
 * - `{ type: 'session', id }` captures `copyId` only when valid and distinct from `parentSessionId`
 * - `{ type: 'message_committed', message: { role: 'assistant', content } }` captures the latest non-empty text
 * - `{ type: 'run_finished', status, error, errorHint }` captures structured non-completed failures
 */
export function parseVelaSideOutput(
  stdout: string,
  parentSessionId: string,
): VelaSideParseResult {
  let copyId: string | null = null
  let lastAnswer: string | null = null
  let failureMessage: string | null = null
  const parentLower = parentSessionId.toLowerCase()

  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (!rec || typeof rec.type !== 'string') continue

    if (
      rec.type === 'session' &&
      typeof rec.id === 'string' &&
      isValidVelaSessionId(rec.id) &&
      rec.id.toLowerCase() !== parentLower
    ) {
      copyId = rec.id
      continue
    }

    if (rec.type === 'message_committed') {
      const msg = asRecord(rec.message)
      if (msg?.role !== 'assistant') continue
      const text = extractVelaAssistantText(msg.content)
      if (text) lastAnswer = text
      continue
    }

    if (rec.type === 'run_finished') {
      const status = typeof rec.status === 'string' ? rec.status : ''
      if (status === 'completed') {
        failureMessage = null
        continue
      }
      if (
        status === 'failed' ||
        status === 'stopped' ||
        status === 'waiting_human' ||
        status === 'interrupted'
      ) {
        const rawErr = typeof rec.error === 'string' ? rec.error.trim() : ''
        const rawHint =
          typeof rec.errorHint === 'string' ? rec.errorHint.trim() : ''
        const base =
          rawErr ||
          rawHint ||
          (status === 'waiting_human'
            ? 'Vela side question requires interactive approval or input.'
            : status === 'stopped' || status === 'interrupted'
              ? 'Vela side question was stopped.'
              : 'Vela side question failed.')
        failureMessage =
          rawHint && rawHint !== base ? `${base} (${rawHint})` : base
      }
    }
  }

  if (failureMessage !== null) {
    return {
      ok: false,
      message: failureMessage,
      copyId,
      hadStructuredError: true,
    }
  }
  if (lastAnswer !== null) {
    return { ok: true, answer: lastAnswer, copyId }
  }
  return {
    ok: false,
    message: getMainTranslator()('main.herdr.sideChat.velaNoText'),
    copyId,
    hadStructuredError: false,
  }
}

async function runVelaSummaryFirst(
  host: VelaSideRunnerHost,
  ctx: {
    terminal: HerdrTerminal
    parentSessionId: string
    question: string
    deadlineMs: number
    signal: AbortSignal
    cwd: string
    agentDir?: string
  },
): Promise<HerdrSideChatAskResult> {
  if (ctx.deadlineMs <= Date.now()) {
    return sideChatFail('side_question_timeout', 'Side question timed out.')
  }
  const summary =
    (await host
      .readTranscriptSummary?.(ctx.terminal.address)
      .catch(() => '')) ?? ''
  if (ctx.signal.aborted) {
    return sideChatFail('side_question_cancelled', 'Side question cancelled.')
  }
  const res = await host.runCommand({
    machine: ctx.terminal.machine,
    argv: buildVelaNoSessionArgv(),
    cwd: ctx.cwd,
    env: buildVelaEnv(ctx.agentDir),
    stdin: buildSummarySideQuestionPrompt(summary, ctx.question),
    timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
    signal: ctx.signal,
  })
  const parsed = parseVelaSideOutput(res.stdout, ctx.parentSessionId)
  const err = checkVelaSideRunOutcome(res, parsed, 'Vela side question')
  if (err || !parsed.ok) {
    return (
      err ?? sideChatFail('side_question_failed', 'Vela side question failed.')
    )
  }
  const answer = clampSideAnswer(parsed.answer)
  const threadId = host.saveThread({
    cwd: ctx.cwd,
    via: 'summary',
    copyId: '',
    cleanup: null,
    answer,
  })
  return { ok: true, answer, via: 'summary', thread: threadId }
}

export async function runVelaFirstTurn(
  host: VelaSideRunnerHost,
  ctx: {
    terminal: HerdrTerminal
    parentSessionId: string
    question: string
    deadlineMs: number
    signal: AbortSignal
    agentDir?: string
  },
): Promise<HerdrSideChatAskResult> {
  if (!isValidVelaSessionId(ctx.parentSessionId)) {
    return sideChatFail(
      'side_question_invalid',
      `Invalid Vela session ID: ${ctx.parentSessionId}`,
    )
  }
  const machine = ctx.terminal.machine
  const agentDir =
    machine === null
      ? (ctx.agentDir ?? localEnvVar(machine, 'VELA_DIR'))
      : undefined
  const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd

  if (ctx.terminal.status?.state === 'working') {
    return runVelaSummaryFirst(host, { ...ctx, cwd, agentDir })
  }

  const sinceMs = Date.now()
  const makeCleanup = (id: string): SideChatCleanupRecord => ({
    kind: 'vela',
    id,
    parentSessionId: ctx.parentSessionId,
    machine,
    ...(agentDir ? { agentDir } : {}),
    sinceMs,
  })

  const res = await host.runCommand({
    machine,
    argv: buildVelaForkArgv(ctx.parentSessionId),
    cwd,
    env: buildVelaEnv(agentDir),
    stdin: buildSideQuestionPrompt(ctx.question),
    timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
    signal: ctx.signal,
    onLateRemoteSettle: (lateStdout) => {
      const late = parseVelaSideOutput(lateStdout, ctx.parentSessionId)
      if (late.copyId) {
        const rec = makeCleanup(late.copyId)
        const rel = host.trackCleanup(rec)
        void host.cleanupRecord(rec).finally(rel)
      }
    },
  })

  const parsed = parseVelaSideOutput(res.stdout, ctx.parentSessionId)
  const cleanup = parsed.copyId ? makeCleanup(parsed.copyId) : null
  const rel = cleanup ? host.trackCleanup(cleanup) : null
  let retrySummary = false
  try {
    const err = checkVelaSideRunOutcome(res, parsed, 'Vela side question')
    if (err || !parsed.ok) {
      await host.cleanupRecord(cleanup)
      if (
        !res.aborted &&
        !res.timedOut &&
        res.code !== 0 &&
        VELA_BUSY_FORK_RE.test(res.stderr)
      ) {
        retrySummary = true
      } else {
        return (
          err ??
          sideChatFail('side_question_failed', 'Vela side question failed.')
        )
      }
    } else {
      const answer = clampSideAnswer(parsed.answer)
      const threadId = parsed.copyId
        ? host.saveThread({
            cwd,
            via: 'fork',
            copyId: parsed.copyId,
            cleanup,
            answer,
          })
        : null
      return { ok: true, answer, via: 'fork', thread: threadId }
    }
  } finally {
    rel?.()
  }

  if (retrySummary) {
    return runVelaSummaryFirst(host, { ...ctx, cwd, agentDir })
  }
  return sideChatFail('side_question_failed', 'Vela side question failed.')
}

export async function runVelaFollowUpTurn(
  runCommand: SideChatCommandRunner,
  thread: {
    id: string
    terminalAddress: string
    machine: string | null
    parentSessionId: string
    cwd: string
    via: HerdrSideChatVia
    copyId: string
    exchanges: SideChatExchangeSummary[]
  },
  question: string,
  deadlineMs: number,
  signal: AbortSignal,
  opts?: {
    localAgentDir?: string
    readTranscriptSummary?: (address: string) => Promise<string>
  },
): Promise<HerdrSideChatAskResult> {
  if (!isValidVelaSessionId(thread.parentSessionId)) {
    return sideChatFail(
      'side_question_invalid',
      `Invalid Vela session ID: ${thread.parentSessionId}`,
    )
  }
  const agentDir =
    thread.machine === null
      ? (opts?.localAgentDir ?? localEnvVar(thread.machine, 'VELA_DIR'))
      : undefined

  if (thread.via === 'summary') {
    const baseSummary =
      (await opts
        ?.readTranscriptSummary?.(thread.terminalAddress)
        .catch(() => '')) ?? ''
    if (signal.aborted) {
      return sideChatFail('side_question_cancelled', 'Side question cancelled.')
    }
    const combined = appendSummaryExchanges(baseSummary, thread.exchanges)
    const res = await runCommand({
      machine: thread.machine,
      argv: buildVelaNoSessionArgv(),
      cwd: thread.cwd,
      env: buildVelaEnv(agentDir),
      stdin: buildSummarySideQuestionPrompt(combined, question),
      timeoutMs: Math.max(1_000, deadlineMs - Date.now()),
      signal,
    })
    const parsed = parseVelaSideOutput(res.stdout, thread.parentSessionId)
    const err = checkVelaSideRunOutcome(res, parsed, 'Vela follow-up')
    if (err || !parsed.ok) {
      return (
        err ?? sideChatFail('side_question_failed', 'Vela follow-up failed.')
      )
    }
    const answer = clampSideAnswer(parsed.answer)
    thread.exchanges.push({ question, answer })
    return { ok: true, answer, via: 'summary', thread: thread.id }
  }

  if (!isValidVelaSessionId(thread.copyId)) {
    return sideChatFail(
      'side_question_invalid',
      `Invalid Vela side session ID: ${thread.copyId}`,
    )
  }
  const res = await runCommand({
    machine: thread.machine,
    argv: buildVelaResumeArgv(thread.copyId),
    cwd: thread.cwd,
    env: buildVelaEnv(agentDir),
    stdin: buildFollowUpSideQuestionPrompt(question),
    timeoutMs: Math.max(1_000, deadlineMs - Date.now()),
    signal,
  })
  const parsed = parseVelaSideOutput(res.stdout, thread.parentSessionId)
  const err = checkVelaSideRunOutcome(res, parsed, 'Vela follow-up')
  if (err || !parsed.ok) {
    return err ?? sideChatFail('side_question_failed', 'Vela follow-up failed.')
  }
  const answer = clampSideAnswer(parsed.answer)
  thread.exchanges.push({ question, answer })
  return { ok: true, answer, via: thread.via, thread: thread.id }
}
