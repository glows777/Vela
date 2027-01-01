/**
 * Main-process per-pane Scheduled Send service for Herdr terminals.
 *
 * Persists scheduled prompts atomically across renderer reloads and app restarts,
 * fires them in the background even when the pane is unfocused, waits cleanly if
 * the terminal is currently `working` or `blocked`, and surfaces delivery errors
 * loudly instead of silently dropping prompts.
 */

import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  HerdrScheduledSend,
  HerdrSetScheduledSendInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrOverlayPatch } from './client-snapshot.ts'
import { deliverTerminalPrompt } from './commands.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'

const MAX_SCHEDULED_ENTRIES = 128
const MAX_TIMER_DELAY_MS = 60_000

export type HerdrScheduledSendClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys'
> & {
  readScreen?: HerdrClient['readScreen']
  setOverlays?: (patch: HerdrOverlayPatch) => void
  setScheduledSends?: (
    next: Readonly<Record<string, HerdrScheduledSend>>,
  ) => void
}

export type HerdrScheduledSendServiceOptions = {
  client: HerdrScheduledSendClient
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  userDataDir?: string
  notifySent?: (address: string) => void
  withPromptSend?: <T>(
    address: string,
    wireText: string,
    task: () => Promise<T>,
  ) => Promise<T>
  now?: () => number
  deliver?: (address: string, text: string) => Promise<unknown>
}

export type HerdrScheduledSendServiceLike = Pick<
  HerdrScheduledSendService,
  'setScheduledSend' | 'cancelScheduledSend' | 'sendScheduledNow'
>

function resolveStorePath(userDataDir?: string): string {
  if (userDataDir) {
    return join(userDataDir, 'herdr-scheduled-sends.json')
  }
  const prefOverride = process.env.VELA_DESKTOP_PREFERENCES_PATH?.trim()
  if (prefOverride) {
    return join(dirname(prefOverride), 'herdr-scheduled-sends.json')
  }
  const dir = process.env.VELA_DIR ?? process.cwd()
  return join(dir, 'herdr-scheduled-sends.json')
}

function isReadyForScheduledDispatch(
  terminal: HerdrTerminal | undefined,
): terminal is HerdrTerminal {
  if (terminal?.state !== 'live') return false
  const state = terminal.status?.state
  return state !== 'working' && state !== 'blocked' && state !== 'error'
}

function loadEntries(filePath: string): Map<string, HerdrScheduledSend> {
  const map = new Map<string, HerdrScheduledSend>()
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return map
    console.error(`Could not read scheduled sends at ${filePath}:`, error)
    return map
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return map
  }
  if (!Array.isArray(parsed)) return map
  for (const item of parsed) {
    if (map.size >= MAX_SCHEDULED_ENTRIES) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Partial<HerdrScheduledSend>
    if (
      typeof rec.terminal !== 'string' ||
      !rec.terminal.trim() ||
      typeof rec.text !== 'string' ||
      !rec.text.trim() ||
      typeof rec.sendAt !== 'number' ||
      !Number.isFinite(rec.sendAt) ||
      typeof rec.createdAt !== 'number' ||
      !Number.isFinite(rec.createdAt)
    ) {
      continue
    }
    map.set(rec.terminal, {
      terminal: rec.terminal,
      text: rec.text.trim(),
      sendAt: Math.round(rec.sendAt),
      createdAt: Math.round(rec.createdAt),
      ...(typeof rec.lastError === 'string' && rec.lastError.trim()
        ? { lastError: rec.lastError.trim() }
        : {}),
    })
  }
  return map
}

function writeEntriesAtomic(
  filePath: string,
  entries: ReadonlyMap<string, HerdrScheduledSend>,
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  const payload = `${JSON.stringify([...entries.values()], null, 2)}\n`
  try {
    writeFileSync(tmpPath, payload, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

export class HerdrScheduledSendService {
  private readonly client: HerdrScheduledSendClient
  private readonly lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  private readonly filePath: string
  private readonly notifySent?: (address: string) => void
  private readonly now: () => number
  private readonly deliver: (address: string, text: string) => Promise<unknown>
  private readonly entries: Map<string, HerdrScheduledSend>
  private readonly inFlight = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private publishing = false
  private disposed = false

  constructor(options: HerdrScheduledSendServiceOptions) {
    this.client = options.client
    this.lifecycle = options.lifecycle
    this.filePath = resolveStorePath(options.userDataDir)
    this.notifySent = options.notifySent
    this.now = options.now ?? (() => Date.now())
    this.deliver =
      options.deliver ??
      (async (address, text) => {
        const wireText = shouldCloseMentionForAddress(this.client, address)
          ? closeMention(text)
          : text
        const send = () => deliverTerminalPrompt(this.client, address, wireText)
        await (options.withPromptSend
          ? options.withPromptSend(address, wireText, send)
          : send())
      })
    this.entries = loadEntries(this.filePath)
    if (this.entries.size > 0) {
      this.publish()
      this.armTimer()
    }
  }

  getSnapshot(): Record<string, HerdrScheduledSend> {
    const out: Record<string, HerdrScheduledSend> = {}
    for (const [address, entry] of this.entries) {
      out[address] = { ...entry }
    }
    return out
  }

  setScheduledSend(input: HerdrSetScheduledSendInput): HerdrScheduledSend {
    if (this.disposed) {
      throw new Error('Herdr scheduled send service is disposed')
    }
    const text = input.text.trim()
    if (!text) {
      throw new TypeError('Scheduled prompt text must not be empty')
    }
    const terminal = this.findTerminal(input.terminal)
    if (terminal && terminal.state !== 'live') {
      throw new Error('Cannot schedule a prompt on a finished terminal')
    }
    if (
      !this.entries.has(input.terminal) &&
      this.entries.size >= MAX_SCHEDULED_ENTRIES
    ) {
      throw new RangeError(
        `Too many scheduled sends (maximum ${MAX_SCHEDULED_ENTRIES})`,
      )
    }
    const entry: HerdrScheduledSend = {
      terminal: input.terminal,
      text,
      sendAt: Math.max(0, Math.round(input.sendAt)),
      createdAt: this.now(),
    }
    this.entries.set(input.terminal, entry)
    this.persist()
    this.publish()
    this.armTimer()
    if (entry.sendAt <= this.now()) {
      queueMicrotask(() => this.checkDue())
    }
    return { ...entry }
  }

  cancelScheduledSend(terminal: string): boolean {
    if (this.disposed) return false
    if (!this.entries.delete(terminal)) return false
    this.persist()
    this.publish()
    this.armTimer()
    return true
  }

  async sendScheduledNow(terminal: string): Promise<boolean> {
    if (this.disposed) return false
    const entry = this.entries.get(terminal)
    if (!entry) return false
    const updated: HerdrScheduledSend = {
      terminal: entry.terminal,
      text: entry.text,
      sendAt: this.now(),
      createdAt: entry.createdAt,
    }
    this.entries.set(terminal, updated)
    this.persist()
    this.publish()
    const live = this.findTerminal(terminal)
    if (isReadyForScheduledDispatch(live) && !this.inFlight.has(terminal)) {
      await this.dispatchEntry(updated)
      return true
    }
    this.armTimer()
    return true
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.publishing || this.entries.size === 0) return
    if (snapshot.connection !== 'connected') return

    const liveSet = new Set<string>()
    for (const terminal of snapshot.terminals) {
      if (terminal.state === 'live') liveSet.add(terminal.address)
    }

    let pruned = false
    for (const address of [...this.entries.keys()]) {
      if (!liveSet.has(address) && !this.inFlight.has(address)) {
        this.entries.delete(address)
        pruned = true
      }
    }
    if (pruned) {
      this.persist()
      this.publish()
    }
    this.checkDue()
    this.armTimer()
  }

  checkDue(): void {
    if (this.disposed || this.entries.size === 0) return
    const snapshot = this.client.getSnapshot()
    if (snapshot.connection !== 'connected') return
    const now = this.now()
    for (const entry of [...this.entries.values()]) {
      if (entry.lastError || entry.sendAt > now) continue
      if (this.inFlight.has(entry.terminal)) continue
      const terminal = snapshot.terminals.find(
        (item) => item.address === entry.terminal,
      )
      if (!isReadyForScheduledDispatch(terminal)) continue
      void this.dispatchEntry(entry)
    }
  }

  forgetTerminal(address: string): void {
    if (this.disposed) return
    if (!this.entries.delete(address)) return
    this.persist()
    this.publish()
    this.armTimer()
  }

  migrateTerminal(oldAddress: string, newAddress: string): void {
    if (
      this.disposed ||
      !oldAddress ||
      !newAddress ||
      oldAddress === newAddress
    )
      return
    const entry = this.entries.get(oldAddress)
    if (!entry) return
    this.entries.delete(oldAddress)
    if (!this.inFlight.has(oldAddress) && !this.entries.has(newAddress)) {
      this.entries.set(newAddress, { ...entry, terminal: newAddress })
    }
    this.persist()
    this.publish()
    this.armTimer()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
    this.inFlight.clear()
  }

  private async dispatchEntry(entry: HerdrScheduledSend): Promise<void> {
    const address = entry.terminal
    if (this.disposed || this.inFlight.has(address)) return
    this.inFlight.add(address)
    try {
      await this.deliver(address, entry.text)
      if (this.disposed) return
      const current = this.entries.get(address)
      if (current && current.createdAt === entry.createdAt) {
        this.entries.delete(address)
        this.persist()
        this.publish()
      }
      this.notifySent?.(address)
    } catch (error) {
      if (this.disposed) return
      const current = this.entries.get(address)
      if (current && current.createdAt === entry.createdAt) {
        const message =
          error instanceof Error ? error.message : String(error ?? 'Send error')
        this.entries.set(address, { ...current, lastError: message })
        this.persist()
        this.publish()
      }
    } finally {
      this.inFlight.delete(address)
      if (!this.disposed) this.armTimer()
    }
  }

  private findTerminal(address: string): HerdrTerminal | undefined {
    return this.client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
  }

  private armTimer(): void {
    this.clearTimer()
    if (this.disposed || this.entries.size === 0) return
    const now = this.now()
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of this.entries.values()) {
      if (entry.lastError || this.inFlight.has(entry.terminal)) continue
      if (entry.sendAt <= now) continue
      if (entry.sendAt < earliest) earliest = entry.sendAt
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.max(10, Math.min(MAX_TIMER_DELAY_MS, earliest - now))
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.checkDue()
      this.armTimer()
    }, delay)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private persist(): void {
    try {
      writeEntriesAtomic(this.filePath, this.entries)
    } catch (error) {
      console.error(
        `Could not persist scheduled sends at ${this.filePath}:`,
        error,
      )
    }
  }

  private publish(): void {
    if (this.disposed) return
    this.publishing = true
    try {
      publishTerminalFacet('scheduledSend', this.getSnapshot(), {
        lifecycle: this.lifecycle,
        setOverlays: this.client.setOverlays?.bind(this.client),
        legacySetter: this.client.setScheduledSends?.bind(this.client),
      })
    } finally {
      this.publishing = false
    }
  }
}
