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
  defaultNativeQueueSleep,
  HerdrNativeQueueError,
  type NativeQueuedMessage,
  parseAgyQueuedOn,
  takeAgyNativeQueue,
} from './native-queue-agy.ts'
import {
  enrichClaudeWaitingQueue,
  readBoundClaudeSessionQueue,
  takeClaudeNativeQueue,
} from './native-queue-claude.ts'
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
import { inspectTerminalScreen } from './screen-state/index.ts'

export { isNativeQueueItemId }

const NATIVE_QUEUE_ACTIVE_POLL_MS = 900
const NATIVE_QUEUE_SEEN_TTL_MS = 60_000
const WITHDRAWN_SUPPRESS_TTL_MS = 5_000

/** Transcript binding lookups used to locate Claude Code's JSONL session file. */
export type HerdrNativeQueueBindings = {
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedBinding?: (address: string) => SessionBinding | null
}

/** Withdrawn non-human notes awaiting redelivery after a failed re-send (per terminal). */
const MAX_PENDING_NOTES = 8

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

type CachedNativeQueue = {
  engine: 'agy' | 'claude'
  at: number
  createdAt: number
  rawItems: NativeQueuedMessage[]
  summaries: HerdrQueuedItemSummary[]
}

export class HerdrNativeQueueController {
  readonly gate = new PromptGate()
  readonly asked = new AskedRingBuffer()

  private readonly client: HerdrNativeQueueClient
  private readonly bindings: HerdrNativeQueueBindings
  private readonly notifySent?: (address: string) => void
  private readonly onChanged: () => void
  private readonly homeDir: string
  private readonly env: Record<string, string | undefined>
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly pollIntervalMs: number

  private readonly seen = new Map<string, CachedNativeQueue>()
  private readonly lastPolledAt = new Map<string, number>()
  private readonly polling = new Set<string>()
  private readonly suppressedClaudeIds = new Map<string, Map<string, number>>()
  private readonly pendingNotes = new Map<string, string[]>()
  private readonly retryingNotes = new Set<string>()
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private readonly nudgeTimers = new Set<ReturnType<typeof setTimeout>>()
  private paused = false
  private disposed = false

  constructor(options: HerdrNativeQueueControllerOptions) {
    this.client = options.client
    this.bindings = options.bindings ?? {}
    this.notifySent = options.notifySent
    this.onChanged = options.onChanged
    this.homeDir = options.homeDir ?? homedir()
    this.env = options.env ?? process.env
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? defaultNativeQueueSleep
    this.pollIntervalMs = Math.max(
      100,
      options.pollIntervalMs ?? NATIVE_QUEUE_ACTIVE_POLL_MS,
    )
  }

  getNativeItems(address: string): HerdrQueuedItemSummary[] {
    return this.seen.get(address)?.summaries ?? []
  }

  nativeAddresses(): IterableIterator<string> {
    return this.seen.keys()
  }

  hasNativeItem(address: string, id?: string): boolean {
    const entry = this.seen.get(address)
    if (!entry || entry.summaries.length === 0) return false
    if (id === undefined) return true
    return entry.summaries.some((item) => item.id === id)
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

  setPaused(nextPaused: boolean): void {
    if (this.disposed || this.paused === nextPaused) return
    this.paused = nextPaused
    if (nextPaused) {
      this.clearTimers()
      return
    }
    this.observeSnapshot(this.client.getSnapshot())
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    if (snapshot.connection !== 'connected') {
      this.clearTimers()
      const had = this.seen.size > 0
      this.seen.clear()
      this.lastPolledAt.clear()
      this.suppressedClaudeIds.clear()
      if (had) this.onChanged()
      return
    }
    this.retryPendingNotes(snapshot)

    const byAddress = new Map<string, HerdrTerminal>()
    for (const terminal of snapshot.terminals) {
      byAddress.set(terminal.address, terminal)
    }

    let changed = false
    for (const address of [...this.seen.keys()]) {
      const terminal = byAddress.get(address)
      if (
        terminal?.state !== 'live' ||
        snapshot.sleeping?.[address] ||
        snapshot.disconnected?.[address]
      ) {
        this.seen.delete(address)
        this.lastPolledAt.delete(address)
        this.suppressedClaudeIds.delete(address)
        changed = true
      }
    }
    if (changed) this.onChanged()
    if (!this.paused) this.driveActivePolls(snapshot)
  }

  async sendNativeQueuedNow(
    address: string,
    id?: string,
  ): Promise<HerdrSendQueuedNowResult> {
    const live = await readLiveHerdrTerminal(this.client, address)
    if (live?.state !== 'live') throw new Error('Terminal is not live')
    const engine = resolveNativeEngine(live)
    if (!engine) {
      return { dispatched: false, steered: false, uploadedPaths: [] }
    }
    const messages = localizedNativeQueueMessages()
    if (live.status?.state === 'blocked') {
      throw new HerdrNativeQueueError('agent_blocked', messages.agent_blocked)
    }

    const cached = this.seen.get(address)
    const targetItem =
      id !== undefined
        ? cached?.summaries.find((item) => item.id === id)
        : cached?.summaries[0]

    if (engine === 'agy') {
      let keys = cached?.rawItems.at(-1)?.sendKeys
      if (this.client.readScreen) {
        const screen = (await this.client.readScreen(address)).text
        if (
          screen &&
          inspectTerminalScreen({ screen, engine: 'agy' }).facts.blockedOrModal
        ) {
          throw new HerdrNativeQueueError(
            'agent_blocked',
            messages.agent_blocked,
          )
        }
        const fresh = parseAgyQueuedOn(screen, this.asked.list(address))
        if (fresh.ok && fresh.items.length === 0) {
          this.clearSeen(address)
          return { dispatched: false, steered: false, uploadedPaths: [] }
        }
        if (fresh.ok) {
          keys = fresh.items.at(-1)?.sendKeys
          if (!keys || keys.length === 0) {
            throw new HerdrNativeQueueError('cli_draft', messages.cli_draft)
          }
        }
      }
      if (!keys || keys.length === 0) {
        throw new HerdrNativeQueueError('cli_draft', messages.cli_draft)
      }
      const done = await this.gate.acquireSend(address)
      try {
        await this.client.keys(address, keys)
      } finally {
        done()
      }
      this.scheduleFastRecheck(address)
      return {
        dispatched: true,
        steered: true,
        ...(targetItem ? { item: targetItem } : {}),
        uploadedPaths: [],
      }
    }

    if (live.status?.state !== 'working') {
      return { dispatched: false, steered: false, uploadedPaths: [] }
    }
    if (this.client.readScreen) {
      const screen = (await this.client.readScreen(address)).text
      const { facts } = inspectTerminalScreen({ screen, engine: 'claude' })
      if (facts.blockedOrModal) {
        throw new HerdrNativeQueueError('agent_blocked', messages.agent_blocked)
      }
      if (facts.draft !== '') {
        throw new HerdrNativeQueueError('cli_draft', messages.cli_draft)
      }
    }
    const done = await this.gate.acquireSend(address)
    try {
      await writeRawPtyText(this.client, address, CLAUDE_STEER_CSI)
    } finally {
      done()
    }
    this.scheduleFastRecheck(address)
    return {
      dispatched: true,
      steered: true,
      ...(targetItem ? { item: targetItem } : {}),
      uploadedPaths: [],
    }
  }

  async takeNativeQueuedMessage(
    address: string,
    id: string,
  ): Promise<HerdrTakenQueuedItem | null> {
    const live = await readLiveHerdrTerminal(this.client, address)
    const engine = resolveNativeEngine(live)
    const messages = localizedNativeQueueMessages()
    if (live?.state !== 'live' || !engine || !this.client.readScreen) {
      throw new HerdrNativeQueueError('not_supported', messages.not_supported)
    }

    const done = await this.gate.acquireTake(address, {
      sleep: this.sleep,
      busyMessage: messages.agent_busy,
    })
    const asked = this.asked.list(address, this.now())
    const baseIo: BaseTakeQueueIO = {
      readScreen: async () => (await this.client.readScreen!(address)).text,
      sendText: (text) => writeRawPtyText(this.client, address, text),
      sendKeys: async (keys) => {
        await this.client.keys(address, keys)
      },
      sleep: this.sleep,
      messages,
    }
    let words: string[] = []
    let notes: string[] = []
    try {
      if (engine === 'agy') {
        words = await takeAgyNativeQueue(baseIo, asked)
      } else {
        const binding = await this.resolveClaudeBinding(address)
        if (!binding) {
          throw new HerdrNativeQueueError(
            'not_supported',
            messages.not_supported,
          )
        }
        const preSeenIds =
          this.seen.get(address)?.rawItems.map((item) => item.id) ?? []
        const taken = await takeClaudeNativeQueue(
          {
            ...baseIo,
            readQueue: async () => {
              const res = await readBoundClaudeSessionQueue({
                binding,
                machine: live.machine,
                homeDir: this.homeDir,
                fileRead: this.client.fileRead,
              })
              return res ?? { waiting: [], withdrawn: [], activeTotal: 0 }
            },
          },
          asked,
        )
        words = taken.words
        notes = taken.notes
        this.suppressWithdrawnClaudeIds(address, preSeenIds)
      }
      this.clearSeen(address)
    } finally {
      done()
    }

    // Notes withdrawn alongside human prompts must reach the agent again; keep
    // failures for retry on later snapshots and tell the user instead of dropping them.
    const failedNotes = await this.redeliverNotes(address, notes)
    if (failedNotes.length > 0) this.holdPendingNotes(address, failedNotes)

    if (words.length === 0) {
      throw new HerdrNativeQueueError('queue_kept', messages.queue_kept)
    }

    const restored = await restoreUploadedAttachmentsFromMessages({
      messages: words,
      client: this.client,
      terminal: live,
      socketPath: this.client.getSnapshot().socketPath,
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
    this.lastPolledAt.delete(address)
    this.suppressedClaudeIds.delete(address)
    this.pendingNotes.delete(address)
    if (this.seen.delete(address)) this.onChanged()
  }

  private async redeliverNotes(
    address: string,
    notes: readonly string[],
  ): Promise<string[]> {
    const failed: string[] = []
    for (const note of notes) {
      try {
        const live = await readLiveHerdrTerminal(this.client, address)
        if (live?.state !== 'live' || live.status?.state === 'blocked') {
          throw new Error('Terminal cannot accept notes right now')
        }
        await this.withPromptSend(address, note, async () => {
          await deliverTerminalPrompt(this.client, address, note, {
            terminal: live,
            skipEnsureSubmitted: live.status?.state === 'working',
          })
          this.notifySent?.(address)
        })
      } catch {
        failed.push(note)
      }
    }
    return failed
  }

  private holdPendingNotes(address: string, notes: readonly string[]): void {
    const list = [...(this.pendingNotes.get(address) ?? []), ...notes]
    this.pendingNotes.set(address, list.slice(-MAX_PENDING_NOTES))
  }

  private retryPendingNotes(snapshot: HerdrSnapshot): void {
    for (const [address, notes] of [...this.pendingNotes]) {
      if (this.retryingNotes.has(address)) continue
      const terminal = snapshot.terminals.find((t) => t.address === address)
      if (terminal?.state !== 'live') {
        this.pendingNotes.delete(address)
        continue
      }
      if (
        terminal.status?.state === 'blocked' ||
        snapshot.sleeping?.[address] ||
        snapshot.disconnected?.[address]
      ) {
        continue
      }
      this.pendingNotes.delete(address)
      this.retryingNotes.add(address)
      void this.redeliverNotes(address, notes)
        .then((failed) => {
          if (failed.length > 0 && !this.disposed) {
            this.holdPendingNotes(address, failed)
          }
        })
        .finally(() => this.retryingNotes.delete(address))
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimers()
    this.seen.clear()
    this.lastPolledAt.clear()
    this.polling.clear()
    this.suppressedClaudeIds.clear()
    this.pendingNotes.clear()
    this.asked.clear()
    this.gate.clear()
  }

  private clearSeen(address: string): void {
    if (this.seen.delete(address)) this.onChanged()
  }

  private suppressWithdrawnClaudeIds(
    address: string,
    ids: readonly string[],
  ): void {
    if (ids.length === 0) return
    const until = this.now() + WITHDRAWN_SUPPRESS_TTL_MS
    let map = this.suppressedClaudeIds.get(address)
    if (!map) {
      map = new Map()
      this.suppressedClaudeIds.set(address, map)
    }
    for (const id of ids) map.set(id, until)
  }

  private filterSuppressedClaudeItems(
    address: string,
    items: readonly NativeQueuedMessage[],
    nowMs: number,
  ): NativeQueuedMessage[] {
    const map = this.suppressedClaudeIds.get(address)
    if (!map || map.size === 0) return [...items]
    for (const [id, until] of map) {
      if (until <= nowMs) map.delete(id)
    }
    if (map.size === 0) {
      this.suppressedClaudeIds.delete(address)
      return [...items]
    }
    return items.filter((item) => !map.has(item.id))
  }

  private clearTimers(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    for (const timer of this.nudgeTimers) clearTimeout(timer)
    this.nudgeTimers.clear()
  }

  private scheduleFastRecheck(address: string): void {
    if (this.disposed || this.paused) return
    for (const delayMs of [220, 850]) {
      const timer = setTimeout(() => {
        this.nudgeTimers.delete(timer)
        if (this.disposed || this.paused) return
        const terminal = this.client
          .getSnapshot()
          .terminals.find((t) => t.address === address)
        if (terminal?.state === 'live') {
          void this.pollTerminal(terminal, true)
        }
      }, delayMs)
      timer.unref?.()
      this.nudgeTimers.add(timer)
    }
  }

  private canPollEngine(engine: 'agy' | 'claude'): boolean {
    if (engine === 'agy') return Boolean(this.client.readScreen)
    return Boolean(
      this.bindings.resolveActiveBinding || this.bindings.getCachedBinding,
    )
  }

  private shouldPollTerminal(
    terminal: HerdrTerminal,
    snapshot: HerdrSnapshot,
  ): boolean {
    if (terminal.state !== 'live') return false
    if (
      snapshot.sleeping?.[terminal.address] ||
      snapshot.disconnected?.[terminal.address]
    ) {
      return false
    }
    const engine = resolveNativeEngine(terminal)
    if (!engine || !this.canPollEngine(engine)) return false
    const st = terminal.status?.state
    return (
      st === 'working' ||
      st === 'blocked' ||
      (this.seen.get(terminal.address)?.summaries.length ?? 0) > 0
    )
  }

  private driveActivePolls(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.paused) return
    const nowMs = this.now()
    let hasActiveCandidates = false

    for (const terminal of snapshot.terminals) {
      if (!this.shouldPollTerminal(terminal, snapshot)) continue
      hasActiveCandidates = true
      const lastAt = this.lastPolledAt.get(terminal.address) ?? 0
      if (nowMs - lastAt >= this.pollIntervalMs) {
        void this.pollTerminal(terminal, false)
      }
    }

    if (!hasActiveCandidates) {
      if (this.pollTimer !== undefined) {
        clearTimeout(this.pollTimer)
        this.pollTimer = undefined
      }
      return
    }

    if (this.pollTimer === undefined) {
      this.pollTimer = setTimeout(() => {
        this.pollTimer = undefined
        if (!this.disposed && !this.paused) {
          this.driveActivePolls(this.client.getSnapshot())
        }
      }, this.pollIntervalMs)
      this.pollTimer.unref?.()
    }
  }

  private async resolveClaudeBinding(
    address: string,
  ): Promise<SessionBinding | null> {
    const cached = this.bindings.getCachedBinding?.(address)
    if (cached?.kind === 'file' && cached.engine === 'claude') return cached
    const resolved = await this.bindings.resolveActiveBinding?.(address)
    const binding = resolved?.binding
    return binding?.kind === 'file' && binding.engine === 'claude'
      ? binding
      : null
  }

  private async pollTerminal(
    terminal: HerdrTerminal,
    force: boolean,
  ): Promise<void> {
    const address = terminal.address
    if (this.disposed || this.paused || this.polling.has(address)) return
    const engine = resolveNativeEngine(terminal)
    if (!engine || !this.canPollEngine(engine)) return
    const nowMs = this.now()
    if (
      !force &&
      nowMs - (this.lastPolledAt.get(address) ?? 0) <
        Math.floor(this.pollIntervalMs / 2)
    ) {
      return
    }
    this.lastPolledAt.set(address, nowMs)
    this.polling.add(address)
    try {
      if (engine === 'agy') await this.pollAgy(terminal)
      else await this.pollClaude(terminal)
    } finally {
      this.polling.delete(address)
    }
  }

  private async pollAgy(terminal: HerdrTerminal): Promise<void> {
    if (!this.client.readScreen) return
    const address = terminal.address
    let screen: string
    try {
      screen = (await this.client.readScreen(address)).text
    } catch {
      return
    }
    if (this.disposed) return
    const nowMs = this.now()
    const latest = this.client
      .getSnapshot()
      .terminals.find((t) => t.address === address)
    if (latest?.state !== 'live') return

    const parsed = parseAgyQueuedOn(screen, this.asked.list(address, nowMs))
    if (!parsed.ok) {
      const st = latest.status?.state
      if (st === 'idle' || st === 'done') this.clearSeen(address)
      return
    }
    if (parsed.items.length === 0) {
      this.clearSeen(address)
      return
    }
    const lastKeys = parsed.items.at(-1)?.sendKeys
    this.applySeen(
      address,
      'agy',
      parsed.items,
      Boolean(lastKeys?.length),
      nowMs,
    )
  }

  private async pollClaude(terminal: HerdrTerminal): Promise<void> {
    const address = terminal.address
    const binding = await this.resolveClaudeBinding(address)
    if (!binding || this.disposed) return
    const queue = await readBoundClaudeSessionQueue({
      binding,
      machine: terminal.machine,
      homeDir: this.homeDir,
      fileRead: this.client.fileRead,
    })
    if (!queue || this.disposed) return
    const nowMs = this.now()
    const latest = this.client
      .getSnapshot()
      .terminals.find((t) => t.address === address)
    if (latest?.state !== 'live') return

    const filtered = this.filterSuppressedClaudeItems(
      address,
      queue.waiting,
      nowMs,
    )
    if (filtered.length === 0) {
      this.clearSeen(address)
      return
    }

    const enriched = enrichClaudeWaitingQueue(
      filtered,
      this.asked.list(address, nowMs),
    )
    let canSendNow = latest.status?.state === 'working'
    if (canSendNow && this.client.readScreen) {
      try {
        const screen = (await this.client.readScreen(address)).text
        const { facts } = inspectTerminalScreen({ screen, engine: 'claude' })
        canSendNow = !facts.blockedOrModal && facts.draft === ''
      } catch {
        canSendNow = false
      }
    }
    this.applySeen(address, 'claude', enriched, canSendNow, nowMs)
  }

  private applySeen(
    address: string,
    engine: 'agy' | 'claude',
    rawItems: NativeQueuedMessage[],
    batchCanSendNow: boolean,
    nowMs: number,
  ): void {
    for (const [id, entry] of this.seen) {
      if (id !== address && entry.at < nowMs - NATIVE_QUEUE_SEEN_TTL_MS) {
        this.seen.delete(id)
      }
    }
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
    if (!prev || !sameNativeSummaries(prev.summaries, summaries)) {
      this.onChanged()
    }
  }
}
