/**
 * Main-process Herdr `/btw` & `/side` side chat service.
 * Resolves active bound transcripts strictly in `main`, runs read-only forked/native/summary
 * queries locally or via `machine.exec`, enforces concurrency/LRU/idle caps, and owns
 * crash-recovery ledger sweeps and disposal cleanup.
 */

import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import type {
  HerdrSideChatAskInput,
  HerdrSideChatAskResult,
  HerdrSideChatVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import type { AdapterSideChatHost } from './adapters/types.ts'
import { isTranscriptEngine } from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  SessionBinding,
  TranscriptEngine,
} from './parsers/types.ts'
import type { AgyRunnerHost } from './side-chat-agy.ts'
import {
  type CleanupExecFn,
  executeSideChatCleanup,
  type SideChatCleanupRecord,
  SideChatLedger,
  sideChatCleanupKey,
} from './side-chat-cleanup.ts'
import {
  resolveLocalBinary,
  SIDE_CHAT_MAX_QUESTION_CHARS,
  type SideChatExchangeSummary,
} from './side-chat-engines.ts'
import {
  type CommandRunResult,
  createKeyedLock,
  createSideChatCleanupExec,
  createSideChatCommandRunner,
  createSideChatFileReader,
  type HerdrSideChatClient,
  type LocalSpawnInput,
  type SideChatCommandRunner,
  type SideChatFileReader,
  sideChatFail,
  spawnLocalSideCommand,
} from './side-chat-io.ts'
import type { VelaSideServiceOptions } from './side-chat-vela.ts'
import type { ResolvedActiveBinding } from './transcript-watch.ts'

const DEFAULT_MAX_ASKING = 4
const DEFAULT_MAX_KEPT = 8
const DEFAULT_ANSWER_MS = 150_000
const DEFAULT_IDLE_MS = 30 * 60_000
const DEFAULT_AGY_OPEN_MS = 20_000
const DEFAULT_AGY_POLL_MS = 250

export type HerdrSideChatServiceOptions = VelaSideServiceOptions & {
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
  engine: TranscriptEngine | 'vela'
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

type VelaRpcBinding = Extract<SessionBinding, { kind: 'vela-rpc' }>

type InFlightEntry = {
  controller: AbortController
  threadId?: string
}

type FirstTurnCtx<
  TBinding extends FileSessionBinding | VelaRpcBinding = FileSessionBinding,
> = {
  terminal: HerdrTerminal
  binding: TBinding
  homeDir: string
  agyDataDir?: string
  question: string
  deadlineMs: number
  signal: AbortSignal
}

const fail = sideChatFail

export class HerdrSideChatService {
  private readonly client: HerdrSideChatClient
  private readonly resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  private readonly velaOpts: VelaSideServiceOptions
  private readonly homeDir: string
  private readonly tmpDir: string
  private readonly runCommand: SideChatCommandRunner
  private readonly runCleanupExec: CleanupExecFn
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
  private readonly activeCleanupKeys = new Set<string>()
  private readonly withAgyLock = createKeyedLock()
  private disposed = false

  constructor(options: HerdrSideChatServiceOptions) {
    this.client = options.client
    this.resolveActiveBinding = options.resolveActiveBinding
    this.velaOpts = {
      velaAgentDir: options.velaAgentDir,
      deleteLocalVelaSideSession: options.deleteLocalVelaSideSession,
      readTranscriptSummary: options.readTranscriptSummary,
    }
    this.homeDir = options.homeDir ?? homedir()
    this.tmpDir = options.tmpDir ?? tmpdir()
    const resolveBin =
      options.resolveBinary ??
      ((cmd) => resolveLocalBinary(cmd, { homeDir: this.homeDir }))
    const runLocalFn =
      options.runLocal ??
      ((input) => spawnLocalSideCommand(input, resolveBin, this.homeDir))
    this.runCommand = createSideChatCommandRunner(this.client, runLocalFn)
    this.runCleanupExec = createSideChatCleanupExec(this.client, runLocalFn)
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
      if (binding.kind === 'pending' || binding.kind === 'unbound') {
        if (isTranscriptEngine(binding.engine) || binding.engine === 'vela') {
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

  async sweepStale(scope: 'all' | 'local' | 'remote' = 'all'): Promise<void> {
    const protectedKeys = new Set<string>(this.activeCleanupKeys)
    for (const thread of this.threads.values()) {
      if (thread.cleanup) {
        protectedKeys.add(sideChatCleanupKey(thread.cleanup))
      }
    }
    for (const entry of this.ledger.load()) {
      if (scope === 'local' && entry.machine !== null) continue
      if (scope === 'remote' && entry.machine === null) continue
      const key = sideChatCleanupKey(entry)
      if (protectedKeys.has(key) || this.activeCleanupKeys.has(key)) continue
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
      recordCleanup: (rec) => {
        this.activeCleanupKeys.add(sideChatCleanupKey(rec))
        this.ledger.record(rec)
      },
      cleanupRecord: async (rec) => {
        try {
          await this.cleanupRecord(rec)
        } finally {
          if (rec) this.activeCleanupKeys.delete(sideChatCleanupKey(rec))
        }
      },
      withTerminalLock: this.withAgyLock,
      isThreadAlive: (id) => !this.disposed && this.threads.has(id),
      agyOpenMs: this.agyOpenMs,
      agyPollMs: this.agyPollMs,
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

  private trackCleanup(record: SideChatCleanupRecord): () => void {
    const key = sideChatCleanupKey(record)
    this.activeCleanupKeys.add(key)
    this.ledger.record(record)
    return () => {
      this.activeCleanupKeys.delete(key)
    }
  }

  private async cleanupRecord(
    record: SideChatCleanupRecord | null,
  ): Promise<void> {
    if (!record) return
    const ok = await executeSideChatCleanup(record, this.runCleanupExec, {
      homeDir: this.homeDir,
      tmpDir: this.tmpDir,
      deleteLocalVelaSideSession: this.velaOpts.deleteLocalVelaSideSession,
    }).catch(() => false)
    if (ok) this.ledger.remove(record)
  }

  private saveThread(
    ctx: FirstTurnCtx<FileSessionBinding | VelaRpcBinding>,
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
      parentPath: ctx.binding.kind === 'file' ? ctx.binding.path : '',
      ...(ctx.binding.kind === 'file' && ctx.binding.fullPath
        ? { parentFullPath: ctx.binding.fullPath }
        : {}),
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

  private adapterHost(): AdapterSideChatHost {
    return {
      client: this.client,
      tmpDir: this.tmpDir,
      runCommand: this.runCommand,
      readTextFile: this.readTextFile,
      velaOpts: this.velaOpts,
      trackCleanup: (record) => this.trackCleanup(record),
      cleanupRecord: (record) => this.cleanupRecord(record),
      saveThread: (ctx, extra) => this.saveThread(ctx, extra),
      agyHost: () => this.agyHost(),
      cleanupAgyKey: (record) => {
        if (record) this.activeCleanupKeys.delete(sideChatCleanupKey(record))
      },
    }
  }

  private async runFirstTurn(
    ctx: FirstTurnCtx<FileSessionBinding | VelaRpcBinding>,
  ): Promise<HerdrSideChatAskResult> {
    const adapter = getHerdrEngineAdapter(ctx.binding.engine)
    if (!adapter?.runSideChatFirstTurn) {
      return fail(
        'side_question_unsupported',
        `Side questions are not supported for ${ctx.binding.engine} sessions.`,
      )
    }
    return adapter.runSideChatFirstTurn(this.adapterHost(), ctx)
  }

  private async runFollowUpTurn(
    thread: SideChatThread,
    question: string,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<HerdrSideChatAskResult> {
    const adapter = getHerdrEngineAdapter(thread.engine)
    if (!adapter?.runSideChatFollowUp) {
      return fail(
        'side_question_unsupported',
        `Side question follow-ups are not supported for ${thread.engine} sessions.`,
      )
    }
    return adapter.runSideChatFollowUp(
      this.adapterHost(),
      thread,
      question,
      deadlineMs,
      signal,
    )
  }
}
