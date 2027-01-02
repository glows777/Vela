/** Main-process Herdr transcript service. */

import { homedir } from 'node:os'
import type { StreamDeltaEvent } from '@glows777/vela'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptCandidate,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { listCandidates } from './binding.ts'
import { CodexSessionResetTracker } from './codex-left-session.ts'
import {
  handleTranscriptNotifySent,
  prepareManualTranscriptBind,
} from './codex-session-reset.ts'
import {
  buildLivePreviewContext,
  dispatchLocalVelaSessionChanged,
  dispatchLocalVelaStreamDelta,
} from './live-preview-context.ts'
import {
  createTranscriptLiveStreamHub,
  type HerdrLiveStreamHub,
} from './live-stream-hub.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  invalidateRemoteMachineLook,
  syncRemoteLookInvalidation,
} from './remote-look.ts'
import {
  createTranscriptSlashEchoTracker,
  type HerdrSlashEchoTracker,
  type PreSendSlashEchoSnapshot,
} from './slash-echo.ts'
import {
  buildCommittedTranscriptMeta,
  executeBackgroundRefresh,
  executeLoadEarlier,
  type HerdrTranscriptServiceOptions,
  type InFlightEarlierEntry,
  loadTranscriptForBinding,
  persistAutoSessionLabel,
  resolveActiveTerminalBinding,
  resolveBindingForLoad,
  type TranscriptCacheEntry,
} from './transcript-load.ts'
import { createClientIO } from './transcript-store/io.ts'
import {
  isReusableTranscriptCache,
  manualBindingKeyOf,
  type ResolvedActiveBinding,
  stateSignature,
  terminalBindingSignature,
  toBindingTerminal,
  unboundTranscriptState,
} from './transcript-store/state.ts'
import {
  HerdrChatMissGraceController,
  isPopulatedTranscriptState,
  reconcileWatchedWithMissGrace,
  resolveLoadedStateWithMissGrace,
  TranscriptWatchRegistry,
  touchTranscriptCache,
} from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

export type { HerdrTranscriptServiceOptions, VelaMessagesFetcher }

const MAX_CACHE_ENTRIES = 32
type State = HerdrTranscriptState<Message>

export class HerdrTranscriptService {
  private readonly opts: HerdrTranscriptServiceOptions
  private readonly labelFn?: HerdrTranscriptServiceOptions['client']['label']
  private readonly io: TranscriptIO
  private readonly prefetchDelayMs: number
  private readonly sendNudgeDelaysMs: readonly [number, number]
  private readonly cache = new Map<string, TranscriptCacheEntry>()
  private readonly manualBindings = new Map<string, ManualBinding>()
  private readonly watches: TranscriptWatchRegistry
  private readonly bgRefreshes = new Set<string>()
  private readonly inFlightLoads = new Map<string, Promise<State>>()
  private readonly inFlightVelaEarlier = new Map<string, InFlightEarlierEntry>()
  private readonly persistedLabels = new Set<string>()
  private readonly lastEmittedSig = new Map<string, string>()
  private readonly remoteProcSig = new Map<string, string>()
  private readonly listeners = new Set<(s: State) => void>()
  private readonly previewListeners = new Set<(p: HerdrLivePreview) => void>()
  private readonly hub: HerdrLiveStreamHub
  private readonly missGrace: HerdrChatMissGraceController
  private readonly slashEcho: HerdrSlashEchoTracker
  private readonly codexResets = new CodexSessionResetTracker()
  private readonly unsubClient: () => void
  private paused = false
  private disposed = false

  constructor(opts: HerdrTranscriptServiceOptions) {
    this.opts = opts
    this.labelFn = opts.client.label?.bind(opts.client)
    this.prefetchDelayMs = Math.max(0, opts.prefetchDelayMs ?? 80)
    this.sendNudgeDelaysMs = opts.sendNudgeDelaysMs ?? [350, 1200]
    this.watches = new TranscriptWatchRegistry({
      isDisposed: () => this.disposed,
      isStopped: () => this.disposed || this.paused,
      pendingPollMs: Math.max(20, opts.pendingPollMs ?? 800),
      remoteWorkingPollMs: Math.max(20, opts.remoteWorkingPollMs ?? 800),
      onRefresh: (a) => void this.refreshWatched(a),
    })
    const baseIo =
      opts.io ??
      createClientIO(
        opts.client,
        opts.homeDir || homedir(),
        opts.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR,
      )
    this.io = {
      ...baseIo,
      getCodexLeftSession: (a) =>
        this.codexResets.get(a) ?? baseIo.getCodexLeftSession?.(a),
    }
    this.hub = createTranscriptLiveStreamHub({
      client: opts.client,
      findTerminal: (a) => this.findTerm(a),
      isStopped: () => this.disposed || this.paused,
      getContext: (a) => {
        const c = this.cache.get(a)
        return buildLivePreviewContext({
          terminal: this.findTerm(a),
          binding: c?.binding,
          state: c?.state,
          watched: this.watches.watched.has(a),
        })
      },
      onPreview: (p) => {
        for (const fn of this.previewListeners) fn(p)
      },
      onSettlingRefresh: (a) => {
        if (this.watches.isActive(a)) void this.refreshWatched(a)
      },
      localSettlingTtlMs: opts.livePreviewSettlingTtlMs,
    })
    this.missGrace = new HerdrChatMissGraceController({
      graceMs: opts.missGraceMs,
      now: opts.now,
    })
    this.slashEcho = createTranscriptSlashEchoTracker({
      readScreen: (a) => this.io.readScreen?.(a) ?? Promise.resolve(null),
      getSnapshot: (a) => {
        const c = this.cache.get(a)
        return c
          ? {
              bindingKey: c.bindingKey,
              engine: c.binding.engine,
              messages: c.state.messages,
            }
          : null
      },
      onEchoReady: (a) => {
        const c = this.cache.get(a)
        if (!this.disposed && !this.paused && c)
          this.emitIfChanged(this.applyEcho(a, c, c.state))
      },
      waitMs: opts.slashEchoWaitMs,
    })
    syncRemoteLookInvalidation(
      this.io,
      this.remoteProcSig,
      opts.client.getSnapshot(),
    )
    this.unsubClient = opts.client.subscribe((s) => this.handleSnapshot(s))
  }

  markTerminalClosed(a: string): void {
    this.codexResets.clear(a)
    this.missGrace.markExplicitlyClosed(a)
    if (!this.watches.watched.has(a)) return
    this.unwatch(a)
    this.emitIfChanged(unboundTranscriptState(a, 'terminal_not_found'))
  }

  hasPendingMissGrace = (a: string) => this.missGrace.hasPendingMiss(a)

  onUpdate(fn: (s: State) => void): () => void {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  onLivePreview(fn: (p: HerdrLivePreview) => void): () => void {
    this.previewListeners.add(fn)
    return () => void this.previewListeners.delete(fn)
  }

  async getTranscript(a: string, watch = false, fresh = false): Promise<State> {
    const gen =
      watch && !this.disposed ? this.watches.markDesired(a) : undefined
    if (!this.disposed && !fresh) {
      const t = this.findTerm(a)
      const c = this.cache.get(a)
      if (
        t &&
        c &&
        isReusableTranscriptCache(t, c, this.manualBindings.get(a))
      ) {
        const view = this.applyEcho(a, c, c.state)
        if (watch) {
          this.ensureWatched(t, c.binding, c.state)
          this.lastEmittedSig.set(a, stateSignature(view))
        }
        this.touchCache(a, c)
        void this.refreshCachedInBackground(
          a,
          c.bindingKey,
          watch || this.watches.watched.has(a),
        )
        return view
      }
    }
    const existing = !fresh ? this.inFlightLoads.get(a) : undefined
    if (existing) {
      const s = await existing
      if (watch && this.watches.isStillDesired(a, gen)) {
        const t = this.findTerm(a)
        const c = this.cache.get(a)
        if (t && c) this.ensureWatched(t, c.binding, s)
      }
      if (watch) this.lastEmittedSig.set(a, stateSignature(s))
      return s
    }
    const p = this.loadTranscript(
      a,
      watch ? 'start' : 'none',
      gen,
      watch || !fresh,
    )
    this.inFlightLoads.set(a, p)
    try {
      const s = await p
      if (watch) this.lastEmittedSig.set(a, stateSignature(s))
      return s
    } finally {
      if (this.inFlightLoads.get(a) === p) this.inFlightLoads.delete(a)
    }
  }

  loadEarlier(a: string): Promise<State> {
    const cached = this.cache.get(a)
    if (!cached) return this.getTranscript(a, this.watches.watched.has(a))
    const isVela = cached.binding.kind === 'vela-rpc'
    const existing = isVela ? this.inFlightVelaEarlier.get(a) : undefined
    if (existing?.bindingKey === cached.bindingKey) return existing.promise
    const promise = executeLoadEarlier({
      address: a,
      cached,
      terminal: this.findTerm(a),
      io: this.io,
      fetchVelaMessages: this.opts.fetchVelaMessages,
      isDisposed: () => this.disposed,
      getCurrent: () => this.cache.get(a),
    }).then((res) => {
      if (this.disposed || !res.committed || !res.entry) return res.state
      this.touchCache(a, res.entry)
      const view = this.applyEcho(a, res.entry, res.state)
      this.emitIfChanged(view)
      if (res.scheduleFilePrefetch) this.schedulePrefetch(a, 0)
      return view
    })
    if (!isVela) return promise
    const entry = { bindingKey: cached.bindingKey, promise }
    this.inFlightVelaEarlier.set(a, entry)
    return promise.finally(() => {
      if (this.inFlightVelaEarlier.get(a) === entry)
        this.inFlightVelaEarlier.delete(a)
    })
  }

  async listCandidates(a: string): Promise<HerdrTranscriptCandidate[]> {
    const t = this.findTerm(a)
    return t
      ? listCandidates(toBindingTerminal(t), this.io, undefined, {
          listLocalVelaCandidates: this.opts.listLocalVelaCandidates,
        })
      : []
  }

  getCachedBinding(a: string): SessionBinding | null {
    const t = this.findTerm(a)
    const c = this.cache.get(a)
    return t && c && c.bindingSig === terminalBindingSignature(t)
      ? c.binding
      : null
  }

  getCachedTranscript(a: string): State | null {
    const t = this.findTerm(a)
    const c = this.cache.get(a)
    return t && c && isReusableTranscriptCache(t, c, this.manualBindings.get(a))
      ? this.applyEcho(a, c, c.state)
      : null
  }

  isWatched(a: string): boolean {
    return this.watches.isActive(a)
  }

  async resolveActiveBinding(a: string): Promise<ResolvedActiveBinding | null> {
    const t = this.disposed ? undefined : this.findTerm(a)
    return t
      ? resolveActiveTerminalBinding({
          terminal: t,
          cached: this.cache.get(a),
          manual: this.manualBindings.get(a),
          io: this.io,
          labelFn: this.labelFn,
          persisted: this.persistedLabels,
        })
      : null
  }

  async bindTranscript(
    a: string,
    sessionId: string,
    path: string,
  ): Promise<State> {
    prepareManualTranscriptBind({
      address: a,
      terminal: this.findTerm(a),
      sessionId,
      path,
      io: this.io,
      codexResets: this.codexResets,
      manualBindings: this.manualBindings,
      cache: this.cache,
      inFlightLoads: this.inFlightLoads,
      inFlightVelaEarlier: this.inFlightVelaEarlier,
      clearTransient: (x) => this.clearTransient(x),
    })
    const s = await this.getTranscript(a, this.watches.desired.has(a))
    for (const l of this.listeners) l(s)
    return s
  }

  scheduleSlashEcho(a: string, pre: PreSendSlashEchoSnapshot): void {
    if (!this.disposed) this.slashEcho.schedule(a, pre)
  }

  notifySent(a: string, sentText?: string): void {
    if (this.disposed) return
    handleTranscriptNotifySent({
      address: a,
      sentText,
      paused: this.paused,
      terminal: this.findTerm(a),
      codexResets: this.codexResets,
      io: this.io,
      cache: this.cache,
      manualBindings: this.manualBindings,
      persistedSessionLabels: this.persistedLabels,
      inFlightLoads: this.inFlightLoads,
      watched: this.watches.watched,
      delaysMs: this.sendNudgeDelaysMs,
      isActive: () => this.watches.isActive(a),
      clearTransient: (x) => {
        this.missGrace.clear(x)
        this.clearTransient(x)
      },
      onLiveStreamNotifySent: (x) => this.hub.notifySent(x),
      labelFn: this.labelFn,
      onRefresh: () => void this.refreshWatched(a, true),
    })
  }

  notifyVelaStreamDelta(delta: StreamDeltaEvent): void {
    if (!this.disposed && !this.paused)
      dispatchLocalVelaStreamDelta({ delta, ...this.velaBase() })
  }

  notifyVelaSessionChanged(sessionId: string): void {
    if (!this.disposed && !this.paused && sessionId) {
      dispatchLocalVelaSessionChanged({
        sessionId,
        ...this.velaBase(),
        onRefresh: (a) => this.watches.scheduleLocalRefresh(a),
      })
    }
  }

  unwatch = (a: string) => this.watches.unwatch(a, (x) => this.clearWatched(x))
  unwatchAll = () => this.watches.unwatchAll((x) => this.clearWatched(x))

  setPaused(paused: boolean): void {
    if (this.disposed) return
    this.paused = paused
    this.hub.setPaused(paused)
    if (paused) {
      for (const e of this.cache.values()) e.reader?.invalidatePrefetch()
      this.watches.suspendAll()
      return
    }
    const toResume = [...this.watches.pausedAddresses].filter((a) =>
      this.watches.desired.has(a),
    )
    this.watches.pausedAddresses.clear()
    for (const a of toResume) {
      const gen = this.watches.bumpGen(a)
      void this.loadTranscript(a, 'start', gen)
        .then((s) => {
          if (!this.paused && this.watches.isStillDesired(a, gen))
            this.emitIfChanged(s)
        })
        .catch(() => {})
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.missGrace.dispose()
    this.unsubClient()
    invalidateRemoteMachineLook(this.io)
    this.hub.dispose()
    this.slashEcho.dispose()
    this.codexResets.clearAll()
    this.unwatchAll()
    for (const e of this.cache.values()) e.reader?.invalidatePrefetch()
    this.watches.clearAll()
    this.cache.clear()
    this.manualBindings.clear()
    this.bgRefreshes.clear()
    this.inFlightLoads.clear()
    this.inFlightVelaEarlier.clear()
    this.persistedLabels.clear()
    this.lastEmittedSig.clear()
    this.remoteProcSig.clear()
    this.previewListeners.clear()
    this.listeners.clear()
  }

  private findTerm = (a: string) =>
    this.opts.client.getSnapshot().terminals.find((t) => t.address === a)
  private clearTransient(a: string) {
    this.hub.clear(a)
    this.slashEcho.clearTerminal(a)
  }
  private clearWatched(a: string) {
    this.missGrace.clear(a)
    this.hub.unwatch(a)
    this.slashEcho.clearTerminal(a)
    this.cache.get(a)?.reader?.invalidatePrefetch()
  }
  private velaBase() {
    return {
      watchedAddresses: this.watches.watched.keys(),
      getCached: (a: string) => this.cache.get(a),
      findTerminal: (a: string) => this.findTerm(a),
      isLocal: (m: string | null) => this.io.isLocal(m),
      hub: this.hub,
    }
  }
  private guardState(
    a: string,
    t: HerdrTerminal,
    state: State,
    prev: TranscriptCacheEntry | undefined,
  ): State {
    return resolveLoadedStateWithMissGrace(
      a,
      t,
      state,
      prev,
      this.missGrace,
      (c) => this.touchCache(a, c),
      () => {
        if (this.watches.isActive(a)) void this.refreshWatched(a, true)
      },
    )
  }

  private async loadTranscript(
    a: string,
    watchMode: 'start' | 'refresh' | 'none',
    expectedGen?: number,
    forceRebind = true,
  ): Promise<State> {
    if (this.disposed) return unboundTranscriptState(a, 'disposed')
    const prev = this.cache.get(a)
    const t = this.findTerm(a)
    if (!t) {
      const held = this.missGrace.holdOrExpire(
        a,
        'terminal_not_found',
        isPopulatedTranscriptState(prev?.state),
        (r) => {
          if (this.disposed || this.findTerm(a)) return
          this.unwatch(a)
          this.emitIfChanged(unboundTranscriptState(a, r))
        },
      )
      if (held && prev) return prev.state
      this.unwatch(a)
      return unboundTranscriptState(a, 'terminal_not_found')
    }
    const { binding, reused } = await resolveBindingForLoad({
      terminal: t,
      cached: prev,
      manual: this.manualBindings.get(a),
      watchMode,
      forceRebind,
      io: this.io,
      labelFn: this.labelFn,
      persisted: this.persistedLabels,
    })
    if (!reused) this.opts.onBindingResolved?.(t, binding)
    const loaded = await loadTranscriptForBinding({
      terminal: t,
      binding,
      cached: this.cache.get(a),
      getCached: () => this.cache.get(a),
      manualKey: manualBindingKeyOf(this.manualBindings.get(a)),
      io: this.io,
      pageSize: this.opts.pageSize,
      fetchVelaMessages: this.opts.fetchVelaMessages,
      getSessionTitle: this.opts.getSessionTitle,
    })
    this.touchCache(a, loaded.entry)
    const guarded = this.guardState(
      a,
      t,
      this.applyEcho(a, loaded.entry, loaded.state),
      prev,
    )
    const ok = this.watches.isStillDesired(a, expectedGen)
    if (
      (watchMode === 'start' && ok) ||
      (watchMode === 'refresh' && ok && this.watches.isActive(a))
    ) {
      this.ensureWatched(t, binding, guarded, watchMode === 'refresh')
    }
    return guarded
  }

  private async refreshCachedInBackground(
    a: string,
    expectedBindingKey: string,
    allowRebind: boolean,
  ): Promise<void> {
    if (this.disposed || this.paused || this.bgRefreshes.has(a)) return
    this.bgRefreshes.add(a)
    try {
      const initial = this.cache.get(a)
      const manual = this.manualBindings.get(a)
      const res = await executeBackgroundRefresh({
        expectedBindingKey,
        terminal: this.findTerm(a),
        cached: initial,
        manual,
        allowRebind,
        io: this.io,
        pageSize: this.opts.pageSize,
        fetchVelaMessages: this.opts.fetchVelaMessages,
        getSessionTitle: this.opts.getSessionTitle,
        isAborted: () => this.disposed || this.paused,
        getCurrentCached: () => this.cache.get(a),
      })
      const t = this.findTerm(a)
      if (
        !res ||
        !t ||
        this.disposed ||
        this.paused ||
        this.watches.inFlightRefreshes.has(a) ||
        this.cache.get(a) !== initial ||
        manualBindingKeyOf(this.manualBindings.get(a)) !==
          manualBindingKeyOf(manual)
      )
        return
      if (res.bindingChanged) {
        initial?.reader?.invalidatePrefetch()
        this.clearTransient(a)
        this.opts.onBindingResolved?.(t, res.binding)
        persistAutoSessionLabel({
          terminal: t,
          binding: res.binding,
          labelFn: this.labelFn,
          persisted: this.persistedLabels,
        })
      }
      if (this.guardState(a, t, res.state, initial) !== res.state) return
      this.touchCache(a, res.entry)
      if (this.watches.desired.has(a) && this.watches.watched.has(a))
        this.ensureWatched(t, res.binding, res.state, true)
      const view = this.applyEcho(a, res.entry, res.state)
      this.emitIfChanged(
        res.bindingChanged ? view : { ...view, backgroundRefresh: true },
      )
      this.hub.sync(a)
    } catch {
      // Foreground loads surface errors.
    } finally {
      this.bgRefreshes.delete(a)
    }
  }

  private applyEcho(
    a: string,
    e: Pick<TranscriptCacheEntry, 'bindingKey' | 'workspaceCwd'>,
    s: State,
  ): State {
    const cwd =
      e.workspaceCwd ?? this.cache.get(a)?.workspaceCwd ?? this.findTerm(a)?.cwd
    return this.slashEcho.applyToState(a, e.bindingKey, s, cwd)
  }

  private ensureWatched(
    t: HerdrTerminal,
    b: SessionBinding,
    s: State,
    deferPreview = false,
  ): void {
    const a = t.address
    if (this.disposed || !this.watches.desired.has(a)) return
    if (this.paused) {
      this.watches.pausedAddresses.add(a)
      return
    }
    this.watches.syncEntry(t, b, s, this.io.isLocal(t.machine))
    if (b.kind === 'file' && s.hasEarlier)
      this.schedulePrefetch(a, this.prefetchDelayMs)
    this.syncRemotePoll(a, false)
    if (!deferPreview) this.hub.sync(a)
  }

  private schedulePrefetch(a: string, delayMs: number): void {
    this.watches.scheduleEarlierPrefetch(
      a,
      this.cache.get(a),
      delayMs,
      (r) => this.watches.isActive(a) && this.cache.get(a)?.reader === r,
    )
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    syncRemoteLookInvalidation(this.io, this.remoteProcSig, snapshot)
    if (this.paused) return
    reconcileWatchedWithMissGrace(
      snapshot,
      this.watches.watched,
      this.missGrace,
      {
        getCachedState: (a) => this.cache.get(a)?.state,
        isPresentNow: (a) => Boolean(this.findTerm(a)),
        unwatchAndEmitMissing: (a, r) => {
          if (!this.disposed) {
            this.unwatch(a)
            this.emitIfChanged(unboundTranscriptState(a, r))
          }
        },
        onRefresh: (a, f) => void this.refreshWatched(a, f),
        onSyncLivePreview: (a) => this.hub.sync(a),
        onSyncRemotePoll: (a) => this.syncRemotePoll(a, true),
      },
    )
  }

  private syncRemotePoll(a: string, immediate: boolean, completed = false) {
    const t = this.findTerm(a)
    this.watches.syncRemoteWorkingPoll(
      a,
      t,
      this.cache.get(a)?.binding.kind,
      t ? this.io.isLocal(t.machine) : true,
      immediate,
      completed,
    )
  }

  private async refreshWatched(a: string, forceRebind = false): Promise<void> {
    if (!this.watches.isActive(a)) return
    if (this.watches.inFlightRefreshes.has(a)) {
      this.watches.queuedRefreshes.set(
        a,
        (this.watches.queuedRefreshes.get(a) ?? false) || forceRebind,
      )
      return
    }
    this.watches.inFlightRefreshes.add(a)
    try {
      const s = await this.loadTranscript(a, 'refresh', undefined, forceRebind)
      if (this.watches.isActive(a)) {
        this.emitIfChanged(s)
        this.hub.sync(a)
      }
    } catch {
      // Errors are surfaced inside HerdrTranscriptState.error.
    } finally {
      this.watches.inFlightRefreshes.delete(a)
      const q = this.watches.queuedRefreshes.get(a)
      if (
        q !== undefined &&
        this.watches.queuedRefreshes.delete(a) &&
        this.watches.isActive(a)
      ) {
        void this.refreshWatched(a, q)
      } else this.syncRemotePoll(a, false, true)
    }
  }

  private emitIfChanged(s: State): void {
    const sig = stateSignature(s)
    if (this.lastEmittedSig.get(s.terminal) === sig) return
    this.lastEmittedSig.set(s.terminal, sig)
    for (const l of this.listeners) l(s)
    this.hub.notifyTranscriptCommitted(
      s.terminal,
      buildCommittedTranscriptMeta(s),
    )
  }

  private touchCache(a: string, e: TranscriptCacheEntry): void {
    touchTranscriptCache(
      this.cache,
      this.lastEmittedSig,
      a,
      e,
      MAX_CACHE_ENTRIES,
    )
  }
}
