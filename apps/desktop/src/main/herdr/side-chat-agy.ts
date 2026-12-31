/**
 * Antigravity (`agy`) primary TUI `/btw` and parallel summary-fallback execution
 * helpers for `HerdrSideChatService`.
 */

import path from 'node:path'
import type {
  HerdrSideChatAskResult,
  HerdrSideChatErrorCode,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { UUID_RE } from './parsers/normalize.ts'
import type { FileSessionBinding } from './parsers/types.ts'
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
  type AdapterSideChatFirstTurnContext,
  type AdapterSideChatHost,
  type AdapterSideChatThread,
  checkSideChatRunOutcome,
  runForkFirstTurn,
  type SideChatCleanupRecord,
  sideChatFail,
  sleepAbortable,
} from './side-chat-io.ts'

const AGY_FALLBACK_MIN_REMAINING_MS = 15_000
const AGY_FULL_LOG_SUFFIX = '.system_generated/logs/transcript_full.jsonl'

const agyRootFor = (
  machine: string | null,
  homeDir: string,
  agyDataDir?: string,
): string =>
  machine !== null
    ? '.gemini/antigravity-cli'
    : agyDataDir
      ? path.resolve(agyDataDir)
      : path.resolve(homeDir, '.gemini', 'antigravity-cli')

const agySubPath = (
  machine: string | null,
  agyRoot: string,
  ...parts: string[]
): string =>
  machine === null
    ? path.join(agyRoot, ...parts)
    : `${agyRoot}/${parts.join('/')}`

const agyAnnotationPath = (
  machine: string | null,
  agyRoot: string,
  sessionId: string,
): string => agySubPath(machine, agyRoot, 'annotations', `${sessionId}.pbtxt`)

const agyFullLogPath = (
  machine: string | null,
  agyRoot: string,
  sessionId: string,
): string =>
  agySubPath(machine, agyRoot, 'brain', sessionId, AGY_FULL_LOG_SUFFIX)

const agyKeyFail = (
  code: HerdrSideChatErrorCode,
  key:
    | 'main.herdr.sideChat.cancelled'
    | 'main.herdr.sideChat.timedOut'
    | 'main.herdr.sideChat.agyDismissed',
): HerdrSideChatAskResult => sideChatFail(code, getMainTranslator()(key))

const agyCancel = () =>
  agyKeyFail('side_question_cancelled', 'main.herdr.sideChat.cancelled')
const agyTimeout = () =>
  agyKeyFail('side_question_timeout', 'main.herdr.sideChat.timedOut')

const agyPrintSec = (remainingMs: number) =>
  Math.min(
    SIDE_CHAT_AGY_PRINT_S,
    Math.max(15, Math.floor(remainingMs / 1000) - 5),
  )

const isAgyNativeEligible = (terminal: HerdrTerminal | undefined) =>
  Boolean(
    terminal?.state === 'live' &&
      terminal.status?.state !== 'blocked' &&
      terminal.status?.state !== 'working',
  )

async function preferAgyFullLogAnswer(
  host: AdapterSideChatHost,
  machine: string | null,
  agyRoot: string,
  copyId: string | null,
  fallbackResponse: string,
): Promise<string> {
  if (!copyId || !UUID_RE.test(copyId)) return fallbackResponse
  const fullLog = await host.readTextFile(
    machine,
    agyFullLogPath(machine, agyRoot, copyId),
    'tail',
  )
  return (
    (fullLog && extractLastAgyFinalAnswer(fullLog, copyId)) || fallbackResponse
  )
}

async function tryAgyNativeFirst(
  host: AdapterSideChatHost,
  ctx: AdapterSideChatFirstTurnContext & {
    binding: FileSessionBinding
    agyRoot: string
  },
): Promise<HerdrSideChatAskResult | null> {
  const machine = ctx.terminal.machine
  const annPath = agyAnnotationPath(machine, ctx.agyRoot, ctx.binding.sessionId)

  const sideId = await host.withTerminalLock(ctx.terminal.address, async () => {
    if (ctx.signal.aborted) return null
    const liveTerm = host.client
      .getSnapshot()
      .terminals.find((item) => item.address === ctx.terminal.address)
    if (!isAgyNativeEligible(liveTerm)) return null

    const beforeIds = new Set(
      parseAgySideIds(
        (await host.readTextFile(machine, annPath, 'head')) ?? '',
      ),
    )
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
      if (
        added.length > 1 ||
        !(await sleepAbortable(host.agyPollMs, ctx.signal))
      ) {
        return null
      }
    }
    return null
  })

  if (!sideId) return null

  const logPath = agyFullLogPath(machine, ctx.agyRoot, sideId)
  while (Date.now() < ctx.deadlineMs && !ctx.signal.aborted) {
    const logText = await host.readTextFile(machine, logPath, 'tail')
    const rawAnswer = logText
      ? extractLastAgyFinalAnswer(logText, sideId)
      : null
    if (rawAnswer) {
      const answer = clampSideAnswer(rawAnswer)
      const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
      return {
        ok: true,
        answer,
        via: 'native',
        thread: host.saveThread(ctx, {
          cwd,
          via: 'native',
          copyId: sideId,
          cleanup: null,
          answer,
        }),
      }
    }
    const pbtxt = await host.readTextFile(machine, annPath, 'head')
    if (pbtxt !== null && !parseAgySideIds(pbtxt).includes(sideId)) {
      return agyKeyFail(
        'side_question_failed',
        'main.herdr.sideChat.agyDismissed',
      )
    }
    if (!(await sleepAbortable(host.agyPollMs, ctx.signal))) return agyCancel()
  }
  return ctx.signal.aborted ? agyCancel() : agyTimeout()
}

async function runAgySummaryTurn(
  host: AdapterSideChatHost,
  input: {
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
    onCommit: (
      answer: string,
      copyId: string | null,
      cleanup: SideChatCleanupRecord | null,
    ) => Promise<HerdrSideChatAskResult> | HerdrSideChatAskResult
  },
): Promise<HerdrSideChatAskResult> {
  const remainingMs = input.deadlineMs - Date.now()
  if (remainingMs < 5_000) return agyTimeout()
  const parentText =
    (input.parentFullPath
      ? await host.readTextFile(input.machine, input.parentFullPath, 'tail')
      : null) ??
    (await host.readTextFile(input.machine, input.parentPath, 'tail')) ??
    ''
  const summary = buildAgySummaryFromTranscript(
    parentText,
    input.parentSessionId,
    input.priorExchanges,
  )
  const localAgyDataDir = input.machine === null ? input.agyDataDir : undefined
  const sinceMs = Date.now()
  const parentLower = input.parentSessionId.toLowerCase()

  return runForkFirstTurn(host, {
    machine: input.machine,
    argv: buildAgySummaryArgv(
      buildSummarySideQuestionPrompt(summary, input.question),
      agyPrintSec(remainingMs),
    ),
    cwd: input.cwd,
    env: buildAgyEnv(localAgyDataDir),
    deadlineMs: input.deadlineMs,
    timeoutMs: remainingMs,
    signal: input.signal,
    parseOutput(stdout) {
      const p = parseAgyPrintOutput(stdout)
      return p.ok
        ? { ok: true, answer: p.response, conversationId: p.conversationId }
        : { ok: false, message: p.message, conversationId: p.conversationId }
    },
    postCleanup: {
      getCopyId: (parsed) =>
        parsed.conversationId &&
        parsed.conversationId.toLowerCase() !== parentLower
          ? parsed.conversationId
          : null,
      makeCleanup: (id) => ({
        kind: 'agy',
        id,
        parentSessionId: input.parentSessionId,
        machine: input.machine,
        agyRoot: input.agyRoot,
        ...(localAgyDataDir ? { agyDataDir: localAgyDataDir } : {}),
        sinceMs,
      }),
    },
    checkOutcome: (res, parsed) =>
      checkSideChatRunOutcome(res, parsed, `agy exited with code ${res.code}.`),
    opName: 'agy side question',
    async onSuccess(answer, copyId, cleanup) {
      const rawAnswer = await preferAgyFullLogAnswer(
        host,
        input.machine,
        input.agyRoot,
        copyId,
        answer,
      )
      if (input.signal.aborted) {
        await host.cleanupRecord(cleanup)
        return agyCancel()
      }
      return input.onCommit(clampSideAnswer(rawAnswer), copyId, cleanup)
    },
  })
}

export async function runAgyFirstTurn(
  host: AdapterSideChatHost,
  ctx: AdapterSideChatFirstTurnContext,
): Promise<HerdrSideChatAskResult> {
  if (ctx.binding.kind !== 'file') {
    return sideChatFail(
      'side_question_unsupported',
      'Antigravity side chat requires a file session binding.',
    )
  }
  const binding = ctx.binding
  const agyRoot = agyRootFor(ctx.terminal.machine, ctx.homeDir, ctx.agyDataDir)
  if (isAgyNativeEligible(ctx.terminal)) {
    const native = await tryAgyNativeFirst(host, { ...ctx, binding, agyRoot })
    if (native) return native
    if (ctx.signal.aborted) return agyCancel()
  }
  const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
  return runAgySummaryTurn(host, {
    machine: ctx.terminal.machine,
    cwd,
    agyDataDir: ctx.agyDataDir,
    agyRoot,
    parentSessionId: binding.sessionId,
    parentPath: binding.path,
    parentFullPath: binding.fullPath,
    question: ctx.question,
    deadlineMs: ctx.deadlineMs,
    signal: ctx.signal,
    onCommit: (answer, copyId, cleanup) => ({
      ok: true,
      answer,
      via: 'summary',
      thread: copyId
        ? host.saveThread(ctx, { cwd, via: 'summary', copyId, cleanup, answer })
        : null,
    }),
  })
}

export async function runAgyFollowUpTurn(
  host: AdapterSideChatHost,
  thread: AdapterSideChatThread,
  question: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<HerdrSideChatAskResult> {
  const agyRoot = agyRootFor(thread.machine, thread.homeDir, thread.agyDataDir)
  const remainingMs = Math.max(1_000, deadlineMs - Date.now())
  const res = await host.runCommand({
    machine: thread.machine,
    argv: buildAgyFollowUpArgv(
      thread.copyId,
      buildFollowUpSideQuestionPrompt(question),
      agyPrintSec(remainingMs),
    ),
    cwd: thread.cwd,
    env: buildAgyEnv(thread.machine === null ? thread.agyDataDir : undefined),
    timeoutMs: remainingMs,
    signal,
  })
  const parsed = parseAgyPrintOutput(res.stdout)
  const parsedRes = parsed.ok
    ? { ok: true as const, answer: parsed.response }
    : { ok: false as const, message: parsed.message }
  if (res.aborted || res.timedOut) {
    return checkSideChatRunOutcome(res, parsedRes, 'agy follow-up failed.')!
  }
  if (parsed.ok && res.code === 0) {
    const answer = clampSideAnswer(
      await preferAgyFullLogAnswer(
        host,
        thread.machine,
        agyRoot,
        thread.copyId,
        parsed.response,
      ),
    )
    thread.exchanges.push({ question, answer })
    return { ok: true, answer, via: thread.via, thread: thread.id }
  }

  if (
    thread.via === 'native' &&
    deadlineMs - Date.now() >= AGY_FALLBACK_MIN_REMAINING_MS
  ) {
    return runAgySummaryTurn(host, {
      ...thread,
      agyRoot,
      question,
      deadlineMs,
      signal,
      priorExchanges: thread.exchanges,
      async onCommit(answer, copyId, cleanup) {
        if (signal.aborted || !host.isThreadAlive(thread.id)) {
          await host.cleanupRecord(cleanup)
          return agyCancel()
        }
        thread.via = 'summary'
        if (copyId) thread.copyId = copyId
        thread.cleanup = cleanup
        thread.exchanges.push({ question, answer })
        return {
          ok: true,
          answer,
          via: 'summary',
          thread: copyId ? thread.id : null,
        }
      },
    })
  }

  return checkSideChatRunOutcome(res, parsedRes, 'agy follow-up failed.')!
}
