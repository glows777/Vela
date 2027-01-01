/**
 * Bounded, cache-aware main-process service that auto-resolves real session titles
 * for live Herdr AI terminals and publishes them into `HerdrSnapshot.sessionTitles`.
 */

import { homedir } from 'node:os'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
  resolveHerdrDocTitle,
} from '../../shared/herdr.ts'
import { resolveSessionBinding } from './binding.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrOverlayPatch } from './client-snapshot.ts'
import {
  detectTerminalEngine,
  isTranscriptEngine,
} from './parsers/normalize.ts'
import type { SessionBinding, TranscriptIO } from './parsers/types.ts'
import {
  extractSessionTitleForBinding,
  type VelaSessionTitleFetcher,
} from './session-title-extract.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'
import {
  bindingKeyOf,
  createClientIO,
  terminalBindingSignature,
  toBindingTerminal,
} from './transcript-watch.ts'

export type { VelaSessionTitleFetcher }

const DEFAULT_MAX_CONCURRENCY = 2
const PUBLISH_COALESCE_MS = 40

export type HerdrSessionTitleServiceOptions = {
  client: Pick<HerdrClient, 'getSnapshot' | 'fileRead' | 'machineExec'> & {
    setOverlays?: (patch: HerdrOverlayPatch) => void
    setSessionTitles?: (next: Readonly<Record<string, string>>) => void
  }
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  fetchVelaSessionTitle?: VelaSessionTitleFetcher
  homeDir?: string
  agyDataDir?: string
  io?: TranscriptIO
  maxConcurrency?: number
  onTitlesChanged?: (titles: Record<string, string>) => void
}

function isEligibleAiTerminal(terminal: HerdrTerminal): boolean {
  if (terminal.state !== 'live') return false
  if (
    terminal.labels['vela.session'] ||
    terminal.labels['alma.session'] ||
    terminal.labels['pi.session_file'] ||
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1'
  ) {
    return true
  }
  const engine = detectTerminalEngine(toBindingTerminal(terminal))
  return engine === 'vela' || isTranscriptEngine(engine)
}

function hasExplicitUserRename(
  terminal: HerdrTerminal,
  snapshot: Pick<HerdrSnapshot, 'docs'>,
): boolean {
  if (terminal.labels[HERDR_TITLE_LABEL]?.trim()) return true
  return Boolean(resolveHerdrDocTitle(terminal, snapshot))
}

function titleCacheKey(terminal: HerdrTerminal): string {
  if (terminal.turn <= 2) {
    const phase = terminal.status?.state === 'working' ? 'w' : 'i'
    return `${terminalBindingSignature(terminal)}:${terminal.turn}:${phase}`
  }
  return `${terminalBindingSignature(terminal)}:settled`
}

type CacheRecord = {
  key: string
  bindingKey?: string
  title?: string
}

type ProbeJob = {
  address: string
  terminal: HerdrTerminal
  cacheKey: string
  bindingKey?: string
  knownBinding?: SessionBinding
}

/**
 * Bounded, cache-aware resolver that populates `HerdrSnapshot.sessionTitles` for live AI terminals.
 */
export class HerdrSessionTitleService {
  private readonly client: HerdrSessionTitleServiceOptions['client']
  private readonly lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  private readonly fetchVelaSessionTitle?: VelaSessionTitleFetcher
  private readonly io: TranscriptIO
  private readonly maxConcurrency: number
  private readonly onTitlesChanged?: (titles: Record<string, string>) => void

  private readonly cache = new Map<string, CacheRecord>()
  private readonly titles = new Map<string, string>()
  private readonly queued = new Map<string, ProbeJob>()
  private readonly inFlight = new Map<
    string,
    { cacheKey: string; bindingKey?: string }
  >()
  private paused = false
  private disposed = false
  private publishDirty = false
  private publishTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: HerdrSessionTitleServiceOptions) {
    this.client = options.client
    this.lifecycle = options.lifecycle
    this.fetchVelaSessionTitle = options.fetchVelaSessionTitle
    this.maxConcurrency = Math.max(
      1,
      options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    )
    this.onTitlesChanged = options.onTitlesChanged
    const homeDir = options.homeDir ?? homedir()
    const agyDataDir =
      options.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR
    this.io = options.io ?? createClientIO(options.client, homeDir, agyDataDir)
  }

  getTitle(address: string): string | undefined {
    return this.titles.get(address)
  }

  getTitles(): Record<string, string> {
    return Object.fromEntries(this.titles)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    if (snapshot.connection !== 'connected') {
      this.queued.clear()
      this.cache.clear()
      if (this.titles.size > 0) {
        this.titles.clear()
        this.publishTitlesNow()
      }
      return
    }

    const liveAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      if (terminal.state !== 'live') continue
      liveAddresses.add(terminal.address)
    }

    let changed = false
    for (const address of [...this.cache.keys()]) {
      if (!liveAddresses.has(address)) {
        this.cache.delete(address)
        this.queued.delete(address)
        if (this.titles.delete(address)) changed = true
      }
    }
    for (const address of [...this.queued.keys()]) {
      if (!liveAddresses.has(address)) this.queued.delete(address)
    }
    if (changed) this.publishTitlesNow()
    if (this.paused) return

    for (const terminal of snapshot.terminals) {
      if (!isEligibleAiTerminal(terminal)) continue
      if (hasExplicitUserRename(terminal, snapshot)) {
        this.queued.delete(terminal.address)
        continue
      }
      const key = titleCacheKey(terminal)
      if (this.cache.get(terminal.address)?.key === key) continue
      if (this.inFlight.get(terminal.address)?.cacheKey === key) continue
      const existing = this.queued.get(terminal.address)
      if (existing && existing.cacheKey === key) continue
      this.queued.set(terminal.address, {
        address: terminal.address,
        terminal,
        cacheKey: key,
      })
    }
    this.drainQueue()
  }

  /** Fast path from `HerdrTranscriptService` when a binding is already resolved. */
  notifyBinding(terminal: HerdrTerminal, binding: SessionBinding): void {
    if (this.disposed || this.paused) return
    if (binding.kind !== 'file' && binding.kind !== 'vela-rpc') return
    if (terminal.state !== 'live') return
    const snapshot = this.client.getSnapshot()
    if (hasExplicitUserRename(terminal, snapshot)) return
    const cacheKey = titleCacheKey(terminal)
    const bKey = bindingKeyOf(binding)
    const cached = this.cache.get(terminal.address)
    if (
      cached &&
      cached.key === cacheKey &&
      cached.bindingKey === bKey &&
      (cached.title !== undefined || terminal.turn > 2)
    ) {
      return
    }
    const active = this.inFlight.get(terminal.address)
    if (active && active.cacheKey === cacheKey && active.bindingKey === bKey) {
      return
    }
    this.queued.set(terminal.address, {
      address: terminal.address,
      terminal,
      cacheKey,
      bindingKey: bKey,
      knownBinding: binding,
    })
    this.drainQueue()
  }

  setPaused(paused: boolean): void {
    if (this.disposed) return
    this.paused = paused
    if (paused) {
      this.queued.clear()
      this.flushPendingPublish()
      return
    }
    this.observeSnapshot(this.client.getSnapshot())
  }

  forgetTerminal(address: string): void {
    if (this.disposed) return
    this.cache.delete(address)
    this.queued.delete(address)
    this.inFlight.delete(address)
    if (this.titles.delete(address)) this.publishTitlesNow()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearPublishTimer()
    this.publishDirty = false
    this.queued.clear()
    this.inFlight.clear()
    this.cache.clear()
    this.titles.clear()
  }

  private drainQueue(): void {
    if (this.disposed || this.paused) return
    for (const [address, job] of this.queued) {
      if (this.inFlight.size >= this.maxConcurrency) break
      if (this.inFlight.has(address)) continue
      this.queued.delete(address)
      const token = { cacheKey: job.cacheKey, bindingKey: job.bindingKey }
      this.inFlight.set(address, token)
      void this.runJob(job).finally(() => {
        if (this.inFlight.get(address) === token) {
          this.inFlight.delete(address)
        }
        this.drainQueue()
        if (
          this.publishDirty &&
          this.inFlight.size === 0 &&
          this.queued.size === 0
        ) {
          this.flushPendingPublish()
        }
      })
    }
  }

  private async runJob(job: ProbeJob): Promise<void> {
    if (this.disposed || this.paused) return
    const { address, terminal, cacheKey, knownBinding } = job
    try {
      const binding =
        knownBinding ??
        (await resolveSessionBinding({
          terminal: toBindingTerminal(terminal),
          io: this.io,
        }))
      if (this.disposed || this.paused) return
      const title = await extractSessionTitleForBinding({
        binding,
        on: terminal.machine,
        io: this.io,
        fetchVelaSessionTitle: this.fetchVelaSessionTitle,
      })
      if (this.disposed) return
      const stillLive = this.client
        .getSnapshot()
        .terminals.some((t) => t.address === address && t.state === 'live')
      if (!stillLive) return

      this.cache.set(address, {
        key: cacheKey,
        ...(binding.kind === 'file' || binding.kind === 'vela-rpc'
          ? { bindingKey: bindingKeyOf(binding) }
          : {}),
        title,
      })
      const prev = this.titles.get(address)
      if (title) {
        if (prev !== title) {
          this.titles.set(address, title)
          this.schedulePublishTitles()
        }
      } else if (prev !== undefined) {
        this.titles.delete(address)
        this.schedulePublishTitles()
      }
    } catch {
      if (!this.disposed) {
        this.cache.set(address, { key: cacheKey })
      }
    }
  }

  private clearPublishTimer(): void {
    if (this.publishTimer) {
      clearTimeout(this.publishTimer)
      this.publishTimer = null
    }
  }

  private schedulePublishTitles(): void {
    if (this.disposed) return
    this.publishDirty = true
    if (!this.publishTimer) {
      this.publishTimer = setTimeout(() => {
        this.publishTimer = null
        this.flushPendingPublish()
      }, PUBLISH_COALESCE_MS)
      this.publishTimer.unref?.()
    }
  }

  private flushPendingPublish(): void {
    this.clearPublishTimer()
    if (!this.publishDirty || this.disposed) return
    this.publishDirty = false
    this.publishTitlesNow()
  }

  private publishTitlesNow(): void {
    this.clearPublishTimer()
    this.publishDirty = false
    if (this.disposed) return
    const record = this.getTitles()
    publishTerminalFacet('sessionTitle', record, {
      lifecycle: this.lifecycle,
      setOverlays: this.client.setOverlays?.bind(this.client),
      legacySetter: this.client.setSessionTitles?.bind(this.client),
    })
    this.onTitlesChanged?.(record)
  }
}
