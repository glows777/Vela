import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import type { DriverTurnResult } from '../../runtime/driver.ts'
import type { ImageContent } from '../../shared/messages.ts'
import { signalProcessTree } from '../tools/process-tree.ts'

export interface ExternalPrompt {
  text: string
  images: ImageContent[]
}

export interface NativeToolUpdate {
  id: string
  name: string
  status?: string
  input?: unknown
  output?: unknown
  content?: unknown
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
  id: string
  prompt(
    input: ExternalPrompt,
    delta: (
      kind: 'text_delta' | 'thinking_delta',
      text: string,
      index: number,
    ) => void,
    tool?: (update: NativeToolUpdate) => void,
  ): Promise<DriverTurnResult & { report?: NativeReport }>
  steer(input: ExternalPrompt): Promise<boolean>
  cancel(): Promise<void>
  set(
    category: 'model' | 'thought_level' | 'mode',
    value: string,
  ): Promise<void>
  forkMessages?(): Promise<string[]>
  branch?(
    entry?: string,
    cwd?: string,
  ): Promise<{ cancelled: boolean; file?: string; selectedText?: string }>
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
    env: launch.env,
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
