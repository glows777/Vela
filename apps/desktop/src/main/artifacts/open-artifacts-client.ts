/**
 * Main-process Open Artifacts client layered over `@openartifactsai/harness-kit`.
 *
 * Connects to the shared local `open-artifacts` daemon (`autoStart: false` by
 * default, `VELA_OPEN_ARTIFACTS=off` isolated in tests), uses `embed.mode: 'view'`
 * for Electron `file://` compatibility, enforces fail-closed `allowRemote` and
 * `embedOrigins()` allowlist checks, routes `wake` callbacks to Vela Project
 * sessions and Herdr terminals, and tears down cleanly with zero leaked handles.
 */

import {
  type ArtifactReport,
  createHarness,
  type Harness,
  type OpenRequest,
  type WakeAnswer,
} from '@openartifactsai/harness-kit'
import type {
  OpenArtifactsArtifactCard,
  OpenArtifactsAttachResult,
  OpenArtifactsBridge,
  OpenArtifactsConnectionState,
  OpenArtifactsContextResult,
  OpenArtifactsEvent,
  OpenArtifactsListFilter,
  OpenArtifactsReconnectOptions,
  OpenArtifactsRemoteRequest,
  OpenArtifactsSessionCaller,
  OpenArtifactsSessionMeta,
  OpenArtifactsSessionStatus,
  OpenArtifactsShellCommand,
  OpenArtifactsStatus,
  OpenArtifactsTheme,
  OpenArtifactsViewResult,
} from '../../shared/open-artifacts.ts'
import {
  OpenArtifactsNativeBroker,
  RecentWakeLedger,
} from './open-artifacts-broker.ts'
import {
  fetchHydratedArtifactCards,
  filterAndSortArtifactCards,
  processLiveArtifactReport,
  reconcileHydratedArtifacts,
} from './open-artifacts-catalog.ts'
import {
  broadcastThemeToActiveViews,
  buildOpenArtifactsStatus,
  daemonOriginOf,
  detachSessionsWithTimeout,
  dispatchOpenArtifactsWake,
  errorCodeOf,
  errorMessageOf,
  fetchHarnessEmbedOrigins,
  type HarnessHostToShell,
  type HarnessShellEvent,
  type HarnessWakeParams,
  mapDaemonBroadcastEvent,
  type OpenArtifactsDaemonBroadcast,
  resolveClientHome,
  resolveConnectedOrigins,
  routeOpenArtifactsShellEvent,
  sessionMapKey,
  type TrackedOpenArtifactsSession,
  trackBoundedView,
  validateOpenArtifactsOpenRequest,
  verifyOrRefreshShellUrl,
} from './open-artifacts-mappers.ts'
import {
  buildOpenArtifactsHarnessOptions,
  canStartOpenArtifactsDaemon,
  classifyOpenArtifactsConnectionError,
  formatOpenArtifactsStartError,
  isOfflineOpenArtifactsErrorCode,
  type OpenArtifactsClientOptions,
} from './open-artifacts-runtime.ts'
import {
  isAllowedOpenArtifactsSubframeUrl,
  isAllowedShellUrl,
  isOpenArtifactsDisabled,
  isValidRemoteOrigin,
  type OpenArtifactsEmbedOrigins,
  type OpenArtifactsSubframeContext,
} from './open-artifacts-security.ts'

export type { OpenArtifactsClientOptions }

const DISPOSE_DETACH_TIMEOUT_MS = 500
const DEFAULT_MAX_ACTIVE_VIEWS = 32

export class OpenArtifactsClient
  implements Omit<OpenArtifactsBridge, 'onEvent'>
{
  private readonly disabled: boolean
  private readonly env: Record<string, string | undefined>
  private readonly resolvedHome: string | undefined
  private readonly maxActiveViews: number
  private readonly log: (line: string) => void

  private readonly listeners = new Set<(event: OpenArtifactsEvent) => void>()
  private readonly artifacts = new Map<string, OpenArtifactsArtifactCard>()
  private readonly artifactEventSeqById = new Map<string, number>()
  private artifactEventSeq = 0
  private hydrationError: string | null = null
  private readonly attachedSessions = new Map<
    string,
    TrackedOpenArtifactsSession
  >()
  private readonly activeViews = new Map<
    string,
    { url: string; session: string | null }
  >()
  private readonly approvedRemoteOrigins = new Set<string>()
  private readonly harnessUnsubs: Array<() => void> = []
  private readonly recentWakes = new RecentWakeLedger()
  private readonly nativeBroker: OpenArtifactsNativeBroker

  private harness: Harness | null = null
  private initPromise: Promise<Harness | null> | null = null
  private cachedEmbedOrigins: OpenArtifactsEmbedOrigins | null = null
  private currentTheme: OpenArtifactsTheme | undefined
  private status: OpenArtifactsStatus
  private connGen = 0
  private syncedConnectionId: string | null = null
  private connectSyncPromise: Promise<void> | null = null
  private disposed = false

  constructor(private readonly options: OpenArtifactsClientOptions = {}) {
    this.env = options.env ?? process.env
    this.disabled = isOpenArtifactsDisabled(this.env)
    this.resolvedHome = resolveClientHome(options)
    this.maxActiveViews = Math.max(
      1,
      options.maxActiveViews ?? DEFAULT_MAX_ACTIVE_VIEWS,
    )
    this.currentTheme = options.initialTheme
    this.log = options.log ?? (() => undefined)
    this.status = buildOpenArtifactsStatus(
      this.disabled ? 'disabled' : 'offline',
      null,
      null,
      [],
      [],
      undefined,
      this.computeCanStart(),
    )
    this.nativeBroker = new OpenArtifactsNativeBroker({
      resolvedHome: this.resolvedHome,
      env: this.env,
      reconnect: options.reconnect,
      allowRemote: (request) => this.handleAllowRemote(request),
      onHostOpen: (request) => this.handleHostOpen(request),
      onWakeHerdrTerminal: options.onWakeHerdrTerminal,
      recentWakes: this.recentWakes,
      log: this.log,
    })
  }

  /** Starts connecting asynchronously (non-blocking; no-op when `VELA_OPEN_ARTIFACTS=off`). */
  async start(): Promise<OpenArtifactsStatus> {
    if (this.disabled || this.disposed) return this.getStatus()
    await this.ensureHarness()
    return this.getStatus()
  }

  subscribe(listener: (event: OpenArtifactsEvent) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async getStatus(): Promise<OpenArtifactsStatus> {
    return this.getStatusSync()
  }

  getStatusSync(): OpenArtifactsStatus {
    return {
      ...this.status,
      features: [...this.status.features],
      embedOrigins: [...this.status.embedOrigins],
    }
  }

  /** Authorizes Open Artifacts Shell/type subframe navigations against live `embedOrigins()`. */
  isAllowedEmbedFrameNavigation(
    url: string,
    context: OpenArtifactsSubframeContext,
  ): boolean {
    if (this.disabled || this.disposed || !this.harness?.connected) return false
    return isAllowedOpenArtifactsSubframeUrl(
      url,
      context,
      this.cachedEmbedOrigins,
      this.approvedRemoteOrigins,
      daemonOriginOf(this.harness),
    )
  }

  async listArtifacts(
    filter?: OpenArtifactsListFilter,
  ): Promise<OpenArtifactsArtifactCard[]> {
    if (this.disabled) return []
    if (this.hydrationError !== null && this.harness?.connected) {
      const error = await this.refreshHydrationAndStatus(
        this.harness,
        this.connGen,
      )
      if (error) throw new Error(error)
    }
    return filterAndSortArtifactCards(this.artifacts, filter)
  }

  async view(url: string): Promise<OpenArtifactsViewResult> {
    const harness = await this.requireConnectedHarness()
    const opened = await harness.view(url)
    const validated = await validateOpenArtifactsOpenRequest(
      opened,
      this.approvedRemoteOrigins,
      (rawUrl) => this.verifyAllowedShellUrl(rawUrl, harness),
    )
    if (!validated) {
      throw new Error(
        `Rejected Open Artifacts view URL outside embedOrigins allowlist: ${opened.embedUrl}`,
      )
    }
    if (validated.view) {
      trackBoundedView(
        this.activeViews,
        validated.view,
        { url: validated.url, session: validated.session },
        this.maxActiveViews,
      )
    }
    return validated
  }

  async sendShellCommand(
    view: string,
    command: OpenArtifactsShellCommand,
  ): Promise<void> {
    const harness = await this.requireConnectedHarness()
    await harness.shellCommand(view, command as HarnessHostToShell)
  }

  async getContext(
    url: string,
    caller?: OpenArtifactsSessionCaller,
  ): Promise<OpenArtifactsContextResult> {
    const harness = await this.requireConnectedHarness()
    const ctx = await harness.context(url, caller)
    return {
      url: ctx.url,
      at: ctx.at,
      context: ctx.context,
      changed: ctx.changed,
      promptBlock: harness.contextBlock(ctx),
    }
  }

  async reconnect(
    options?: OpenArtifactsReconnectOptions,
  ): Promise<OpenArtifactsStatus> {
    if (this.disabled) return this.getStatus()
    if (this.disposed) throw new Error('Open Artifacts client is disposed')
    const harness = await this.ensureHarness()
    if (!harness || this.disposed) return this.getStatus()

    if (options?.start) {
      try {
        await harness.daemon.start()
        await this.handleConnected(harness)
      } catch (error) {
        if (this.disposed) return this.getStatus()
        const msg = formatOpenArtifactsStartError(error)
        this.updateStatus('error', null, null, [], [], msg)
      }
      return this.getStatus()
    }
    if (harness.connected) {
      await this.refreshEmbedOrigins(harness, this.connGen)
      if (!this.disposed && this.harness === harness && harness.connected) {
        await this.refreshHydrationAndStatus(harness, this.connGen)
      }
      return this.getStatus()
    }
    try {
      await harness.ready()
      await this.handleConnected(harness)
    } catch (error) {
      if (this.disposed) return this.getStatus()
      this.applyConnectionFailure(error)
      harness.client.reconnect()
    }
    return this.getStatus()
  }

  async attachSession(
    caller: OpenArtifactsSessionCaller,
    meta?: OpenArtifactsSessionMeta,
  ): Promise<OpenArtifactsAttachResult> {
    const harness = await this.requireConnectedHarness()
    const params = {
      session: caller.session ?? null,
      workspace: caller.workspace ?? null,
      ...(meta?.title !== undefined ? { title: meta.title } : {}),
      ...(meta?.status !== undefined ? { status: meta.status } : {}),
    }
    const result = await harness.attach(params)
    this.attachedSessions.set(sessionMapKey(caller), params)
    if (caller.nativeBinding) {
      await this.nativeBroker.attach(caller, meta, harness)
    }
    return { key: result.key, inboxCount: result.inbox.length }
  }

  async detachSession(caller: OpenArtifactsSessionCaller): Promise<void> {
    if (this.disabled) {
      throw new Error(
        'Open Artifacts integration is disabled (VELA_OPEN_ARTIFACTS)',
      )
    }
    if (this.disposed) throw new Error('Open Artifacts client is disposed')
    const params = {
      session: caller.session ?? null,
      workspace: caller.workspace ?? null,
    }
    this.attachedSessions.delete(sessionMapKey(caller))
    const harness = this.harness
    if (caller.nativeBinding) {
      await this.nativeBroker.detach(caller, harness)
    }
    if (!harness) return
    try {
      await harness.detach(params)
    } catch (error) {
      const code = errorCodeOf(error)
      if (!harness.connected || isOfflineOpenArtifactsErrorCode(code)) {
        harness.client.reconnect()
        return
      }
      throw error
    }
  }

  async setSessionStatus(
    caller: OpenArtifactsSessionCaller,
    status: OpenArtifactsSessionStatus,
  ): Promise<void> {
    const harness = await this.requireConnectedHarness()
    const params = {
      session: caller.session ?? null,
      workspace: caller.workspace ?? null,
    }
    const existing = this.attachedSessions.get(sessionMapKey(caller))
    if (existing) {
      this.attachedSessions.set(sessionMapKey(caller), { ...existing, status })
    }
    await harness.status(params, status)
    if (caller.nativeBinding) {
      await this.nativeBroker.setStatus(caller, status, harness)
    }
  }

  async setTheme(theme: OpenArtifactsTheme): Promise<void> {
    this.currentTheme = {
      scheme: theme.scheme,
      ...(theme.accent ? { accent: theme.accent.toLowerCase() } : {}),
    }
    if (this.disabled || this.disposed || !this.harness?.connected) return
    await broadcastThemeToActiveViews(
      this.harness,
      this.activeViews,
      this.currentTheme,
      () => !this.disposed && Boolean(this.harness?.connected),
    )
  }

  /** Cleanly detaches active sessions, unsubscribes listeners, and closes the WebSocket. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.connGen += 1
    this.syncedConnectionId = null
    this.connectSyncPromise = null
    this.listeners.clear()
    this.activeViews.clear()
    this.artifacts.clear()
    this.artifactEventSeqById.clear()
    this.hydrationError = null
    this.approvedRemoteOrigins.clear()
    this.cachedEmbedOrigins = null
    this.recentWakes.clear()

    if (this.initPromise && !this.harness) {
      await this.initPromise.catch(() => undefined)
    }
    const harness = this.harness
    this.harness = null
    this.initPromise = null

    const tracked = [...this.attachedSessions.values()]
    this.attachedSessions.clear()
    await this.nativeBroker.dispose(harness, DISPOSE_DETACH_TIMEOUT_MS)
    if (!harness) return

    await detachSessionsWithTimeout(harness, tracked, DISPOSE_DETACH_TIMEOUT_MS)
    while (this.harnessUnsubs.length > 0) this.harnessUnsubs.pop()?.()
    harness.close()
  }

  private async ensureHarness(): Promise<Harness | null> {
    if (this.disabled || this.disposed) return null
    if (this.harness) return this.harness
    if (this.initPromise) return this.initPromise

    const creating = (async (): Promise<Harness | null> => {
      const harness = await createHarness(
        buildOpenArtifactsHarnessOptions(this.options, this.resolvedHome, {
          allowRemote: (request) => this.handleAllowRemote(request),
          open: (request) => this.handleHostOpen(request),
          wake: (params) => this.handleWake(params),
          log: this.log,
        }),
      )
      if (this.disposed) {
        harness.close()
        return null
      }
      this.harness = harness
      this.bindHarnessListeners(harness)
      if (harness.connected) await this.handleConnected(harness)
      return harness
    })()

    this.initPromise = creating.catch((error) => {
      this.initPromise = null
      this.applyConnectionFailure(error)
      return null
    })
    return this.initPromise
  }

  private bindHarnessListeners(harness: Harness): void {
    this.harnessUnsubs.push(
      harness.on('state', (state) => {
        if (this.disposed || this.harness !== harness) return
        if (state === 'connected') {
          void this.handleConnected(harness)
          return
        }
        this.connGen += 1
        this.syncedConnectionId = null
        this.connectSyncPromise = null
        this.activeViews.clear()
        this.cachedEmbedOrigins = null
        this.hydrationError = null
        this.updateStatus('offline', null, null, [], [])
      }),
      harness.on('artifact', (report) => {
        if (!this.disposed && this.harness === harness) {
          this.handleArtifactReport(harness, report)
        }
      }),
      harness.on('shell', (params) => {
        if (!this.disposed && this.harness === harness) {
          void this.handleShellEvent(harness, params)
        }
      }),
      harness.on('event', (event) => {
        if (!this.disposed && this.harness === harness) {
          this.handleDaemonEvent(event)
        }
      }),
    )
  }

  private handleConnected(harness: Harness): Promise<void> {
    if (this.disposed || this.harness !== harness || !harness.connected) {
      return Promise.resolve()
    }
    const connectionId = harness.client.hello?.connection ?? ''
    if (
      connectionId &&
      this.syncedConnectionId === connectionId &&
      this.connectSyncPromise
    ) {
      return this.connectSyncPromise
    }
    this.syncedConnectionId = connectionId || null
    const gen = ++this.connGen
    const task = this.syncConnectedState(harness, gen)
    this.connectSyncPromise = task
    return task
  }

  private isCurrentGeneration(harness: Harness, gen: number): boolean {
    return (
      !this.disposed &&
      this.harness === harness &&
      gen === this.connGen &&
      harness.connected
    )
  }

  private async syncConnectedState(
    harness: Harness,
    gen: number,
  ): Promise<void> {
    try {
      await harness.client.subscribe(true)
    } catch (error) {
      this.log(`open-artifacts subscribe: ${errorMessageOf(error)}`)
    }
    if (!this.isCurrentGeneration(harness, gen)) return
    await this.refreshEmbedOrigins(harness, gen)
    if (!this.isCurrentGeneration(harness, gen)) return
    await this.nativeBroker.syncOnPrimaryConnected(harness)
    if (!this.isCurrentGeneration(harness, gen)) return
    await this.refreshHydrationAndStatus(harness, gen)
  }

  private async refreshHydrationAndStatus(
    harness: Harness,
    gen: number,
  ): Promise<string | undefined> {
    const daemonUrl = harness.client.state?.url ?? null
    const version = harness.client.hello?.daemon ?? null
    const features = [...harness.features]
    const origins = resolveConnectedOrigins(this.cachedEmbedOrigins, daemonUrl)

    let hydrationError: string | undefined
    try {
      const startSeq = this.artifactEventSeq
      const result = await fetchHydratedArtifactCards(
        harness,
        (raw) => this.sanitizeShellUrl(raw),
        this.options.fetchLibraryArtifacts,
      )
      if (!this.isCurrentGeneration(harness, gen)) return undefined
      if (result.kind === 'ok') {
        reconcileHydratedArtifacts(
          this.artifacts,
          result.cards,
          this.artifactEventSeqById,
          startSeq,
        )
      }
      this.hydrationError = null
    } catch (error) {
      hydrationError = `Artifact library hydration failed: ${errorMessageOf(error)}`
      this.log(`open-artifacts hydrate: ${hydrationError}`)
    }
    if (!this.isCurrentGeneration(harness, gen)) return hydrationError
    this.hydrationError = hydrationError ?? null
    this.updateStatus(
      'connected',
      version,
      daemonUrl,
      features,
      origins,
      hydrationError,
    )
    return hydrationError
  }

  private async refreshEmbedOrigins(
    harness: Harness,
    gen: number,
  ): Promise<void> {
    const result = await fetchHarnessEmbedOrigins(harness, this.log)
    if (
      result !== undefined &&
      !this.disposed &&
      this.harness === harness &&
      gen === this.connGen
    ) {
      this.cachedEmbedOrigins = result
    }
  }

  private async handleAllowRemote(
    request: OpenArtifactsRemoteRequest,
  ): Promise<boolean> {
    if (
      this.disposed ||
      !isValidRemoteOrigin(request.origin) ||
      !this.options.allowRemote
    ) {
      return false
    }
    try {
      const approved = (await this.options.allowRemote(request)) === true
      if (approved) this.approvedRemoteOrigins.add(request.origin)
      return approved
    } catch {
      return false
    }
  }

  private async handleHostOpen(request: OpenRequest): Promise<boolean> {
    if (this.disposed || !this.harness) return false
    const validated = await validateOpenArtifactsOpenRequest(
      request,
      this.approvedRemoteOrigins,
      (rawUrl) => this.verifyAllowedShellUrl(rawUrl, this.harness!),
    )
    if (!validated) return false
    if (validated.view) {
      trackBoundedView(
        this.activeViews,
        validated.view,
        { url: validated.url, session: validated.session },
        this.maxActiveViews,
      )
    }
    this.emit({ type: 'open', request: validated })
    return true
  }

  private verifyAllowedShellUrl(
    rawUrl: string,
    harness: Harness,
  ): Promise<boolean> {
    return verifyOrRefreshShellUrl(
      rawUrl,
      harness,
      () => this.cachedEmbedOrigins,
      this.approvedRemoteOrigins,
      () => this.refreshEmbedOrigins(harness, this.connGen),
    )
  }

  private sanitizeShellUrl(rawUrl: string | null | undefined): string | null {
    if (!rawUrl) return null
    const fallback = this.harness ? daemonOriginOf(this.harness) : null
    return isAllowedShellUrl(
      rawUrl,
      this.cachedEmbedOrigins,
      this.approvedRemoteOrigins,
      fallback,
    )
      ? rawUrl
      : null
  }

  private handleShellEvent(
    harness: Harness,
    params: HarnessShellEvent,
  ): Promise<void> {
    return routeOpenArtifactsShellEvent(harness, params, {
      trackActiveView: (view, meta) =>
        trackBoundedView(this.activeViews, view, meta, this.maxActiveViews),
      removeActiveView: (view) => {
        this.activeViews.delete(view)
      },
      getTheme: () => this.currentTheme,
      verifyAllowedShellUrl: (rawUrl) =>
        this.verifyAllowedShellUrl(rawUrl, harness),
      shouldSuppressCommentSummon: (view, text) =>
        this.recentWakes.consumeCommentSummon(
          this.activeViews.get(view)?.url,
          text,
        ),
      emit: (event) => this.emit(event),
      onOpenBrowser: this.options.onOpenBrowser,
      onOpenExternal: this.options.onOpenExternal,
      log: this.log,
    })
  }

  private handleArtifactReport(harness: Harness, report: ArtifactReport): void {
    const gen = this.connGen
    void processLiveArtifactReport(harness, report, {
      artifacts: this.artifacts,
      eventSeqById: this.artifactEventSeqById,
      nextSeq: () => ++this.artifactEventSeq,
      isCurrent: () => this.isCurrentGeneration(harness, gen),
      sanitizeShellUrl: (raw) => this.sanitizeShellUrl(raw),
      fetcher: this.options.fetchArtifactRecord,
      onEmit: (resolved) => this.emit({ type: 'artifact', report: resolved }),
      onEnrichError: (artifactId, error) => {
        this.log(`open-artifacts enrich ${artifactId}: ${error}`)
        this.hydrationError = error
        this.setCurrentStatusError(error)
      },
      onEnrichRecovered: () => {
        if (
          this.hydrationError?.startsWith('Artifact metadata lookup failed:')
        ) {
          this.hydrationError = null
          this.setCurrentStatusError(undefined)
        }
      },
    })
  }

  private handleDaemonEvent(event: OpenArtifactsDaemonBroadcast): void {
    const mapped = mapDaemonBroadcastEvent(event)
    if (!mapped) return
    if (mapped.kind === 'embed_origins') {
      this.cachedEmbedOrigins = mapped.embedOrigins
      this.emit({
        type: 'embed_origins',
        origins: [...mapped.embedOrigins.origins],
      })
      this.setCurrentStatusError(this.status.error, mapped.embedOrigins.origins)
      return
    }
    this.emit(mapped.event)
  }

  private setCurrentStatusError(
    error: string | undefined,
    embedOrigins: readonly string[] = this.status.embedOrigins,
  ): void {
    this.updateStatus(
      this.status.state,
      this.status.version,
      this.status.daemonUrl,
      this.status.features,
      embedOrigins,
      error,
    )
  }

  private handleWake(params: HarnessWakeParams): Promise<WakeAnswer> {
    if (this.disposed) return Promise.resolve({ status: 'failed' })
    return dispatchOpenArtifactsWake(params, {
      attachedSessions: this.attachedSessions.values(),
      resolveVelaHerdrAddress: (sessionKey) =>
        this.nativeBroker.resolveVelaHerdrAddress(sessionKey),
      onWakeDelivered: (artifactUrl, deliveredText) =>
        this.recentWakes.record(artifactUrl, deliveredText),
      onWakeVelaSession: this.options.onWakeVelaSession,
      onWakeHerdrTerminal: this.options.onWakeHerdrTerminal,
      log: this.log,
    })
  }

  private async requireConnectedHarness(): Promise<Harness> {
    if (this.disabled) {
      throw new Error(
        'Open Artifacts integration is disabled (VELA_OPEN_ARTIFACTS)',
      )
    }
    if (this.disposed) throw new Error('Open Artifacts client is disposed')
    const harness = await this.ensureHarness()
    if (!harness?.connected)
      throw new Error('Open Artifacts daemon is not connected')
    return harness
  }

  private applyConnectionFailure(error: unknown): void {
    const classified = classifyOpenArtifactsConnectionError(error)
    this.updateStatus(classified.state, null, null, [], [], classified.error)
  }

  private computeCanStart(): boolean {
    if (this.disabled) return false
    return canStartOpenArtifactsDaemon({
      home: this.resolvedHome,
      env: this.env,
      runtime: this.options.runtime ?? null,
    })
  }

  private updateStatus(
    state: OpenArtifactsConnectionState,
    version: string | null,
    daemonUrl: string | null,
    features: readonly string[],
    embedOrigins: readonly string[],
    error?: string,
  ): void {
    this.status = buildOpenArtifactsStatus(
      state,
      version,
      daemonUrl,
      features,
      embedOrigins,
      error,
      this.computeCanStart(),
    )
    this.emit({ type: 'status', status: this.getStatusSync() })
  }

  private emit(event: OpenArtifactsEvent): void {
    if (this.disposed) return
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        this.log(`open-artifacts listener: ${errorMessageOf(error)}`)
      }
    }
  }
}
