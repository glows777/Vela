import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable } from 'node:stream'

export async function* piFrames(stream: Readable) {
  const limit = 8 * 1024 * 1024
  let pending = ''
  for await (const chunk of stream.setEncoding('utf8')) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()!
    if (Buffer.byteLength(pending) > limit)
      throw Error('Pi response exceeds 8 MiB')
    for (const line of lines) {
      if (Buffer.byteLength(line) > limit)
        throw Error('Pi response exceeds 8 MiB')
      if (line.trim()) yield JSON.parse(line)
    }
  }
}

interface PiEvent {
  type: string
  id?: string
  method?: string
  timeout?: number
  title?: string
  toolCallId?: string
  toolName?: string
  args?: unknown
  result?: unknown
  isError?: boolean
  options?: string[]
  prefill?: string
  placeholder?: string
  command?: string
  success?: boolean
  data?: Record<string, unknown>
  error?: string
  aborted?: boolean
  steering?: string[]
  followUp?: string[]
  finalError?: string
  assistantMessageEvent?: { type: string; delta?: string; contentIndex: number }
  message?:
    | string
    | {
        role: string
        content?: { type: string; text?: string }[]
        stopReason?: string
        errorMessage?: string
      }
}

export function piWire(
  child: ChildProcessWithoutNullStreams,
  onEvent: (event: PiEvent) => void,
): {
  ended: AbortSignal
  request(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
} {
  const pending = new Map<
    string,
    {
      command: string
      resolve: (value: Record<string, unknown>) => void
      reject: (error: Error) => void
    }
  >()
  let next = 0
  const read = async () => {
    for await (const frame of piFrames(child.stdout)) {
      if (frame.type !== 'response') {
        onEvent(frame)
        continue
      }
      const waiter = pending.get(frame.id)
      if (!waiter) continue
      pending.delete(frame.id)
      if (frame.command !== waiter.command || !frame.success)
        waiter.reject(
          Error(
            `Pi rejected ${waiter.command}: ${frame.error ?? 'invalid command in response'}`,
          ),
        )
      else waiter.resolve(frame.data ?? {})
    }
    throw Error('Pi closed its RPC stream')
  }
  const ended = new AbortController()
  void read().catch((error) => {
    ended.abort(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  })
  return {
    ended: ended.signal,
    request(command: string, params: Record<string, unknown> = {}) {
      ended.signal.throwIfAborted()
      const id = String(++next)
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { command, resolve, reject })
        child.stdin.write(
          `${JSON.stringify({ ...params, type: command, id })}\n`,
          (err) => {
            if (err) {
              pending.delete(id)
              reject(err)
            }
          },
        )
      })
    },
  }
}
