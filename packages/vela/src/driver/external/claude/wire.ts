import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { jsonLines } from '../json-lines.ts'
import { type NativeProbe, withSignal } from '../transport.ts'
import { WireErrorClassifier } from '../wire-errors.ts'

type Payload = Record<string, unknown>
const reply = z.object({
  request_id: z.string(),
  subtype: z.string(),
  response: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
})
export function connect(
  options: NativeProbe,
  args: string[],
  env: NodeJS.ProcessEnv,
  receive: (frame: Payload) => void,
  onFailure?: (error: Error) => void,
  secrets?: readonly string[],
) {
  const { child, ended } = options.spawn(
    [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--replay-user-messages',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--thinking-display=summarized',
      ...args,
    ],
    { ...options.launch, env },
  )
  const failed = new AbortController()
  const signal = AbortSignal.any([options.signal, ended, failed.signal])
  const pending = new Map<
    string,
    {
      subtype: string
      resolve(value: Payload): void
      reject(error: Error): void
    }
  >()
  function fail(error: Error) {
    if (!signal.aborted) failed.abort(error)
  }
  signal.addEventListener(
    'abort',
    () => {
      for (const waiter of pending.values()) waiter.reject(signal.reason)
      pending.clear()
      if (!options.signal.aborted) onFailure?.(signal.reason)
    },
    { once: true },
  )
  async function read() {
    for await (const line of jsonLines(child.stdout, 'Claude')) {
      if (signal.aborted) return
      let frame: Payload
      try {
        frame = JSON.parse(line)
      } catch {
        throw WireErrorClassifier.toError({
          engine: 'claude-code',
          kind: 'transport',
          dropReason: 'invalid_json',
          fallbackMessage: 'Claude returned invalid stream JSON',
        })
      }
      if (!frame || typeof frame.type !== 'string')
        throw WireErrorClassifier.toError({
          engine: 'claude-code',
          kind: 'transport',
          dropReason: 'invalid_frame',
          fallbackMessage: 'Claude returned an invalid stream frame',
        })
      if (frame.type !== 'control_response') {
        receive(frame)
        continue
      }
      const response = reply.parse(frame.response)
      const waiter = pending.get(response.request_id)
      if (!waiter) continue
      pending.delete(response.request_id)
      if (response.subtype === 'success')
        waiter.resolve(response.response ?? {})
      else {
        waiter.reject(
          WireErrorClassifier.toError({
            engine: 'claude-code',
            kind: 'refusal',
            method: waiter.subtype,
            raw: response.error,
            secrets,
          }),
        )
      }
    }
    throw WireErrorClassifier.toError({
      engine: 'claude-code',
      kind: 'transport',
      dropReason: 'stream_closed',
      fallbackMessage:
        'Claude closed its stream. Check the installed Claude Code version and configuration.',
    })
  }
  void read().catch((error) => {
    // Validation paths can contain provider-supplied keys. Keep them out of run errors.
    fail(
      error instanceof z.ZodError
        ? WireErrorClassifier.toError({
            engine: 'claude-code',
            kind: 'transport',
            dropReason: 'invalid_frame',
            fallbackMessage: 'Claude returned an invalid stream frame',
          })
        : error,
    )
  })
  function send(frame: Payload) {
    signal.throwIfAborted()
    return withSignal(
      new Promise<void>((resolve, reject) => {
        child.stdin.write(`${JSON.stringify(frame)}\n`, (error) =>
          error ? reject(error) : resolve(),
        )
      }),
      signal,
    )
  }
  async function request(subtype: string, fields: Payload = {}) {
    const request_id = randomUUID()
    const waiter = Promise.withResolvers<Payload>()
    pending.set(request_id, {
      subtype,
      resolve: waiter.resolve,
      reject: waiter.reject,
    })
    try {
      const [, response] = await Promise.all([
        send({
          type: 'control_request',
          request_id,
          request: { subtype, ...fields },
        }),
        waiter.promise,
      ])
      return response
    } finally {
      pending.delete(request_id)
    }
  }
  return { request, send, signal, fail }
}
