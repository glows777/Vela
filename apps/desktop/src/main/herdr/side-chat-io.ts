/**
 * Local (`child_process.spawn`) and remote (`HerdrClient.machineExec` / `fileRead`)
 * execution and bounded file I/O helpers for Herdr side chat.
 */

import { spawn } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs'
import path from 'node:path'
import type {
  HerdrSideChatAskResult,
  HerdrSideChatErrorCode,
  HerdrSideChatVia,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import {
  type CleanupExecFn,
  REMOTE_PI_SCRATCH_RE,
} from './side-chat-cleanup.ts'
import {
  buildClaudeEnv,
  buildClaudeResumeArgv,
  buildCodexEnv,
  buildCodexResumeArgv,
  buildFollowUpSideQuestionPrompt,
  buildLocalSpawnPath,
  buildPiEnv,
  buildPiResumeArgv,
  clampSideAnswer,
  parseClaudeOutput,
  parseCodexOutput,
  parsePiOutput,
  type SideChatExchangeSummary,
} from './side-chat-engines.ts'

const LOCAL_MAX_STDOUT_BYTES = 16 * 1024 * 1024
const LOCAL_MAX_STDERR_BYTES = 1 * 1024 * 1024
const LOCAL_CLAUDE_HEAD_BYTES = 512 * 1024
const LOCAL_AGY_TAIL_BYTES = 4 * 1024 * 1024
const SIGKILL_GRACE_MS = 2_000
const AGY_FULL_LOG_SUFFIX = '.system_generated/logs/transcript_full.jsonl'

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

function readLocalHeadNoFollow(
  filePath: string,
  maxBytes: number,
): string | null {
  if (!filePath || filePath.includes('\0')) return null
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(filePath, flags)
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return null
    const toRead = Math.min(info.size, maxBytes)
    if (toRead <= 0) return ''
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return buf.subarray(0, offset).toString('utf8')
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function readLocalTailNoFollow(
  filePath: string,
  maxBytes: number,
): string | null {
  if (!filePath || filePath.includes('\0')) return null
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(filePath, flags)
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return null
    const start = Math.max(0, info.size - maxBytes)
    const toRead = info.size - start
    if (toRead <= 0) return ''
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    let text = buf.subarray(0, offset).toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      if (nl >= 0) text = text.slice(nl + 1)
    }
    return text
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

export function spawnLocalSideCommand(
  input: LocalSpawnInput,
  resolveBin: (command: string) => string | null,
  homeDir?: string,
): Promise<CommandRunResult> {
  if (input.signal.aborted) {
    return Promise.resolve({
      stdout: '',
      stderr: '',
      code: null,
      timedOut: false,
      aborted: true,
    })
  }
  const command = input.argv[0]
  if (!command) {
    return Promise.resolve({
      stdout: '',
      stderr: 'Missing command binary.',
      code: 127,
      timedOut: false,
      aborted: false,
    })
  }
  const binary = resolveBin(command)
  if (!binary) {
    return Promise.resolve({
      stdout: '',
      stderr: `Could not find "${command}" on PATH.`,
      code: 127,
      timedOut: false,
      aborted: false,
    })
  }

  return new Promise((resolve) => {
    const nextPath = buildLocalSpawnPath(binary, {
      ...(homeDir ? { homeDir } : {}),
    })
    const child = spawn(binary, input.argv.slice(1), {
      cwd: input.cwd,
      env: { ...process.env, ...input.env, PATH: nextPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const terminate = () => {
      if (settled) return
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // already exited
          }
        }, SIGKILL_GRACE_MS)
      }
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
      const stderr = Buffer.concat(errChunks).toString('utf8')
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: stderr || fallbackErr || '',
        code,
        timedOut,
        aborted,
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes >= LOCAL_MAX_STDOUT_BYTES) return
      const slice = chunk.subarray(0, LOCAL_MAX_STDOUT_BYTES - outBytes)
      outChunks.push(slice)
      outBytes += slice.byteLength
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= LOCAL_MAX_STDERR_BYTES) return
      const slice = chunk.subarray(0, LOCAL_MAX_STDERR_BYTES - errBytes)
      errChunks.push(slice)
      errBytes += slice.byteLength
    })
    child.on('error', (err) => finish(null, err.message))
    child.on('close', (code) => finish(code))
    child.stdin?.on('error', () => {})
    if (input.stdin !== undefined) {
      child.stdin?.end(input.stdin, 'utf8')
    } else {
      child.stdin?.end()
    }
  })
}

export function createSideChatCommandRunner(
  client: HerdrSideChatClient,
  runLocalFn: (input: LocalSpawnInput) => Promise<CommandRunResult>,
): SideChatCommandRunner {
  return async (input) => {
    if (input.signal.aborted) {
      return {
        stdout: '',
        stderr: '',
        code: null,
        timedOut: false,
        aborted: true,
      }
    }
    if (input.machine === null) {
      return runLocalFn({
        argv: input.argv,
        cwd: input.cwd,
        env: input.env,
        stdin: input.stdin,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      })
    }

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
        resolve({
          stdout: '',
          stderr: '',
          code: null,
          timedOut: false,
          aborted: true,
        })
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      void remotePromise.then(
        (res) => {
          input.signal.removeEventListener('abort', onAbort)
          if (aborted) {
            input.onLateRemoteSettle?.(res.stdout)
            return
          }
          resolve({
            stdout: res.stdout,
            stderr: res.stderr,
            code: res.code,
            timedOut: res.timed_out,
            aborted: false,
          })
        },
        (error) => {
          input.signal.removeEventListener('abort', onAbort)
          if (aborted) {
            input.onLateRemoteSettle?.('')
            return
          }
          resolve({
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
            code: null,
            timedOut: false,
            aborted: false,
          })
        },
      )
    })
  }
}

export function createSideChatCleanupExec(
  client: HerdrSideChatClient,
  runLocalFn: (input: LocalSpawnInput) => Promise<CommandRunResult>,
): CleanupExecFn {
  return async (input) => {
    const timeoutMs = input.timeoutMs ?? 15_000
    if (input.machine === null) {
      const res = await runLocalFn({
        argv: input.argv,
        env: input.env,
        timeoutMs,
        signal: new AbortController().signal,
      })
      return { code: res.code, stderr: res.stderr }
    }
    const res = await client.machineExec({
      on: input.machine,
      argv: input.argv,
      ...(input.env ? { env: input.env } : {}),
      timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    })
    return { code: res.code, stderr: res.stderr }
  }
}

export function createSideChatFileReader(
  client: HerdrSideChatClient,
): SideChatFileReader {
  return async (machine, filePath, mode) => {
    if (machine === null) {
      return mode === 'head'
        ? readLocalHeadNoFollow(filePath, LOCAL_CLAUDE_HEAD_BYTES)
        : readLocalTailNoFollow(filePath, LOCAL_AGY_TAIL_BYTES)
    }
    if (mode === 'head') {
      const res = await client
        .fileRead({ on: machine, path: filePath, offset: 1, limit: 20 })
        .catch(() => null)
      return res && res.last >= res.first ? res.text : null
    }
    const probe = await client
      .fileRead({ on: machine, path: filePath, offset: 1, limit: 1 })
      .catch(() => null)
    if (!probe || probe.lines <= 0) return null
    const start = Math.max(1, probe.lines - 200 + 1)
    const res = await client
      .fileRead({ on: machine, path: filePath, offset: start, limit: 200 })
      .catch(() => null)
    return res && res.last >= res.first ? res.text : null
  }
}

export async function createPiScratchDir(
  client: HerdrSideChatClient,
  machine: string | null,
  tmpDir: string,
): Promise<string | null> {
  if (machine === null) {
    return mkdtempSync(path.join(tmpDir, 'vela-side-'))
  }
  const res = await client
    .machineExec({
      on: machine,
      argv: ['mktemp', '-d', '/tmp/vela-side-XXXXXX'],
      timeout: 10,
    })
    .catch(() => null)
  const dir = res?.code === 0 ? res.stdout.trim() : ''
  return REMOTE_PI_SCRATCH_RE.test(dir) ? dir : null
}

export async function findPiCopyFile(
  client: HerdrSideChatClient,
  machine: string | null,
  scratchDir: string,
): Promise<string | null> {
  if (machine === null) {
    try {
      const hit = readdirSync(scratchDir).find((name) =>
        name.endsWith('.jsonl'),
      )
      return hit ? path.join(scratchDir, hit) : null
    } catch {
      return null
    }
  }
  const res = await client
    .machineExec({
      on: machine,
      argv: ['ls', '-1', '--', scratchDir],
      timeout: 10,
    })
    .catch(() => null)
  if (res?.code !== 0) return null
  const hit = res.stdout
    .split('\n')
    .map((line) => line.trim())
    .find((name) => name.endsWith('.jsonl') && !name.includes('/'))
  return hit ? `${scratchDir}/${hit}` : null
}

export function agyRootFor(
  machine: string | null,
  homeDir: string,
  agyDataDir?: string,
): string {
  if (machine !== null) return '.gemini/antigravity-cli'
  return agyDataDir
    ? path.resolve(agyDataDir)
    : path.resolve(homeDir, '.gemini', 'antigravity-cli')
}

export function agyAnnotationPath(
  machine: string | null,
  agyRoot: string,
  sessionId: string,
): string {
  return machine === null
    ? path.join(agyRoot, 'annotations', `${sessionId}.pbtxt`)
    : `${agyRoot}/annotations/${sessionId}.pbtxt`
}

export function agyFullLogPath(
  machine: string | null,
  agyRoot: string,
  sessionId: string,
): string {
  return machine === null
    ? path.join(agyRoot, 'brain', sessionId, AGY_FULL_LOG_SUFFIX)
    : `${agyRoot}/brain/${sessionId}/${AGY_FULL_LOG_SUFFIX}`
}

export function localEnvVar(
  machine: string | null,
  name: string,
): string | undefined {
  return machine === null ? process.env[name]?.trim() || undefined : undefined
}

export function sideChatFail(
  code: HerdrSideChatErrorCode,
  message: string,
): HerdrSideChatAskResult {
  return { ok: false, code, message }
}

export function checkSideChatRunOutcome(
  res: CommandRunResult,
  parsed: { ok: true; answer: string } | { ok: false; message: string },
  label: string,
): HerdrSideChatAskResult | null {
  if (res.aborted) {
    return sideChatFail('side_question_cancelled', 'Side question cancelled.')
  }
  if (res.timedOut) {
    return sideChatFail('side_question_timeout', 'Side question timed out.')
  }
  if (!parsed.ok || res.code !== 0) {
    return sideChatFail(
      'side_question_failed',
      !parsed.ok ? parsed.message : res.stderr.trim() || `${label} failed.`,
    )
  }
  return null
}

export async function runForkFollowUpTurn(
  runCommand: SideChatCommandRunner,
  thread: {
    id: string
    machine: string | null
    engine: 'claude' | 'codex' | 'pi'
    parentSessionId: string
    cwd: string
    via: HerdrSideChatVia
    copyId: string
    copyFile?: string
    scratchDir?: string
    exchanges: SideChatExchangeSummary[]
  },
  question: string,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<HerdrSideChatAskResult> {
  if (thread.engine === 'pi' && (!thread.copyFile || !thread.scratchDir)) {
    return sideChatFail(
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

  const res = await runCommand({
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
  const err = checkSideChatRunOutcome(res, parsed, `${thread.engine} follow-up`)
  if (err || !parsed.ok) {
    return err ?? sideChatFail('side_question_failed', 'Side follow-up failed.')
  }
  const answer = clampSideAnswer(parsed.answer)
  thread.exchanges.push({ question, answer })
  return { ok: true, answer, via: thread.via, thread: thread.id }
}

export function createKeyedLock(): <T>(
  key: string,
  fn: () => Promise<T>,
) => Promise<T> {
  const locks = new Map<string, Promise<void>>()
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = prev.then(() => next)
    locks.set(key, queued)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (locks.get(key) === queued) locks.delete(key)
    }
  }
}
