/**
 * Single framed Unix-socket connection to `herdr-core` (`node:net`).
 * Sends one plain JSON-RPC `hello` line, switches to 9-byte framed mode on reply,
 * multiplexes concurrent channel-0 RPCs, and routes stream channels (events / attach).
 */

import { createConnection, type Socket } from 'node:net'
import {
  decodeCloseReason,
  decodeResize,
  decodeSizeControl,
  encodeAutomaticInput,
  encodeClose,
  encodeCredit,
  encodeData,
  encodeFocus,
  encodeResize,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_RESIZE,
  FRAME_SIZE_CONTROL,
  FrameReader,
  type HerdrFrame,
  MAX_FRAME_PAYLOAD_BYTES,
} from './framing.ts'
import { isRecord } from './model.ts'

const HC_PROTOCOL_GENERATION = 1
const DECODER = new TextDecoder()

export class HcReplyError extends Error {
  readonly kind: string
  readonly hint: string | undefined

  constructor(kind: string, message: string, hint?: string) {
    super(message)
    this.name = 'HcReplyError'
    this.kind = kind
    this.hint = hint
  }
}

export type HcHelloInfo = {
  version: string
  coreId: string
  coreName: string
  features: string[]
  methods: string[]
}

export type StreamHandlers = {
  onData: (payload: Uint8Array) => void
  onResize?: (cols: number, rows: number) => void
  onSizeControl?: (cols: number, rows: number, leads: boolean) => void
  onClose?: (reason: Record<string, unknown> | null) => void
}

type PendingRpc = {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  stream?: {
    handlers: StreamHandlers
    deferEarly: boolean
    onOpenResult?: (result: unknown) => void
  }
}

type OpenStream = {
  handlers: StreamHandlers
  ready: boolean
  queued: HerdrFrame[]
  closing: boolean
  closeWaiters: Array<() => void>
  closeTimer: ReturnType<typeof setTimeout> | undefined
}

export type TransportOptions = {
  socketPath: string
  helloTimeoutMs: number
  rpcTimeoutMs: number
  onClose: (error: unknown) => void
}

export class HerdrTransport {
  readonly hello: Promise<HcHelloInfo>
  private readonly socket: Socket
  private readonly frameReader: FrameReader
  private readonly pending = new Map<number, PendingRpc>()
  private readonly streams = new Map<number, OpenStream>()
  private readonly early = new Map<number, HerdrFrame[]>()
  private readonly abandoned = new Set<number>()
  private readonly helloChunks: Uint8Array[] = []
  private helloBytes = 0
  private framed = false
  private helloSettled = false
  private helloTimer: ReturnType<typeof setTimeout> | undefined
  private resolveHello!: (info: HcHelloInfo) => void
  private rejectHello!: (error: Error) => void
  private nextId = 1
  private dead = false
  private helloInfo: HcHelloInfo | null = null

  constructor(private readonly options: TransportOptions) {
    this.hello = new Promise<HcHelloInfo>((resolve, reject) => {
      this.resolveHello = resolve
      this.rejectHello = reject
    })
    // Prevent unhandled rejection if caller observes connection failure via `onClose`.
    this.hello.catch(() => {})

    this.frameReader = new FrameReader(
      (frame) => this.onFrame(frame),
      (error) => this.fail(error),
    )

    this.socket = createConnection(options.socketPath)
    this.helloTimer = setTimeout(() => {
      this.fail(
        new Error(
          `herdr-core hello timed out after ${options.helloTimeoutMs}ms`,
        ),
      )
    }, options.helloTimeoutMs)

    this.socket.once('connect', () => {
      if (this.dead) return
      const req = JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'hello',
        params: {
          generation: HC_PROTOCOL_GENERATION,
          framed: true,
          features: ['automatic_input', 'resize_notifications'],
        },
      })
      this.writeRaw(`${req}\n`)
    })
    this.socket.on('data', (chunk: Buffer) => this.onSocketData(chunk))
    this.socket.once('error', (error) => this.fail(error))
    this.socket.once('close', () => {
      this.fail(new Error('herdr-core socket closed'))
    })
  }

  get features(): readonly string[] {
    return this.helloInfo?.features ?? []
  }

  get isDead(): boolean {
    return this.dead
  }

  call<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.options.rpcTimeoutMs,
  ): Promise<T> {
    return this.sendRpc<T>(method, params, timeoutMs)
  }

  openStream<T extends { channel?: number | null }>(
    method: string,
    params: Record<string, unknown>,
    handlers: StreamHandlers,
    opts?: {
      timeoutMs?: number
      deferEarly?: boolean
      onOpenResult?: (result: T) => void
    },
  ): Promise<T> {
    return this.sendRpc<T>(
      method,
      params,
      opts?.timeoutMs ?? this.options.rpcTimeoutMs,
      {
        handlers,
        deferEarly: opts?.deferEarly ?? false,
        onOpenResult: opts?.onOpenResult as
          | ((result: unknown) => void)
          | undefined,
      },
    )
  }

  sendData(
    channel: number,
    payload: Uint8Array | string,
    automatic = false,
  ): void {
    const stream = this.streams.get(channel)
    if (this.dead || !stream || stream.closing) return
    this.writeRaw(
      automatic
        ? encodeAutomaticInput(channel, payload)
        : encodeData(channel, payload),
    )
  }

  sendCredit(channel: number, bytes: number): void {
    const stream = this.streams.get(channel)
    if (this.dead || !stream || stream.closing || bytes <= 0) return
    this.writeRaw(encodeCredit(channel, bytes))
  }

  sendResize(channel: number, cols: number, rows: number): void {
    const stream = this.streams.get(channel)
    if (this.dead || !stream || stream.closing) return
    this.writeRaw(encodeResize(channel, cols, rows))
  }

  sendFocus(channel: number, focused: boolean): void {
    const stream = this.streams.get(channel)
    if (this.dead || !stream || stream.closing) return
    this.writeRaw(encodeFocus(channel, focused))
  }

  /**
   * Routes a fallback `events.subscribe` size update through the stream's own
   * ordered frame queue so deferred early frames and live output preserve exact
   * arrival order relative to `RESIZE`.
   */
  deliverStreamResize(channel: number, cols: number, rows: number): void {
    const stream = this.streams.get(channel)
    if (
      this.dead ||
      !stream ||
      stream.closing ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols <= 0 ||
      cols > 0xffff ||
      rows <= 0 ||
      rows > 0xffff
    ) {
      return
    }
    const payload = new Uint8Array(4)
    const view = new DataView(payload.buffer)
    view.setUint16(0, cols, true)
    view.setUint16(2, rows, true)
    const frame: HerdrFrame = { channel, kind: FRAME_RESIZE, payload }
    if (!stream.ready) {
      stream.queued.push(frame)
      return
    }
    this.dispatchStreamFrame(channel, stream, frame)
  }

  activateStream(channel: number): void {
    const stream = this.streams.get(channel)
    if (this.dead || !stream || stream.closing || stream.ready) return
    stream.ready = true
    while (
      stream.queued.length > 0 &&
      !this.dead &&
      !stream.closing &&
      this.streams.get(channel) === stream
    ) {
      this.dispatchStreamFrame(channel, stream, stream.queued.shift()!)
    }
  }

  closeStream(channel: number): Promise<void> {
    const stream = this.streams.get(channel)
    if (this.dead || !stream) return Promise.resolve()
    if (!stream.ready && stream.queued.some((f) => f.kind === FRAME_CLOSE)) {
      stream.closing = true
      stream.queued.length = 0
      this.streams.delete(channel)
      return Promise.resolve()
    }
    if (stream.closing) {
      return new Promise<void>((resolve) => {
        stream.closeWaiters.push(resolve)
      })
    }
    stream.ready = true
    stream.closing = true
    stream.queued.length = 0
    return new Promise<void>((resolve) => {
      stream.closeWaiters.push(resolve)
      stream.closeTimer = setTimeout(() => {
        if (this.streams.get(channel) !== stream) return
        this.streams.delete(channel)
        for (const done of stream.closeWaiters.splice(0)) done()
      }, this.options.rpcTimeoutMs)
      this.writeRaw(encodeClose(channel))
    })
  }

  destroy(reason = 'herdr-core connection closed'): void {
    this.fail(new Error(reason))
  }

  private sendRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    stream?: PendingRpc['stream'],
  ): Promise<T> {
    if (this.dead) {
      return Promise.reject(
        new Error(`herdr-core disconnected during ${method}`),
      )
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`herdr-core ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        stream,
      })
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      if (this.framed) {
        this.writeRaw(encodeData(0, payload))
        return
      }
      void this.hello.then(
        () => {
          if (this.dead || !this.pending.has(id)) return
          this.writeRaw(encodeData(0, payload))
        },
        () => {
          // `fail()` rejects every pending entry with the underlying cause.
        },
      )
    })
  }

  private onSocketData(chunk: Buffer): void {
    if (this.dead || chunk.byteLength === 0) return
    if (this.framed) {
      this.frameReader.push(chunk)
      return
    }
    const nl = chunk.indexOf(0x0a)
    if (nl === -1) {
      this.helloBytes += chunk.byteLength
      if (this.helloBytes > MAX_FRAME_PAYLOAD_BYTES) {
        this.fail(new RangeError('herdr-core hello reply exceeded frame limit'))
        return
      }
      this.helloChunks.push(new Uint8Array(chunk))
      return
    }
    const part = chunk.subarray(0, nl)
    const total = this.helloBytes + part.byteLength
    if (total > MAX_FRAME_PAYLOAD_BYTES) {
      this.fail(new RangeError('herdr-core hello reply exceeded frame limit'))
      return
    }
    const lineBytes = new Uint8Array(total)
    let pos = 0
    for (const held of this.helloChunks) {
      lineBytes.set(held, pos)
      pos += held.byteLength
    }
    lineBytes.set(part, pos)
    this.helloChunks.length = 0
    this.helloBytes = 0

    const end = total > 0 && lineBytes[total - 1] === 0x0d ? total - 1 : total
    const parsed = parseHelloReply(DECODER.decode(lineBytes.subarray(0, end)))
    if (typeof parsed === 'string') {
      this.fail(new Error(parsed))
      return
    }
    this.framed = true
    this.helloInfo = parsed
    this.helloSettled = true
    if (this.helloTimer !== undefined) {
      clearTimeout(this.helloTimer)
      this.helloTimer = undefined
    }
    this.resolveHello(parsed)
    if (nl + 1 < chunk.byteLength && !this.dead) {
      this.frameReader.push(chunk.subarray(nl + 1))
    }
  }

  private onFrame(frame: HerdrFrame): void {
    if (this.dead) return
    if (frame.channel === 0) {
      if (frame.kind === FRAME_DATA) this.onRpcMessage(frame.payload)
      return
    }
    const stream = this.streams.get(frame.channel)
    if (!stream) {
      if (this.abandoned.has(frame.channel)) {
        if (frame.kind === FRAME_CLOSE) this.abandoned.delete(frame.channel)
        return
      }
      const list = this.early.get(frame.channel)
      if (list) list.push(frame)
      else this.early.set(frame.channel, [frame])
      return
    }
    if (!stream.ready) {
      stream.queued.push(frame)
      return
    }
    this.dispatchStreamFrame(frame.channel, stream, frame)
  }

  private dispatchStreamFrame(
    channel: number,
    stream: OpenStream,
    frame: HerdrFrame,
  ): void {
    if (frame.kind === FRAME_DATA) {
      if (!stream.closing) stream.handlers.onData(frame.payload)
      return
    }
    if (frame.kind === FRAME_RESIZE) {
      if (stream.closing) return
      const size = decodeResize(frame.payload)
      if (size) stream.handlers.onResize?.(size.cols, size.rows)
      return
    }
    if (frame.kind === FRAME_SIZE_CONTROL) {
      if (stream.closing) return
      const ctrl = decodeSizeControl(frame.payload)
      if (ctrl)
        stream.handlers.onSizeControl?.(ctrl.cols, ctrl.rows, ctrl.leads)
      return
    }
    if (frame.kind === FRAME_CLOSE) {
      this.streams.delete(channel)
      if (stream.closeTimer !== undefined) {
        clearTimeout(stream.closeTimer)
        stream.closeTimer = undefined
      }
      const wasClosing = stream.closing
      for (const done of stream.closeWaiters.splice(0)) done()
      if (!wasClosing) {
        stream.handlers.onClose?.(decodeCloseReason(frame.payload))
      }
    }
  }

  private onRpcMessage(payload: Uint8Array): void {
    let message: unknown
    try {
      message = JSON.parse(DECODER.decode(payload))
    } catch {
      this.fail(new Error('herdr-core sent non-JSON on channel 0'))
      return
    }
    if (!isRecord(message) || typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    const result = message.result
    const channel =
      isRecord(result) && typeof result.channel === 'number'
        ? result.channel
        : null
    if (!pending) {
      if (channel !== null) {
        this.early.delete(channel)
        this.abandoned.add(channel)
        this.writeRaw(encodeClose(channel))
      }
      return
    }
    this.pending.delete(message.id)
    clearTimeout(pending.timer)

    if (isRecord(message.error)) {
      const data = isRecord(message.error.data) ? message.error.data : null
      const kind = typeof data?.kind === 'string' ? data.kind : 'error'
      const hint = typeof data?.hint === 'string' ? data.hint : undefined
      const text =
        typeof message.error.message === 'string'
          ? message.error.message
          : `herdr-core rejected ${pending.method}`
      pending.reject(new HcReplyError(kind, text, hint))
      return
    }

    if (pending.stream) {
      if (channel === null) {
        pending.reject(
          new Error(`herdr-core ${pending.method} returned no stream channel`),
        )
        return
      }
      const early = this.early.get(channel) ?? []
      this.early.delete(channel)
      const entry: OpenStream = {
        handlers: pending.stream.handlers,
        ready: !pending.stream.deferEarly,
        queued: pending.stream.deferEarly ? early : [],
        closing: false,
        closeWaiters: [],
        closeTimer: undefined,
      }
      this.streams.set(channel, entry)
      pending.stream.onOpenResult?.(result)
      pending.resolve(result)
      if (!pending.stream.deferEarly) {
        for (const frame of early) {
          if (this.dead || this.streams.get(channel) !== entry) break
          this.dispatchStreamFrame(channel, entry, frame)
        }
      }
      return
    }

    pending.resolve(result)
  }

  private writeRaw(data: Uint8Array | string): void {
    if (this.dead || this.socket.destroyed) return
    try {
      this.socket.write(data)
    } catch (error) {
      this.fail(error)
    }
  }

  private fail(error: unknown): void {
    if (this.dead) return
    this.dead = true
    if (this.helloTimer !== undefined) {
      clearTimeout(this.helloTimer)
      this.helloTimer = undefined
    }
    const err = error instanceof Error ? error : new Error(String(error))
    if (!this.helloSettled) {
      this.helloSettled = true
      this.rejectHello(err)
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(err)
    }
    this.pending.clear()
    this.early.clear()
    this.abandoned.clear()
    const open = [...this.streams.values()]
    this.streams.clear()
    for (const stream of open) {
      if (stream.closeTimer !== undefined) {
        clearTimeout(stream.closeTimer)
        stream.closeTimer = undefined
      }
      const wasClosing = stream.closing
      stream.closing = true
      stream.queued.length = 0
      for (const done of stream.closeWaiters.splice(0)) done()
      if (!wasClosing) {
        stream.handlers.onClose?.({ reason: 'connection_lost' })
      }
    }
    if (!this.socket.destroyed) this.socket.destroy()
    this.options.onClose(error)
  }
}

function parseHelloReply(text: string): HcHelloInfo | string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 'herdr-core answered hello with invalid JSON'
  }
  if (!isRecord(parsed)) return 'herdr-core answered hello with non-object'
  if (isRecord(parsed.error)) {
    const msg =
      typeof parsed.error.message === 'string'
        ? parsed.error.message
        : 'unknown error'
    return `herdr-core refused hello: ${msg}`
  }
  const result = parsed.result
  if (!isRecord(result)) return 'herdr-core hello reply missing result'
  if (result.generation !== HC_PROTOCOL_GENERATION) {
    return `herdr-core protocol generation ${String(result.generation)} is unsupported (expected ${HC_PROTOCOL_GENERATION})`
  }
  if (result.framed !== true) {
    return 'herdr-core did not enable framed mode'
  }
  const core = result.core
  if (
    typeof result.version !== 'string' ||
    !isRecord(core) ||
    typeof core.id !== 'string' ||
    typeof core.name !== 'string'
  ) {
    return 'herdr-core hello reply missing version or core info'
  }
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : []
  return {
    version: result.version,
    coreId: core.id,
    coreName: core.name,
    features: strings(result.features),
    methods: strings(result.methods),
  }
}
