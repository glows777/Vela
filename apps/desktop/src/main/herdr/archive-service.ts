/**
 * Main-process Herdr Archived & Past External CLI Chats service.
 *
 * Persists manual archived chats and hidden past session keys atomically in v2
 * JSON format (backward-compatible with legacy v1 arrays), merges auto-discovered
 * local + remote 5-engine past sessions via `listArchivedChats()`, keeps
 * `HerdrSnapshot.archivedChats` bounded to manual archives with a lightweight
 * `pastChatsCount` overlay, serves read-only transcript previews without spawning
 * terminals, and supports one-click Reopen and non-destructive Hide/Forget.
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { Message } from '../../shared/bridge.ts'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  type HerdrArchivedChat,
  type HerdrResumeTerminalResult,
  type HerdrSnapshot,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  displayTitleOf,
  pathBasename,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  compareChatsNewestFirst,
  isPastChatId,
  loadArchiveStore,
  MAX_ARCHIVED_CHATS,
  MAX_HIDDEN_PAST_CHATS,
  makeSyntheticArchivedTerminal,
  type PastWorkspaceSeed,
  pastSessionKey,
  resolveArchivedBinding,
  resolveArchivePath,
  toPastArchivedChat,
  writeArchiveStoreAtomic,
} from './archive-store.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrLaunchOptions } from './launch.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding, TranscriptIO } from './parsers/types.ts'
import { discoverLocalPastSessions } from './past-sessions.ts'
import { RemotePastSessionsScanner } from './past-sessions-remote.ts'
import {
  collectExcludedSessionKeys,
  collectKnownWorkspaces,
  isSessionExcluded,
} from './past-sessions-scope.ts'
import {
  type ResumeTerminalClient,
  type ResumeTerminalOptions,
  resumeHerdrTerminal,
} from './resume-terminal.ts'
import { resolveTerminalSessionIdentity } from './session-identity.ts'
import {
  executeLoadEarlier,
  loadTranscriptForBinding,
  type TranscriptCacheEntry,
} from './transcript-load.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import {
  createClientIO,
  toBindingTerminal,
  unboundTranscriptState,
} from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

const MAX_PREVIEW_CACHE = 8
const LOCAL_PAST_TTL_MS = 30_000
const REOPENED_PAST_TTL_MS = 120_000
const DEFAULT_BACKGROUND_REFRESH_DEBOUNCE_MS = 250

export type HerdrArchiveClient = Pick<
  HerdrClient,
  | 'getSnapshot'
  | 'get'
  | 'run'
  | 'kill'
  | 'rm'
  | 'label'
  | 'fileRead'
  | 'machineExec'
  | 'setArchivedChats'
> & {
  setPastChatsCount?: HerdrClient['setPastChatsCount']
}

export type PastSessionsProviders = {
  getExtraWorkspaces?: () => readonly PastWorkspaceSeed[]
  getManagedProjectSessionIds?: () => ReadonlySet<string>
}

export type HerdrArchiveServiceOptions = {
  client: HerdrArchiveClient
  transcriptService?: Pick<HerdrTranscriptService, 'resolveActiveBinding'> & {
    getCachedBinding?: HerdrTranscriptService['getCachedBinding']
  }
  fetchVelaMessages?: VelaMessagesFetcher
  getSettings?: ResumeTerminalOptions['getSettings']
  launchOptions?: HerdrLaunchOptions
  userDataDir?: string
  homeDir?: string
  agyDataDir?: string
  velaAgentDir?: string
  env?: Record<string, string | undefined>
  getExtraWorkspaces?: () => readonly PastWorkspaceSeed[]
  getManagedProjectSessionIds?: () => ReadonlySet<string>
  pastLocalTtlMs?: number
  pastRemoteCooldownMs?: number
  pastRemoteTimeoutSec?: number
  reopenedPastTtlMs?: number
  backgroundRefreshDebounceMs?: number
  io?: TranscriptIO
  now?: () => number
}

export type HerdrArchiveServiceLike = Pick<
  HerdrArchiveService,
  | 'listArchivedChats'
  | 'archiveTerminal'
  | 'getArchivedTranscript'
  | 'loadEarlierArchivedTranscript'
  | 'reopenArchivedChat'
  | 'forgetArchivedChat'
  | 'resolveArchivedSubagentTarget'
>

export class HerdrArchiveService {
  private readonly client: HerdrArchiveClient
  private readonly transcriptService?: HerdrArchiveServiceOptions['transcriptService']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly getSettings?: ResumeTerminalOptions['getSettings']
  private readonly launchOptions?: HerdrLaunchOptions
  private readonly filePath: string
  private readonly homeDir: string
  private readonly agyDataDir?: string
  private readonly velaAgentDir?: string
  private readonly env?: Record<string, string | undefined>
  private readonly io: TranscriptIO
  private readonly now: () => number
  private readonly pastLocalTtlMs: number
  private readonly reopenedPastTtlMs: number
  private readonly backgroundRefreshDebounceMs: number
  private readonly remoteScanner: RemotePastSessionsScanner

  private getExtraWorkspaces?: () => readonly PastWorkspaceSeed[]
  private getManagedProjectSessionIds?: () => ReadonlySet<string>
  private items: HerdrArchivedChat[]
  private hidden: string[]
  private pastChats: HerdrArchivedChat[] = []
  private pastFetchedAtMs: number | null = null
  private pastWorkspaceSig = ''
  private refreshPromise: Promise<HerdrArchivedChat[]> | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private lastObservedConnected = false
  private lastObservedRefreshSig = ''
  private paused = false
  private readonly reopenedPast = new Map<string, number>()
  private readonly previewCache = new Map<string, TranscriptCacheEntry>()
  private disposed = false

  constructor(options: HerdrArchiveServiceOptions) {
    this.client = options.client
    this.transcriptService = options.transcriptService
    this.fetchVelaMessages = options.fetchVelaMessages
    this.getSettings = options.getSettings
    this.launchOptions = options.launchOptions
    this.filePath = resolveArchivePath(options.userDataDir)
    this.homeDir = options.homeDir ?? options.launchOptions?.home ?? homedir()
    this.agyDataDir = options.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR
    this.velaAgentDir = options.velaAgentDir
    this.env = options.env ?? options.launchOptions?.env
    this.getExtraWorkspaces = options.getExtraWorkspaces
    this.getManagedProjectSessionIds = options.getManagedProjectSessionIds
    this.pastLocalTtlMs = Math.max(
      0,
      options.pastLocalTtlMs ?? LOCAL_PAST_TTL_MS,
    )
    this.reopenedPastTtlMs = Math.max(
      0,
      options.reopenedPastTtlMs ?? REOPENED_PAST_TTL_MS,
    )
    this.backgroundRefreshDebounceMs = Math.max(
      0,
      options.backgroundRefreshDebounceMs ??
        DEFAULT_BACKGROUND_REFRESH_DEBOUNCE_MS,
    )
    this.io =
      options.io ??
      createClientIO(options.client, this.homeDir, this.agyDataDir)
    this.now = options.now ?? (() => Date.now())
    this.remoteScanner = new RemotePastSessionsScanner({
      machineExec: (execOpts) => this.client.machineExec(execOpts),
      homeDir: this.homeDir,
      cooldownMs: options.pastRemoteCooldownMs,
      timeoutSec: options.pastRemoteTimeoutSec,
      now: this.now,
    })

    const loaded = loadArchiveStore(this.filePath)
    this.items = loaded.chats
    this.hidden = loaded.hidden
    if (this.items.length > 0) {
      this.publishManual()
    }
  }

  /** Decoupled hook for wiring external workspace & managed-session providers (e.g. Projects v2). */
  setPastSessionsProviders(providers: PastSessionsProviders | null): void {
    this.getExtraWorkspaces = providers?.getExtraWorkspaces
    this.getManagedProjectSessionIds = providers?.getManagedProjectSessionIds
    this.pastWorkspaceSig = ''
    if (!this.disposed && !this.paused && this.lastObservedConnected) {
      this.scheduleBackgroundRefresh()
    }
  }

  setPaused(paused: boolean): void {
    if (this.disposed) return
    this.paused = paused
    if (paused) {
      this.clearRefreshTimer()
      return
    }
    if (this.lastObservedConnected) {
      this.scheduleBackgroundRefresh()
    }
  }

  /** Lightweight snapshot observer that schedules debounced past-count refreshes on topology changes. */
  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    const connected = snapshot.connection === 'connected'
    const transitionedConnected = connected && !this.lastObservedConnected
    this.lastObservedConnected = connected
    if (!connected) {
      this.clearRefreshTimer()
      return
    }

    const workspaces = this.collectWorkspaces(snapshot)
    const connectedRemotes = [...this.connectedRemoteMachines(snapshot)]
      .sort()
      .join(',')
    const refreshSig = `${workspaces.signature}##${connectedRemotes}`
    const topologyChanged =
      transitionedConnected || refreshSig !== this.lastObservedRefreshSig
    this.lastObservedRefreshSig = refreshSig

    if (topologyChanged) {
      if (!this.paused) this.scheduleBackgroundRefresh()
      return
    }

    if (this.pastFetchedAtMs !== null) {
      this.publishPastCount(snapshot)
    }
  }

  async refreshPastChatsCount(options?: { force?: boolean }): Promise<number> {
    if (this.disposed) return 0
    await this.ensurePastChatsFresh(options?.force === true)
    if (this.disposed) return 0
    const filtered = this.filteredPastChats(this.client.getSnapshot())
    this.client.setPastChatsCount?.(filtered.length)
    return filtered.length
  }

  async listArchivedChats(): Promise<HerdrArchivedChat[]> {
    const manual = this.listManualArchivedChats()
    if (this.disposed) return manual
    await this.ensurePastChatsFresh(false)
    if (this.disposed) return manual
    const filteredPast = this.filteredPastChats(this.client.getSnapshot())
    this.client.setPastChatsCount?.(filteredPast.length)
    return [...manual, ...filteredPast]
      .sort(compareChatsNewestFirst)
      .map((item) => ({ ...item }))
  }

  async resolveArchivedSubagentTarget(archiveId: string): Promise<{
    engine: string
    binding: SessionBinding
    machine: string | null
    cwd: string
    isArchived: true
  } | null> {
    const chat = await this.findChatById(archiveId)
    if (!chat) return null
    return {
      engine: chat.engine,
      binding: resolveArchivedBinding(chat, this.homeDir, this.agyDataDir),
      machine: chat.machine,
      cwd: chat.cwd,
      isArchived: true,
    }
  }

  async archiveTerminal(address: string): Promise<HerdrArchivedChat> {
    if (this.disposed) throw new Error('Herdr archive service is disposed')
    const snapshot = this.client.getSnapshot()
    const terminal = snapshot.terminals.find((item) => item.address === address)
    if (!terminal) {
      throw new Error(`Terminal ${address} was not found`)
    }
    if (
      terminal.state === 'live' &&
      (terminal.status?.state === 'working' ||
        terminal.status?.state === 'blocked')
    ) {
      throw new Error(
        'Cannot archive an active working or blocked terminal — interrupt or resolve it first',
      )
    }

    let binding: SessionBinding | null = null
    if (this.transcriptService) {
      try {
        const resolved =
          await this.transcriptService.resolveActiveBinding(address)
        binding = resolved?.binding ?? null
      } catch {
        binding = null
      }
    }

    const identity = resolveTerminalSessionIdentity({
      terminal,
      activeBinding: binding,
    })
    const confirmed = identity && !identity.pending ? identity : null

    const engine =
      confirmed?.engine ??
      (() => {
        const detected = detectTerminalEngine(toBindingTerminal(terminal))
        return detected !== 'unknown'
          ? detected
          : (normalizeHerdrEngine(terminal.engine) ?? 'agent')
      })()
    const sessionId = confirmed?.sessionId
    const transcriptPath = confirmed?.path

    const docEntry = findHerdrDocEntry(
      terminal.address,
      terminal.machine,
      snapshot.docs,
    )
    const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
    const rawSpaceId =
      docEntry?.space.id?.trim() || terminal.labels[HERDR_SPACE_LABEL]?.trim()
    const spaceId =
      rawSpaceId && !rawSpaceId.startsWith('folder:') ? rawSpaceId : undefined
    const spaceName =
      docEntry?.space.name?.trim() || (cwd ? pathBasename(cwd) : undefined)
    const adapter = getHerdrEngineAdapter(engine)
    const canReopen = Boolean(sessionId && adapter?.buildResumeArgv)

    const chat: HerdrArchivedChat = {
      id: `arch-${randomUUID()}`,
      title: displayTitleOf(terminal, snapshot),
      engine,
      machine: terminal.machine,
      cwd,
      ...(spaceId ? { spaceId } : {}),
      ...(spaceName ? { spaceName } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      terminalAddress: terminal.address,
      archivedAt: Math.round(this.now()),
      canReopen,
      source: 'archived',
    }

    if (terminal.state === 'live') {
      try {
        await this.client.kill(address)
      } catch {
        // Terminal may already have exited while archiving.
      }
    }
    try {
      await this.client.rm(address)
    } catch {
      // Terminal may already have been removed.
    }

    const next = this.items.filter((existing) => {
      if (
        chat.sessionId &&
        existing.sessionId === chat.sessionId &&
        existing.engine === chat.engine &&
        existing.machine === chat.machine
      ) {
        this.previewCache.delete(existing.id)
        return false
      }
      return true
    })
    next.unshift(chat)
    if (next.length > MAX_ARCHIVED_CHATS) {
      for (const dropped of next.splice(MAX_ARCHIVED_CHATS)) {
        this.previewCache.delete(dropped.id)
      }
    }
    this.items = next

    if (chat.sessionId) {
      const key = pastSessionKey(chat.machine, chat.engine, chat.sessionId)
      this.hidden = this.hidden.filter((item) => item !== key)
      this.reopenedPast.delete(key)
    }

    this.persist()
    this.publishManual()
    this.publishPastCount()
    return { ...chat }
  }

  private notFoundTranscript(archiveId: string): HerdrTranscriptState<Message> {
    return {
      ...unboundTranscriptState(`archived:${archiveId}`, 'not_found'),
      error: 'Archived chat not found',
    }
  }

  async getArchivedTranscript(
    archiveId: string,
  ): Promise<HerdrTranscriptState<Message>> {
    const chat = await this.findChatById(archiveId)
    if (!chat) return this.notFoundTranscript(archiveId)
    const binding = resolveArchivedBinding(chat, this.homeDir, this.agyDataDir)
    const synthetic = makeSyntheticArchivedTerminal(chat)
    if (binding.kind === 'unbound') {
      return {
        terminal: synthetic.address,
        binding,
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }
    }
    const loaded = await loadTranscriptForBinding({
      terminal: synthetic,
      binding,
      manualKey: null,
      io: this.io,
      fetchVelaMessages: this.fetchVelaMessages,
      getSessionTitle: () => chat.title,
    })
    this.cachePreview(archiveId, loaded.entry)
    return loaded.state
  }

  async loadEarlierArchivedTranscript(
    archiveId: string,
  ): Promise<HerdrTranscriptState<Message>> {
    const chat = await this.findChatById(archiveId)
    if (!chat) return this.notFoundTranscript(archiveId)
    const cached = this.previewCache.get(archiveId)
    if (!cached) {
      return this.getArchivedTranscript(archiveId)
    }
    const synthetic = makeSyntheticArchivedTerminal(chat)
    const result = await executeLoadEarlier({
      address: synthetic.address,
      cached,
      terminal: synthetic,
      io: this.io,
      fetchVelaMessages: this.fetchVelaMessages,
      isDisposed: () => this.disposed,
      getCurrent: () => this.previewCache.get(archiveId),
    })
    if (result.committed && result.entry) {
      this.cachePreview(archiveId, result.entry)
    }
    return result.state
  }

  async reopenArchivedChat(
    archiveId: string,
  ): Promise<HerdrResumeTerminalResult> {
    if (this.disposed) return { resumed: false, reason: 'not_found' }
    const chat = await this.findChatById(archiveId)
    if (!chat) return { resumed: false, reason: 'not_found' }
    if (!chat.canReopen || !chat.sessionId) {
      return { resumed: false, reason: 'no_session' }
    }

    const synthetic = makeSyntheticArchivedTerminal(chat)
    const resumeClient: ResumeTerminalClient = {
      getSnapshot: (): HerdrSnapshot => {
        const snap = this.client.getSnapshot()
        return {
          ...snap,
          terminals: [...snap.terminals, synthetic],
        }
      },
      run: (input) => this.client.run(input),
      get: (terminal) => this.client.get(terminal),
      label: (terminal, labels) => this.client.label(terminal, labels),
      machineExec: (opts) => this.client.machineExec(opts),
    }

    const result = await resumeHerdrTerminal(resumeClient, synthetic.address, {
      transcriptService: this.transcriptService,
      getSettings: this.getSettings,
      launchOptions: this.launchOptions,
    })

    if (result.resumed) {
      this.reopenedPast.set(
        pastSessionKey(chat.machine, chat.engine, chat.sessionId),
        this.now(),
      )
      this.previewCache.delete(archiveId)
      if (isPastChatId(archiveId)) {
        this.pastChats = this.pastChats.filter((item) => item.id !== archiveId)
        this.publishPastCount()
      } else {
        this.removeManualItem(archiveId)
        this.publishPastCount()
      }
    }
    return result
  }

  async forgetArchivedChat(archiveId: string): Promise<boolean> {
    if (this.disposed) return false
    const manualIdx = this.items.findIndex((item) => item.id === archiveId)
    if (manualIdx >= 0) {
      const removed = this.items[manualIdx]!
      if (removed.sessionId) {
        this.addHiddenKey(
          pastSessionKey(removed.machine, removed.engine, removed.sessionId),
        )
      }
      this.removeManualItem(archiveId)
      this.publishPastCount()
      return true
    }

    if (!isPastChatId(archiveId)) return false
    const past = await this.findChatById(archiveId)
    if (!past?.sessionId) return false

    this.addHiddenKey(pastSessionKey(past.machine, past.engine, past.sessionId))
    this.pastChats = this.pastChats.filter((item) => item.id !== archiveId)
    this.previewCache.delete(archiveId)
    this.persist()
    this.publishPastCount()
    return true
  }

  dispose(): void {
    this.disposed = true
    this.clearRefreshTimer()
    this.previewCache.clear()
    this.pastChats = []
    this.reopenedPast.clear()
    this.remoteScanner.clear()
  }

  private listManualArchivedChats(): HerdrArchivedChat[] {
    return this.items.map((item) => ({ ...item, source: 'archived' }))
  }

  private addHiddenKey(key: string): void {
    if (this.hidden.includes(key)) return
    this.hidden = [key, ...this.hidden].slice(0, MAX_HIDDEN_PAST_CHATS)
  }

  private removeManualItem(archiveId: string): boolean {
    const idx = this.items.findIndex((item) => item.id === archiveId)
    if (idx < 0) return false
    this.items = [...this.items.slice(0, idx), ...this.items.slice(idx + 1)]
    this.previewCache.delete(archiveId)
    this.persist()
    this.publishManual()
    return true
  }

  private async findChatById(
    archiveId: string,
  ): Promise<HerdrArchivedChat | undefined> {
    const manual = this.items.find((item) => item.id === archiveId)
    if (manual) return manual
    if (!isPastChatId(archiveId)) return undefined

    const existing = this.filteredPastChats(this.client.getSnapshot()).find(
      (item) => item.id === archiveId,
    )
    if (existing) return existing
    if (this.pastFetchedAtMs !== null) return undefined

    await this.ensurePastChatsFresh(false)
    if (this.disposed) return undefined
    return this.filteredPastChats(this.client.getSnapshot()).find(
      (item) => item.id === archiveId,
    )
  }

  private collectWorkspaces(snapshot: HerdrSnapshot) {
    return collectKnownWorkspaces({
      snapshot,
      manualChats: this.items,
      extraWorkspaces: this.getExtraWorkspaces?.(),
      homeDir: this.homeDir,
      velaAgentDir: this.velaAgentDir,
    })
  }

  private connectedRemoteMachines(snapshot: HerdrSnapshot): Set<string> {
    const out = new Set<string>()
    for (const machine of snapshot.machines) {
      if (machine.state === 'connected' && machine.name) {
        out.add(machine.name)
      }
    }
    return out
  }

  private filteredPastChats(snapshot: HerdrSnapshot): HerdrArchivedChat[] {
    const excluded = collectExcludedSessionKeys({
      snapshot,
      manualChats: this.items,
      hidden: this.hidden,
      reopenedPast: this.reopenedPast,
      nowMs: this.now(),
      reopenedTtlMs: this.reopenedPastTtlMs,
      getCachedBinding: (address) =>
        this.transcriptService?.getCachedBinding?.(address) ?? null,
      getManagedProjectSessionIds: this.getManagedProjectSessionIds,
    })
    return this.pastChats.filter((chat) => !isSessionExcluded(chat, excluded))
  }

  private async ensurePastChatsFresh(
    force: boolean,
  ): Promise<HerdrArchivedChat[]> {
    const snapshot = this.client.getSnapshot()
    const workspaces = this.collectWorkspaces(snapshot)
    const nowMs = this.now()
    const cacheValid =
      !force &&
      this.pastFetchedAtMs !== null &&
      nowMs - this.pastFetchedAtMs < this.pastLocalTtlMs &&
      this.pastWorkspaceSig === workspaces.signature
    if (cacheValid) return this.pastChats

    if (this.refreshPromise) return this.refreshPromise
    const run = async (): Promise<HerdrArchivedChat[]> => {
      const localSessions = discoverLocalPastSessions({
        workspaces: workspaces.local,
        homeDir: this.homeDir,
        agyDataDir: this.agyDataDir,
        velaAgentDir: this.velaAgentDir,
        env: this.env,
        nowMs,
      })
      const remoteSessions = await this.remoteScanner.discoverAll(
        workspaces.remoteByMachine,
        this.connectedRemoteMachines(snapshot),
        { force, isDisposed: () => this.disposed },
      )
      if (this.disposed) return []

      const byId = new Map<string, HerdrArchivedChat>()
      for (const session of [...localSessions, ...remoteSessions]) {
        const chat = toPastArchivedChat(session)
        const prev = byId.get(chat.id)
        if (!prev || chat.archivedAt > prev.archivedAt) {
          byId.set(chat.id, chat)
        }
      }
      const merged = [...byId.values()].sort(compareChatsNewestFirst)
      this.pastChats = merged
      this.pastFetchedAtMs = this.now()
      this.pastWorkspaceSig = workspaces.signature
      return merged
    }
    const task = run().finally(() => {
      if (this.refreshPromise === task) {
        this.refreshPromise = null
      }
    })
    this.refreshPromise = task
    return task
  }

  private scheduleBackgroundRefresh(): void {
    if (this.disposed || this.paused) return
    this.clearRefreshTimer()
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      if (this.disposed || this.paused) return
      void this.refreshPastChatsCount({ force: false }).catch(() => {})
    }, this.backgroundRefreshDebounceMs)
    this.refreshTimer.unref?.()
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = undefined
    }
  }

  private cachePreview(archiveId: string, entry: TranscriptCacheEntry): void {
    this.previewCache.delete(archiveId)
    this.previewCache.set(archiveId, entry)
    while (this.previewCache.size > MAX_PREVIEW_CACHE) {
      const oldest = this.previewCache.keys().next().value
      if (oldest === undefined) break
      this.previewCache.delete(oldest)
    }
  }

  private persist(): void {
    try {
      writeArchiveStoreAtomic(this.filePath, {
        chats: this.items,
        hidden: this.hidden,
      })
    } catch (error) {
      console.error(
        `Could not persist archived chats at ${this.filePath}:`,
        error,
      )
    }
  }

  private publishManual(): void {
    if (this.disposed) return
    this.client.setArchivedChats(this.listManualArchivedChats())
  }

  private publishPastCount(snapshot?: HerdrSnapshot): void {
    if (this.disposed) return
    const filtered = this.filteredPastChats(
      snapshot ?? this.client.getSnapshot(),
    )
    this.client.setPastChatsCount?.(filtered.length)
  }
}
