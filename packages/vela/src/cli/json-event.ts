import type { RuntimeEvent, StreamDeltaEvent } from '../runtime/events.ts'

/** JSON.stringify that writes Errors (including DOMException) as `{ name, message }` and bigints as strings. */
export function toJsonLine(value: unknown): string {
  return `${JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) return { name: v.name, message: v.message }
    if (typeof v === 'bigint') return v.toString()
    return v
  })}\n`
}

/** Formats a v0.9 `RuntimeEvent` or `StreamDeltaEvent` directly as a `--mode json` NDJSON line. */
export function jsonEvent(event: RuntimeEvent | StreamDeltaEvent): string {
  return toJsonLine(event)
}

/** Error codes meaning the reader of stdout went away (e.g. `vela --mode json … | head -3`). */
const CLOSED_PIPE_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
])
let guarded = false
let stdoutClosed = false
let stdoutCloseHandler: ((code: string) => void) | undefined

function closedPipeCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && CLOSED_PIPE_CODES.has(code)
    ? code
    : undefined
}

/** Returns true once stdout has reported a closed downstream pipe (`EPIPE` / destroyed stream). */
export function isStdoutClosed(): boolean {
  return stdoutClosed
}

/**
 * Registers the handler invoked once when stdout closes (`EPIPE` / `ERR_STREAM_DESTROYED` /
 * `ERR_STREAM_WRITE_AFTER_END`). Returns an unregister function.
 */
export function setStdoutCloseHandler(
  handler: ((code: string) => void) | undefined,
): () => void {
  stdoutCloseHandler = handler
  return () => {
    if (stdoutCloseHandler === handler) stdoutCloseHandler = undefined
  }
}

function onStdoutError(error: unknown): void {
  const pipeCode = closedPipeCode(error)
  if (pipeCode) {
    if (stdoutClosed) return
    stdoutClosed = true
    if (stdoutCloseHandler) {
      stdoutCloseHandler(pipeCode)
      return
    }
    process.exit(0)
  }
  if (stdoutClosed) return
  console.error(`[stdout] ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

/**
 * Write to stdout and wait for it to drain when the buffer is full.
 * All json / print protocol output goes through here; console is redirected to stderr.
 * If the reader closes stdout (EPIPE), the registered close handler runs (or the process exits 0).
 */
export function writeStdout(text: string): Promise<void> {
  if (stdoutClosed) return Promise.resolve()
  if (!guarded) {
    guarded = true
    process.stdout.on('error', onStdoutError)
  }
  try {
    if (process.stdout.write(text)) return Promise.resolve()
  } catch (error) {
    onStdoutError(error)
    return Promise.resolve()
  }
  if (stdoutClosed) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      process.stdout.off('drain', finish)
      process.stdout.off('close', finish)
      process.stdout.off('error', finish)
      resolve()
    }
    process.stdout.once('drain', finish)
    process.stdout.once('close', finish)
    process.stdout.once('error', finish)
  })
}

/** json / print modes: stdout carries only results and protocol; console output goes to stderr. */
export function redirectConsoleToStderr(): void {
  const toStderr = (...args: unknown[]) => console.error(...args)
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
}
