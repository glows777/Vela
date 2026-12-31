/**
 * Throttled `~900ms` active / idle-quiet native TUI queue coordinator for `claude`
 * and `agy` inside `HerdrQueueService`, supporting live `"Send now"` steering and
 * serialized `↑` take-back editing into Desktop & iOS Composers.
 */

import { homedir } from 'node:os'
import type {
  HerdrQueuedItemSummary,
  HerdrSendQueuedNowResult,
  HerdrSnapshot,
  HerdrTakenQueuedItem,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { deliverTerminalPrompt } from './commands.ts'
import {
  type BaseTakeQueueIO,
  enrichClaudeWaitingQueue,
  HerdrNativeQueueError,
  type HerdrNativeQueueErrorCode,
  type NativeQueuedMessage,
  parseAgyQueuedOn,
  readBoundClaudeSessionQueue,
  takeAgyNativeQueue,
  takeClaudeNativeQueue,
} from './native-queue-engines.ts'
import {
  AskedRingBuffer,
  type HerdrNativeQueueClient,
  isNativeQueueItemId,
  localizedNativeQueueMessages,
  localizedNoteRedeliveryWarning,
  PromptGate,
  resolveNativeEngine,
  restoreUploadedAttachmentsFromMessages,
  sameNativeSummaries,
  toNativeSummaryItems,
  writeRawPtyText,
} from './native-queue-state.ts'
import type { SessionBinding } from './parsers/types.ts'
import { CLAUDE_STEER_CSI, readLiveHerdrTerminal } from './queue-dispatch.ts'
import {
  defaultScreenSleep,
  inspectTerminalScreen,
} from './screen-state/index.ts'

export { isNativeQueueItemId }

const notDispatched = (): HerdrSendQueuedNowResult => ({
  dispatched: false,
  steered: false,
  uploadedPaths: [],
})

export type HerdrNativeQueueBindings = {
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedBinding?: (address: string) => SessionBinding | null
}

export type HerdrNativeQueueControllerOptions = {
  client: HerdrNativeQueueClient
  bindings?: HerdrNativeQueueBindings
  notifySent?: (address: string) => void
  onChanged: () => void
  homeDir?: string
  env?: Record<string, string | undefined>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
}

type SeenEntry = {
  engine: 'agy' | 'claude'
  at: number
  createdAt: number
  rawItems: NativeQueuedMessage[]
  summaries: HerdrQueuedItemSummary[]
}

const isUnavailable = (
  t: HerdrTerminal | undefined,
  snap: HerdrSnapshot,
  addr: string,
) =>
  t?.state !== 'live' ||
  Boolean(snap.sleeping?.[addr] || snap.disconnected?.[addr])

const readScreenText = (c: HerdrNativeQueueClient, addr: string) =>
  c.readScreen
    ? c.readScreen(addr).then(
        (r) => r.text,
        () => null,
      )
    : Promise.resolve(null)

export class HerdrNativeQueueController {
  readonly gate = new PromptGate()
  readonly asked = new AskedRingBuffer()

  private readonly homeDir: string
  private readonly env: Record<string, string | undefined>
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly pollMs: number
  private readonly seen = new Map<string, SeenEntry>()
  private readonly lastPolled = new Map<string, number>()
  private readonly polling = new Set<string>()
  private readonly suppressed = new Map<string, Map<string, number>>()
  private readonly pendingNotes = new Map<string, string[]>()
  private readonly retryingNotes = new Set<string>()
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private readonly nudgeTimers = new Set<ReturnType<typeof setTimeout>>()
  private paused = false
  private disposed = false

  constructor(private readonly opts: HerdrNativeQueueControllerOptions) {
    this.homeDir = opts.homeDir ?? homedir()
    this.env = opts.env ?? process.env
    this.now = opts.now ?? (() => Date.now())
    this.sleep = opts.sleep ?? defaultScreenSleep
    this.pollMs = Math.max(100, opts.pollIntervalMs ?? 900)
  }

  getNativeItems(address: string): HerdrQueuedItemSummary[] {
    return this.seen.get(address)?.summaries ?? []
  }

  nativeAddresses(): IterableIterator<string> {
    return this.seen.keys()
  }

  hasNativeItem(address: string, id?: string): boolean {
    const s = this.seen.get(address)?.summaries
    return Boolean(
      s?.length && (id === undefined || s.some((i) => i.id === id)),
    )
  }

  recordPrompted(address: string, text: string): void {
    if (this.disposed) return
    this.asked.record(address, text, this.now())
    this.scheduleFastRecheck(address)
  }

  async withPromptSend<T>(
    address: string,
    text: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const done = await this.gate.acquireSend(address)
    try {
      this.asked.record(address, text, this.now())
      const result = await task()
      this.scheduleFastRecheck(address)
      return result
    } finally {
      done()
    }
  }

  setPaused(next: boolean): void {
    if (this.disposed || this.paused === next) return
    this.paused = next
    if (next) this.clearTimers()
    else this.observeSnapshot(this.opts.client.getSnapshot())
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    if (snapshot.connection !== 'connected') {
      this.clearTimers()
      const had = this.seen.size > 0
      for (const c of [this.seen, this.lastPolled, this.suppressed]) c.clear()
      if (had) this.opts.onChanged()
      return
    }
    this.retryPendingNotes(snapshot)
    const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
    let changed = false
    for (const addr of [...this.seen.keys()]) {
      if (isUnavailable(byAddr.get(addr), snapshot, addr)) {
        this.dropState(addr)
        changed = true
      }
    }
    if (changed) this.opts.onChanged()
    if (!this.paused) this.driveActivePolls(snapshot)
  }

  async sendNativeQueuedNow(
    address: string,
    id?: string,
  ): Promise<HerdrSendQueuedNowResult> {
    const { client } = this.opts
    const live = await readLiveHerdrTerminal(client, address)
    if (live?.state !== 'live') throw new Error('Terminal is not live')
    const engine = resolveNativeEngine(live)
    if (!engine) return notDispatched()
    const msgs = localizedNativeQueueMessages()
    if (live.status?.state === 'blocked')
      throw new HerdrNativeQueueError('agent_blocked', msgs.agent_blocked)
    const fail = (code: HerdrNativeQueueErrorCode): never => {
      throw new HerdrNativeQueueError(code, msgs[code])
    }

    const cached = this.seen.get(address)
    const item =
      id !== undefined
        ? cached?.summaries.find((i) => i.id === id)
        : cached?.summaries[0]
    const steer = async (act: () => Promise<unknown>) => {
      const done = await this.gate.acquireSend(address)
      try {
        await act()
      } finally {
        done()
      }
      this.scheduleFastRecheck(address)
      return {
        dispatched: true,
        steered: true,
        ...(item ? { item } : {}),
        uploadedPaths: [],
      }
    }

    if (engine === 'agy') {
      let keys = cached?.rawItems.at(-1)?.sendKeys
      if (client.readScreen) {
        const screen = (await client.readScreen(address)).text
        if (
          screen &&
          inspectTerminalScreen({ screen, engine: 'agy' }).facts.blockedOrModal
        )
          fail('agent_blocked')
        const fresh = parseAgyQueuedOn(screen, this.asked.list(address))
        if (fresh.ok && fresh.items.length === 0) {
          this.clearSeen(address)
          return notDispatched()
        }
        if (fresh.ok) keys = fresh.items.at(-1)?.sendKeys
      }
      if (!keys?.length) fail('cli_draft')
      const sendKeys = keys!
      return steer(() => client.keys(address, sendKeys))
    }

    if (live.status?.state !== 'working') return notDispatched()
    if (client.readScreen) {
      const { facts } = inspectTerminalScreen({
        screen: (await client.readScreen(address)).text,
        engine: 'claude',
      })
      if (facts.blockedOrModal) fail('agent_blocked')
      if (facts.draft !== '') fail('cli_draft')
    }
    return steer(() => writeRawPtyText(client, address, CLAUDE_STEER_CSI))
  }

  async takeNativeQueuedMessage(
    address: string,
    id: string,
  ): Promise<HerdrTakenQueuedItem | null> {
    const { client } = this.opts
    const live = await readLiveHerdrTerminal(client, address)
    const engine = resolveNativeEngine(live)
    const msgs = localizedNativeQueueMessages()
    if (live?.state !== 'live' || !engine || !client.readScreen)
      throw new HerdrNativeQueueError('not_supported', msgs.not_supported)
    const done = await this.gate.acquireTake(address, {
      sleep: this.sleep,
      busyMessage: msgs.agent_busy,
    })
    const asked = this.asked.list(address, this.now())
    const io: BaseTakeQueueIO = {
      readScreen: async () => (await client.readScreen!(address)).text,
      sendText: (t) => writeRawPtyText(client, address, t),
      sendKeys: async (k) => void (await client.keys(address, k)),
      sleep: this.sleep,
      messages: msgs,
    }
    let words: string[] = []
    let notes: string[] = []
    try {
      if (engine === 'agy') {
        words = await takeAgyNativeQueue(io, asked)
      } else {
        const binding = await this.resolveClaudeBinding(address)
        if (!binding)
          throw new HerdrNativeQueueError('not_supported', msgs.not_supported)
        const preIds = this.seen.get(address)?.rawItems.map((i) => i.id) ?? []
        const taken = await takeClaudeNativeQueue(
          {
            ...io,
            readQueue: async () =>
              (await readBoundClaudeSessionQueue({
                binding,
                machine: live.machine,
                homeDir: this.homeDir,
                fileRead: client.fileRead,
              })) ?? { waiting: [], withdrawn: [], activeTotal: 0 },
          },
          asked,
        )
        words = taken.words
        notes = taken.notes
        if (preIds.length > 0) {
          const until = this.now() + 5_000
          const m = this.suppressed.get(address) ?? new Map<string, number>()
          this.suppressed.set(address, m)
          for (const pid of preIds) m.set(pid, until)
        }
      }
      this.clearSeen(address)
    } finally {
      done()
    }

    const failedNotes = await this.redeliverNotes(address, notes)
    if (failedNotes.length > 0) this.holdNotes(address, failedNotes)
    if (words.length === 0)
      throw new HerdrNativeQueueError('queue_kept', msgs.queue_kept)
    const restored = await restoreUploadedAttachmentsFromMessages({
      messages: words,
      client,
      terminal: live,
      socketPath: client.getSnapshot().socketPath,
      homeDir: this.homeDir,
      env: this.env,
    })
    return {
      id,
      text: restored.text,
      createdAt: this.now(),
      attachments: restored.attachments,
      ...(failedNotes.length > 0
        ? { warning: localizedNoteRedeliveryWarning() }
        : {}),
    }
  }

  forgetTerminal(address: string): void {
    this.asked.forget(address)
    this.pendingNotes.delete(address)
    const had = this.seen.has(address)
    this.dropState(address)
    if (had) this.opts.onChanged()
  }

  private dropState(address: string): void {
    this.seen.delete(address)
    this.lastPolled.delete(address)
    this.suppressed.delete(address)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimers()
    for (const c of [
      this.seen,
      this.lastPolled,
      this.polling,
      this.suppressed,
      this.pendingNotes,
      this.asked,
      this.gate,
    ])
      c.clear()
  }

  private findLive(address: string) {
    const t = this.opts.client
      .getSnapshot()
      .terminals.find((i) => i.address === address)
    return t?.state === 'live' ? t : undefined
  }

  private clearSeen(address: string): void {
    if (this.seen.delete(address)) this.opts.onChanged()
  }

  private holdNotes(address: string, notes: readonly string[]): void {
    this.pendingNotes.set(
      address,
      [...(this.pendingNotes.get(address) ?? []), ...notes].slice(-8),
    )
  }

  private async redeliverNotes(
    address: string,
    notes: readonly string[],
  ): Promise<string[]> {
    const failed: string[] = []
    for (const note of notes) {
      try {
        const live = await readLiveHerdrTerminal(this.opts.client, address)
        if (live?.state !== 'live' || live.status?.state === 'blocked')
          throw new Error('Terminal cannot accept notes right now')
        await this.withPromptSend(address, note, async () => {
          await deliverTerminalPrompt(this.opts.client, address, note, {
            terminal: live,
            skipEnsureSubmitted: live.status?.state === 'working',
          })
          this.opts.notifySent?.(address)
        })
      } catch {
        failed.push(note)
      }
    }
    return failed
  }

  private retryPendingNotes(snap: HerdrSnapshot): void {
    for (const [addr, notes] of [...this.pendingNotes]) {
      if (this.retryingNotes.has(addr)) continue
      const t = snap.terminals.find((i) => i.address === addr)
      if (t?.state !== 'live') {
        this.pendingNotes.delete(addr)
        continue
      }
      if (
        t.status?.state === 'blocked' ||
        snap.sleeping?.[addr] ||
        snap.disconnected?.[addr]
      )
        continue
      this.pendingNotes.delete(addr)
      this.retryingNotes.add(addr)
      void this.redeliverNotes(addr, notes)
        .then((failed) => {
          if (failed.length > 0 && !this.disposed) this.holdNotes(addr, failed)
        })
        .finally(() => this.retryingNotes.delete(addr))
    }
  }

  private clearTimers(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    for (const t of this.nudgeTimers) clearTimeout(t)
    this.nudgeTimers.clear()
  }

  private scheduleFastRecheck(address: string): void {
    if (this.disposed || this.paused) return
    for (const delay of [220, 850]) {
      const timer = setTimeout(() => {
        this.nudgeTimers.delete(timer)
        if (this.disposed || this.paused) return
        const live = this.findLive(address)
        if (live) void this.pollTerminal(live, true)
      }, delay)
      timer.unref?.()
      this.nudgeTimers.add(timer)
    }
  }

  private canPoll(engine: 'agy' | 'claude'): boolean {
    return engine === 'agy'
      ? Boolean(this.opts.client.readScreen)
      : Boolean(
          this.opts.bindings?.resolveActiveBinding ||
            this.opts.bindings?.getCachedBinding,
        )
  }

  private driveActivePolls(snap: HerdrSnapshot): void {
    if (this.disposed || this.paused) return
    const nowMs = this.now()
    let hasActive = false
    for (const t of snap.terminals) {
      const engine = isUnavailable(t, snap, t.address)
        ? null
        : resolveNativeEngine(t)
      const st = t.status?.state
      if (
        !engine ||
        !this.canPoll(engine) ||
        !(
          st === 'working' ||
          st === 'blocked' ||
          (this.seen.get(t.address)?.summaries.length ?? 0) > 0
        )
      )
        continue
      hasActive = true
      if (nowMs - (this.lastPolled.get(t.address) ?? 0) >= this.pollMs)
        void this.pollTerminal(t, false)
    }
    if (!hasActive) {
      if (this.pollTimer !== undefined) {
        clearTimeout(this.pollTimer)
        this.pollTimer = undefined
      }
      return
    }
    if (this.pollTimer === undefined) {
      this.pollTimer = setTimeout(() => {
        this.pollTimer = undefined
        if (!this.disposed && !this.paused)
          this.driveActivePolls(this.opts.client.getSnapshot())
      }, this.pollMs)
      this.pollTimer.unref?.()
    }
  }

  private async resolveClaudeBinding(
    address: string,
  ): Promise<SessionBinding | null> {
    const b =
      this.opts.bindings?.getCachedBinding?.(address) ??
      (await this.opts.bindings?.resolveActiveBinding?.(address))?.binding
    return b?.kind === 'file' && b.engine === 'claude' ? b : null
  }

  private async pollTerminal(t: HerdrTerminal, force: boolean): Promise<void> {
    const addr = t.address
    if (this.disposed || this.paused || this.polling.has(addr)) return
    const engine = resolveNativeEngine(t)
    if (!engine || !this.canPoll(engine)) return
    const nowMs = this.now()
    if (
      !force &&
      nowMs - (this.lastPolled.get(addr) ?? 0) < Math.floor(this.pollMs / 2)
    )
      return
    this.lastPolled.set(addr, nowMs)
    this.polling.add(addr)
    try {
      if (engine === 'agy') await this.pollAgy(t)
      else await this.pollClaude(t)
    } finally {
      this.polling.delete(addr)
    }
  }

  private async pollAgy(terminal: HerdrTerminal): Promise<void> {
    const screen = await readScreenText(this.opts.client, terminal.address)
    if (screen === null || this.disposed) return
    const latest = this.findLive(terminal.address)
    if (!latest) return
    const nowMs = this.now()
    const parsed = parseAgyQueuedOn(
      screen,
      this.asked.list(terminal.address, nowMs),
    )
    if (!parsed.ok) {
      if (latest.status?.state === 'idle' || latest.status?.state === 'done')
        this.clearSeen(terminal.address)
      return
    }
    if (parsed.items.length === 0) return this.clearSeen(terminal.address)
    this.applySeen(
      terminal.address,
      'agy',
      parsed.items,
      Boolean(parsed.items.at(-1)?.sendKeys?.length),
      nowMs,
    )
  }

  private async pollClaude(terminal: HerdrTerminal): Promise<void> {
    const addr = terminal.address
    const binding = await this.resolveClaudeBinding(addr)
    if (!binding || this.disposed) return
    const queue = await readBoundClaudeSessionQueue({
      binding,
      machine: terminal.machine,
      homeDir: this.homeDir,
      fileRead: this.opts.client.fileRead,
    })
    if (!queue || this.disposed) return
    const latest = this.findLive(addr)
    if (!latest) return
    const nowMs = this.now()
    const sup = this.suppressed.get(addr)
    let filtered = queue.waiting
    if (sup?.size) {
      for (const [id, until] of sup) if (until <= nowMs) sup.delete(id)
      if (sup.size === 0) this.suppressed.delete(addr)
      else filtered = filtered.filter((i) => !sup.has(i.id))
    }
    if (filtered.length === 0) return this.clearSeen(addr)
    const enriched = enrichClaudeWaitingQueue(
      filtered,
      this.asked.list(addr, nowMs),
    )
    let canSendNow = latest.status?.state === 'working'
    if (canSendNow && this.opts.client.readScreen) {
      const screen = await readScreenText(this.opts.client, addr)
      const f =
        screen !== null
          ? inspectTerminalScreen({ screen, engine: 'claude' }).facts
          : null
      canSendNow = Boolean(f && !f.blockedOrModal && f.draft === '')
    }
    this.applySeen(addr, 'claude', enriched, canSendNow, nowMs)
  }

  private applySeen(
    address: string,
    engine: 'agy' | 'claude',
    rawItems: NativeQueuedMessage[],
    batchCanSendNow: boolean,
    nowMs: number,
  ): void {
    for (const [id, e] of this.seen)
      if (id !== address && e.at < nowMs - 60_000) this.seen.delete(id)
    const prev = this.seen.get(address)
    const createdAt = prev?.createdAt ?? nowMs
    const summaries = toNativeSummaryItems(
      rawItems,
      batchCanSendNow,
      createdAt,
      prev?.summaries,
    )
    this.seen.set(address, {
      engine,
      at: nowMs,
      createdAt,
      rawItems,
      summaries,
    })
    if (!prev || !sameNativeSummaries(prev.summaries, summaries))
      this.opts.onChanged()
  }
}
