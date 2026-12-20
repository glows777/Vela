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
import {
  buildVelaHostHello,
  OPEN_ARTIFACTS_AGENT_NAME,
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsArtifactCard,
  type OpenArtifactsAttachResult,
  type OpenArtifactsBridge,
  type OpenArtifactsConnectionState,
  type OpenArtifactsContextResult,
  type OpenArtifactsEvent,
  type OpenArtifactsListFilter,
  type OpenArtifactsReconnectOptions,
  type OpenArtifactsRemoteRequest,
  type OpenArtifactsSessionCaller,
  type OpenArtifactsSessionMeta,
  type OpenArtifactsSessionStatus,
  type OpenArtifactsShellCommand,
  type OpenArtifactsStatus,
  type OpenArtifactsTheme,
  type OpenArtifactsViewResult,
} from '../../shared/open-artifacts.ts'
import {
  buildOpenArtifactsStatus,
  detachSessionsWithTimeout,
  dispatchOpenArtifactsWake,
  errorCodeOf,
  errorMessageOf,
  fetchHydratedArtifactCards,
  type HarnessHostToShell,
  type HarnessShellEvent,
  type HarnessWakeParams,
  resolveClientHome,
  routeOpenArtifactsShellEvent,
  sanitizeArtifactReport,
  sessionMapKey,
  type TrackedOpenArtifactsSession,
  trackBoundedView,
  validateOpenArtifactsOpenRequest,
  workspaceMatches,
} from './open-artifacts-mappers.ts'
import {
  isAllowedShellUrl,
  isLoopbackDaemonOrigin,
  isOpenArtifactsDisabled,
  isValidRemoteOrigin,
  type OpenArtifactsEmbedOrigins,
  type OpenArtifactsWakeAnswer,
  type OpenArtifactsWakeRoute,
} from './open-artifacts-security.ts'

const DISPOSE_DETACH_TIMEOUT_MS = 500
const DEFAULT_MAX_ACTIVE_VIEWS = 32
const OFFLINE_ERROR_CODES = new Set([
  'no_daemon',
  'connect_failed',
  'disconnected',
])

export type OpenArtifactsClientOptions = {
  env?: Record<string, string | undefined>
  home?: string
  /** Default `false`: detect a running shared local daemon without spawning one on startup. */
  autoStart?: boolean
  reconnect?: { minMs?: number; maxMs?: number }
  /** Bounded LRU cap for tracked open Shell views receiving theme broadcasts (default 32). */
  maxActiveViews?: number
  initialTheme?: OpenArtifactsTheme
  /** Fail-closed when omitted: remote origins are never trusted unless explicitly approved. */
  allowRemote?: (
    request: OpenArtifactsRemoteRequest,
  ) => boolean | Promise<boolean>
  onWakeVelaSession?: (
    sessionId: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
  onWakeHerdrTerminal?: (
    address: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
  onOpenBrowser?: (url: string) => void | Promise<void>
  onOpenExternal?: (url: string) => void | Promise<void>
  log?: (line: string) => void
}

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
    )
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

  async listArtifacts(
    filter?: OpenArtifactsListFilter,
  ): Promise<OpenArtifactsArtifactCard[]> {
    if (this.disabled) return []
    const cards: OpenArtifactsArtifactCard[] = []
    for (const card of this.artifacts.values()) {
      if (filter?.session && card.session !== filter.session) continue
      if (
        filter?.workspace &&
        !workspaceMatches(card.workspace, filter.workspace)
      ) {
        continue
      }
      cards.push({
        ...card,
        ...(card.paths ? { paths: [...card.paths] } : {}),
      })
    }
    cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return cards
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
      this.trackActiveView(validated.view, {
        url: validated.url,
        session: validated.session,
      })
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
        this.applyConnectionFailure(error)
      }
      return this.getStatus()
    }
    if (harness.connected) {
      await this.refreshEmbedOrigins(harness, this.connGen)
      return this.getStatus()
    }
    try {
      await harness.ready()
      await this.handleConnected(harness)
    } catch (error) {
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
    if (!harness) return
    try {
      await harness.detach(params)
    } catch (error) {
      const code = errorCodeOf(error)
      if (!harness.connected || (code && OFFLINE_ERROR_CODES.has(code))) {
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
  }

  async setTheme(theme: OpenArtifactsTheme): Promise<void> {
    this.currentTheme = {
      scheme: theme.scheme,
      ...(theme.accent ? { accent: theme.accent.toLowerCase() } : {}),
    }
    if (
      this.disabled ||
      this.disposed ||
      !this.harness?.connected ||
      this.activeViews.size === 0
    ) {
      return
    }
    const cmd = buildVelaHostHello(this.currentTheme)
    const views = [...this.activeViews.keys()]
    const results = await Promise.allSettled(
      views.map((view) =>
        this.harness!.shellCommand(view, cmd as HarnessHostToShell),
      ),
    )
    if (!this.disposed && this.harness?.connected) {
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          this.activeViews.delete(views[idx]!)
        }
      })
    }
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
    this.approvedRemoteOrigins.clear()
    this.cachedEmbedOrigins = null

    if (this.initPromise && !this.harness) {
      await this.initPromise.catch(() => undefined)
    }
    const harness = this.harness
    this.harness = null
    this.initPromise = null

    const tracked = [...this.attachedSessions.values()]
    this.attachedSessions.clear()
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
      const harness = await createHarness({
        harness: OPEN_ARTIFACTS_HARNESS_NAME,
        agentName: OPEN_ARTIFACTS_AGENT_NAME,
        autoStart: this.options.autoStart ?? false,
        ...(this.resolvedHome ? { home: this.resolvedHome } : {}),
        ...(this.options.env !== undefined
          ? { daemon: { env: this.options.env as NodeJS.ProcessEnv } }
          : {}),
        ...(this.options.reconnect
          ? { reconnect: this.options.reconnect }
          : {}),
        embed: { origins: [], mode: 'view', remote: 'ask' },
        caps: { wake: { resume: true, mode: 'auto' }, library: 'cards' },
        allowRemote: (request) => this.handleAllowRemote(request),
        open: (request) => this.handleHostOpen(request),
        wake: (params) => this.handleWake(params),
        log: this.log,
      })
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
        this.updateStatus('offline', null, null, [], [])
      }),
      harness.on('artifact', (report) => {
        if (!this.disposed && this.harness === harness) {
          this.handleArtifactReport(report)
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

  private async syncConnectedState(
    harness: Harness,
    gen: number,
  ): Promise<void> {
    const daemonUrl = harness.client.state?.url ?? null
    const version = harness.client.hello?.daemon ?? null
    const features = [...harness.features]

    try {
      await harness.client.subscribe(true)
    } catch (error) {
      this.log(`open-artifacts subscribe: ${errorMessageOf(error)}`)
    }
    if (this.disposed || this.harness !== harness || gen !== this.connGen) {
      return
    }
    await this.refreshEmbedOrigins(harness, gen)
    if (this.disposed || this.harness !== harness || gen !== this.connGen) {
      return
    }

    const origins = this.cachedEmbedOrigins
      ? [...this.cachedEmbedOrigins.origins]
      : daemonUrl && isLoopbackDaemonOrigin(daemonUrl)
        ? [daemonUrl]
        : []
    this.updateStatus('connected', version, daemonUrl, features, origins)
    void fetchHydratedArtifactCards(harness, (raw) =>
      this.sanitizeShellUrl(raw),
    ).then((cards) => {
      if (this.disposed || this.harness !== harness || gen !== this.connGen) {
        return
      }
      for (const card of cards) {
        if (!this.artifacts.has(card.id)) this.artifacts.set(card.id, card)
      }
    })
  }

  private async refreshEmbedOrigins(
    harness: Harness,
    gen: number,
  ): Promise<void> {
    if (!harness.connected) return
    if (!harness.features.includes('embed.origins')) {
      const origin = this.daemonOriginOf(harness)
      this.cachedEmbedOrigins = origin
        ? {
            origins: [origin],
            entries: [{ origin, kind: 'daemon', remote: false }],
          }
        : null
      return
    }
    try {
      const result = await harness.embedOrigins()
      if (!this.disposed && this.harness === harness && gen === this.connGen) {
        this.cachedEmbedOrigins = result
      }
    } catch (error) {
      this.log(`open-artifacts embed.origins: ${errorMessageOf(error)}`)
    }
  }

  private async handleAllowRemote(
    request: OpenArtifactsRemoteRequest,
  ): Promise<boolean> {
    if (this.disposed || !isValidRemoteOrigin(request.origin)) return false
    if (!this.options.allowRemote) return false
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
      this.trackActiveView(validated.view, {
        url: validated.url,
        session: validated.session,
      })
    }
    this.emit({ type: 'open', request: validated })
    return true
  }

  private trackActiveView(
    view: string,
    meta: { url: string; session: string | null },
  ): void {
    trackBoundedView(this.activeViews, view, meta, this.maxActiveViews)
  }

  private async verifyAllowedShellUrl(
    rawUrl: string,
    harness: Harness,
  ): Promise<boolean> {
    const fallback = this.daemonOriginOf(harness)
    if (
      isAllowedShellUrl(
        rawUrl,
        this.cachedEmbedOrigins,
        this.approvedRemoteOrigins,
        fallback,
      )
    ) {
      return true
    }
    await this.refreshEmbedOrigins(harness, this.connGen)
    return isAllowedShellUrl(
      rawUrl,
      this.cachedEmbedOrigins,
      this.approvedRemoteOrigins,
      fallback,
    )
  }

  private sanitizeShellUrl(rawUrl: string | null | undefined): string | null {
    if (!rawUrl) return null
    const fallback = this.harness ? this.daemonOriginOf(this.harness) : null
    return isAllowedShellUrl(
      rawUrl,
      this.cachedEmbedOrigins,
      this.approvedRemoteOrigins,
      fallback,
    )
      ? rawUrl
      : null
  }

  private daemonOriginOf(harness: Harness): string | null {
    const raw = harness.client.state?.url
    if (!raw) return null
    try {
      const origin = new URL(raw).origin
      return isLoopbackDaemonOrigin(origin) ? origin : null
    } catch {
      return null
    }
  }

  private handleShellEvent(
    harness: Harness,
    params: HarnessShellEvent,
  ): Promise<void> {
    return routeOpenArtifactsShellEvent(harness, params, {
      trackActiveView: (view, meta) => this.trackActiveView(view, meta),
      removeActiveView: (view) => {
        this.activeViews.delete(view)
      },
      getTheme: () => this.currentTheme,
      verifyAllowedShellUrl: (rawUrl) =>
        this.verifyAllowedShellUrl(rawUrl, harness),
      emit: (event) => this.emit(event),
      onOpenBrowser: this.options.onOpenBrowser,
      onOpenExternal: this.options.onOpenExternal,
      log: this.log,
    })
  }

  private handleArtifactReport(report: ArtifactReport): void {
    const clean = sanitizeArtifactReport(report, (raw) =>
      this.sanitizeShellUrl(raw),
    )
    if (clean.change === 'removed') {
      this.artifacts.delete(clean.artifact.id)
    } else {
      this.artifacts.set(clean.artifact.id, {
        ...clean.artifact,
        session: clean.session,
        workspace: clean.workspace,
        ...(clean.author !== undefined ? { author: clean.author } : {}),
        ...(clean.paths ? { paths: [...clean.paths] } : {}),
      })
    }
    this.emit({ type: 'artifact', report: clean })
  }

  private handleDaemonEvent(event: {
    type: string
    origins?: string[]
    entries?: OpenArtifactsEmbedOrigins['entries']
    url?: string
    id?: string
    at?: string
  }): void {
    if (
      event.type === 'embed/origins' &&
      Array.isArray(event.origins) &&
      Array.isArray(event.entries)
    ) {
      this.cachedEmbedOrigins = {
        origins: [...event.origins],
        entries: [...event.entries],
      }
      this.status = buildOpenArtifactsStatus(
        this.status.state,
        this.status.version,
        this.status.daemonUrl,
        this.status.features,
        event.origins,
        this.status.error,
      )
      this.emit({ type: 'embed_origins', origins: [...event.origins] })
      this.emit({ type: 'status', status: this.getStatusSync() })
      return
    }
    if (
      event.type === 'view/context' &&
      typeof event.url === 'string' &&
      typeof event.id === 'string' &&
      typeof event.at === 'string'
    ) {
      this.emit({
        type: 'view_context',
        url: event.url,
        id: event.id,
        at: event.at,
      })
    }
  }

  private handleWake(params: HarnessWakeParams): Promise<WakeAnswer> {
    if (this.disposed) return Promise.resolve({ status: 'failed' })
    return dispatchOpenArtifactsWake(params, {
      attachedSessions: this.attachedSessions.values(),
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
    if (!harness?.connected) {
      throw new Error('Open Artifacts daemon is not connected')
    }
    return harness
  }

  private applyConnectionFailure(error: unknown): void {
    const code = errorCodeOf(error)
    const message = errorMessageOf(error)
    if (code && OFFLINE_ERROR_CODES.has(code)) {
      this.updateStatus('offline', null, null, [], [])
      return
    }
    this.updateStatus('error', null, null, [], [], message)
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
