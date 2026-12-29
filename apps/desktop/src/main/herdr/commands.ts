/**
 * Typed `herdr-core` RPC helpers and attach-stream factory layered over `HerdrTransport`.
 */

import {
  HERDR_MAX_PUT_BYTES,
  type HerdrAttachHandle,
  type HerdrAttachMode,
  type HerdrAttachOptions,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrFileReadOptions,
  type HerdrFileReadResult,
  type HerdrInterruptResult,
  type HerdrKeysResult,
  type HerdrMachine,
  type HerdrMachineAddInput,
  type HerdrPutResult,
  type HerdrReadResult,
  type HerdrRunInput,
  type HerdrSendOptions,
  type HerdrSendResult,
  type HerdrTerminal,
  terminalMachineOf,
} from '../../shared/herdr.ts'
import { plainPrompt } from '../../shared/herdr-plain-prompt.ts'
import { ChunkCoalescer } from './coalesce.ts'
import {
  normalizeMachine,
  normalizeTerminal,
  prepareRunParams,
} from './model.ts'
import { captureSlashEchoBeforeSend } from './slash-echo.ts'
import {
  type DeliverHardenedPromptOptions,
  deliverHardenedPrompt,
  type HerdrPromptDeliveryClient,
} from './submit-guard.ts'
import type { HerdrTransport } from './transport.ts'

export { captureSlashEchoBeforeSend }

const SEND_DRAFT_WAIT_TIMEOUT_MS = 65_000
const SEND_WAIT_TIMEOUT_MS = 190_000
const MACHINE_ADD_TIMEOUT_MS = 60_000
const MAX_PUT_BASE64_LENGTH = Math.ceil(HERDR_MAX_PUT_BYTES / 3) * 4 + 1024

export type HerdrAttachHandlers = {
  onData: (data: Uint8Array) => void
  onResize?: (cols: number, rows: number) => void
  onMode?: (mode: HerdrAttachMode, cols?: number, rows?: number) => void
  onClose?: (reason: Record<string, unknown> | null) => void
}

export type TerminalSizeListener = (cols: number, rows: number) => void

export function qualifyHerdrTerminalAddress(
  terminal: string,
  machine?: string,
): string {
  const raw = terminal.trim()
  const prefix = machine?.trim()
  return prefix && raw && !raw.includes('/') ? `${prefix}/${raw}` : raw
}

/**
 * Fallback `events.subscribe` size registry for attach streams whose path
 * reports `resize_notifications: false` (including interactive `observe: false`
 * streams on `herdr-core`, which only emit inline stream `RESIZE` frames to
 * observers).
 */
export class AttachSizeRegistry {
  private readonly listeners = new Map<string, Set<TerminalSizeListener>>()

  add(address: string, listener: TerminalSizeListener): () => void {
    let set = this.listeners.get(address)
    if (!set) {
      set = new Set()
      this.listeners.set(address, set)
    }
    set.add(listener)
    return () => {
      const current = this.listeners.get(address)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(address)
    }
  }

  notify(address: string, cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return
    const set = this.listeners.get(address)
    if (!set) return
    for (const listener of [...set]) listener(cols, rows)
  }

  snapshotWatched(
    terminals: ReadonlyMap<string, Pick<HerdrTerminal, 'cols' | 'rows'>>,
  ): Map<string, { cols: number; rows: number }> {
    const prev = new Map<string, { cols: number; rows: number }>()
    for (const address of this.listeners.keys()) {
      const terminal = terminals.get(address)
      if (terminal) {
        prev.set(address, { cols: terminal.cols, rows: terminal.rows })
      }
    }
    return prev
  }

  notifyChanged(
    prev: ReadonlyMap<string, { cols: number; rows: number }>,
    terminals: ReadonlyMap<string, Pick<HerdrTerminal, 'cols' | 'rows'>>,
  ): void {
    for (const address of this.listeners.keys()) {
      const next = terminals.get(address)
      if (!next || next.cols <= 0 || next.rows <= 0) continue
      const before = prev.get(address)
      if (!before || before.cols !== next.cols || before.rows !== next.rows) {
        this.notify(address, next.cols, next.rows)
      }
    }
  }

  clear(): void {
    this.listeners.clear()
  }

  open(
    transport: HerdrTransport,
    opts: HerdrAttachOptions,
    handlers: HerdrAttachHandlers,
    flushMs: number,
    maxBytes: number,
  ): Promise<HerdrAttachHandle> {
    let unregister: (() => void) | null = null
    let closed = false
    const release = () => {
      closed = true
      unregister?.()
      unregister = null
    }
    const wrappedHandlers: HerdrAttachHandlers = {
      ...handlers,
      onClose: (reason) => {
        release()
        handlers.onClose?.(reason)
      },
    }
    return new Promise<HerdrAttachHandle>((resolve, reject) => {
      openTerminalAttach(
        transport,
        opts,
        wrappedHandlers,
        flushMs,
        maxBytes,
        (reply) => {
          if (
            closed ||
            opts.resizeNotifications !== true ||
            reply.resize_notifications === true ||
            !handlers.onResize
          ) {
            return
          }
          const terminal = normalizeTerminal(reply.terminal)
          if (!terminal) return
          const address = qualifyHerdrTerminalAddress(
            terminal.address,
            terminalMachineOf(opts.terminal) ?? undefined,
          )
          unregister = this.add(address, (cols, rows) => {
            if (!closed) {
              transport.deliverStreamResize(reply.channel, cols, rows)
            }
          })
        },
      ).then(
        ({ handle, activate }) => {
          const tracked: HerdrAttachHandle = unregister
            ? {
                ...handle,
                close: () => {
                  release()
                  return handle.close()
                },
              }
            : handle
          resolve(tracked)
          queueMicrotask(activate)
        },
        (cause) => {
          release()
          reject(cause)
        },
      )
    })
  }
}

export function validatePutPayload(dataBase64: string): number {
  if (typeof dataBase64 !== 'string') {
    throw new TypeError('put payload must be a base64 string')
  }
  if (dataBase64.length > MAX_PUT_BASE64_LENGTH) {
    throw new RangeError(
      `put payload exceeds ${HERDR_MAX_PUT_BYTES}-byte limit`,
    )
  }
  const bytes = Buffer.from(dataBase64, 'base64').byteLength
  if (bytes > HERDR_MAX_PUT_BYTES) {
    throw new RangeError(
      `put payload of ${bytes} bytes exceeds ${HERDR_MAX_PUT_BYTES}-byte limit`,
    )
  }
  return bytes
}

async function callTerminal(
  transport: HerdrTransport,
  method: string,
  params: Record<string, unknown>,
): Promise<HerdrTerminal> {
  const result = await transport.call<unknown>(method, params)
  const parsed = normalizeTerminal(result)
  if (!parsed) {
    throw new Error(`herdr-core ${method} returned an invalid terminal`)
  }
  return parsed
}

export type RunTerminalPrepareOptions = {
  telemetry?: boolean
  allowProjectContext?: boolean
}

export function runTerminal(
  transport: HerdrTransport,
  input: HerdrRunInput,
  prepareOptions?: RunTerminalPrepareOptions,
): Promise<HerdrTerminal> {
  return callTerminal(
    transport,
    'terminal.run',
    prepareRunParams(input, prepareOptions),
  )
}

export function getTerminal(
  transport: HerdrTransport,
  terminal: string,
): Promise<HerdrTerminal> {
  return callTerminal(transport, 'terminal.get', { terminal })
}

export function killTerminal(
  transport: HerdrTransport,
  terminal: string,
): Promise<HerdrTerminal> {
  return callTerminal(transport, 'terminal.kill', { terminal })
}

export function labelTerminal(
  transport: HerdrTransport,
  terminal: string,
  labels: Record<string, string>,
): Promise<HerdrTerminal> {
  return callTerminal(transport, 'terminal.label', { terminal, labels })
}

export async function sendTerminal(
  transport: HerdrTransport,
  rpcTimeoutMs: number,
  terminal: string,
  text: string,
  opts?: HerdrSendOptions,
): Promise<HerdrSendResult> {
  const params: Record<string, unknown> = { terminal, text }
  if (opts?.force !== undefined) params.force = opts.force
  if (opts?.if !== undefined) params.if = opts.if
  if (opts?.wait !== undefined) params.wait = opts.wait
  if (opts?.timeout !== undefined) params.timeout = opts.timeout
  const timeoutMs =
    opts?.timeout !== undefined
      ? Math.max(rpcTimeoutMs, opts.timeout * 1000 + 5_000)
      : Math.max(
          rpcTimeoutMs,
          opts?.wait ? SEND_WAIT_TIMEOUT_MS : SEND_DRAFT_WAIT_TIMEOUT_MS,
        )
  const result = await transport.call<Record<string, unknown>>(
    'terminal.send',
    params,
    timeoutMs,
  )
  return {
    turn: typeof result.turn === 'number' ? result.turn : 0,
    started: typeof result.started === 'boolean' ? result.started : null,
    status: typeof result.status === 'string' ? result.status : null,
  }
}

/**
 * Hardened GUI prompt & slash command delivery over a `HerdrClient`-like target:
 * clears stale CLI draft text, splits single-line slash commands (`claude` raw vs
 * `pi` bracketed paste), and runs bounded `EnsureSubmitted` Enter retries.
 */
export function deliverTerminalPrompt(
  client: HerdrPromptDeliveryClient,
  terminal: string,
  text: string,
  options?: DeliverHardenedPromptOptions,
): Promise<HerdrSendResult> {
  return deliverHardenedPrompt(client, terminal, plainPrompt(text), options)
}

export async function keysTerminal(
  transport: HerdrTransport,
  terminal: string,
  keys: string[],
): Promise<HerdrKeysResult> {
  const result = await transport.call<Record<string, unknown>>(
    'terminal.keys',
    { terminal, keys },
  )
  return {
    turn: typeof result.turn === 'number' ? result.turn : 0,
    status: typeof result.status === 'string' ? result.status : null,
  }
}

export async function interruptTerminal(
  transport: HerdrTransport,
  rpcTimeoutMs: number,
  terminal: string,
  timeout?: number,
): Promise<HerdrInterruptResult> {
  const params: Record<string, unknown> = { terminal }
  if (timeout !== undefined) params.timeout = timeout
  const timeoutMs =
    timeout !== undefined
      ? Math.max(rpcTimeoutMs, timeout * 1000 + 5_000)
      : rpcTimeoutMs
  const result = await transport.call<Record<string, unknown>>(
    'terminal.interrupt',
    params,
    timeoutMs,
  )
  return {
    outcome: typeof result.outcome === 'string' ? result.outcome : '',
    key: typeof result.key === 'string' ? result.key : '',
  }
}

export async function putTerminal(
  transport: HerdrTransport,
  terminal: string,
  name: string,
  dataBase64: string,
): Promise<HerdrPutResult> {
  validatePutPayload(dataBase64)
  const result = await transport.call<Record<string, unknown>>('terminal.put', {
    terminal,
    name,
    data: dataBase64,
  })
  return {
    path: typeof result.path === 'string' ? result.path : '',
    bytes: typeof result.bytes === 'number' ? result.bytes : 0,
  }
}

/** Always passes `lines: 0` because `lines > 0` can lock full-screen TUI dialogs. */
export async function readTerminalScreen(
  transport: HerdrTransport,
  terminal: string,
): Promise<HerdrReadResult> {
  const result = await transport.call<Record<string, unknown>>(
    'terminal.read',
    { terminal, lines: 0 },
  )
  return {
    text: typeof result.text === 'string' ? result.text : '',
    complete: result.complete === true,
    how: typeof result.how === 'string' ? result.how : '',
    why: typeof result.why === 'string' ? result.why : null,
  }
}

export async function readRemoteFile(
  transport: HerdrTransport,
  opts: HerdrFileReadOptions,
): Promise<HerdrFileReadResult> {
  const params: Record<string, unknown> = { path: opts.path }
  if (opts.on !== undefined) params.on = opts.on
  if (opts.cwd !== undefined) params.cwd = opts.cwd
  if (opts.offset !== undefined) params.offset = opts.offset
  if (opts.limit !== undefined) params.limit = opts.limit
  const result = await transport.call<Record<string, unknown>>(
    'file.read',
    params,
  )
  return {
    text: typeof result.text === 'string' ? result.text : '',
    first: typeof result.first === 'number' ? result.first : 0,
    last: typeof result.last === 'number' ? result.last : 0,
    lines: typeof result.lines === 'number' ? result.lines : 0,
  }
}

export async function execMachine(
  transport: HerdrTransport,
  rpcTimeoutMs: number,
  opts: HerdrExecOptions,
): Promise<HerdrExecResult> {
  const params: Record<string, unknown> = {}
  if (opts.argv !== undefined) params.argv = opts.argv
  if (opts.line !== undefined) params.line = opts.line
  if (opts.on !== undefined) params.on = opts.on
  if (opts.cwd !== undefined) params.cwd = opts.cwd
  if (opts.env !== undefined) params.env = opts.env
  if (opts.input !== undefined) {
    const raw =
      typeof opts.input === 'string'
        ? Buffer.from(opts.input, 'utf8')
        : Buffer.from(
            opts.input.buffer,
            opts.input.byteOffset,
            opts.input.byteLength,
          )
    if (raw.byteLength > HERDR_MAX_PUT_BYTES) {
      throw new RangeError(
        `machine.exec input of ${raw.byteLength} bytes exceeds ${HERDR_MAX_PUT_BYTES}-byte limit`,
      )
    }
    params.input = raw.toString('base64')
  }
  if (opts.timeout !== undefined) params.timeout = opts.timeout
  const timeoutMs =
    opts.timeout !== undefined
      ? Math.max(rpcTimeoutMs, opts.timeout * 1000 + 5_000)
      : Math.max(rpcTimeoutMs, SEND_DRAFT_WAIT_TIMEOUT_MS)
  const result = await transport.call<Record<string, unknown>>(
    'machine.exec',
    params,
    timeoutMs,
  )
  const stdoutBase64 = typeof result.stdout === 'string' ? result.stdout : ''
  const stderrBase64 = typeof result.stderr === 'string' ? result.stderr : ''
  const stdoutBytes = Buffer.from(stdoutBase64, 'base64')
  const stderrBytes = Buffer.from(stderrBase64, 'base64')
  return {
    stdout: stdoutBytes.toString('utf8'),
    stderr: stderrBytes.toString('utf8'),
    stdoutBytes,
    stderrBytes,
    stdoutBase64,
    stderrBase64,
    code: typeof result.code === 'number' ? result.code : null,
    signal: typeof result.signal === 'number' ? result.signal : null,
    truncated: result.truncated === true,
    timed_out: result.timed_out === true,
    ms: typeof result.ms === 'number' ? result.ms : 0,
  }
}

export async function connectMachineRpc(
  transport: HerdrTransport,
  machine: string,
): Promise<HerdrMachine> {
  const result = await transport.call<unknown>('machine.connect', { machine })
  const normalized = normalizeMachine(result)
  if (!normalized) {
    throw new Error('herdr-core machine.connect returned an invalid machine')
  }
  return normalized
}

export async function addMachineRpc(
  transport: HerdrTransport,
  rpcTimeoutMs: number,
  input: HerdrMachineAddInput,
): Promise<HerdrMachine> {
  const params: Record<string, unknown> = {}
  if (input.target !== undefined) params.target = input.target
  if (input.via !== undefined) params.via = input.via
  if (input.name !== undefined) params.name = input.name
  if (input.session !== undefined) params.session = input.session
  if (input.temporary !== undefined) params.temporary = input.temporary
  const result = await transport.call<unknown>(
    'machine.add',
    params,
    Math.max(rpcTimeoutMs, MACHINE_ADD_TIMEOUT_MS),
  )
  const normalized = normalizeMachine(result, 'connected')
  if (!normalized) {
    throw new Error('herdr-core machine.add returned an invalid machine')
  }
  return normalized
}

export async function renameMachineRpc(
  transport: HerdrTransport,
  machine: string,
  newName: string,
  fallbackState: string,
): Promise<HerdrMachine> {
  const result = await transport.call<unknown>('machine.rename', {
    machine,
    new_name: newName,
  })
  const normalized = normalizeMachine(result, fallbackState)
  if (!normalized) {
    throw new Error('herdr-core machine.rename returned an invalid machine')
  }
  return normalized
}

type AttachReplyPayload = {
  channel: number
  terminal: unknown
  automatic_input?: boolean
  resize_notifications?: boolean
}

async function openTerminalAttach(
  transport: HerdrTransport,
  opts: HerdrAttachOptions,
  handlers: HerdrAttachHandlers,
  flushMs: number,
  maxBytes: number,
  onOpenResult?: (reply: AttachReplyPayload) => void,
): Promise<{
  handle: HerdrAttachHandle
  activate: () => void
}> {
  const coalescer = new ChunkCoalescer(
    (data) => handlers.onData(data),
    flushMs,
    maxBytes,
  )
  const flush = () => coalescer.flush()
  const reply = await transport.openStream<AttachReplyPayload>(
    'terminal.attach',
    {
      terminal: opts.terminal,
      cols: opts.cols,
      rows: opts.rows,
      observe: opts.observe ?? false,
      resize_notifications: opts.resizeNotifications ?? false,
      history: opts.history ?? 0,
      resumed: opts.resumed ?? false,
    },
    {
      onData: (payload) => coalescer.push(payload),
      onResize: (cols, rows) => {
        flush()
        handlers.onResize?.(cols, rows)
      },
      onSizeControl: (cols, rows, leads) => {
        flush()
        handlers.onMode?.(leads ? 'interactive' : 'observe', cols, rows)
      },
      onClose: (reason) => {
        flush()
        handlers.onClose?.(reason)
      },
    },
    {
      deferEarly: true,
      onOpenResult,
    },
  )
  const terminal = normalizeTerminal(reply.terminal)
  if (!terminal) {
    void transport.closeStream(reply.channel)
    throw new Error('herdr-core terminal.attach returned an invalid terminal')
  }
  const channel = reply.channel
  const automaticInput =
    transport.features.includes('automatic_input') &&
    reply.automatic_input === true
  const resizeNotifications = reply.resize_notifications === true
  return {
    handle: {
      terminal,
      automaticInput,
      resizeNotifications,
      write: (data, automatic = false) => {
        transport.sendData(channel, data, automatic && automaticInput)
      },
      resize: (cols, rows) => transport.sendResize(channel, cols, rows),
      focus: (focused) => transport.sendFocus(channel, focused),
      ack: (bytes) => {
        if (bytes > 0) transport.sendCredit(channel, bytes)
      },
      flush: () => {
        coalescer.flush()
      },
      close: () => {
        coalescer.clear()
        return transport.closeStream(channel)
      },
    },
    activate: () => transport.activateStream(channel),
  }
}
