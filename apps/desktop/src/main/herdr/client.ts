/**
 * Main-process `herdr-core` client.
 * Manages reconnect backoff, unfiltered `events.subscribe({})`, event-channel
 * `CREDIT` replenishment, heartbeat watchdog, `missed` resync, `herdr-app` doc
 * reads (with remote machine prefixing), and typed RPC/attach delegation.
 */

import {
  HERDR_APP_DOC,
  type HerdrAppDoc,
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrConnectionState,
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
  type HerdrSnapshot,
  type HerdrTemplate,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
} from '../../shared/herdr.ts'
import { buildHerdrSidebarTree } from '../../shared/herdr-projectors/sidebar-tree.ts'
import {
  AttachSizeRegistry,
  execMachine,
  getTerminal,
  type HerdrAttachHandlers,
  interruptTerminal,
  keysTerminal,
  killTerminal,
  labelTerminal,
  putTerminal,
  qualifyHerdrTerminalAddress,
  readRemoteFile,
  readTerminalScreen,
  runTerminal,
  sendTerminal,
} from './commands.ts'
import { LineReader } from './framing.ts'
import {
  applyTerminalEvent,
  dropLeftStatus,
  isRecord,
  normalizeMachine,
  normalizeTemplate,
  normalizeTerminal,
  parseHerdrAppDoc,
} from './model.ts'
import { isHerdrAppAvailable } from './open-herdr.ts'
import {
  classifySocketError,
  type HerdrSocketResolution,
  resetLoginShellHerdrEnvCache,
  resolveHerdrSocket,
  resolveHerdrSocketAsync,
} from './socket.ts'
import { HcReplyError, HerdrTransport } from './transport.ts'

export { HcReplyError }

const DEFAULT_RPC_TIMEOUT_MS = 15_000
const MACHINE_ADD_TIMEOUT_MS = 60_000
const DEFAULT_HELLO_TIMEOUT_MS = 10_000
/** Core emits heartbeats every 15s when idle; 45s tolerates scheduling jitter. */
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000
const DEFAULT_RECONNECT_BASE_MS = 500
const DEFAULT_RECONNECT_MAX_MS = 15_000
const DEFAULT_EVENT_CREDIT_THRESHOLD = 32 * 1024
const DEFAULT_ATTACH_FLUSH_MS = 16
const DEFAULT_ATTACH_MAX_BYTES = 64 * 1024

export type HerdrClientOptions = {
  socketPath?: string
  env?: Record<string, string | undefined>
  home?: string
  rpcTimeoutMs?: number
  helloTimeoutMs?: number
  heartbeatTimeoutMs?: number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  eventCreditThresholdBytes?: number
  attachFlushMs?: number
  attachMaxBytes?: number
}

export class HerdrClient {
  private readonly rpcTimeoutMs: number
  private readonly helloTimeoutMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly eventCreditThresholdBytes: number
  private readonly attachFlushMs: number
  private readonly attachMaxBytes: number

  private readonly listeners = new Set<(snapshot: HerdrSnapshot) => void>()
  private readonly terminals = new Map<string, HerdrTerminal>()
  private readonly appliedDocGen = new Map<string, number>()
  private readonly attachSizeRegistry = new AttachSizeRegistry()

  private connection: HerdrConnectionState = 'disconnected'
  private socketPath: string | null = null
  private version: string | null = null
  private coreName: string | null = null
  private features: string[] = []
  private machines: HerdrMachine[] = []
  private docs: Record<string, HerdrAppDoc> = {}
  private templates: HerdrTemplate[] = []
  private sessionTitles: Record<string, string> = {}
  private queues: Record<string, HerdrTerminalQueueState> = {}
  private herdrAppAvailable: boolean
  private lastError: string | undefined
  private snapshot: HerdrSnapshot

  private transport: HerdrTransport | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  private started = false
  private stopped = true
  private connectGen = 0
  private attempt = 0
  private lastSeq = -1
  private metadataGen = 0
  private docGen = 0

  constructor(private readonly options: HerdrClientOptions = {}) {
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
    this.eventCreditThresholdBytes =
      options.eventCreditThresholdBytes ?? DEFAULT_EVENT_CREDIT_THRESHOLD
    this.attachFlushMs = options.attachFlushMs ?? DEFAULT_ATTACH_FLUSH_MS
    this.attachMaxBytes = options.attachMaxBytes ?? DEFAULT_ATTACH_MAX_BYTES
    this.herdrAppAvailable = isHerdrAppAvailable({
      home: options.home,
      env: options.env,
    })
    this.snapshot = this.buildSnapshot()
  }

  start(): void {
    if (this.started && !this.stopped) return
    this.started = true
    this.stopped = false
    this.attempt = 0
    this.connect()
  }

  stop(): void {
    if (this.stopped && !this.transport && this.reconnectTimer === undefined) {
      return
    }
    this.stopped = true
    this.connectGen += 1
    this.clearTimers()
    const current = this.transport
    this.transport = null
    if (current) current.destroy('HerdrClient stopped')
    this.clearState()
    if (this.connection !== 'disabled') this.connection = 'disconnected'
    this.lastError = undefined
    this.emitSnapshot()
  }

  reconnect(): void {
    resetLoginShellHerdrEnvCache()
    this.herdrAppAvailable = isHerdrAppAvailable({
      home: this.options.home,
      env: this.options.env,
    })
    this.started = true
    this.stopped = false
    this.attempt = 0
    this.clearTimers()
    const current = this.transport
    this.transport = null
    if (current) current.destroy('HerdrClient reconnecting')
    this.connect()
  }

  getSnapshot(): HerdrSnapshot {
    return this.snapshot
  }

  subscribe(listener: (snapshot: HerdrSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Replaces cached auto-resolved session titles and emits a snapshot only when values change. */
  setSessionTitles(next: Readonly<Record<string, string>>): void {
    const prevKeys = Object.keys(this.sessionTitles)
    const nextKeys = Object.keys(next)
    if (
      prevKeys.length === nextKeys.length &&
      nextKeys.every((key) => this.sessionTitles[key] === next[key])
    ) {
      return
    }
    this.sessionTitles = { ...next }
    this.emitSnapshot()
  }

  /** Replaces Desktop-managed per-terminal queue summaries and emits a snapshot. */
  setQueues(next: Readonly<Record<string, HerdrTerminalQueueState>>): void {
    const prevEmpty = Object.keys(this.queues).length === 0
    const nextEmpty = Object.keys(next).length === 0
    if (prevEmpty && nextEmpty) return
    this.queues = { ...next }
    this.emitSnapshot()
  }

  async run(input: HerdrRunInput): Promise<HerdrTerminal> {
    return runTerminal(this.requireTransport(), input)
  }

  async get(terminal: string): Promise<HerdrTerminal> {
    return getTerminal(this.requireTransport(), terminal)
  }

  async kill(terminal: string): Promise<HerdrTerminal> {
    return killTerminal(this.requireTransport(), terminal)
  }

  async rm(terminal: string): Promise<void> {
    await this.requireTransport().call('terminal.rm', { terminal })
  }

  async label(
    terminal: string,
    labels: Record<string, string>,
  ): Promise<HerdrTerminal> {
    return labelTerminal(this.requireTransport(), terminal, labels)
  }

  async send(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult> {
    return sendTerminal(
      this.requireTransport(),
      this.rpcTimeoutMs,
      terminal,
      text,
      opts,
    )
  }

  async keys(terminal: string, keys: string[]): Promise<HerdrKeysResult> {
    return keysTerminal(this.requireTransport(), terminal, keys)
  }

  async interrupt(
    terminal: string,
    timeout?: number,
  ): Promise<HerdrInterruptResult> {
    return interruptTerminal(
      this.requireTransport(),
      this.rpcTimeoutMs,
      terminal,
      timeout,
    )
  }

  async put(
    terminal: string,
    name: string,
    dataBase64: string,
  ): Promise<HerdrPutResult> {
    return putTerminal(this.requireTransport(), terminal, name, dataBase64)
  }

  async readScreen(terminal: string): Promise<HerdrReadResult> {
    return readTerminalScreen(this.requireTransport(), terminal)
  }

  /** Main-process-only; never expose arbitrary paths directly to the renderer. */
  async fileRead(opts: HerdrFileReadOptions): Promise<HerdrFileReadResult> {
    return readRemoteFile(this.requireTransport(), opts)
  }

  /** Main-process-only; never expose arbitrary commands directly to the renderer. */
  async machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult> {
    return execMachine(this.requireTransport(), this.rpcTimeoutMs, opts)
  }

  async machineConnect(machine: string): Promise<HerdrMachine> {
    const transport = this.requireTransport()
    const result = await transport.call<unknown>('machine.connect', { machine })
    const normalized = normalizeMachine(result)
    if (!normalized) {
      throw new Error('herdr-core machine.connect returned an invalid machine')
    }
    if (this.transport === transport) {
      this.machines = [
        ...this.machines.filter((m) => m.name !== normalized.name),
        normalized,
      ]
      this.emitSnapshot()
      if (normalized.state === 'connected') {
        void this.fetchDoc(transport, normalized.name)
      }
    }
    return normalized
  }

  async machineAdd(input: HerdrMachineAddInput): Promise<HerdrMachine> {
    const transport = this.requireTransport()
    const params: Record<string, unknown> = {}
    if (input.target !== undefined) params.target = input.target
    if (input.via !== undefined) params.via = input.via
    if (input.name !== undefined) params.name = input.name
    if (input.session !== undefined) params.session = input.session
    if (input.temporary !== undefined) params.temporary = input.temporary
    const result = await transport.call<unknown>(
      'machine.add',
      params,
      Math.max(this.rpcTimeoutMs, MACHINE_ADD_TIMEOUT_MS),
    )
    const normalized = normalizeMachine(result, 'connected')
    if (!normalized) {
      throw new Error('herdr-core machine.add returned an invalid machine')
    }
    if (this.transport === transport) {
      await this.refreshMetadata(transport)
      const refreshed = this.machines.find((m) => m.name === normalized.name)
      if (refreshed) return refreshed
      this.machines = [
        ...this.machines.filter((m) => m.name !== normalized.name),
        normalized,
      ]
      this.emitSnapshot()
    }
    return normalized
  }

  async machineRename(machine: string, newName: string): Promise<HerdrMachine> {
    const transport = this.requireTransport()
    const result = await transport.call<unknown>('machine.rename', {
      machine,
      new_name: newName,
    })
    const prev = this.machines.find((m) => m.name === machine)
    const normalized = normalizeMachine(result, prev?.state ?? 'connected')
    if (!normalized) {
      throw new Error('herdr-core machine.rename returned an invalid machine')
    }
    if (this.transport === transport) {
      await this.refreshMetadata(transport)
      const refreshed = this.machines.find((m) => m.name === normalized.name)
      if (refreshed) return refreshed
      this.machines = [
        ...this.machines.filter(
          (m) => m.name !== machine && m.name !== normalized.name,
        ),
        normalized,
      ]
      this.emitSnapshot()
    }
    return normalized
  }

  async machineRm(machine: string): Promise<void> {
    const transport = this.requireTransport()
    await transport.call('machine.rm', { machine })
    if (this.transport === transport) {
      this.machines = this.machines.filter((m) => m.name !== machine)
      if (machine in this.docs) {
        const nextDocs = { ...this.docs }
        delete nextDocs[machine]
        this.docs = nextDocs
        this.appliedDocGen.delete(machine)
      }
      this.emitSnapshot()
      await this.refreshMetadata(transport)
    }
  }

  attach(
    opts: HerdrAttachOptions,
    handlers: HerdrAttachHandlers,
  ): Promise<HerdrAttachHandle> {
    return this.attachSizeRegistry.open(
      this.requireTransport(),
      opts,
      handlers,
      this.attachFlushMs,
      this.attachMaxBytes,
    )
  }

  private connect(): void {
    if (this.stopped) return
    const gen = ++this.connectGen
    if (this.options.socketPath) {
      this.openResolvedSocket({
        kind: 'socket',
        path: this.options.socketPath,
        session: 'default',
        source: 'vela-env',
      })
      return
    }
    if (this.options.env !== undefined) {
      this.openResolvedSocket(
        resolveHerdrSocket({ env: this.options.env, home: this.options.home }),
      )
      return
    }
    void resolveHerdrSocketAsync({ home: this.options.home }).then(
      (resolution) => {
        if (this.stopped || this.connectGen !== gen) return
        this.openResolvedSocket(resolution)
      },
    )
  }

  private openResolvedSocket(resolution: HerdrSocketResolution): void {
    if (this.stopped) return
    if (resolution.kind === 'disabled') {
      this.socketPath = null
      this.connection = 'disabled'
      this.lastError = undefined
      this.clearState()
      this.emitSnapshot()
      return
    }

    const socketPath = resolution.path
    this.socketPath = socketPath
    const transport = new HerdrTransport({
      socketPath,
      helloTimeoutMs: this.helloTimeoutMs,
      rpcTimeoutMs: this.rpcTimeoutMs,
      onClose: (error) =>
        this.handleTransportClose(transport, socketPath, error),
    })
    this.transport = transport
    void this.bootstrap(transport)
  }

  private async bootstrap(transport: HerdrTransport): Promise<void> {
    try {
      const hello = await transport.hello
      if (this.stopped || this.transport !== transport) return

      let eventChannel = -1
      let pendingCredit = 0
      const flushCredit = () => {
        if (
          eventChannel >= 0 &&
          !transport.isDead &&
          pendingCredit >= this.eventCreditThresholdBytes
        ) {
          const grant = pendingCredit
          pendingCredit = 0
          transport.sendCredit(eventChannel, grant)
        }
      }
      const lineReader = new LineReader(
        (line) => this.handleEventLine(transport, line),
        () => transport.destroy('herdr-core event line exceeded size limit'),
      )

      // Unfiltered subscribe: passing `docs` returns an empty terminal snapshot.
      const sub = await transport.openStream<{
        channel: number
        seq: number
        terminals: unknown[]
      }>(
        'events.subscribe',
        {},
        {
          onData: (payload) => {
            lineReader.push(payload)
            pendingCredit += payload.byteLength
            flushCredit()
          },
          onClose: () => {
            if (this.transport === transport && !transport.isDead) {
              transport.destroy('herdr-core event stream closed')
            }
          },
        },
        {
          onOpenResult: (result) => {
            eventChannel = result.channel
            this.lastSeq = typeof result.seq === 'number' ? result.seq : -1
            this.replaceTerminals(result.terminals)
          },
        },
      )

      if (this.stopped || this.transport !== transport) return
      eventChannel = sub.channel
      flushCredit()

      this.attempt = 0
      this.connection = 'connected'
      this.version = hello.version
      this.coreName = hello.coreName
      this.features = [...hello.features]
      this.lastError = undefined
      this.armHeartbeat(transport)
      this.emitSnapshot()

      // Subscribe before reading machines, templates, and docs.
      void this.refreshMetadata(transport)
    } catch (error) {
      if (this.transport === transport && !transport.isDead) {
        transport.destroy(
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }

  private handleEventLine(transport: HerdrTransport, line: string): void {
    if (this.stopped || this.transport !== transport || line === '') return
    this.armHeartbeat(transport)
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      transport.destroy('herdr-core sent invalid JSON on event stream')
      return
    }
    if (!isRecord(message)) return
    const { method, params } = message
    if (method === 'heartbeat') return
    if (method === 'missed') {
      if (
        !isRecord(params) ||
        typeof params.seq !== 'number' ||
        !Array.isArray(params.terminals)
      ) {
        transport.destroy('herdr-core sent malformed missed notification')
        return
      }
      const prevSizes = this.attachSizeRegistry.snapshotWatched(this.terminals)
      this.lastSeq = params.seq
      this.replaceTerminals(params.terminals)
      this.attachSizeRegistry.notifyChanged(prevSizes, this.terminals)
      this.emitSnapshot()
      void this.refreshMetadata(transport)
      return
    }
    if (method !== 'event' || !isRecord(params)) return
    if (typeof params.seq === 'number') {
      if (params.seq <= this.lastSeq) return
      this.lastSeq = params.seq
    }
    if (typeof params.type !== 'string') return
    if (params.type === 'doc') {
      const data = isRecord(params.data) ? params.data : null
      if (data?.name === HERDR_APP_DOC) {
        void this.fetchDoc(
          transport,
          typeof params.machine === 'string' ? params.machine : null,
        )
      }
      return
    }
    const eventTerminal =
      typeof params.terminal === 'string' ? params.terminal : undefined
    const eventMachine =
      typeof params.machine === 'string' ? params.machine : undefined
    const changed = applyTerminalEvent(this.terminals, {
      type: params.type,
      terminal: eventTerminal,
      machine: eventMachine,
      data: params.data,
    })
    if (changed) {
      if (params.type === 'size' && eventTerminal) {
        const address = qualifyHerdrTerminalAddress(eventTerminal, eventMachine)
        const updated = this.terminals.get(address)
        if (updated) {
          this.attachSizeRegistry.notify(address, updated.cols, updated.rows)
        }
      }
      this.emitSnapshot()
    }
  }

  private async refreshMetadata(transport: HerdrTransport): Promise<void> {
    const metaGen = ++this.metadataGen
    const [machinesRes, templatesRes] = await Promise.allSettled([
      transport.call<{ machines?: unknown[] }>('machine.list', {}),
      transport.call<{ templates?: unknown[] }>('templates.list', {}),
    ])
    if (
      this.stopped ||
      this.transport !== transport ||
      metaGen !== this.metadataGen
    ) {
      return
    }
    if (
      machinesRes.status === 'fulfilled' &&
      Array.isArray(machinesRes.value?.machines)
    ) {
      this.machines = machinesRes.value.machines
        .map((entry) => normalizeMachine(entry))
        .filter((m): m is HerdrMachine => m !== null)
    }
    if (
      templatesRes.status === 'fulfilled' &&
      Array.isArray(templatesRes.value?.templates)
    ) {
      this.templates = templatesRes.value.templates
        .map(normalizeTemplate)
        .filter((t): t is HerdrTemplate => t !== null)
    }
    const activeKeys = new Set<string>([''])
    const targets: Array<string | null> = [null]
    for (const machine of this.machines) {
      if (machine.state === 'connected') {
        activeKeys.add(machine.name)
        targets.push(machine.name)
      }
    }
    for (const key of Object.keys(this.docs)) {
      if (!activeKeys.has(key)) {
        delete this.docs[key]
        this.appliedDocGen.delete(key)
      }
    }
    this.emitSnapshot()
    await Promise.allSettled(
      targets.map((machine) => this.fetchDoc(transport, machine)),
    )
  }

  private async fetchDoc(
    transport: HerdrTransport,
    machine: string | null,
  ): Promise<void> {
    const key = machine ?? ''
    const gen = ++this.docGen
    const params: Record<string, unknown> = { name: HERDR_APP_DOC }
    if (machine !== null) params.on = machine
    try {
      const result = await transport.call<{
        value?: unknown
        version?: number
      }>('doc.get', params)
      if (this.stopped || this.transport !== transport) return
      if (gen < (this.appliedDocGen.get(key) ?? 0)) return
      this.appliedDocGen.set(key, gen)
      const version = typeof result?.version === 'number' ? result.version : 0
      this.docs = {
        ...this.docs,
        [key]: parseHerdrAppDoc(machine, result?.value, version),
      }
      this.emitSnapshot()
    } catch {
      // If disconnected, reconnect refreshes everything; otherwise keep prior doc.
    }
  }

  private handleTransportClose(
    transport: HerdrTransport,
    socketPath: string,
    error: unknown,
  ): void {
    if (this.transport !== transport) return
    this.transport = null
    this.clearTimers()
    if (this.stopped) return
    const classified = classifySocketError(error, socketPath)
    this.clearState()
    this.connection =
      classified.kind === 'missing' ? 'unavailable' : 'disconnected'
    this.lastError = classified.message
    this.emitSnapshot()
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(this.attempt, 16),
    )
    this.attempt++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
  }

  private replaceTerminals(records: unknown[]): void {
    this.terminals.clear()
    for (const raw of records) {
      const terminal = normalizeTerminal(raw)
      if (terminal) this.terminals.set(terminal.address, terminal)
    }
  }

  private clearState(): void {
    this.terminals.clear()
    this.appliedDocGen.clear()
    this.attachSizeRegistry.clear()
    this.machines = []
    this.docs = {}
    this.templates = []
    this.sessionTitles = {}
    this.queues = {}
    this.version = null
    this.coreName = null
    this.features = []
    this.lastSeq = -1
  }

  private armHeartbeat(transport: HerdrTransport): void {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = setTimeout(() => {
      if (this.transport === transport && !transport.isDead) {
        transport.destroy(
          `herdr-core event stream missed heartbeat after ${this.heartbeatTimeoutMs}ms`,
        )
      }
    }, this.heartbeatTimeoutMs)
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  private requireTransport(): HerdrTransport {
    if (this.connection === 'disabled') {
      throw new Error('herdr-core integration is disabled (VELA_HERDR_SOCKET)')
    }
    if (!this.transport || this.transport.isDead) {
      throw new Error('herdr-core is not connected')
    }
    return this.transport
  }

  private buildSnapshot(): HerdrSnapshot {
    const base = {
      connection: this.connection,
      socketPath: this.socketPath,
      version: this.version,
      coreName: this.coreName,
      features: [...this.features],
      terminals: [...this.terminals.values()].map(dropLeftStatus),
      machines: [...this.machines],
      docs: { ...this.docs },
      templates: [...this.templates],
      herdrAppAvailable: this.herdrAppAvailable,
      sessionTitles: { ...this.sessionTitles },
      ...(Object.keys(this.queues).length > 0
        ? { queues: { ...this.queues } }
        : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    }
    return {
      ...base,
      sidebarTree: buildHerdrSidebarTree(base),
    }
  }

  private emitSnapshot(): void {
    this.snapshot = this.buildSnapshot()
    for (const listener of this.listeners) listener(this.snapshot)
  }
}
