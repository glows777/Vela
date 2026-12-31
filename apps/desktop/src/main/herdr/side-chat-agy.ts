/**
 * Antigravity (`agy`) primary TUI `/btw` and parallel summary-fallback execution
 * helpers for `HerdrSideChatService`.
 */

import type {
  HerdrSideChatAskResult,
  HerdrSideChatErrorCode,
  HerdrSideChatVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { UUID_RE } from './parsers/normalize.ts'
import type { FileSessionBinding } from './parsers/types.ts'
import type { SideChatCleanupRecord } from './side-chat-cleanup.ts'
import {
  buildAgyEnv,
  buildAgyFollowUpArgv,
  buildAgySummaryArgv,
  buildAgySummaryFromTranscript,
  buildFollowUpSideQuestionPrompt,
  buildSummarySideQuestionPrompt,
  clampSideAnswer,
  extractLastAgyFinalAnswer,
  normalizeSingleLineQuestion,
  parseAgyPrintOutput,
  parseAgySideIds,
  SIDE_CHAT_AGY_PRINT_S,
  type SideChatExchangeSummary,
} from './side-chat-engines.ts'
import {
  agyAnnotationPath,
  agyFullLogPath,
  agyRootFor,
  type HerdrSideChatClient,
  type SideChatCommandRunner,
  type SideChatFileReader,
  sleepAbortable,
} from './side-chat-io.ts'
import type { ResolvedActiveBinding } from './transcript-store/types.ts'

const AGY_FALLBACK_MIN_REMAINING_MS = 15_000

export type AgyRunnerHost = {
  client: HerdrSideChatClient
  resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  runCommand: SideChatCommandRunner
  readTextFile: SideChatFileReader
  recordCleanup: (record: SideChatCleanupRecord) => void
  cleanupRecord: (record: SideChatCleanupRecord | null) => Promise<void>
  withTerminalLock: <T>(address: string, fn: () => Promise<T>) => Promise<T>
  isThreadAlive: (threadId: string) => boolean
  agyOpenMs: number
  agyPollMs: number
}

export type AgyTurnOutcome =
  | {
      ok: true
      answer: string
      via: HerdrSideChatVia
      copyId: string | null
      cleanup: SideChatCleanupRecord | null
    }
  | {
      ok: false
      code: HerdrSideChatErrorCode
      message: string
    }

function isAgyNativeEligible(terminal: HerdrTerminal | undefined): boolean {
  if (!terminal) return false
  const st = terminal.status?.state
  return terminal.state === 'live' && st !== 'blocked' && st !== 'working'
}

export async function runAgyFirstTurn(
  host: AgyRunnerHost,
  ctx: {
    terminal: HerdrTerminal
    binding: FileSessionBinding
    homeDir: string
    agyDataDir?: string
    question: string
    deadlineMs: number
    signal: AbortSignal
  },
): Promise<AgyTurnOutcome> {
  const machine = ctx.terminal.machine
  const agyRoot = agyRootFor(machine, ctx.homeDir, ctx.agyDataDir)

  if (isAgyNativeEligible(ctx.terminal)) {
    const native = await tryAgyNativeFirst(host, { ...ctx, agyRoot })
    if (native.kind === 'done') return native.outcome
    if (ctx.signal.aborted) {
      return {
        ok: false,
        code: 'side_question_cancelled',
        message: getMainTranslator()('main.herdr.sideChat.cancelled'),
      }
    }
  }

  return runAgySummaryTurn(host, {
    machine,
    cwd: ctx.terminal.foreground?.cwd || ctx.terminal.cwd,
    agyDataDir: ctx.agyDataDir,
    agyRoot,
    parentSessionId: ctx.binding.sessionId,
    parentPath: ctx.binding.path,
    parentFullPath: ctx.binding.fullPath,
    question: ctx.question,
    deadlineMs: ctx.deadlineMs,
    signal: ctx.signal,
  })
}

async function tryAgyNativeFirst(
  host: AgyRunnerHost,
  ctx: {
    terminal: HerdrTerminal
    binding: FileSessionBinding
    agyRoot: string
    question: string
    deadlineMs: number
    signal: AbortSignal
  },
): Promise<{ kind: 'done'; outcome: AgyTurnOutcome } | { kind: 'fallback' }> {
  const machine = ctx.terminal.machine
  const annPath = agyAnnotationPath(machine, ctx.agyRoot, ctx.binding.sessionId)

  const sideId = await host.withTerminalLock(ctx.terminal.address, async () => {
    if (ctx.signal.aborted) return null
    const liveTerm = host.client
      .getSnapshot()
      .terminals.find((item) => item.address === ctx.terminal.address)
    if (!isAgyNativeEligible(liveTerm)) return null

    const beforePbtxt =
      (await host.readTextFile(machine, annPath, 'head')) ?? ''
    const beforeIds = new Set(parseAgySideIds(beforePbtxt))

    const latest = await host.resolveActiveBinding(ctx.terminal.address)
    if (
      latest?.binding.kind !== 'file' ||
      latest.binding.sessionId !== ctx.binding.sessionId ||
      !isAgyNativeEligible(latest.terminal)
    ) {
      return null
    }

    try {
      await host.client.send(
        ctx.terminal.address,
        `/btw ${normalizeSingleLineQuestion(ctx.question)}`,
        { if: 'idle', timeout: 5 },
      )
    } catch {
      return null
    }

    const openDeadline = Math.min(ctx.deadlineMs, Date.now() + host.agyOpenMs)
    while (Date.now() < openDeadline && !ctx.signal.aborted) {
      const pbtxt = (await host.readTextFile(machine, annPath, 'head')) ?? ''
      const added = parseAgySideIds(pbtxt).filter((id) => !beforeIds.has(id))
      if (added.length === 1) return added[0]!
      if (added.length > 1) return null
      if (!(await sleepAbortable(host.agyPollMs, ctx.signal))) return null
    }
    return null
  })

  if (!sideId) return { kind: 'fallback' }

  const logPath = agyFullLogPath(machine, ctx.agyRoot, sideId)
  while (Date.now() < ctx.deadlineMs && !ctx.signal.aborted) {
    const logText = await host.readTextFile(machine, logPath, 'tail')
    if (logText) {
      const rawAnswer = extractLastAgyFinalAnswer(logText, sideId)
      if (rawAnswer) {
        return {
          kind: 'done',
          outcome: {
            ok: true,
            answer: clampSideAnswer(rawAnswer),
            via: 'native',
            copyId: sideId,
            cleanup: null,
          },
        }
      }
    }
    const pbtxt = await host.readTextFile(machine, annPath, 'head')
    if (pbtxt !== null && !parseAgySideIds(pbtxt).includes(sideId)) {
      return {
        kind: 'done',
        outcome: {
          ok: false,
          code: 'side_question_failed',
          message: getMainTranslator()('main.herdr.sideChat.agyDismissed'),
        },
      }
    }
    if (!(await sleepAbortable(host.agyPollMs, ctx.signal))) {
      return {
        kind: 'done',
        outcome: {
          ok: false,
          code: 'side_question_cancelled',
          message: getMainTranslator()('main.herdr.sideChat.cancelled'),
        },
      }
    }
  }

  return {
    kind: 'done',
    outcome: ctx.signal.aborted
      ? {
          ok: false,
          code: 'side_question_cancelled',
          message: getMainTranslator()('main.herdr.sideChat.cancelled'),
        }
      : {
          ok: false,
          code: 'side_question_timeout',
          message: getMainTranslator()('main.herdr.sideChat.timedOut'),
        },
  }
}

async function runAgySummaryTurn(
  host: AgyRunnerHost,
  ctx: {
    machine: string | null
    cwd: string
    agyDataDir?: string
    agyRoot: string
    parentSessionId: string
    parentPath: string
    parentFullPath?: string
    question: string
    priorExchanges?: readonly SideChatExchangeSummary[]
    deadlineMs: number
    signal: AbortSignal
  },
): Promise<AgyTurnOutcome> {
  const remainingMs = ctx.deadlineMs - Date.now()
  if (remainingMs < 5_000) {
    return {
      ok: false,
      code: 'side_question_timeout',
      message: getMainTranslator()('main.herdr.sideChat.timedOut'),
    }
  }
  const parentText =
    (ctx.parentFullPath
      ? await host.readTextFile(ctx.machine, ctx.parentFullPath, 'tail')
      : null) ??
    (await host.readTextFile(ctx.machine, ctx.parentPath, 'tail')) ??
    ''
  const summary = buildAgySummaryFromTranscript(
    parentText,
    ctx.parentSessionId,
    ctx.priorExchanges,
  )
  const prompt = buildSummarySideQuestionPrompt(summary, ctx.question)
  const printSec = Math.min(
    SIDE_CHAT_AGY_PRINT_S,
    Math.max(15, Math.floor(remainingMs / 1000) - 5),
  )
  const localAgyDataDir = ctx.machine === null ? ctx.agyDataDir : undefined
  const sinceMs = Date.now()
  const makeCleanup = (id: string): SideChatCleanupRecord => ({
    kind: 'agy',
    id,
    parentSessionId: ctx.parentSessionId,
    machine: ctx.machine,
    agyRoot: ctx.agyRoot,
    ...(localAgyDataDir ? { agyDataDir: localAgyDataDir } : {}),
    sinceMs,
  })

  const parentLower = ctx.parentSessionId.toLowerCase()
  const res = await host.runCommand({
    machine: ctx.machine,
    argv: buildAgySummaryArgv(prompt, printSec),
    cwd: ctx.cwd,
    env: buildAgyEnv(localAgyDataDir),
    timeoutMs: remainingMs,
    signal: ctx.signal,
    onLateRemoteSettle: (lateStdout) => {
      const late = parseAgyPrintOutput(lateStdout)
      if (
        late.conversationId &&
        late.conversationId.toLowerCase() !== parentLower
      ) {
        const rec = makeCleanup(late.conversationId)
        host.recordCleanup(rec)
        void host.cleanupRecord(rec)
      }
    },
  })

  const parsed = parseAgyPrintOutput(res.stdout)
  const copyId =
    parsed.conversationId && parsed.conversationId.toLowerCase() !== parentLower
      ? parsed.conversationId
      : null
  const cleanup = copyId ? makeCleanup(copyId) : null
  if (cleanup) host.recordCleanup(cleanup)

  if (res.aborted) {
    await host.cleanupRecord(cleanup)
    return {
      ok: false,
      code: 'side_question_cancelled',
      message: getMainTranslator()('main.herdr.sideChat.cancelled'),
    }
  }
  if (res.timedOut) {
    await host.cleanupRecord(cleanup)
    return {
      ok: false,
      code: 'side_question_timeout',
      message: getMainTranslator()('main.herdr.sideChat.timedOut'),
    }
  }
  if (!parsed.ok || res.code !== 0) {
    await host.cleanupRecord(cleanup)
    return {
      ok: false,
      code: 'side_question_failed',
      message: !parsed.ok
        ? parsed.message
        : res.stderr.trim() || `agy exited with code ${res.code}.`,
    }
  }

  let rawAnswer = parsed.response
  if (copyId) {
    const fullLog = await host.readTextFile(
      ctx.machine,
      agyFullLogPath(ctx.machine, ctx.agyRoot, copyId),
      'tail',
    )
    const extracted = fullLog
      ? extractLastAgyFinalAnswer(fullLog, copyId)
      : null
    if (extracted) rawAnswer = extracted
  }
  if (ctx.signal.aborted) {
    await host.cleanupRecord(cleanup)
    return {
      ok: false,
      code: 'side_question_cancelled',
      message: getMainTranslator()('main.herdr.sideChat.cancelled'),
    }
  }

  return {
    ok: true,
    answer: clampSideAnswer(rawAnswer),
    via: 'summary',
    copyId,
    cleanup,
  }
}

export async function runAgyFollowUpTurn(
  host: AgyRunnerHost,
  thread: {
    id: string
    machine: string | null
    cwd: string
    homeDir: string
    agyDataDir?: string
    parentSessionId: string
    parentPath: string
    parentFullPath?: string
    via: HerdrSideChatVia
    copyId: string
    cleanup: SideChatCleanupRecord | null
    exchanges: SideChatExchangeSummary[]
  },
  question: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<HerdrSideChatAskResult> {
  const agyRoot = agyRootFor(thread.machine, thread.homeDir, thread.agyDataDir)
  const remainingMs = Math.max(1_000, deadlineMs - Date.now())
  const printSec = Math.min(
    SIDE_CHAT_AGY_PRINT_S,
    Math.max(15, Math.floor(remainingMs / 1000) - 5),
  )
  const localAgyDataDir =
    thread.machine === null ? thread.agyDataDir : undefined
  const res = await host.runCommand({
    machine: thread.machine,
    argv: buildAgyFollowUpArgv(
      thread.copyId,
      buildFollowUpSideQuestionPrompt(question),
      printSec,
    ),
    cwd: thread.cwd,
    env: buildAgyEnv(localAgyDataDir),
    timeoutMs: remainingMs,
    signal,
  })
  if (res.aborted) {
    return {
      ok: false,
      code: 'side_question_cancelled',
      message: getMainTranslator()('main.herdr.sideChat.cancelled'),
    }
  }
  if (res.timedOut) {
    return {
      ok: false,
      code: 'side_question_timeout',
      message: getMainTranslator()('main.herdr.sideChat.timedOut'),
    }
  }

  const parsed = parseAgyPrintOutput(res.stdout)
  if (parsed.ok && res.code === 0) {
    let rawAnswer = parsed.response
    if (UUID_RE.test(thread.copyId)) {
      const fullLog = await host.readTextFile(
        thread.machine,
        agyFullLogPath(thread.machine, agyRoot, thread.copyId),
        'tail',
      )
      const extracted = fullLog
        ? extractLastAgyFinalAnswer(fullLog, thread.copyId)
        : null
      if (extracted) rawAnswer = extracted
    }
    const answer = clampSideAnswer(rawAnswer)
    thread.exchanges.push({ question, answer })
    return { ok: true, answer, via: thread.via, thread: thread.id }
  }

  // Transparently upgrade dismissed primary TUI card to a fresh summary copy.
  if (
    thread.via === 'native' &&
    deadlineMs - Date.now() >= AGY_FALLBACK_MIN_REMAINING_MS
  ) {
    const fallback = await runAgySummaryTurn(host, {
      machine: thread.machine,
      cwd: thread.cwd,
      agyDataDir: thread.agyDataDir,
      agyRoot,
      parentSessionId: thread.parentSessionId,
      parentPath: thread.parentPath,
      parentFullPath: thread.parentFullPath,
      question,
      priorExchanges: thread.exchanges,
      deadlineMs,
      signal,
    })
    if (!fallback.ok) return fallback
    if (signal.aborted || !host.isThreadAlive(thread.id)) {
      await host.cleanupRecord(fallback.cleanup)
      return {
        ok: false,
        code: 'side_question_cancelled',
        message: getMainTranslator()('main.herdr.sideChat.cancelled'),
      }
    }
    thread.via = 'summary'
    if (fallback.copyId) thread.copyId = fallback.copyId
    thread.cleanup = fallback.cleanup
    thread.exchanges.push({ question, answer: fallback.answer })
    return {
      ok: true,
      answer: fallback.answer,
      via: 'summary',
      thread: fallback.copyId ? thread.id : null,
    }
  }

  return {
    ok: false,
    code: 'side_question_failed',
    message: !parsed.ok
      ? parsed.message
      : res.stderr.trim() || 'agy follow-up failed.',
  }
}
