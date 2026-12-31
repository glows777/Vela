/**
 * Main-process Herdr `/btw` & `/side` side chat service.
 * Resolves active bound transcripts strictly in `main`, delegates engine
 * execution to `HerdrEngineAdapter`, enforces concurrency/LRU/idle caps, and
 * owns crash-recovery ledger sweeps and disposal cleanup.
 */

import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import type {
  HerdrSideChatAskInput,
  HerdrSideChatAskResult,
  HerdrSideChatVia,
} from '../../shared/herdr.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { isTranscriptEngine } from './parsers/normalize.ts'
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
} from './side-chat-engines.ts'
import {
  type AdapterSideChatFirstTurnContext,
  type AdapterSideChatHost,
  type CommandRunResult,
  createKeyedLock,
  createSideChatCommandRunner,
  createSideChatFileReader,
  sideChatFail as fail,
  type HerdrSideChatClient,
  type LocalSpawnInput,
  type SideChatCommandRunner,
  type SideChatFileReader,
  type AdapterSideChatThread as SideChatThread,
  spawnLocalSideCommand,
} from './side-chat-io.ts'
import type { ResolvedActiveBinding } from './transcript-watch.ts'

export type HerdrSideChatServiceOptions = {
  client: HerdrSideChatClient
  resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  velaAgentDir?: string
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  readTranscriptSummary?: (address: string) => Promise<string>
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

export class HerdrSideChatService {
  private readonly opts: HerdrSideChatServiceOptions
  private readonly homeDir: string
  private readonly tmpDir: string
  private readonly runCommand: SideChatCommandRunner
  private readonly runCleanupExec: CleanupExecFn
  private readonly readTextFile: SideChatFileReader
  private readonly ledger: SideChatLedger
  private readonly inFlight = new Map<
    string,
    { controller: AbortController; threadId?: string }
  >()
  private readonly threads = new Map<string, SideChatThread>()
  private readonly activeCleanupKeys = new Set<string>()
  private readonly withAgyLock = createKeyedLock()
  private disposed = false

  constructor(options: HerdrSideChatServiceOptions) {
    this.opts = options
    this.homeDir = options.homeDir ?? homedir()
    this.tmpDir = options.tmpDir ?? tmpdir()
    const resolveBin =
      options.resolveBinary ??
      ((cmd) => resolveLocalBinary(cmd, { homeDir: this.homeDir }))
    const runLocalFn =
      options.runLocal ??
      ((input) => spawnLocalSideCommand(input, resolveBin, this.homeDir))
    this.runCommand = createSideChatCommandRunner(options.client, runLocalFn)
    this.runCleanupExec = async ({
      machine,
      argv,
      env,
      timeoutMs = 15_000,
    }) => {
      const res = await this.runCommand({
        machine,
        argv,
        env,
        timeoutMs,
        signal: new AbortController().signal,
      })
      return { code: res.code, stderr: res.stderr }
    }
    this.readTextFile = createSideChatFileReader(options.client)
    this.ledger = new SideChatLedger(options.userDataDir)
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
    const maxAsking = this.opts.maxAsking ?? 4
    if (this.inFlight.size >= maxAsking) {
      return fail(
        'side_question_busy',
        `At most ${maxAsking} side questions can run at once.`,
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
    const deadlineMs = Date.now() + (this.opts.answerMs ?? 150_000)
    try {
      const resolved = await this.opts.resolveActiveBinding(input.terminal)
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
        return isTranscriptEngine(binding.engine) || binding.engine === 'vela'
          ? fail(
              'side_question_no_conversation',
              binding.kind === 'pending'
                ? 'Waiting for this conversation transcript to start.'
                : 'No conversation is bound to this terminal yet.',
            )
          : fail(
              'side_question_unsupported',
              `Side questions are not supported for ${binding.engine}.`,
            )
      }
      const adapter = getHerdrEngineAdapter(binding.engine)
      if (!adapter?.runSideChatFirstTurn) {
        return fail(
          'side_question_unsupported',
          `Side questions are not supported for ${binding.engine} sessions.`,
        )
      }
      return await adapter.runSideChatFirstTurn(this.adapterHost(), {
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
    for (const entry of this.inFlight.values()) {
      if (entry.threadId === threadId) entry.controller.abort()
    }
    await this.evictThread(thread)
  }

  async sweepStale(scope: 'all' | 'local' | 'remote' = 'all'): Promise<void> {
    const protectedKeys = new Set<string>(this.activeCleanupKeys)
    for (const thread of this.threads.values()) {
      if (thread.cleanup) protectedKeys.add(sideChatCleanupKey(thread.cleanup))
    }
    for (const entry of this.ledger.load()) {
      if (
        (scope === 'local' && entry.machine !== null) ||
        (scope === 'remote' && entry.machine === null)
      ) {
        continue
      }
      const key = sideChatCleanupKey(entry)
      if (protectedKeys.has(key) || this.activeCleanupKeys.has(key)) continue
      await this.cleanupRecord(entry).catch(() => {})
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.inFlight.values()) entry.controller.abort()
    this.inFlight.clear()
    for (const thread of [...this.threads.values()]) {
      void this.evictThread(thread).catch(() => {})
    }
  }

  private evictThread(thread: SideChatThread): Promise<void> {
    this.threads.delete(thread.id)
    if (thread.idleTimer) clearTimeout(thread.idleTimer)
    thread.idleTimer = undefined
    return this.cleanupRecord(thread.cleanup)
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
    if (thread.idleTimer) clearTimeout(thread.idleTimer)
    thread.idleTimer = undefined
    this.inFlight.set(requestId, { controller, threadId })
    const deadlineMs = Date.now() + (this.opts.answerMs ?? 150_000)
    try {
      const adapter = getHerdrEngineAdapter(thread.engine)
      return adapter?.runSideChatFollowUp
        ? await adapter.runSideChatFollowUp(
            this.adapterHost(),
            thread,
            question,
            deadlineMs,
            controller.signal,
          )
        : fail(
            'side_question_unsupported',
            `Side question follow-ups are not supported for ${thread.engine} sessions.`,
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
    const maxKept = this.opts.maxKept ?? 8
    while (this.threads.size >= maxKept) {
      let oldest: SideChatThread | null = null
      for (const c of this.threads.values()) {
        if (!c.inFlight && (!oldest || c.lastUsedMs < oldest.lastUsedMs)) {
          oldest = c
        }
      }
      if (!oldest) break
      void this.evictThread(oldest).catch(() => {})
    }
    this.threads.set(thread.id, thread)
    this.armIdleTimer(thread)
    return thread.id
  }

  private armIdleTimer(thread: SideChatThread): void {
    if (thread.idleTimer) clearTimeout(thread.idleTimer)
    thread.idleTimer = setTimeout(
      () => {
        thread.idleTimer = undefined
        if (this.disposed || this.threads.get(thread.id) !== thread) return
        if (thread.inFlight) {
          this.armIdleTimer(thread)
          return
        }
        void this.evictThread(thread).catch(() => {})
      },
      this.opts.idleMs ?? 30 * 60_000,
    )
  }

  private trackCleanup(record: SideChatCleanupRecord): () => void {
    const key = sideChatCleanupKey(record)
    this.activeCleanupKeys.add(key)
    this.ledger.record(record)
    return () => this.activeCleanupKeys.delete(key)
  }

  private async cleanupRecord(
    record: SideChatCleanupRecord | null,
  ): Promise<void> {
    if (!record) return
    const ok = await executeSideChatCleanup(record, this.runCleanupExec, {
      homeDir: this.homeDir,
      tmpDir: this.tmpDir,
      deleteLocalVelaSideSession: this.opts.deleteLocalVelaSideSession,
    }).catch(() => false)
    if (ok) this.ledger.remove(record)
  }

  private saveThread(
    ctx: AdapterSideChatFirstTurnContext,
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
      client: this.opts.client,
      tmpDir: this.tmpDir,
      runCommand: this.runCommand,
      readTextFile: this.readTextFile,
      resolveActiveBinding: this.opts.resolveActiveBinding,
      withTerminalLock: this.withAgyLock,
      isThreadAlive: (id) => !this.disposed && this.threads.has(id),
      agyOpenMs: this.opts.agyOpenMs ?? 20_000,
      agyPollMs: this.opts.agyPollMs ?? 250,
      velaAgentDir: this.opts.velaAgentDir,
      readTranscriptSummary: this.opts.readTranscriptSummary,
      trackCleanup: (r) => this.trackCleanup(r),
      cleanupRecord: (r) => this.cleanupRecord(r),
      saveThread: (c, e) => this.saveThread(c, e),
    }
  }
}
