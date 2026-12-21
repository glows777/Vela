import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import type { DriverTurnResult } from '../../runtime/driver.ts'
import type { ExternalQuestion } from '../../runtime/external-question.ts'
import type { DriverModelOptions } from '../../shared/external-drivers.ts'
import type { ImageContent } from '../../shared/messages.ts'
import { signalProcessTree } from '../tools/process-tree.ts'
import { buildBootstrapEnv } from './bootstrap-env.ts'
import type { RuntimeControlConnection } from './role-guidance.ts'

export type AskExternal = (
  request: Pick<ExternalQuestion, 'kind' | 'request' | 'fields'>,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>

export interface NativeProbe {
  launch: Launcher
  cwd: string
  previous: string | null
  signal: AbortSignal
  channel: boolean
  spawn(
    args: string[],
    launch?: Launcher,
    cwd?: string,
    purpose?: 'main' | 'helper',
  ): ReturnType<typeof startExternalProcess>
}
export type NativeOptions = Omit<DriverModelOptions, 'source'>
export interface NativeOpen extends NativeProbe {
  sessionId: string // Vela
  agentDir: string
  history: 'new' | 'unsent' | 'uncertain' | 'confirmed'
  historyRoot?: string
  sourceCwd?: string // persisted fork source metadata
  control?: RuntimeControlConnection
  ask: AskExternal
  revoke(error: Error): void // abort lifetime, closes process and control grant
  branching: boolean // fork-only open, no project grant
  model: string | null
  thinkingLevel: string | null
  mode: string | null
}
export interface ExternalPrompt {
  text: string
  images: ImageContent[]
  id: string // stable UUID for this send
  inputIds: string[] // original inbox IDs, combined in this one send
}
export type NativeResult = DriverTurnResult & {
  report?: NativeReport
  resultId?: string // REQUIRED for native completed results, unique within native session
  inputIds?: string[] // REQUIRED for native completed results, covered ExternalPrompt.id UUIDs (not inbox IDs)
  before?: string // optional opaque fork point before single user input
  after?: string // optional opaque fork point after this assistant
}
export interface NativeEvents {
  result(result: NativeResult): void // synchronous intermediate projection; throw = terminate
  reasoning(active: boolean): void
}
export interface NativeToolUpdate {
  id: string
  name: string
  status?: string
  input?: unknown
  output?: unknown
  content?: unknown
  contentIndex?: number
  /** Bounded literal command output through the latest chunk. */
  outputPreview?: string
  returnedImages?: { data?: string; fileId?: string }[]
}
export interface NativeReport {
  model?: string
  usage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cachedReadTokens?: number | null
    cachedWriteTokens?: number | null
    thoughtTokens?: number | null
  }
  cost?: { amount: number; currency: string }
  costBefore?: { amount: number; currency: string }
  stats?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cost?: number
  }
  before?: NativeReport['stats']
}
export interface ExternalPeer {
  historyRoot?: string
  id: string
  prompt(
    input: ExternalPrompt,
    delta: (
      kind: 'text_delta' | 'thinking_delta',
      text: string,
      index: number,
      commentary?: boolean,
    ) => void,
    tool?: (update: NativeToolUpdate) => void,
    events?: NativeEvents,
  ): Promise<NativeResult>
  steer(input: ExternalPrompt): Promise<boolean>
  cancel(): Promise<void>
  set(
    category: 'model' | 'thought_level' | 'mode',
    value: string,
  ): Promise<void>
  setModel?(ref: string): Promise<string | undefined>
  forkMessages?(): Promise<string[]>
  branch?(
    entry?: string,
    cwd?: string,
  ): Promise<{
    cancelled: boolean
    file?: string
    selectedText?: string
    sourceCwd?: string
    historyRoot?: string
  }>
}

export interface Launcher {
  identity: string
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

/** Own the child and its descendants until stdio closes, including failed initialization. */
export function startExternalProcess(
  launch: Launcher,
  cwd: string,
  args: string[],
): {
  child: ChildProcessWithoutNullStreams
  ended: AbortSignal
  close(): Promise<void>
} {
  const child = spawn(launch.command, [...launch.args, ...args], {
    env: buildBootstrapEnv({ hostEnv: launch.env }),
    cwd,
    stdio: 'pipe',
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  const ended = new AbortController()
  const fail = (error: Error) => ended.abort(error)
  child.stderr.resume()
  child.once('error', fail)
  child.stdin.on('error', fail)
  const closed = new Promise<void>((resolve) =>
    child.once('close', (code, signal) => {
      fail(Error(`External driver exited (${signal ?? code})`))
      resolve()
    }),
  )
  let closing: Promise<void> | undefined
  return {
    child,
    ended: ended.signal,
    close() {
      closing ??= (async () => {
        fail(Error('External driver closed'))
        try {
          await signalProcessTree(child, 'SIGKILL')
        } catch (cause) {
          if (
            process.platform !== 'darwin' ||
            (cause as NodeJS.ErrnoException).code !== 'EPERM'
          )
            throw cause
          // Darwin can deny a group signal between EOF and reaping the leader.
          // Retry the group even after exit: descendants may still be alive.
          await Promise.race([closed, delay(100)])
          await signalProcessTree(child, 'SIGKILL')
        } finally {
          child.stdin.destroy()
          child.stdout.destroy()
          child.stderr.destroy()
        }
        await closed
      })()
      return closing
    },
  }
}

/** Race potentially blocked I/O against child loss and optional command deadlines. */
export async function withSignal<T>(
  request: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let abort: (() => void) | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason)
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      }),
    ])
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}
