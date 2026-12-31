/**
 * Vela CLI (`/btw` & `/side`) read-only forked and stateless summary (`--no-session`)
 * side-chat builders, NDJSON output parser, and first/follow-up turn runners.
 */

import type { HerdrSideChatAskResult } from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { asRecord, isValidVelaSessionId } from './parsers/normalize.ts'
import {
  buildFollowUpSideQuestionPrompt,
  buildSummarySideQuestionPrompt,
  clampSummaryText,
  formatTranscriptSummaryTurns,
  parseNdjsonRecords,
  type SideChatExchangeSummary,
} from './side-chat-engines.ts'
import {
  type AdapterSideChatFirstTurnContext,
  type AdapterSideChatHost,
  type AdapterSideChatThread,
  checkSideChatRunOutcome,
  localEnvVar,
  runForkFirstTurn,
  runSimpleSidePrint,
  sideChatFail,
} from './side-chat-io.ts'

type VelaSideParseResult =
  | { ok: true; answer: string; copyId: string | null }
  | {
      ok: false
      message: string
      copyId: string | null
      hadStructuredError: boolean
    }

const VELA_PRINT_TAIL = [
  '-p',
  '--mode',
  'json',
  '--no-extensions',
  '--no-approve',
  '-t',
  'read,grep,find,ls',
] as const
const VELA_SUMMARY_TURNS = 12
const VELA_BUSY_FORK_RE =
  /is running; wait for it to finish or stop it before forking/i

export const buildVelaForkArgv = (parentSessionId: string): string[] => [
  'vela',
  '--fork',
  parentSessionId,
  ...VELA_PRINT_TAIL,
]

export const buildVelaResumeArgv = (copyId: string): string[] => [
  'vela',
  '--session',
  copyId,
  ...VELA_PRINT_TAIL,
]

export const buildVelaNoSessionArgv = (): string[] => [
  'vela',
  '--no-session',
  ...VELA_PRINT_TAIL,
]

export const buildVelaEnv = (agentDir?: string): Record<string, string> =>
  agentDir ? { VELA_DIR: agentDir } : {}

/** Formats recent user/assistant messages (+ optional prior side Q/A) into a bounded summary. */
export const formatVelaTranscriptSummary = (
  messages: readonly { role: string; text: string }[],
  priorExchanges?: readonly SideChatExchangeSummary[],
): string =>
  clampSummaryText(
    formatTranscriptSummaryTurns(
      messages,
      VELA_SUMMARY_TURNS,
      priorExchanges,
    ).join('\n\n'),
  )

const velaAgentDirFor = (
  machine: string | null,
  explicit?: string,
): string | undefined =>
  machine === null ? (explicit ?? localEnvVar(machine, 'VELA_DIR')) : undefined

async function buildVelaSummaryPrompt(
  readTranscriptSummary: ((address: string) => Promise<string>) | undefined,
  address: string,
  question: string,
  signal: AbortSignal,
  priorExchanges: readonly SideChatExchangeSummary[] = [],
): Promise<string | null> {
  const base = (await readTranscriptSummary?.(address).catch(() => '')) ?? ''
  if (signal.aborted) return null
  const parts = base.trim() ? [base.trim()] : []
  for (const ex of priorExchanges) {
    parts.push(
      `Prior side Q: ${ex.question.trim()}`,
      `Prior side A: ${ex.answer.trim()}`,
    )
  }
  return buildSummarySideQuestionPrompt(
    clampSummaryText(parts.join('\n\n')),
    question,
  )
}

function extractVelaAssistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((item) => {
      const rec = asRecord(item)
      return rec?.type === 'text' && typeof rec.text === 'string'
        ? rec.text
        : ''
    })
    .join('')
    .trim()
}

export function parseVelaSideOutput(
  stdout: string,
  parentSessionId: string,
): VelaSideParseResult {
  let copyId: string | null = null
  let lastAnswer: string | null = null
  let failureMessage: string | null = null
  const parentLower = parentSessionId.toLowerCase()

  for (const rec of parseNdjsonRecords(stdout)) {
    if (
      rec.type === 'session' &&
      typeof rec.id === 'string' &&
      isValidVelaSessionId(rec.id) &&
      rec.id.toLowerCase() !== parentLower
    ) {
      copyId = rec.id
    } else if (rec.type === 'message_committed') {
      const msg = asRecord(rec.message)
      if (msg?.role !== 'assistant') continue
      const text = extractVelaAssistantText(msg.content)
      if (text) lastAnswer = text
    } else if (rec.type === 'run_finished') {
      const status = typeof rec.status === 'string' ? rec.status : ''
      if (status === 'completed') {
        failureMessage = null
      } else if (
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
  return lastAnswer !== null
    ? { ok: true, answer: lastAnswer, copyId }
    : {
        ok: false,
        message: getMainTranslator()('main.herdr.sideChat.velaNoText'),
        copyId,
        hadStructuredError: false,
      }
}

async function runVelaSummaryFirst(
  host: AdapterSideChatHost,
  ctx: AdapterSideChatFirstTurnContext,
  cwd: string,
  agentDir: string | undefined,
): Promise<HerdrSideChatAskResult> {
  if (ctx.deadlineMs <= Date.now()) {
    return sideChatFail('side_question_timeout', 'Side question timed out.')
  }
  const stdin = await buildVelaSummaryPrompt(
    host.readTranscriptSummary,
    ctx.terminal.address,
    ctx.question,
    ctx.signal,
  )
  if (stdin === null) {
    return sideChatFail('side_question_cancelled', 'Side question cancelled.')
  }
  const out = await runSimpleSidePrint({
    runCommand: host.runCommand,
    machine: ctx.terminal.machine,
    argv: buildVelaNoSessionArgv(),
    cwd,
    env: buildVelaEnv(agentDir),
    stdin,
    deadlineMs: ctx.deadlineMs,
    signal: ctx.signal,
    parseOutput: (stdout) => parseVelaSideOutput(stdout, ctx.binding.sessionId),
    opName: 'Vela side question',
    firstStderrLine: true,
  })
  if (!out.ok) return out.result
  return {
    ok: true,
    answer: out.answer,
    via: 'summary',
    thread: host.saveThread(ctx, {
      cwd,
      via: 'summary',
      copyId: '',
      cleanup: null,
      answer: out.answer,
    }),
  }
}

export async function runVelaFirstTurn(
  host: AdapterSideChatHost,
  ctx: AdapterSideChatFirstTurnContext,
): Promise<HerdrSideChatAskResult> {
  if (ctx.binding.kind !== 'vela-rpc') {
    return sideChatFail(
      'side_question_unsupported',
      getMainTranslator()('main.herdr.sideChat.velaRequiresBinding'),
    )
  }
  const parentSessionId = ctx.binding.sessionId
  if (!isValidVelaSessionId(parentSessionId)) {
    return sideChatFail(
      'side_question_invalid',
      `Invalid Vela session ID: ${parentSessionId}`,
    )
  }
  const machine = ctx.terminal.machine
  const agentDir = velaAgentDirFor(machine, host.velaAgentDir)
  const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
  if (ctx.terminal.status?.state === 'working') {
    return runVelaSummaryFirst(host, ctx, cwd, agentDir)
  }

  const sinceMs = Date.now()
  return runForkFirstTurn(host, {
    ctx,
    machine,
    argv: buildVelaForkArgv(parentSessionId),
    cwd,
    env: buildVelaEnv(agentDir),
    question: ctx.question,
    deadlineMs: ctx.deadlineMs,
    signal: ctx.signal,
    parseOutput: (stdout) => parseVelaSideOutput(stdout, parentSessionId),
    postCleanup: {
      getCopyId: (parsed) => parsed.copyId,
      makeCleanup: (id) => ({
        kind: 'vela',
        id,
        parentSessionId,
        machine,
        ...(agentDir ? { agentDir } : {}),
        sinceMs,
      }),
    },
    checkOutcome: (res, parsed) =>
      checkSideChatRunOutcome(
        res,
        parsed,
        `Vela side question failed${res.code !== null ? ` (exit ${res.code})` : ''}.`,
        true,
      ),
    onFailure: (res, err) =>
      !res.aborted &&
      !res.timedOut &&
      res.code !== 0 &&
      VELA_BUSY_FORK_RE.test(res.stderr)
        ? 'retry'
        : (err ??
          sideChatFail('side_question_failed', 'Vela side question failed.')),
    onRetry: () => runVelaSummaryFirst(host, ctx, cwd, agentDir),
    opName: 'Vela side question',
  })
}

export async function runVelaFollowUpTurn(
  host: AdapterSideChatHost,
  thread: AdapterSideChatThread,
  question: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<HerdrSideChatAskResult> {
  if (!isValidVelaSessionId(thread.parentSessionId)) {
    return sideChatFail(
      'side_question_invalid',
      `Invalid Vela session ID: ${thread.parentSessionId}`,
    )
  }
  let argv: string[]
  let stdin: string
  if (thread.via === 'summary') {
    const prompt = await buildVelaSummaryPrompt(
      host.readTranscriptSummary,
      thread.terminalAddress,
      question,
      signal,
      thread.exchanges,
    )
    if (prompt === null) {
      return sideChatFail('side_question_cancelled', 'Side question cancelled.')
    }
    argv = buildVelaNoSessionArgv()
    stdin = prompt
  } else {
    if (!isValidVelaSessionId(thread.copyId)) {
      return sideChatFail(
        'side_question_invalid',
        `Invalid Vela side session ID: ${thread.copyId}`,
      )
    }
    argv = buildVelaResumeArgv(thread.copyId)
    stdin = buildFollowUpSideQuestionPrompt(question)
  }

  const out = await runSimpleSidePrint({
    runCommand: host.runCommand,
    machine: thread.machine,
    argv,
    cwd: thread.cwd,
    env: buildVelaEnv(velaAgentDirFor(thread.machine, host.velaAgentDir)),
    stdin,
    deadlineMs,
    signal,
    parseOutput: (stdout) =>
      parseVelaSideOutput(stdout, thread.parentSessionId),
    opName: 'Vela follow-up',
    firstStderrLine: true,
  })
  if (!out.ok) return out.result
  thread.exchanges.push({ question, answer: out.answer })
  return { ok: true, answer: out.answer, via: thread.via, thread: thread.id }
}
