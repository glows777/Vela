/**
 * Local (`child_process.spawn`) and remote (`HerdrClient.machineExec` / `fileRead`)
 * execution, bounded file I/O, unified fork-turn lifecycle, and cleanup ownership
 * primitives for Herdr side chat (Layer 0 — zero adapter registry imports).
 */

import { spawn } from 'node:child_process'
import type {
  HerdrSideChatAskResult,
  HerdrSideChatErrorCode,
  HerdrSideChatVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import type { HerdrClient } from './client.ts'
import type {
  FileSessionBinding,
  SessionBinding,
  TranscriptEngine,
} from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import {
  buildFollowUpSideQuestionPrompt,
  buildLocalSpawnPath,
  buildSideQuestionPrompt,
  clampSideAnswer,
  type SideChatExchangeSummary,
  type SideChatParseResult,
} from './side-chat-engines.ts'
import type { ResolvedActiveBinding } from './transcript-store/types.ts'
import { withAsyncKeyLock } from './worktree-trust-toml.ts'

const LOCAL_MAX_STDOUT_BYTES = 16 * 1024 * 1024
const LOCAL_MAX_STDERR_BYTES = 1 * 1024 * 1024
const LOCAL_CLAUDE_HEAD_BYTES = 512 * 1024
const LOCAL_AGY_TAIL_BYTES = 4 * 1024 * 1024
const SIGKILL_GRACE_MS = 2_000

type SideChatCleanupBase = {
  id: string
  parentSessionId: string
  machine: string | null
  sinceMs: number
}

export type SideChatCleanupRecord = SideChatCleanupBase &
  (
    | { kind: 'claude'; projectDir: string; claudeConfigDir?: string }
    | { kind: 'codex'; codexHome?: string }
    | { kind: 'pi'; scratchDir: string }
    | { kind: 'agy'; agyRoot: string; agyDataDir?: string }
    | { kind: 'vela'; agentDir?: string }
  )

export type CleanupProofResult =
  | { ok: true; alreadyGone?: boolean; targets?: string[] }
  | { ok: false; reason: string }

export type OwnershipVerifyOptions = {
  homeDir?: string
  tmpDir?: string
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
}

export type CleanupExecFn = (input: {
  machine: string | null
  argv: string[]
  env?: Record<string, string>
  timeoutMs?: number
}) => Promise<{ code: number | null; stderr?: string }>

export type EngineSideChatCleanupDescriptor = {
  readonly requireUuid?: boolean
  isValidRecord(rec: Record<string, unknown>): boolean
  verifyOwnership(
    record: SideChatCleanupRecord,
    options: OwnershipVerifyOptions,
  ): CleanupProofResult
  executeCleanup(
    record: SideChatCleanupRecord,
    proof: Extract<CleanupProofResult, { ok: true }>,
    execFn: CleanupExecFn,
    options: OwnershipVerifyOptions,
  ): Promise<boolean>
}

export type LocalSpawnInput = {
  argv: string[]
  cwd?: string
  env?: Record<string, string>
  stdin?: string
  timeoutMs: number
  signal: AbortSignal
}

export type CommandRunResult = {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  aborted: boolean
}

export type HerdrSideChatClient = Pick<
  HerdrClient,
  'getSnapshot' | 'send' | 'fileRead' | 'machineExec'
>

export type SideChatCommandRunner = (input: {
  machine: string | null
  argv: string[]
  cwd?: string
  env?: Record<string, string>
  stdin?: string
  timeoutMs: number
  signal: AbortSignal
  onLateRemoteSettle?: (stdout: string) => void
}) => Promise<CommandRunResult>

export type SideChatFileReader = (
  machine: string | null,
  filePath: string,
  mode: 'head' | 'tail',
) => Promise<string | null>

export type AdapterSideChatThread = {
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

export type AdapterSideChatFirstTurnContext = {
  readonly terminal: HerdrTerminal
  readonly binding:
    | FileSessionBinding
    | Extract<SessionBinding, { kind: 'vela-rpc' }>
  readonly homeDir: string
  readonly agyDataDir?: string
  readonly question: string
  readonly deadlineMs: number
  readonly signal: AbortSignal
}

export type AdapterSideChatHost = {
  readonly client: HerdrSideChatClient
  readonly tmpDir: string
  readonly runCommand: SideChatCommandRunner
  readonly readTextFile: SideChatFileReader
  readonly resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  readonly withTerminalLock: <T>(
    address: string,
    fn: () => Promise<T>,
  ) => Promise<T>
  readonly isThreadAlive: (threadId: string) => boolean
  readonly agyOpenMs: number
  readonly agyPollMs: number
  readonly velaAgentDir?: string
  readonly readTranscriptSummary?: (address: string) => Promise<string>
  trackCleanup(record: SideChatCleanupRecord): () => void
  cleanupRecord(record: SideChatCleanupRecord | null): Promise<void>
  saveThread(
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
  ): string | null
}

const ABORTED_RESULT: CommandRunResult = {
  stdout: '',
  stderr: '',
  code: null,
  timedOut: false,
  aborted: true,
}

export function sleepAbortable(
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function spawnLocalSideCommand(
  input: LocalSpawnInput,
  resolveBin: (command: string) => string | null,
  homeDir?: string,
): Promise<CommandRunResult> {
  if (input.signal.aborted) return Promise.resolve({ ...ABORTED_RESULT })
  const command = input.argv[0]
  const binary = command ? resolveBin(command) : null
  if (!command || !binary) {
    return Promise.resolve({
      stdout: '',
      stderr: command
        ? `Could not find "${command}" on PATH.`
        : 'Missing command binary.',
      code: 127,
      timedOut: false,
      aborted: false,
    })
  }

  return new Promise((resolve) => {
    const child = spawn(binary, input.argv.slice(1), {
      cwd: input.cwd,
      env: {
        ...process.env,
        ...input.env,
        PATH: buildLocalSpawnPath(binary, homeDir ? { homeDir } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const capture = (
      stream: NodeJS.ReadableStream | null,
      chunks: Buffer[],
      maxBytes: number,
    ) => {
      let bytes = 0
      stream?.on('data', (chunk: Buffer) => {
        if (bytes >= maxBytes) return
        const slice = chunk.subarray(0, maxBytes - bytes)
        chunks.push(slice)
        bytes += slice.byteLength
      })
    }
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const safeKill = (sig: NodeJS.Signals) => {
      try {
        child.kill(sig)
      } catch {
        // already exited
      }
    }
    const terminate = () => {
      if (settled) return
      safeKill('SIGTERM')
      killTimer ??= setTimeout(() => safeKill('SIGKILL'), SIGKILL_GRACE_MS)
    }
    const onAbort = () => {
      aborted = true
      terminate()
    }
    input.signal.addEventListener('abort', onAbort, { once: true })
    const timeoutTimer = setTimeout(
      () => {
        timedOut = true
        terminate()
      },
      Math.max(100, input.timeoutMs),
    )

    const finish = (code: number | null, fallbackErr?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      input.signal.removeEventListener('abort', onAbort)
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8') || fallbackErr || '',
        code,
        timedOut,
        aborted,
      })
    }

    capture(child.stdout, outChunks, LOCAL_MAX_STDOUT_BYTES)
    capture(child.stderr, errChunks, LOCAL_MAX_STDERR_BYTES)
    child.on('error', (err) => finish(null, err.message))
    child.on('close', (code) => finish(code))
    child.stdin?.on('error', () => {})
    if (input.stdin !== undefined) child.stdin?.end(input.stdin, 'utf8')
    else child.stdin?.end()
  })
}

export function createSideChatCommandRunner(
  client: HerdrSideChatClient,
  runLocalFn: (input: LocalSpawnInput) => Promise<CommandRunResult>,
): SideChatCommandRunner {
  return async (input) => {
    if (input.signal.aborted) return { ...ABORTED_RESULT }
    if (input.machine === null) return runLocalFn(input)

    const remotePromise = client.machineExec({
      on: input.machine,
      argv: input.argv,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.env && Object.keys(input.env).length > 0
        ? { env: input.env }
        : {}),
      ...(input.stdin !== undefined ? { input: input.stdin } : {}),
      timeout: Math.max(1, Math.ceil(input.timeoutMs / 1000)),
    })

    let aborted = false
    return new Promise((resolve) => {
      const onAbort = () => {
        aborted = true
        resolve({ ...ABORTED_RESULT })
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      const settle = (
        res: CommandRunResult | null,
        lateStdout: string,
        fallbackErr?: string,
      ) => {
        input.signal.removeEventListener('abort', onAbort)
        if (aborted) {
          input.onLateRemoteSettle?.(lateStdout)
          return
        }
        resolve(
          res ?? {
            stdout: '',
            stderr: fallbackErr ?? '',
            code: null,
            timedOut: false,
            aborted: false,
          },
        )
      }
      void remotePromise.then(
        (res) =>
          settle(
            {
              stdout: res.stdout,
              stderr: res.stderr,
              code: res.code,
              timedOut: res.timed_out,
              aborted: false,
            },
            res.stdout,
          ),
        (err) =>
          settle(null, '', err instanceof Error ? err.message : String(err)),
      )
    })
  }
}

export function createSideChatFileReader(
  client: HerdrSideChatClient,
): SideChatFileReader {
  return async (machine, filePath, mode) => {
    if (machine === null) {
      return mode === 'head'
        ? readLocalBoundedNoFollow(filePath, LOCAL_CLAUDE_HEAD_BYTES)
        : readLocalBoundedNoFollow(filePath, LOCAL_AGY_TAIL_BYTES, {
            fromTail: true,
          })
    }
    let offset = 1
    let limit = 20
    if (mode === 'tail') {
      const probe = await client
        .fileRead({ on: machine, path: filePath, offset: 1, limit: 1 })
        .catch(() => null)
      if (!probe || probe.lines <= 0) return null
      offset = Math.max(1, probe.lines - 199)
      limit = 200
    }
    const res = await client
      .fileRead({ on: machine, path: filePath, offset, limit })
      .catch(() => null)
    return res && res.last >= res.first ? res.text : null
  }
}

export const localEnvVar = (
  machine: string | null,
  name: string,
): string | undefined =>
  machine === null ? process.env[name]?.trim() || undefined : undefined

export const sideChatFail = (
  code: HerdrSideChatErrorCode,
  message: string,
): HerdrSideChatAskResult => ({ ok: false, code, message })

export function checkSideChatRunOutcome(
  res: CommandRunResult,
  parsed: SideChatParseResult & { hadStructuredError?: boolean },
  fallbackMsg: string,
  firstStderrLine = false,
): HerdrSideChatAskResult | null {
  if (res.aborted) {
    return sideChatFail(
      'side_question_cancelled',
      getMainTranslator()('main.herdr.sideChat.cancelled'),
    )
  }
  if (res.timedOut) {
    return sideChatFail(
      'side_question_timeout',
      getMainTranslator()('main.herdr.sideChat.timedOut'),
    )
  }
  if (!parsed.ok && parsed.hadStructuredError) {
    return sideChatFail('side_question_failed', parsed.message)
  }
  if (res.code !== 0) {
    const stderrDetail = firstStderrLine
      ? res.stderr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean)
      : res.stderr.trim()
    return sideChatFail(
      'side_question_failed',
      firstStderrLine
        ? (stderrDetail ?? (!parsed.ok ? parsed.message : fallbackMsg))
        : !parsed.ok
          ? parsed.message
          : stderrDetail || fallbackMsg,
    )
  }
  return parsed.ok ? null : sideChatFail('side_question_failed', parsed.message)
}

/** Unified fork/summary first-turn runner supporting pre-tracked (`claude`, `pi`) and post-tracked (`codex`, `vela`, `agy`) cleanup. */
export async function runForkFirstTurn<
  TParsed extends SideChatParseResult & { hadStructuredError?: boolean },
>(
  host: Pick<
    AdapterSideChatHost,
    'runCommand' | 'trackCleanup' | 'cleanupRecord' | 'saveThread'
  >,
  input: {
    ctx?: AdapterSideChatFirstTurnContext
    machine: string | null
    argv: string[]
    cwd: string
    env: Record<string, string>
    question?: string
    stdin?: string
    deadlineMs: number
    timeoutMs?: number
    signal: AbortSignal
    parseOutput: (stdout: string) => TParsed
    opName: string
    fixedCopyId?: string
    preCleanup?: SideChatCleanupRecord
    postCleanup?: {
      getCopyId: (parsed: TParsed) => string | null
      makeCleanup: (copyId: string) => SideChatCleanupRecord
    }
    checkOutcome?: (
      res: CommandRunResult,
      parsed: TParsed,
    ) => HerdrSideChatAskResult | null
    onFailure?: (
      res: CommandRunResult,
      err: HerdrSideChatAskResult | null,
    ) => 'retry' | HerdrSideChatAskResult
    onRetry?: () => Promise<HerdrSideChatAskResult>
    onSuccess?: (
      answer: string,
      copyId: string | null,
      cleanup: SideChatCleanupRecord | null,
    ) => Promise<HerdrSideChatAskResult> | HerdrSideChatAskResult
  },
): Promise<HerdrSideChatAskResult> {
  const preRelease = input.preCleanup
    ? host.trackCleanup(input.preCleanup)
    : null
  let handOffLateSettle = false
  let postRelease: (() => void) | null = null
  let shouldRetry = false
  const stdin =
    input.stdin !== undefined
      ? input.stdin
      : input.question !== undefined
        ? buildSideQuestionPrompt(input.question)
        : undefined
  try {
    const res = await host.runCommand({
      machine: input.machine,
      argv: input.argv,
      cwd: input.cwd,
      env: input.env,
      ...(stdin !== undefined ? { stdin } : {}),
      timeoutMs:
        input.timeoutMs ?? Math.max(1_000, input.deadlineMs - Date.now()),
      signal: input.signal,
      onLateRemoteSettle: (lateStdout) => {
        if (input.preCleanup && preRelease) {
          void host.cleanupRecord(input.preCleanup).finally(preRelease)
        } else if (input.postCleanup) {
          const lateId = input.postCleanup.getCopyId(
            input.parseOutput(lateStdout),
          )
          if (lateId) {
            const rec = input.postCleanup.makeCleanup(lateId)
            const rel = host.trackCleanup(rec)
            void host.cleanupRecord(rec).finally(rel)
          }
        }
      },
    })
    const parsed = input.parseOutput(res.stdout)
    const copyId = input.postCleanup?.getCopyId(parsed) ?? null
    const cleanup =
      input.preCleanup ??
      (copyId && input.postCleanup
        ? input.postCleanup.makeCleanup(copyId)
        : null)
    if (!input.preCleanup && cleanup) postRelease = host.trackCleanup(cleanup)

    const err = input.checkOutcome
      ? input.checkOutcome(res, parsed)
      : checkSideChatRunOutcome(res, parsed, `${input.opName} failed.`)
    if (err || !parsed.ok) {
      if (input.preCleanup && res.aborted && input.machine !== null) {
        handOffLateSettle = true
      } else {
        await host.cleanupRecord(cleanup)
      }
      const action = input.onFailure?.(res, err)
      if (action === 'retry') {
        shouldRetry = true
      } else {
        return (
          action ??
          err ??
          sideChatFail('side_question_failed', `${input.opName} failed.`)
        )
      }
    } else {
      const answer = clampSideAnswer(parsed.answer)
      if (input.onSuccess) return await input.onSuccess(answer, copyId, cleanup)
      const effectiveId = input.fixedCopyId ?? copyId
      return {
        ok: true,
        answer,
        via: 'fork',
        thread:
          effectiveId && input.ctx
            ? host.saveThread(input.ctx, {
                cwd: input.cwd,
                via: 'fork',
                copyId: effectiveId,
                cleanup,
                answer,
              })
            : null,
      }
    }
  } finally {
    postRelease?.()
    if (!handOffLateSettle) preRelease?.()
  }
  return shouldRetry && input.onRetry
    ? input.onRetry()
    : sideChatFail('side_question_failed', `${input.opName} failed.`)
}

/** Shared single-shot side-chat command executor used by fork follow-ups and stateless print turns. */
export async function runSimpleSidePrint(input: {
  runCommand: SideChatCommandRunner
  machine: string | null
  argv: string[]
  cwd: string
  env: Record<string, string>
  stdin?: string
  deadlineMs: number
  signal: AbortSignal
  parseOutput: (
    stdout: string,
  ) => SideChatParseResult & { hadStructuredError?: boolean }
  opName: string
  firstStderrLine?: boolean
}): Promise<
  { ok: true; answer: string } | { ok: false; result: HerdrSideChatAskResult }
> {
  const res = await input.runCommand({
    machine: input.machine,
    argv: input.argv,
    cwd: input.cwd,
    env: input.env,
    ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
    timeoutMs: Math.max(1_000, input.deadlineMs - Date.now()),
    signal: input.signal,
  })
  const parsed = input.parseOutput(res.stdout)
  const fallback =
    input.firstStderrLine && res.code !== null
      ? `${input.opName} failed (exit ${res.code}).`
      : `${input.opName} failed.`
  const err = checkSideChatRunOutcome(
    res,
    parsed,
    fallback,
    input.firstStderrLine,
  )
  return err || !parsed.ok
    ? {
        ok: false,
        result: err ?? sideChatFail('side_question_failed', fallback),
      }
    : { ok: true, answer: clampSideAnswer(parsed.answer) }
}

/** Switch-free fork follow-up turn runner parameterized by each engine adapter. */
export async function runForkFollowUpTurn(
  runCommand: SideChatCommandRunner,
  thread: {
    id: string
    machine: string | null
    cwd: string
    via: HerdrSideChatVia
    exchanges: SideChatExchangeSummary[]
  },
  spec: {
    argv: string[]
    env: Record<string, string>
    parseOutput: (stdout: string) => SideChatParseResult
    opName: string
  },
  question: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<HerdrSideChatAskResult> {
  const out = await runSimpleSidePrint({
    runCommand,
    machine: thread.machine,
    argv: spec.argv,
    cwd: thread.cwd,
    env: spec.env,
    stdin: buildFollowUpSideQuestionPrompt(question),
    deadlineMs,
    signal,
    parseOutput: spec.parseOutput,
    opName: spec.opName,
  })
  if (!out.ok) return out.result
  thread.exchanges.push({ question, answer: out.answer })
  return { ok: true, answer: out.answer, via: thread.via, thread: thread.id }
}

export function createKeyedLock(): <T>(
  key: string,
  fn: () => Promise<T>,
) => Promise<T> {
  const locks = new Map<string, Promise<void>>()
  return (key, fn) => withAsyncKeyLock(locks, key, fn)
}
