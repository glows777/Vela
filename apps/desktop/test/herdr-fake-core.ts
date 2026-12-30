import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import {
  encodeClose,
  encodeData,
  encodeFrame,
  encodeResize,
  FRAME_AUTOMATIC_INPUT,
  FRAME_CLOSE,
  FRAME_CREDIT,
  FRAME_DATA,
  FRAME_SIZE_CONTROL,
  FrameReader,
  type HerdrFrame,
} from '../src/main/herdr/framing.ts'

export type RpcCall = {
  id: number
  method: string
  params: Record<string, unknown>
}

export type FakeCoreOptions = {
  /** Reuse an existing directory/socket path (caller retains cleanup if provided). */
  socketPath?: string
  version?: string
  coreName?: string
  features?: string[]
  initialCredit?: number
  attachAutomaticInput?: boolean
  attachResizeNotifications?: boolean
  /** Sent on the attach channel immediately before the channel-0 attach reply. */
  attachEarlyPaint?: Uint8Array | string
  onRpc?: (
    call: RpcCall,
    conn: FakeCoreConnection,
  ) => unknown | Promise<unknown>
}

export type FakeTerminalRecord = {
  address: string
  labels: Record<string, string>
  argv: string[]
  cwd: string
  state: string
  created_ms: number
  screen: string
  cols: number
  rows: number
  turn?: number
  title?: string
  name?: string | null
  status?: Record<string, unknown> | null
  status_ms?: number | null
  records?: Record<string, Record<string, unknown>>
  reported?: boolean
  foreground?: Record<string, unknown> | null
  pid?: number | null
  parent?: string | null
  keep?: boolean
  reason?: string | null
  exit_code?: number | null
  signal?: number | null
  finished_ms?: number | null
}

export function makeTerminalRecord(
  address: string,
  overrides: Partial<FakeTerminalRecord> = {},
): FakeTerminalRecord {
  return {
    address,
    labels: {},
    argv: ['/bin/zsh', '-l'],
    cwd: '/workspace/demo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    screen: '',
    cols: 120,
    rows: 40,
    turn: 0,
    title: '',
    name: null,
    status: null,
    status_ms: null,
    records: {},
    reported: false,
    foreground: null,
    pid: 1001,
    parent: null,
    keep: false,
    ...overrides,
  }
}

const DECODER = new TextDecoder()
const ENCODER = new TextEncoder()

type StreamState = {
  credit: number
  queue: Uint8Array[]
  receivedCredit: number
  closed: boolean
  terminal?: string
  observe: boolean
}

export class FakeCoreConnection {
  readonly frames: HerdrFrame[] = []
  readonly creditByChannel = new Map<number, number>()
  readonly streams = new Map<number, StreamState>()
  eventChannel: number | null = null
  private framed = false
  private helloBuf = ''
  private nextChannel = 1
  private readonly reader: FrameReader

  constructor(
    readonly socket: Socket,
    private readonly core: FakeHerdrCore,
  ) {
    this.reader = new FrameReader(
      (frame) => this.onFrame(frame),
      () => socket.destroy(),
    )
    socket.on('error', () => {
      socket.destroy()
    })
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.once('close', () => {
      for (const s of this.streams.values()) s.closed = true
      core.connections.delete(this)
    })
  }

  allocateChannel(opts?: { terminal?: string; observe?: boolean }): number {
    const ch = this.nextChannel++
    this.streams.set(ch, {
      credit: this.core.initialCredit,
      queue: [],
      receivedCredit: 0,
      closed: false,
      ...(opts?.terminal ? { terminal: opts.terminal } : {}),
      observe: opts?.observe === true,
    })
    return ch
  }

  sendRaw(bytes: Uint8Array | string): void {
    if (!this.socket.destroyed) this.socket.write(bytes)
  }

  sendRpcResult(id: number, result: unknown): void {
    this.sendRaw(encodeData(0, JSON.stringify({ jsonrpc: '2.0', id, result })))
  }

  sendRpcError(id: number, kind: string, message: string, hint?: string): void {
    this.sendRaw(
      encodeData(
        0,
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message,
            data: { kind, ...(hint !== undefined ? { hint } : {}) },
          },
        }),
      ),
    )
  }

  /** Sends stream bytes honoring the channel's 256 KiB (or configured) credit window. */
  sendStreamData(channel: number, data: Uint8Array | string): void {
    const stream = this.streams.get(channel)
    if (!stream || stream.closed || this.socket.destroyed) return
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    if (bytes.byteLength === 0) return
    stream.queue.push(bytes)
    this.flushStream(channel, stream)
  }

  sendEvent(message: Record<string, unknown>): void {
    if (this.eventChannel === null) {
      throw new Error('No event channel open on FakeCoreConnection')
    }
    this.sendStreamData(this.eventChannel, `${JSON.stringify(message)}\n`)
  }

  sendResize(channel: number, cols: number, rows: number): void {
    this.sendRaw(encodeResize(channel, cols, rows))
  }

  sendSizeControl(
    channel: number,
    cols: number,
    rows: number,
    leads: boolean,
  ): void {
    const payload = new Uint8Array(5)
    const view = new DataView(payload.buffer)
    view.setUint16(0, cols, true)
    view.setUint16(2, rows, true)
    payload[4] = leads ? 1 : 0
    this.sendRaw(encodeFrame(channel, FRAME_SIZE_CONTROL, payload))
  }

  sendClose(channel: number, reason?: Record<string, unknown>): void {
    const stream = this.streams.get(channel)
    if (stream) stream.closed = true
    const payload = reason ? JSON.stringify(reason) : new Uint8Array(0)
    this.sendRaw(encodeFrame(channel, FRAME_CLOSE, payload))
  }

  destroy(): void {
    if (!this.socket.destroyed) this.socket.destroy()
  }

  private flushStream(channel: number, stream: StreamState): void {
    while (stream.queue.length > 0 && stream.credit > 0 && !stream.closed) {
      const head = stream.queue[0]!
      if (head.byteLength <= stream.credit) {
        stream.queue.shift()
        stream.credit -= head.byteLength
        this.sendRaw(encodeData(channel, head))
      } else {
        const slice = head.subarray(0, stream.credit)
        stream.queue[0] = head.subarray(stream.credit)
        stream.credit = 0
        this.sendRaw(encodeData(channel, slice))
      }
    }
  }

  private onData(chunk: Buffer): void {
    if (this.framed) {
      this.reader.push(chunk)
      return
    }
    const nl = chunk.indexOf(0x0a)
    if (nl === -1) {
      this.helloBuf += DECODER.decode(chunk)
      return
    }
    this.helloBuf += DECODER.decode(chunk.subarray(0, nl))
    const msg = JSON.parse(this.helloBuf) as RpcCall
    this.core.calls.push(msg)
    this.helloBuf = ''
    this.framed = true
    const reply = {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        generation: 1,
        version: this.core.version,
        core: { id: 'core-test-id', name: this.core.coreName },
        framed: true,
        methods: [],
        features: this.core.features,
      },
    }
    this.sendRaw(`${JSON.stringify(reply)}\n`)
    if (nl + 1 < chunk.byteLength) this.reader.push(chunk.subarray(nl + 1))
  }

  private onFrame(frame: HerdrFrame): void {
    this.frames.push(frame)
    this.core.frames.push(frame)
    if (frame.channel === 0) {
      const call = JSON.parse(DECODER.decode(frame.payload)) as RpcCall
      this.core.calls.push(call)
      void this.handleRpc(call)
      return
    }
    const stream = this.streams.get(frame.channel)
    if (frame.kind === FRAME_CREDIT && frame.payload.byteLength === 4) {
      const grant = new DataView(
        frame.payload.buffer,
        frame.payload.byteOffset,
        4,
      ).getUint32(0, true)
      this.creditByChannel.set(
        frame.channel,
        (this.creditByChannel.get(frame.channel) ?? 0) + grant,
      )
      if (stream) {
        stream.receivedCredit += grant
        stream.credit += grant
        this.flushStream(frame.channel, stream)
      }
      return
    }
    if (
      stream &&
      (frame.kind === FRAME_DATA || frame.kind === FRAME_AUTOMATIC_INPUT)
    ) {
      // Match real `herdr-core` `viewers.rs`: drop all viewer input when `observe: true`.
      if (!stream.observe && stream.terminal) {
        this.core.acceptedViewerInput.push({
          terminal: stream.terminal,
          channel: frame.channel,
          kind: frame.kind,
          payload: frame.payload,
        })
      }
      return
    }
    if (frame.kind === FRAME_CLOSE) {
      if (stream) stream.closed = true
      this.sendRaw(encodeClose(frame.channel))
    }
  }

  private async handleRpc(call: RpcCall): Promise<void> {
    try {
      if (this.core.onRpc) {
        const custom = await this.core.onRpc(call, this)
        if (custom !== undefined) {
          if (custom !== HANDLED) this.sendRpcResult(call.id, custom)
          return
        }
      }
      const result = this.defaultRpc(call)
      if (result !== HANDLED) this.sendRpcResult(call.id, result)
    } catch (error) {
      if (error instanceof FakeRpcError) {
        this.sendRpcError(call.id, error.kind, error.message, error.hint)
      } else {
        this.sendRpcError(
          call.id,
          'error',
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }

  private defaultRpc(call: RpcCall): unknown {
    switch (call.method) {
      case 'events.subscribe': {
        const ch = this.allocateChannel()
        this.eventChannel = ch
        return {
          channel: ch,
          seq: this.core.seq,
          terminals: [...this.core.terminals.values()],
        }
      }
      case 'machine.list':
        return { machines: this.core.machines }
      case 'machine.connect': {
        const name = String(call.params.machine)
        const existing = this.core.machines.find((m) => m.name === name)
        const updated = existing
          ? { ...existing, state: 'connected' }
          : {
              name,
              target: name,
              id: `id-${name}`,
              host: name,
              version: this.core.version,
              state: 'connected',
            }
        this.core.machines = [
          ...this.core.machines.filter((m) => m.name !== name),
          updated,
        ]
        return updated
      }
      case 'machine.add': {
        const target =
          typeof call.params.target === 'string' ? call.params.target : ''
        const via = typeof call.params.via === 'string' ? call.params.via : ''
        const name =
          typeof call.params.name === 'string' && call.params.name
            ? call.params.name
            : target.replace(/^.*@/, '') || 'remote'
        const session =
          typeof call.params.session === 'string' ? call.params.session : null
        const temporary = call.params.temporary === true
        const stored = {
          name,
          target: target || via || name,
          id: `id-${name}`,
          host: name,
          version: this.core.version,
          state: 'connected',
          session,
          temporary,
          via: Boolean(via),
          since_ms: null,
          why: null,
          keeps_running_after_logout: null,
          logout_linger_user: null,
        }
        this.core.machines = [
          ...this.core.machines.filter((m) => m.name !== name),
          stored,
        ]
        // `machine.add` returns a `Machine` profile (no `state` property).
        return {
          name: stored.name,
          target: stored.target,
          id: stored.id,
          host: stored.host,
          version: stored.version,
          session: stored.session,
          temporary: stored.temporary,
          via: stored.via,
          keeps_running_after_logout: stored.keeps_running_after_logout,
          logout_linger_user: stored.logout_linger_user,
        }
      }
      case 'machine.rename': {
        const name = String(call.params.machine)
        const newName = String(call.params.new_name)
        const existing = this.core.machines.find((m) => m.name === name)
        if (!existing) {
          throw new FakeRpcError('not_found', `no machine ${name}`)
        }
        const updated = { ...existing, name: newName }
        this.core.machines = this.core.machines.map((m) =>
          m.name === name ? updated : m,
        )
        return {
          name: newName,
          target: updated.target,
          id: updated.id,
          host: updated.host,
          version: updated.version,
          session: updated.session ?? null,
          temporary: updated.temporary === true,
          via: updated.via === true,
          keeps_running_after_logout:
            updated.keeps_running_after_logout ?? null,
          logout_linger_user: updated.logout_linger_user ?? null,
        }
      }
      case 'machine.rm': {
        const name = String(call.params.machine)
        const existing = this.core.machines.find((m) => m.name === name)
        if (!existing) {
          throw new FakeRpcError('not_found', `no machine ${name}`)
        }
        this.core.machines = this.core.machines.filter((m) => m.name !== name)
        return { removed: name }
      }
      case 'templates.list':
        return { templates: this.core.templates }
      case 'doc.get': {
        const on = typeof call.params.on === 'string' ? call.params.on : ''
        const doc = this.core.docs.get(on)
        return doc ?? { value: null, version: 0 }
      }
      case 'terminal.get': {
        const t = this.core.terminals.get(String(call.params.terminal))
        if (!t) {
          throw new FakeRpcError(
            'not_found',
            `no terminal ${String(call.params.terminal)}`,
            'check hc ls',
          )
        }
        return t
      }
      case 'terminal.run': {
        const addr = `t${this.core.terminals.size + 1}`
        const rec = makeTerminalRecord(addr, {
          argv: Array.isArray(call.params.argv)
            ? (call.params.argv as string[])
            : [],
          cwd: typeof call.params.cwd === 'string' ? call.params.cwd : '/',
          labels:
            typeof call.params.labels === 'object' && call.params.labels
              ? (call.params.labels as Record<string, string>)
              : {},
        })
        this.core.terminals.set(addr, rec)
        return rec
      }
      case 'terminal.kill': {
        const t = this.core.terminals.get(String(call.params.terminal))
        if (!t) throw new FakeRpcError('not_found', 'missing terminal')
        const finished = { ...t, state: 'finished', reason: 'killed' }
        this.core.terminals.set(t.address, finished)
        return finished
      }
      case 'terminal.rm': {
        const addr = String(call.params.terminal)
        this.core.terminals.delete(addr)
        return { removed: addr }
      }
      case 'terminal.label': {
        const t = this.core.terminals.get(String(call.params.terminal))
        if (!t) throw new FakeRpcError('not_found', 'missing terminal')
        const nextLabels = { ...t.labels }
        for (const [k, v] of Object.entries(
          call.params.labels as Record<string, string>,
        )) {
          if (v === '') delete nextLabels[k]
          else nextLabels[k] = v
        }
        const updated = { ...t, labels: nextLabels }
        this.core.terminals.set(t.address, updated)
        return updated
      }
      case 'terminal.send': {
        const t = this.core.terminals.get(String(call.params.terminal))
        const turn = typeof t?.turn === 'number' ? t.turn : 0
        return { turn, started: true, status: 'working' }
      }
      case 'terminal.keys': {
        const t = this.core.terminals.get(String(call.params.terminal))
        return {
          turn: typeof t?.turn === 'number' && t.turn > 0 ? t.turn : 1,
          status: 'working',
        }
      }
      case 'terminal.interrupt':
        return { outcome: 'interrupted', key: 'ctrl+c' }
      case 'terminal.put': {
        const bytes = Buffer.from(String(call.params.data), 'base64').byteLength
        return { path: `/tmp/uploads/${String(call.params.name)}`, bytes }
      }
      case 'terminal.read': {
        const term = this.core.terminals.get(String(call.params.terminal))
        if (term?.screen) {
          return { text: term.screen, complete: true, how: 'screen', why: null }
        }
        return {
          text: defaultReadyScreenForEngine(term?.argv?.[0]),
          complete: true,
          how: 'screen',
          why: null,
        }
      }
      case 'file.read': {
        const offset =
          typeof call.params.offset === 'number' ? call.params.offset : 1
        const allLines = ['line1', 'line2']
        if (offset > allLines.length) {
          throw new FakeRpcError(
            'invalid_params',
            `offset ${offset}: the file has ${allLines.length} lines`,
          )
        }
        const limit =
          typeof call.params.limit === 'number'
            ? call.params.limit
            : allLines.length
        const startIdx = Math.max(0, offset - 1)
        const slice = allLines.slice(startIdx, startIdx + Math.max(0, limit))
        return {
          text: slice.length > 0 ? `${slice.join('\n')}\n` : '',
          first: startIdx + 1,
          last: startIdx + slice.length,
          lines: allLines.length,
        }
      }
      case 'machine.exec':
        return {
          stdout: Buffer.from([0x61, 0x00, 0x62, 0xff, 0x00]).toString(
            'base64',
          ),
          stderr: Buffer.from('warn\n', 'utf8').toString('base64'),
          code: 0,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 2,
        }
      case 'terminal.attach': {
        const t = this.core.terminals.get(String(call.params.terminal))
        if (!t) throw new FakeRpcError('not_found', 'missing terminal')
        const ch = this.allocateChannel({
          terminal: t.address,
          observe: call.params.observe === true,
        })
        if (this.core.attachEarlyPaint !== undefined) {
          this.sendStreamData(ch, this.core.attachEarlyPaint)
        }
        this.sendRpcResult(call.id, {
          channel: ch,
          terminal: t,
          automatic_input: this.core.attachAutomaticInput,
          resize_notifications:
            this.core.attachResizeNotifications &&
            call.params.resize_notifications === true,
        })
        return HANDLED
      }
      default:
        throw new FakeRpcError('method_not_found', `unknown ${call.method}`)
    }
  }
}

export const HANDLED = Symbol('handled')

export class FakeRpcError extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message)
  }
}

export function defaultReadyScreenForEngine(
  engineOrBin: string | null | undefined,
  fallback = 'screen text',
): string {
  const bin = (engineOrBin ?? '').split('/').pop()?.toLowerCase() ?? ''
  if (bin === 'agy' || bin === 'antigravity') {
    return '────────────────────\n> Auto mode\n────────────────────\n? for shortcuts'
  }
  if (bin === 'claude') {
    return '────────────────────\n❯\u00a0\n────────────────────\n  ? for shortcuts'
  }
  if (bin === 'codex') {
    return '› Ask Codex to do anything\n\n  gpt-5.4 high · 100% left'
  }
  if (bin === 'pi' || bin === 'vela') {
    return '────────────────────\n\n────────────────────\n~/repo\n0.0%/200k'
  }
  return fallback
}

export class FakeHerdrCore {
  readonly socketPath: string
  readonly version: string
  readonly coreName: string
  readonly features: string[]
  readonly initialCredit: number
  attachAutomaticInput: boolean
  attachResizeNotifications: boolean
  attachEarlyPaint: Uint8Array | string | undefined
  onRpc: FakeCoreOptions['onRpc']

  readonly connections = new Set<FakeCoreConnection>()
  readonly calls: RpcCall[] = []
  readonly frames: HerdrFrame[] = []
  readonly acceptedViewerInput: Array<{
    terminal: string
    channel: number
    kind: number
    payload: Uint8Array
  }> = []
  readonly terminals = new Map<string, FakeTerminalRecord>()
  readonly docs = new Map<string, { value: unknown; version: number }>()
  machines: Array<Record<string, unknown>> = []
  templates: Array<Record<string, unknown>> = []
  seq = 0

  private readonly ownedDir: string | null
  private server: Server | null = null

  constructor(options: FakeCoreOptions = {}) {
    if (options.socketPath) {
      this.ownedDir = null
      this.socketPath = options.socketPath
    } else {
      this.ownedDir = mkdtempSync('/tmp/vh-')
      this.socketPath = join(this.ownedDir, 's.sock')
    }
    this.version = options.version ?? '0.1.23'
    this.coreName = options.coreName ?? 'test-core'
    this.features = options.features ?? [
      'automatic_input',
      'resize_notifications',
    ]
    this.initialCredit = options.initialCredit ?? 256 * 1024
    this.attachAutomaticInput = options.attachAutomaticInput ?? true
    this.attachResizeNotifications = options.attachResizeNotifications ?? true
    this.attachEarlyPaint = options.attachEarlyPaint
    this.onRpc = options.onRpc
  }

  listen(): Promise<void> {
    if (this.server) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => {
        const conn = new FakeCoreConnection(socket, this)
        this.connections.add(conn)
      })
      server.once('error', reject)
      server.listen(this.socketPath, () => {
        server.off('error', reject)
        this.server = server
        resolve()
      })
    })
  }

  latestConnection(): FakeCoreConnection {
    const conn = [...this.connections].at(-1)
    if (!conn) throw new Error('No active FakeHerdrCore connection')
    return conn
  }

  async stopListening(): Promise<void> {
    for (const conn of [...this.connections]) conn.destroy()
    this.connections.clear()
    const server = this.server
    this.server = null
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  async close(): Promise<void> {
    try {
      await this.stopListening()
    } finally {
      if (this.ownedDir) {
        rmSync(this.ownedDir, { recursive: true, force: true })
      }
    }
  }
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}
