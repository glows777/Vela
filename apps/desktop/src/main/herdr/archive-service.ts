/**
 * Main-process Herdr Archived Chats service.
 *
 * Persists archived chat metadata atomically, closes live terminals cleanly on
 * archive, serves read-only transcript previews directly from disk/daemon RPC
 * without spawning terminals or mutating archive state, and supports one-click
 * Reopen (via `resumeHerdrTerminal`) and Forget.
 */

import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrArchivedChat,
  type HerdrResumeTerminalResult,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  displayTitleOf,
  pathBasename,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  extractCodexOsc7577RefFromTerminal,
  extractStaticSessionRef,
  toStaticResumeTarget,
} from '../../shared/herdr-resume.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrLaunchOptions } from './launch.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
  isValidSessionId,
  isValidVelaSessionId,
} from './parsers/normalize.ts'
import type { SessionBinding, TranscriptIO } from './parsers/types.ts'
import {
  type ResumeTerminalClient,
  type ResumeTerminalOptions,
  resumeHerdrTerminal,
} from './resume-terminal.ts'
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

const MAX_ARCHIVED_CHATS = 200
const MAX_PREVIEW_CACHE = 8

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
>

export type HerdrArchiveServiceOptions = {
  client: HerdrArchiveClient
  transcriptService?: Pick<
    HerdrTranscriptService,
    'resolveActiveBinding' | 'getCachedBinding'
  >
  fetchVelaMessages?: VelaMessagesFetcher
  getSettings?: ResumeTerminalOptions['getSettings']
  launchOptions?: HerdrLaunchOptions
  userDataDir?: string
  homeDir?: string
  agyDataDir?: string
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
>

function resolveArchivePath(userDataDir?: string): string {
  if (userDataDir) {
    return join(userDataDir, 'herdr-archived-chats.json')
  }
  const prefOverride = process.env.VELA_DESKTOP_PREFERENCES_PATH?.trim()
  if (prefOverride) {
    return join(dirname(prefOverride), 'herdr-archived-chats.json')
  }
  const dir = process.env.VELA_DIR ?? process.cwd()
  return join(dir, 'herdr-archived-chats.json')
}

function loadArchived(filePath: string): HerdrArchivedChat[] {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    console.error(`Could not read archived chats at ${filePath}:`, error)
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: HerdrArchivedChat[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (out.length >= MAX_ARCHIVED_CHATS) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Partial<HerdrArchivedChat>
    if (
      typeof rec.id !== 'string' ||
      !rec.id.trim() ||
      seen.has(rec.id) ||
      typeof rec.title !== 'string' ||
      typeof rec.engine !== 'string' ||
      typeof rec.cwd !== 'string' ||
      typeof rec.terminalAddress !== 'string' ||
      typeof rec.archivedAt !== 'number' ||
      !Number.isFinite(rec.archivedAt)
    ) {
      continue
    }
    seen.add(rec.id)
    out.push({
      id: rec.id,
      title: rec.title || rec.terminalAddress,
      engine: rec.engine || 'agent',
      machine: typeof rec.machine === 'string' ? rec.machine : null,
      cwd: rec.cwd,
      ...(typeof rec.spaceId === 'string' && rec.spaceId
        ? { spaceId: rec.spaceId }
        : {}),
      ...(typeof rec.spaceName === 'string' && rec.spaceName
        ? { spaceName: rec.spaceName }
        : {}),
      ...(typeof rec.sessionId === 'string' && rec.sessionId
        ? { sessionId: rec.sessionId }
        : {}),
      ...(typeof rec.transcriptPath === 'string' && rec.transcriptPath
        ? { transcriptPath: rec.transcriptPath }
        : {}),
      terminalAddress: rec.terminalAddress,
      archivedAt: Math.round(rec.archivedAt),
      canReopen: rec.canReopen === true,
    })
  }
  return out
}

function writeArchivedAtomic(
  filePath: string,
  items: readonly HerdrArchivedChat[],
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(items, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

function makeSyntheticTerminal(chat: HerdrArchivedChat): HerdrTerminal {
  const labels: Record<string, string> = {
    [HERDR_TITLE_LABEL]: chat.title,
    ...(chat.spaceId ? { [HERDR_SPACE_LABEL]: chat.spaceId } : {}),
    ...(chat.sessionId
      ? { 'vela.session': `${chat.engine}:id:${chat.sessionId}` }
      : {}),
    ...(chat.engine === 'pi' && chat.transcriptPath
      ? { 'pi.session_file': chat.transcriptPath }
      : {}),
  }
  return {
    address: `archived:${chat.id}`,
    machine: chat.machine,
    engine: chat.engine,
    name: null,
    title: chat.title,
    labels,
    argv: [chat.engine],
    cwd: chat.cwd,
    state: 'finished',
    created_ms: chat.archivedAt,
    finished_ms: chat.archivedAt,
    pid: null,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: 'archived',
    exit_code: 0,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: chat.archivedAt,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `archived:${chat.id}`,
  }
}

function resolveArchivedBinding(
  chat: HerdrArchivedChat,
  homeDir: string,
  agyDataDir?: string,
): SessionBinding {
  if (chat.engine === 'vela' && chat.sessionId) {
    if (isValidVelaSessionId(chat.sessionId)) {
      return {
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: chat.sessionId,
        source: 'label',
      }
    }
  }
  if (
    isTranscriptEngine(chat.engine) &&
    chat.sessionId &&
    chat.transcriptPath &&
    isValidSessionId(chat.sessionId)
  ) {
    try {
      const safePath = assertUnderAllowedRoot(
        chat.engine,
        chat.transcriptPath,
        homeDir,
        {
          verifyLocal: chat.machine === null,
          ...(agyDataDir ? { agyDataDir } : {}),
        },
      )
      return {
        kind: 'file',
        engine: chat.engine,
        sessionId: chat.sessionId,
        path: safePath,
        source: 'label',
      }
    } catch {
      return {
        kind: 'unbound',
        engine: chat.engine,
        reason: 'transcript_unavailable',
      }
    }
  }
  return {
    kind: 'unbound',
    engine: chat.engine,
    reason: 'transcript_unavailable',
  }
}

export class HerdrArchiveService {
  private readonly client: HerdrArchiveClient
  private readonly transcriptService?: HerdrArchiveServiceOptions['transcriptService']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly getSettings?: ResumeTerminalOptions['getSettings']
  private readonly launchOptions?: HerdrLaunchOptions
  private readonly filePath: string
  private readonly homeDir: string
  private readonly agyDataDir?: string
  private readonly io: TranscriptIO
  private readonly now: () => number
  private items: HerdrArchivedChat[]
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
    this.io =
      options.io ??
      createClientIO(options.client, this.homeDir, this.agyDataDir)
    this.now = options.now ?? (() => Date.now())
    this.items = loadArchived(this.filePath)
    if (this.items.length > 0) {
      this.publish()
    }
  }

  listArchivedChats(): HerdrArchivedChat[] {
    return this.items.map((item) => ({ ...item }))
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

    const staticRef =
      extractCodexOsc7577RefFromTerminal(terminal) ??
      toStaticResumeTarget(extractStaticSessionRef(terminal))

    let engine =
      (binding && (binding.kind === 'file' || binding.kind === 'vela-rpc')
        ? binding.engine
        : undefined) ??
      staticRef?.engine ??
      (() => {
        const detected = detectTerminalEngine(toBindingTerminal(terminal))
        return detected !== 'unknown'
          ? detected
          : (normalizeHerdrEngine(terminal.engine) ?? 'agent')
      })()

    let sessionId: string | undefined
    let transcriptPath: string | undefined
    if (binding?.kind === 'file') {
      engine = binding.engine
      sessionId = binding.sessionId
      transcriptPath = binding.path
    } else if (binding?.kind === 'vela-rpc') {
      engine = 'vela'
      sessionId = binding.sessionId
    } else if (staticRef) {
      engine = staticRef.engine
      sessionId = staticRef.sessionId
      transcriptPath = staticRef.path
    }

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
      archivedAt: this.now(),
      canReopen,
    }

    // Close the terminal before recording? Record first after kill/rm so failures stay honest.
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

    // Deduplicate prior archive entry for the same resumable session.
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
    this.persist()
    this.publish()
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
    const chat = this.items.find((item) => item.id === archiveId)
    if (!chat) return this.notFoundTranscript(archiveId)
    const binding = resolveArchivedBinding(chat, this.homeDir, this.agyDataDir)
    const synthetic = makeSyntheticTerminal(chat)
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
    const chat = this.items.find((item) => item.id === archiveId)
    if (!chat) return this.notFoundTranscript(archiveId)
    const cached = this.previewCache.get(archiveId)
    if (!cached) {
      return this.getArchivedTranscript(archiveId)
    }
    const synthetic = makeSyntheticTerminal(chat)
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
    const chat = this.items.find((item) => item.id === archiveId)
    if (!chat) return { resumed: false, reason: 'not_found' }
    if (!chat.canReopen || !chat.sessionId) {
      return { resumed: false, reason: 'no_session' }
    }

    const synthetic = makeSyntheticTerminal(chat)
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
      this.removeItem(archiveId)
    }
    return result
  }

  forgetArchivedChat(archiveId: string): boolean {
    if (this.disposed) return false
    return this.removeItem(archiveId)
  }

  dispose(): void {
    this.disposed = true
    this.previewCache.clear()
  }

  private removeItem(archiveId: string): boolean {
    const idx = this.items.findIndex((item) => item.id === archiveId)
    if (idx < 0) return false
    this.items = [...this.items.slice(0, idx), ...this.items.slice(idx + 1)]
    this.previewCache.delete(archiveId)
    this.persist()
    this.publish()
    return true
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
      writeArchivedAtomic(this.filePath, this.items)
    } catch (error) {
      console.error(
        `Could not persist archived chats at ${this.filePath}:`,
        error,
      )
    }
  }

  private publish(): void {
    if (this.disposed) return
    this.client.setArchivedChats(this.listArchivedChats())
  }
}
