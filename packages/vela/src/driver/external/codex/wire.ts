import { z } from 'zod'
import { zodErrorMessage } from '../error-detail.ts'
import { jsonLines } from '../json-lines.ts'
import type { NativeProbe } from '../transport.ts'
import { WireError, WireErrorClassifier } from '../wire-errors.ts'

export type Params = Record<string, unknown>
export interface Frame {
  method: string
  params: Params
  id?: number | string
}
export class Refusal extends WireError {
  readonly method: string
  readonly inactive: boolean
  readonly missing: boolean
  constructor(
    method: string,
    code: number,
    message: unknown,
    threadId: unknown,
    secrets?: readonly string[],
  ) {
    const classified = WireErrorClassifier.classify({
      engine: 'codex',
      kind: 'refusal',
      method,
      code,
      raw: typeof message === 'string' ? message : '',
      threadId,
      secrets,
    })
    super(classified)
    this.method = method
    this.inactive =
      classified.kind === 'ExplicitRefusal' && Boolean(classified.inactive)
    this.missing =
      classified.kind === 'ExplicitRefusal' && Boolean(classified.missing)
  }
}

export async function connect(
  options: NativeProbe,
  onEvent?: (frame: Frame) => void,
  helper?: ReturnType<NativeProbe['spawn']>,
  secrets?: readonly string[],
) {
  options.signal.throwIfAborted()
  const { child, ended } =
    helper ?? options.spawn(['app-server', '--listen', 'stdio://'])
  const stream = new AbortController()
  const signal = AbortSignal.any([options.signal, ended, stream.signal])
  let next = 0
  const pending = new Map<
    number,
    {
      method: string
      threadId: unknown
      resolve(value: unknown): void
      reject(error: Error): void
    }
  >()
  signal.addEventListener(
    'abort',
    () => {
      for (const waiter of pending.values()) waiter.reject(signal.reason)
      pending.clear()
    },
    { once: true },
  )
  function send(frame: unknown) {
    signal.throwIfAborted()
    child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => {
      if (error) stream.abort(error)
    })
  }
  function reply(id: string | number, result?: unknown) {
    if (!signal.aborted)
      send(
        result === undefined
          ? {
              id,
              error: { code: -32601, message: 'Unsupported Codex request' },
            }
          : { id, result },
      )
  }
  async function read() {
    for await (const line of jsonLines(child.stdout, 'Codex')) {
      const frame = JSON.parse(line)
      if (typeof frame.method === 'string') {
        if (onEvent) onEvent({ ...frame, params: frame.params ?? {} })
        else if (frame.id != null) reply(frame.id)
        continue
      }
      const waiter = pending.get(frame.id)
      if (!waiter) continue
      pending.delete(frame.id)
      if (frame.error)
        waiter.reject(
          new Refusal(
            waiter.method,
            Number(frame.error.code),
            frame.error.message,
            waiter.threadId,
            secrets,
          ),
        )
      else waiter.resolve(frame.result)
    }
    throw WireErrorClassifier.toError({
      engine: 'codex',
      kind: 'transport',
      dropReason: 'stream_closed',
      fallbackMessage: 'Codex closed its App Server stream',
    })
  }
  void read().catch((error) =>
    stream.abort(
      error instanceof SyntaxError
        ? WireErrorClassifier.toError({
            engine: 'codex',
            kind: 'transport',
            dropReason: 'invalid_json',
            fallbackMessage: 'Invalid Codex App Server frame. Update Codex.',
          })
        : error instanceof z.ZodError
          ? WireErrorClassifier.toError({
              engine: 'codex',
              kind: 'transport',
              dropReason: 'invalid_frame',
              fallbackMessage: zodErrorMessage(
                'Invalid Codex App Server frame',
                error,
                'Update Codex.',
              ),
            })
          : error,
    ),
  )
  async function request<T>(
    method: string,
    params: Params,
    schema: z.ZodType<T>,
  ): Promise<T> {
    signal.throwIfAborted()
    const id = ++next
    const value = await new Promise<unknown>((resolve, reject) => {
      pending.set(id, { method, threadId: params.threadId, resolve, reject })
      send({ id, method, params })
    })
    const parsed = schema.safeParse(value)
    if (!parsed.success)
      throw Error(
        zodErrorMessage(
          `Invalid Codex ${method} response`,
          parsed.error,
          'Update Codex.',
        ),
      )
    return parsed.data
  }
  async function pages<T>(method: string, params: Params, item: z.ZodType<T>) {
    const schema = z.object({
      data: z.array(item),
      nextCursor: z.string().min(1).nullable(),
    })
    const seen = new Set<string>()
    const rows: T[] = []
    let cursor: string | undefined
    do {
      const page = await request(method, { ...params, cursor }, schema)
      rows.push(...page.data)
      cursor = page.nextCursor ?? undefined
      if (cursor && seen.has(cursor))
        throw Error(`Repeated Codex ${method} cursor`)
      if (cursor) seen.add(cursor)
    } while (cursor)
    return rows
  }
  const { codexHome } = await request(
    'initialize',
    {
      clientInfo: { name: 'vela', version: '1' },
      capabilities: { experimentalApi: true },
    },
    z.object({ userAgent: z.string(), codexHome: z.string().optional() }),
  )
  send({ method: 'initialized' })
  return { signal, request, pages, reply, codexHome }
}
export type Wire = Awaited<ReturnType<typeof connect>>
