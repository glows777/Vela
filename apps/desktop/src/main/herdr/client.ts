/**
 * Main-process `herdr-core` client.
 * Manages reconnect backoff, unfiltered `events.subscribe({})`, event-channel
 * `CREDIT` replenishment, heartbeat watchdog, `missed` resync, `herdr-app` doc
 * reads (with remote machine prefixing), and typed RPC/attach delegation.
 */

import {
  HERDR_APP_DOC,
  type HerdrActiveSubagentsState,
  type HerdrAppDoc,
  type HerdrArchivedChat,
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrConnectionState,
  type HerdrDisconnectedInfo,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrFileReadOptions,
  type HerdrFileReadResult,
  type HerdrInterruptResult,
  type HerdrKeysResult,
  type HerdrMachine,
  type HerdrMachineAddInput,
  type HerdrOngoingState,
  type HerdrPtyHeadroom,
  type HerdrPutResult,
  type HerdrReadResult,
  type HerdrRunInput,
  type HerdrScheduledSend,
  type HerdrSendOptions,
  type HerdrSleepState,
  type HerdrSnapshot,
  type HerdrSnoozeState,
  type HerdrTemplate,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
  type HerdrTransportRetryState,
} from '../../shared/herdr.ts'
import {
  applyHerdrMapOverlay,
  buildReconciledHerdrSnapshot,
  collectConnectedDocTargets,
  createEmptyHerdrOverlays,
  DEFAULT_HERDR_CLIENT_CONFIG,
  type HerdrClientOverlays,
  type HerdrMapOverlayKey,
  type HerdrSnapshotBuildState,
  HerdrSnapshotCoalescer,
  type HerdrSnapshotDeltaUpdate,
  isCoalescedHerdrEventType,
  resetVolatileHerdrOverlays,
} from './client-snapshot.ts'
import {
  AttachSizeRegistry,
  addMachineRpc,
  connectMachineRpc,
  execMachine,
  getTerminal,
  type HerdrAttachHandlers,
  interruptTerminal,
  keysTerminal,
  killTerminal,
  labelTerminal,
  putTerminal,
  qualifyHerdrTerminalAddress,
  type RunTerminalPrepareOptions,
  readRemoteFile,
  readTerminalScreen,
  renameMachineRpc,
  runTerminal,
  sendTerminal,
} from './commands.ts'
import { LineReader } from './framing.ts'
import {
  applyTerminalEvent,
  normalizeMachine,
  normalizeTemplate,
  normalizeTerminal,
  parseHerdrAppDoc,
  parseHerdrEventLine,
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

export type HerdrClientOptions = Partial<
  Record<keyof typeof DEFAULT_HERDR_CLIENT_CONFIG, number>
> & {
  socketPath?: string
  env?: Record<string, string | undefined>
  home?: string
}

export class HerdrClient {
  private readonly cfg: {
    -readonly [K in keyof typeof DEFAULT_HERDR_CLIENT_CONFIG]: number
  }

  private readonly listeners = new Set<(snapshot: HerdrSnapshot) => void>()
  private readonly deltaListeners = new Set<
    (update: HerdrSnapshotDeltaUpdate) => void
  >()
  private readonly removedListeners = new Set<(address: string) => void>()
  private readonly terminals = new Map<string, HerdrTerminal>()
  private readonly appliedDocGen = new Map<string, number>()
  private readonly attachSizeRegistry = new AttachSizeRegistry()
  private readonly snapshotCoalescer: HerdrSnapshotCoalescer

  private connection: HerdrConnectionState = 'disconnected'
  private socketPath: string | null = null
  private version: string | null = null
  private coreName: string | null = null
  private features: string[] = []
  private machines: HerdrMachine[] = []
  private docs: Record<string, HerdrAppDoc> = {}
  private templates: HerdrTemplate[] = []
  private overlays: HerdrClientOverlays = createEmptyHerdrOverlays()
  private herdrAppAvailable: boolean
  private lastError: string | undefined
  private snapshot: HerdrSnapshot

  private transport: HerdrTransport | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  private started = false
  private stopped = true
  private notifying = false
  private pendingReemit = false
  private connectGen = 0
  private attempt = 0
  private lastSeq = -1
  private metadataGen = 0
  private docGen = 0

  constructor(private readonly options: HerdrClientOptions = {}) {
    this.cfg = { ...DEFAULT_HERDR_CLIENT_CONFIG }
    for (const key of Object.keys(
      DEFAULT_HERDR_CLIENT_CONFIG,
    ) as (keyof typeof DEFAULT_HERDR_CLIENT_CONFIG)[]) {
      const value = options[key]
      if (value !== undefined) this.cfg[key] = value
    }
    this.herdrAppAvailable = isHerdrAppAvailable({
      home: options.home,
      env: options.env,
    })
    this.snapshotCoalescer = new HerdrSnapshotCoalescer(
      this.cfg.snapshotCoalesceMs,
      (update) => {
        this.snapshot = update.snapshot
        this.notifying = true
        try {
          for (const listener of this.deltaListeners) listener(update)
          for (const listener of this.listeners) listener(update.snapshot)
        } finally {
          this.notifying = false
        }
        if (this.pendingReemit) {
          this.pendingReemit = false
          this.emitSnapshot('immediate')
        }
      },
    )
    this.snapshot = buildReconciledHerdrSnapshot(null, this.snapshotState())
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
    if (!this.notifying) {
      this.snapshotCoalescer.flushPending(
        () => this.snapshot,
        () => this.snapshotState(),
      )
    }
    return this.snapshot
  }

  subscribe(listener: (snapshot: HerdrSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribeDelta(
    listener: (update: HerdrSnapshotDeltaUpdate) => void,
  ): () => void {
    this.deltaListeners.add(listener)
    return () => void this.deltaListeners.delete(listener)
  }

  /** Fires on authoritative live `removed` events from `herdr-core` (not socket disconnects). */
  onTerminalRemoved(listener: (address: string) => void): () => void {
    this.removedListeners.add(listener)
    return () => void this.removedListeners.delete(listener)
  }

  private setMapOverlay<K extends HerdrMapOverlayKey>(
    key: K,
    next: Readonly<HerdrClientOverlays[K]>,
    skipEmpty = false,
  ): void {
    if (applyHerdrMapOverlay(this.overlays, key, next, skipEmpty)) {
      this.emitSnapshot('immediate')
    }
  }
  setSessionTitles(next: Readonly<Record<string, string>>): void {
    this.setMapOverlay('sessionTitles', next)
  }
  setQueues(next: Readonly<Record<string, HerdrTerminalQueueState>>): void {
    this.setMapOverlay('queues', next, true)
  }
  setSleeping(next: Readonly<Record<string, HerdrSleepState>>): void {
    this.setMapOverlay('sleeping', next)
  }
  setTransportRetries(
    next: Readonly<Record<string, HerdrTransportRetryState>>,
  ): void {
    this.setMapOverlay('transportRetries', next)
  }
  setPtyHeadroom(headroom: HerdrPtyHeadroom | undefined): void {
    this.overlays.ptyHeadroom = headroom
    this.emitSnapshot('immediate')
  }
  setScheduledSends(next: Readonly<Record<string, HerdrScheduledSend>>): void {
    this.setMapOverlay('scheduledSends', next, true)
  }
  setSnoozed(next: Readonly<Record<string, HerdrSnoozeState>>): void {
    this.setMapOverlay('snoozed', next, true)
  }
  setOngoing(next: Readonly<Record<string, HerdrOngoingState>>): void {
    this.setMapOverlay('ongoing', next, true)
  }
  setDisconnected(next: Readonly<Record<string, HerdrDisconnectedInfo>>): void {
    this.setMapOverlay('disconnected', next, true)
  }
  setActiveSubagents(
    next: Readonly<Record<string, HerdrActiveSubagentsState>>,
  ): void {
    if (applyHerdrMapOverlay(this.overlays, 'activeSubagents', next, true)) {
      this.emitSnapshot('immediate')
    }
  }
  setArchivedChats(next: readonly HerdrArchivedChat[]): void {
    if (this.overlays.archivedChats.length === 0 && next.length === 0) return
    this.overlays.archivedChats = [...next]
    this.emitSnapshot('immediate')
  }

  async run(input: HerdrRunInput, prepareOptions?: RunTerminalPrepareOptions) {
    return runTerminal(this.requireTransport(), input, prepareOptions)
  }
  async get(terminal: string) {
    return getTerminal(this.requireTransport(), terminal)
  }
  async kill(terminal: string) {
    return killTerminal(this.requireTransport(), terminal)
  }
  async rm(terminal: string) {
    await this.requireTransport().call('terminal.rm', { terminal })
  }
  async label(terminal: string, labels: Record<string, string>) {
    return labelTerminal(this.requireTransport(), terminal, labels)
  }
  async send(terminal: string, text: string, opts?: HerdrSendOptions) {
    return sendTerminal(
      this.requireTransport(),
      this.cfg.rpcTimeoutMs,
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
      this.cfg.rpcTimeoutMs,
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
    return execMachine(this.requireTransport(), this.cfg.rpcTimeoutMs, opts)
  }

  async machineConnect(machine: string): Promise<HerdrMachine> {
    const transport = this.requireTransport()
    const normalized = await connectMachineRpc(transport, machine)
    if (this.transport === transport) {
      this.upsertMachine(normalized)
      if (normalized.state === 'connected') {
        void this.fetchDoc(transport, normalized.name)
      }
    }
    return normalized
  }

  private upsertMachine(machine: HerdrMachine, dropName?: string): void {
    this.machines = [
      ...this.machines.filter(
        (m) => m.name !== machine.name && m.name !== dropName,
      ),
      machine,
    ]
    this.emitSnapshot()
  }

  async machineAdd(input: HerdrMachineAddInput): Promise<HerdrMachine> {
    const transport = this.requireTransport()
    const normalized = await addMachineRpc(
      transport,
      this.cfg.rpcTimeoutMs,
      input,
    )
    if (this.transport === transport) {
      await this.refreshMetadata(transport)
      const refreshed = this.machines.find((m) => m.name === normalized.name)
      if (refreshed) return refreshed
      this.upsertMachine(normalized)
    }
    return normalized
  }

  async machineRename(machine: string, newName: string): Promise<HerdrMachine> {
    const transport = this.requireTransport()
    const prev = this.machines.find((m) => m.name === machine)
    const normalized = await renameMachineRpc(
      transport,
      machine,
      newName,
      prev?.state ?? 'connected',
    )
    if (this.transport === transport) {
      await this.refreshMetadata(transport)
      const refreshed = this.machines.find((m) => m.name === normalized.name)
      if (refreshed) return refreshed
      this.upsertMachine(normalized, machine)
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
      this.cfg.attachFlushMs,
      this.cfg.attachMaxBytes,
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
      helloTimeoutMs: this.cfg.helloTimeoutMs,
      rpcTimeoutMs: this.cfg.rpcTimeoutMs,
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
          pendingCredit >= this.cfg.eventCreditThresholdBytes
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
    const parsed = parseHerdrEventLine(line)
    if (parsed.kind === 'ignore' || parsed.kind === 'heartbeat') return
    if (parsed.kind === 'invalid_json') {
      transport.destroy('herdr-core sent invalid JSON on event stream')
      return
    }
    if (parsed.kind === 'malformed_missed') {
      transport.destroy('herdr-core sent malformed missed notification')
      return
    }
    if (parsed.kind === 'missed') {
      const prevSizes = this.attachSizeRegistry.snapshotWatched(this.terminals)
      this.lastSeq = parsed.seq
      this.replaceTerminals(parsed.terminals)
      this.attachSizeRegistry.notifyChanged(prevSizes, this.terminals)
      this.emitSnapshot('immediate')
      void this.refreshMetadata(transport)
      return
    }
    if (parsed.seq !== undefined) {
      if (parsed.seq <= this.lastSeq) return
      this.lastSeq = parsed.seq
    }
    if (parsed.kind === 'doc') {
      if (parsed.name === HERDR_APP_DOC) {
        void this.fetchDoc(transport, parsed.machine)
      }
      return
    }
    const changed = applyTerminalEvent(this.terminals, {
      type: parsed.type,
      terminal: parsed.terminal,
      machine: parsed.machine,
      data: parsed.data,
    })
    if (changed) {
      if (parsed.type === 'removed' && parsed.terminal) {
        const removedAddress = qualifyHerdrTerminalAddress(
          parsed.terminal,
          parsed.machine,
        )
        for (const listener of this.removedListeners) listener(removedAddress)
      }
      if (parsed.type === 'size' && parsed.terminal) {
        const address = qualifyHerdrTerminalAddress(
          parsed.terminal,
          parsed.machine,
        )
        const updated = this.terminals.get(address)
        if (updated) {
          this.attachSizeRegistry.notify(address, updated.cols, updated.rows)
        }
      }
      this.emitSnapshot(
        isCoalescedHerdrEventType(parsed.type) ? 'coalesced' : 'immediate',
      )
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
    const targets = collectConnectedDocTargets(
      this.machines,
      this.docs,
      this.appliedDocGen,
    )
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
      this.cfg.reconnectMaxMs,
      this.cfg.reconnectBaseMs * 2 ** Math.min(this.attempt, 16),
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
    resetVolatileHerdrOverlays(this.overlays)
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
          `herdr-core event stream missed heartbeat after ${this.cfg.heartbeatTimeoutMs}ms`,
        )
      }
    }, this.cfg.heartbeatTimeoutMs)
  }

  private clearTimers(): void {
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.heartbeatTimer)
    this.reconnectTimer = undefined
    this.heartbeatTimer = undefined
    this.snapshotCoalescer.clearTimer()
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

  private snapshotState(): HerdrSnapshotBuildState {
    return {
      connection: this.connection,
      socketPath: this.socketPath,
      version: this.version,
      coreName: this.coreName,
      features: this.features,
      terminals: this.terminals.values(),
      machines: this.machines,
      docs: this.docs,
      templates: this.templates,
      herdrAppAvailable: this.herdrAppAvailable,
      ...this.overlays,
      lastError: this.lastError,
    }
  }

  private emitSnapshot(mode: 'immediate' | 'coalesced' = 'immediate'): void {
    if (this.notifying) {
      this.pendingReemit = true
      return
    }
    this.snapshotCoalescer.publish(
      () => this.snapshot,
      () => this.snapshotState(),
      mode,
    )
  }
}
