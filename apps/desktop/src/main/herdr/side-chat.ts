/**
 * Main-process Herdr `/btw` & `/side` side chat service.
 * Resolves active bound transcripts strictly in `main`, runs read-only forked/native/summary
 * queries locally or via `machine.exec`, enforces concurrency/LRU/idle caps, and owns
 * crash-recovery ledger sweeps and disposal cleanup.
 */

import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import type {
  HerdrSideChatAskInput,
  HerdrSideChatAskResult,
  HerdrSideChatErrorCode,
  HerdrSideChatVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { isTranscriptEngine } from './parsers/normalize.ts'
import type { FileSessionBinding, TranscriptEngine } from './parsers/types.ts'
import {
  type AgyRunnerHost,
  runAgyFirstTurn,
  runAgyFollowUpTurn,
} from './side-chat-agy.ts'
import {
  type CleanupExecInput,
  executeSideChatCleanup,
  type SideChatCleanupRecord,
  SideChatLedger,
} from './side-chat-cleanup.ts'
import {
  buildClaudeEnv,
  buildClaudeForkArgv,
  buildClaudeResumeArgv,
  buildCodexEnv,
  buildCodexForkArgv,
  buildCodexResumeArgv,
  buildFollowUpSideQuestionPrompt,
  buildPiEnv,
  buildPiForkArgv,
  buildPiResumeArgv,
  buildSideQuestionPrompt,
  clampSideAnswer,
  extractClaudeSessionCwd,
  parseClaudeOutput,
  parseCodexOutput,
  parsePiOutput,
  resolveLocalBinary,
  resolvePiForkArg,
  SIDE_CHAT_MAX_QUESTION_CHARS,
  type SideChatExchangeSummary,
} from './side-chat-engines.ts'
import {
  type CommandRunResult,
  createPiScratchDir,
  createSideChatCommandRunner,
  createSideChatFileReader,
  findPiCopyFile,
  type HerdrSideChatClient,
  type LocalSpawnInput,
  type SideChatCommandRunner,
  type SideChatFileReader,
  spawnLocalSideCommand,
} from './side-chat-io.ts'
import type { ResolvedActiveBinding } from './transcript-watch.ts'

const DEFAULT_MAX_ASKING = 4
const DEFAULT_MAX_KEPT = 8
const DEFAULT_ANSWER_MS = 150_000
const DEFAULT_IDLE_MS = 30 * 60_000
const DEFAULT_AGY_OPEN_MS = 20_000
const DEFAULT_AGY_POLL_MS = 250

export type HerdrSideChatServiceOptions = {
  client: HerdrSideChatClient
  resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  userDataDir?: string
  homeDir?: string
  tmpDir?: string
  runLocal?: (input: LocalSpawnInput) => Promise<CommandRunResult>
  resolveBinary?: (command: string) => string | null
  maxAsking?: number
  maxKept?: number
  answerMs?: number
  idleMs?: number
  agyOpenMs?: number
  agyPollMs?: number
}

type SideChatThread = {
  id: string
  terminalAddress: string
  machine: string | null
  engine: TranscriptEngine
  parentSessionId: string
  parentPath: string
  parentFullPath?: string
  cwd: string
  homeDir: string
  agyDataDir?: string
  via: HerdrSideChatVia
  copyId: string
  copyFile?: string
  scratchDir?: string
  cleanup: SideChatCleanupRecord | null
  exchanges: SideChatExchangeSummary[]
  inFlight: boolean
  lastUsedMs: number
  idleTimer?: ReturnType<typeof setTimeout>
}

type InFlightEntry = {
  controller: AbortController
  threadId?: string
}

type FirstTurnCtx = {
  terminal: HerdrTerminal
  binding: FileSessionBinding
  homeDir: string
  agyDataDir?: string
  question: string
  deadlineMs: number
  signal: AbortSignal
}

function fail(
  code: HerdrSideChatErrorCode,
  message: string,
): HerdrSideChatAskResult {
  return { ok: false, code, message }
}

function localEnvVar(machine: string | null, name: string): string | undefined {
  return machine === null ? process.env[name]?.trim() || undefined : undefined
}

function checkRunOutcome(
  res: CommandRunResult,
  parsed: { ok: true; answer: string } | { ok: false; message: string },
  label: string,
): HerdrSideChatAskResult | null {
  if (res.aborted) {
    return fail('side_question_cancelled', 'Side question cancelled.')
  }
  if (res.timedOut) {
    return fail('side_question_timeout', 'Side question timed out.')
  }
  if (!parsed.ok || res.code !== 0) {
    return fail(
      'side_question_failed',
      !parsed.ok ? parsed.message : res.stderr.trim() || `${label} failed.`,
    )
  }
  return null
}

export class HerdrSideChatService {
  private readonly client: HerdrSideChatClient
  private readonly resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  private readonly homeDir: string
  private readonly tmpDir: string
  private readonly runLocalFn: (
    input: LocalSpawnInput,
  ) => Promise<CommandRunResult>
  private readonly runCommand: SideChatCommandRunner
  private readonly readTextFile: SideChatFileReader
  private readonly ledger: SideChatLedger
  private readonly maxAsking: number
  private readonly maxKept: number
  private readonly answerMs: number
  private readonly idleMs: number
  private readonly agyOpenMs: number
  private readonly agyPollMs: number
  private readonly inFlight = new Map<string, InFlightEntry>()
  private readonly threads = new Map<string, SideChatThread>()
  private readonly agyTerminalLocks = new Map<string, Promise<void>>()
  private disposed = false

  constructor(options: HerdrSideChatServiceOptions) {
    this.client = options.client
    this.resolveActiveBinding = options.resolveActiveBinding
    this.homeDir = options.homeDir ?? homedir()
    this.tmpDir = options.tmpDir ?? tmpdir()
    const resolveBin =
      options.resolveBinary ??
      ((cmd) => resolveLocalBinary(cmd, { homeDir: this.homeDir }))
    this.runLocalFn =
      options.runLocal ?? ((input) => spawnLocalSideCommand(input, resolveBin))
    this.runCommand = createSideChatCommandRunner(this.client, this.runLocalFn)
    this.readTextFile = createSideChatFileReader(this.client)
    this.ledger = new SideChatLedger(options.userDataDir)
    this.maxAsking = options.maxAsking ?? DEFAULT_MAX_ASKING
    this.maxKept = options.maxKept ?? DEFAULT_MAX_KEPT
    this.answerMs = options.answerMs ?? DEFAULT_ANSWER_MS
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.agyOpenMs = options.agyOpenMs ?? DEFAULT_AGY_OPEN_MS
    this.agyPollMs = options.agyPollMs ?? DEFAULT_AGY_POLL_MS
  }

  async ask(input: HerdrSideChatAskInput): Promise<HerdrSideChatAskResult> {
    if (this.disposed) {
      return fail('side_question_failed', 'Side chat service is closed.')
    }
    const question = input.question.trim()
    if (!question) {
      return fail('side_question_invalid', 'Side question cannot be empty.')
    }
    if (question.length > SIDE_CHAT_MAX_QUESTION_CHARS) {
      return fail(
        'side_question_invalid',
        `Side question exceeds ${SIDE_CHAT_MAX_QUESTION_CHARS} characters.`,
      )
    }
    if (this.inFlight.has(input.requestId)) {
      return fail(
        'side_question_busy',
        'A side question with this request ID is already running.',
      )
    }
    if (this.inFlight.size >= this.maxAsking) {
      return fail(
        'side_question_busy',
        `At most ${this.maxAsking} side questions can run at once.`,
      )
    }

    if (input.thread) {
      return this.askFollowUp(
        input.terminal,
        question,
        input.requestId,
        input.thread,
      )
    }

    const controller = new AbortController()
    this.inFlight.set(input.requestId, { controller })
    const deadlineMs = Date.now() + this.answerMs
    try {
      const resolved = await this.resolveActiveBinding(input.terminal)
      if (!resolved) {
        return fail(
          'side_question_no_conversation',
          'Terminal is no longer available.',
        )
      }
      if (controller.signal.aborted) {
        return fail('side_question_cancelled', 'Side question cancelled.')
      }
      const { terminal, binding, homeDir, agyDataDir } = resolved
      if (binding.kind === 'vela-rpc') {
        return fail(
          'side_question_unsupported',
          'Side questions are not supported for Vela CLI sessions.',
        )
      }
      if (binding.kind === 'pending' || binding.kind === 'unbound') {
        if (isTranscriptEngine(binding.engine)) {
          return fail(
            'side_question_no_conversation',
            binding.kind === 'pending'
              ? 'Waiting for this conversation transcript to start.'
              : 'No conversation is bound to this terminal yet.',
          )
        }
        return fail(
          'side_question_unsupported',
          `Side questions are not supported for ${binding.engine}.`,
        )
      }
      return await this.runFirstTurn({
        terminal,
        binding,
        homeDir,
        agyDataDir,
        question,
        deadlineMs,
        signal: controller.signal,
      })
    } finally {
      this.inFlight.delete(input.requestId)
    }
  }

  cancel(requestId: string): void {
    this.inFlight.get(requestId)?.controller.abort()
  }

  async close(threadId: string): Promise<void> {
    const thread = this.threads.get(threadId)
    if (!thread) return
    this.threads.delete(threadId)
    if (thread.idleTimer) {
      clearTimeout(thread.idleTimer)
      thread.idleTimer = undefined
    }
    for (const entry of this.inFlight.values()) {
      if (entry.threadId === threadId) entry.controller.abort()
    }
    await this.cleanupRecord(thread.cleanup)
  }

  async sweepStale(): Promise<void> {
    const activeKeys = new Set<string>()
    for (const thread of this.threads.values()) {
      if (thread.cleanup) {
        activeKeys.add(
          `${thread.cleanup.kind}:${thread.cleanup.machine ?? ''}:${thread.cleanup.id}`,
        )
      }
    }
    for (const entry of this.ledger.load()) {
      const key = `${entry.kind}:${entry.machine ?? ''}:${entry.id}`
      if (activeKeys.has(key)) continue
      await this.cleanupRecord(entry).catch(() => {})
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.inFlight.values()) {
      entry.controller.abort()
    }
    this.inFlight.clear()
    const all = [...this.threads.values()]
    this.threads.clear()
    for (const thread of all) {
      if (thread.idleTimer) clearTimeout(thread.idleTimer)
      void this.cleanupRecord(thread.cleanup).catch(() => {})
    }
  }

  private agyHost(): AgyRunnerHost {
    return {
      client: this.client,
      resolveActiveBinding: this.resolveActiveBinding,
      runCommand: this.runCommand,
      readTextFile: this.readTextFile,
      recordCleanup: (rec) => this.ledger.record(rec),
      cleanupRecord: (rec) => this.cleanupRecord(rec),
      withTerminalLock: (address, fn) => this.withAgyLock(address, fn),
      agyOpenMs: this.agyOpenMs,
      agyPollMs: this.agyPollMs,
    }
  }

  private async withAgyLock<T>(
    address: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.agyTerminalLocks.get(address) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = prev.then(() => next)
    this.agyTerminalLocks.set(address, queued)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.agyTerminalLocks.get(address) === queued) {
        this.agyTerminalLocks.delete(address)
      }
    }
  }

  private async askFollowUp(
    terminalAddress: string,
    question: string,
    requestId: string,
    threadId: string,
  ): Promise<HerdrSideChatAskResult> {
    const thread = this.threads.get(threadId)
    if (!thread || thread.terminalAddress !== terminalAddress) {
      return fail(
        'side_question_gone',
        'That side conversation expired or was closed.',
      )
    }
    if (thread.inFlight) {
      return fail(
        'side_question_busy',
        'Wait for the previous follow-up in this side thread to finish.',
      )
    }
    const controller = new AbortController()
    thread.inFlight = true
    if (thread.idleTimer) {
      clearTimeout(thread.idleTimer)
      thread.idleTimer = undefined
    }
    this.inFlight.set(requestId, { controller, threadId })
    const deadlineMs = Date.now() + this.answerMs
    try {
      return await this.runFollowUpTurn(
        thread,
        question,
        deadlineMs,
        controller.signal,
      )
    } finally {
      this.inFlight.delete(requestId)
      thread.inFlight = false
      if (!this.disposed && this.threads.get(threadId) === thread) {
        thread.lastUsedMs = Date.now()
        this.armIdleTimer(thread)
      }
    }
  }

  private keepThread(thread: SideChatThread): string | null {
    if (this.disposed) {
      void this.cleanupRecord(thread.cleanup).catch(() => {})
      return null
    }
    while (this.threads.size >= this.maxKept) {
      let oldest: SideChatThread | null = null
      for (const candidate of this.threads.values()) {
        if (candidate.inFlight) continue
        if (!oldest || candidate.lastUsedMs < oldest.lastUsedMs) {
          oldest = candidate
        }
      }
      if (!oldest) break
      this.threads.delete(oldest.id)
      if (oldest.idleTimer) clearTimeout(oldest.idleTimer)
      void this.cleanupRecord(oldest.cleanup).catch(() => {})
    }
    this.threads.set(thread.id, thread)
    this.armIdleTimer(thread)
    return thread.id
  }

  private armIdleTimer(thread: SideChatThread): void {
    if (thread.idleTimer) clearTimeout(thread.idleTimer)
    thread.idleTimer = setTimeout(() => {
      thread.idleTimer = undefined
      if (this.disposed || this.threads.get(thread.id) !== thread) return
      if (thread.inFlight) {
        this.armIdleTimer(thread)
        return
      }
      this.threads.delete(thread.id)
      void this.cleanupRecord(thread.cleanup).catch(() => {})
    }, this.idleMs)
  }

  private async cleanupRecord(
    record: SideChatCleanupRecord | null,
  ): Promise<void> {
    if (!record) return
    const ok = await executeSideChatCleanup(
      record,
      (execInput) => this.runCleanupExec(execInput),
      { homeDir: this.homeDir, tmpDir: this.tmpDir },
    ).catch(() => false)
    if (ok) this.ledger.remove(record)
  }

  private async runCleanupExec(
    input: CleanupExecInput,
  ): Promise<{ code: number | null; stderr?: string }> {
    const timeoutMs = input.timeoutMs ?? 15_000
    if (input.machine === null) {
      const res = await this.runLocalFn({
        argv: input.argv,
        env: input.env,
        timeoutMs,
        signal: new AbortController().signal,
      })
      return { code: res.code, stderr: res.stderr }
    }
    const res = await this.client.machineExec({
      on: input.machine,
      argv: input.argv,
      ...(input.env ? { env: input.env } : {}),
      timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    })
    return { code: res.code, stderr: res.stderr }
  }

  private saveThread(
    ctx: FirstTurnCtx,
    extra: {
      cwd: string
      via: HerdrSideChatVia
      copyId: string
      copyFile?: string
      scratchDir?: string
      cleanup: SideChatCleanupRecord | null
      answer: string
    },
  ): string | null {
    return this.keepThread({
      id: `side-${randomUUID()}`,
      terminalAddress: ctx.terminal.address,
      machine: ctx.terminal.machine,
      engine: ctx.binding.engine,
      parentSessionId: ctx.binding.sessionId,
      parentPath: ctx.binding.path,
      ...(ctx.binding.fullPath ? { parentFullPath: ctx.binding.fullPath } : {}),
      cwd: extra.cwd,
      homeDir: ctx.homeDir,
      ...(ctx.agyDataDir ? { agyDataDir: ctx.agyDataDir } : {}),
      via: extra.via,
      copyId: extra.copyId,
      ...(extra.copyFile ? { copyFile: extra.copyFile } : {}),
      ...(extra.scratchDir ? { scratchDir: extra.scratchDir } : {}),
      cleanup: extra.cleanup,
      exchanges: [{ question: ctx.question, answer: extra.answer }],
      inFlight: false,
      lastUsedMs: Date.now(),
    })
  }

  private async runFirstTurn(
    ctx: FirstTurnCtx,
  ): Promise<HerdrSideChatAskResult> {
    const { engine } = ctx.binding
    if (engine === 'claude') return this.runClaudeFirst(ctx)
    if (engine === 'codex') return this.runCodexFirst(ctx)
    if (engine === 'pi') return this.runPiFirst(ctx)

    const outcome = await runAgyFirstTurn(this.agyHost(), ctx)
    if (!outcome.ok) return outcome
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const threadId = outcome.copyId
      ? this.saveThread(ctx, {
          cwd,
          via: outcome.via,
          copyId: outcome.copyId,
          cleanup: outcome.cleanup,
          answer: outcome.answer,
        })
      : null
    return {
      ok: true,
      answer: outcome.answer,
      via: outcome.via,
      thread: threadId,
    }
  }

  private async runClaudeFirst(
    ctx: FirstTurnCtx,
  ): Promise<HerdrSideChatAskResult> {
    const machine = ctx.terminal.machine
    let copyId = randomUUID()
    if (copyId === ctx.binding.sessionId) copyId = randomUUID()
    const projectDir =
      machine === null
        ? path.dirname(ctx.binding.path)
        : path.posix.dirname(ctx.binding.path)
    const claudeConfigDir = localEnvVar(machine, 'CLAUDE_CONFIG_DIR')
    const cleanup: SideChatCleanupRecord = {
      kind: 'claude',
      id: copyId,
      parentSessionId: ctx.binding.sessionId,
      machine,
      projectDir,
      ...(claudeConfigDir ? { claudeConfigDir } : {}),
      sinceMs: Date.now(),
    }
    this.ledger.record(cleanup)

    const headText = await this.readTextFile(machine, ctx.binding.path, 'head')
    const cwd =
      (headText ? extractClaudeSessionCwd(headText) : null) ??
      ctx.terminal.foreground?.cwd ??
      ctx.terminal.cwd
    const res = await this.runCommand({
      machine,
      argv: buildClaudeForkArgv(ctx.binding.sessionId, copyId),
      cwd,
      env: buildClaudeEnv(claudeConfigDir),
      stdin: buildSideQuestionPrompt(ctx.question),
      timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
      signal: ctx.signal,
      onLateRemoteSettle: () => {
        void this.cleanupRecord(cleanup)
      },
    })
    const parsed = parseClaudeOutput(res.stdout)
    const err = checkRunOutcome(res, parsed, 'Claude side question')
    if (err || !parsed.ok) {
      await this.cleanupRecord(cleanup)
      return err ?? fail('side_question_failed', 'Claude side question failed.')
    }

    const answer = clampSideAnswer(parsed.answer)
    const threadId = this.saveThread(ctx, {
      cwd,
      via: 'fork',
      copyId,
      cleanup,
      answer,
    })
    return { ok: true, answer, via: 'fork', thread: threadId }
  }

  private async runCodexFirst(
    ctx: FirstTurnCtx,
  ): Promise<HerdrSideChatAskResult> {
    const machine = ctx.terminal.machine
    const codexHome = localEnvVar(machine, 'CODEX_HOME')
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const sinceMs = Date.now()
    const makeCleanup = (id: string): SideChatCleanupRecord => ({
      kind: 'codex',
      id,
      parentSessionId: ctx.binding.sessionId,
      machine,
      ...(codexHome ? { codexHome } : {}),
      sinceMs,
    })

    const res = await this.runCommand({
      machine,
      argv: buildCodexForkArgv(ctx.binding.sessionId),
      cwd,
      env: buildCodexEnv(codexHome),
      stdin: buildSideQuestionPrompt(ctx.question),
      timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
      signal: ctx.signal,
      onLateRemoteSettle: (lateStdout) => {
        const late = parseCodexOutput(lateStdout, ctx.binding.sessionId)
        if (late.threadId) {
          const rec = makeCleanup(late.threadId)
          this.ledger.record(rec)
          void this.cleanupRecord(rec)
        }
      },
    })

    const parsed = parseCodexOutput(res.stdout, ctx.binding.sessionId)
    const cleanup = parsed.threadId ? makeCleanup(parsed.threadId) : null
    if (cleanup) this.ledger.record(cleanup)

    const err = checkRunOutcome(res, parsed, 'Codex side question')
    if (err || !parsed.ok) {
      await this.cleanupRecord(cleanup)
      return err ?? fail('side_question_failed', 'Codex side question failed.')
    }

    const answer = clampSideAnswer(parsed.answer)
    const threadId = parsed.threadId
      ? this.saveThread(ctx, {
          cwd,
          via: 'fork',
          copyId: parsed.threadId,
          cleanup,
          answer,
        })
      : null
    return { ok: true, answer, via: 'fork', thread: threadId }
  }

  private async runPiFirst(ctx: FirstTurnCtx): Promise<HerdrSideChatAskResult> {
    const machine = ctx.terminal.machine
    const scratchDir = await createPiScratchDir(
      this.client,
      machine,
      this.tmpDir,
    )
    if (!scratchDir) {
      return fail(
        'side_question_failed',
        'Could not create temporary scratch directory for pi side question.',
      )
    }
    const scratchId =
      machine === null
        ? path.basename(scratchDir)
        : path.posix.basename(scratchDir)
    const piAgentDir = localEnvVar(machine, 'PI_CODING_AGENT_DIR')
    const cleanup: SideChatCleanupRecord = {
      kind: 'pi',
      id: scratchId,
      parentSessionId: ctx.binding.sessionId,
      machine,
      scratchDir,
      sinceMs: Date.now(),
    }
    this.ledger.record(cleanup)

    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const forkArg = resolvePiForkArg(ctx.binding.path, machine !== null)
    const res = await this.runCommand({
      machine,
      argv: buildPiForkArgv(forkArg, scratchDir),
      cwd,
      env: buildPiEnv(piAgentDir),
      stdin: buildSideQuestionPrompt(ctx.question),
      timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
      signal: ctx.signal,
      onLateRemoteSettle: () => {
        void this.cleanupRecord(cleanup)
      },
    })

    const parsed = parsePiOutput(res.stdout)
    const err = checkRunOutcome(res, parsed, 'pi side question')
    if (err || !parsed.ok) {
      await this.cleanupRecord(cleanup)
      return err ?? fail('side_question_failed', 'pi side question failed.')
    }

    const answer = clampSideAnswer(parsed.answer)
    const copyFile = await findPiCopyFile(this.client, machine, scratchDir)
    if (!copyFile) {
      await this.cleanupRecord(cleanup)
      return { ok: true, answer, via: 'fork', thread: null }
    }
    const threadId = this.saveThread(ctx, {
      cwd,
      via: 'fork',
      copyId: scratchId,
      copyFile,
      scratchDir,
      cleanup,
      answer,
    })
    return { ok: true, answer, via: 'fork', thread: threadId }
  }

  private async runFollowUpTurn(
    thread: SideChatThread,
    question: string,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<HerdrSideChatAskResult> {
    if (thread.engine === 'agy') {
      return runAgyFollowUpTurn(
        this.agyHost(),
        thread,
        question,
        deadlineMs,
        signal,
      )
    }
    if (thread.engine === 'pi' && (!thread.copyFile || !thread.scratchDir)) {
      return fail(
        'side_question_gone',
        'That pi side conversation is no longer available.',
      )
    }

    const argv =
      thread.engine === 'claude'
        ? buildClaudeResumeArgv(thread.copyId)
        : thread.engine === 'codex'
          ? buildCodexResumeArgv(thread.copyId)
          : buildPiResumeArgv(thread.copyFile!, thread.scratchDir!)
    const env =
      thread.engine === 'claude'
        ? buildClaudeEnv(localEnvVar(thread.machine, 'CLAUDE_CONFIG_DIR'))
        : thread.engine === 'codex'
          ? buildCodexEnv(localEnvVar(thread.machine, 'CODEX_HOME'))
          : buildPiEnv(localEnvVar(thread.machine, 'PI_CODING_AGENT_DIR'))

    const res = await this.runCommand({
      machine: thread.machine,
      argv,
      cwd: thread.cwd,
      env,
      stdin: buildFollowUpSideQuestionPrompt(question),
      timeoutMs: Math.max(1_000, deadlineMs - Date.now()),
      signal,
    })
    const parsed =
      thread.engine === 'claude'
        ? parseClaudeOutput(res.stdout)
        : thread.engine === 'codex'
          ? parseCodexOutput(res.stdout, thread.parentSessionId)
          : parsePiOutput(res.stdout)
    const err = checkRunOutcome(res, parsed, `${thread.engine} follow-up`)
    if (err || !parsed.ok) {
      return err ?? fail('side_question_failed', 'Side follow-up failed.')
    }
    const answer = clampSideAnswer(parsed.answer)
    thread.exchanges.push({ question, answer })
    return { ok: true, answer, via: thread.via, thread: thread.id }
  }
}
