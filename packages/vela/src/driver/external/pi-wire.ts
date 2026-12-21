import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable } from 'node:stream'

import { jsonLines } from './json-lines.ts'
import { WireErrorClassifier } from './wire-errors.ts'

export async function* piFrames(stream: Readable) {
  for await (const line of jsonLines(stream, 'Pi', {
    maxMiB: 8,
    requireNewline: true,
  }))
    yield JSON.parse(line)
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
          WireErrorClassifier.toError({
            engine: 'pi',
            kind: 'refusal',
            method: waiter.command,
            raw: frame.error ?? 'invalid command in response',
          }),
        )
      else waiter.resolve(frame.data ?? {})
    }
    throw WireErrorClassifier.toError({
      engine: 'pi',
      kind: 'transport',
      dropReason: 'stream_closed',
      fallbackMessage: 'Pi closed its RPC stream',
    })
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
