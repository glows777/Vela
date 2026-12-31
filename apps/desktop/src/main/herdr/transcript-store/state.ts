/**
 * Canonical transcript state projection, binding signatures, line buffer store,
 * and Agy truncated-line hydration helpers shared by `transcript-watch.ts`,
 * `transcript-tail.ts`, `transcript-load.ts`, and `transcript-service.ts`.
 * Strictly Electron-free.
 */

import type { Message } from '../../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrContextUsage,
  type HerdrTerminal,
  type HerdrTranscriptBinding,
  type HerdrTranscriptState,
} from '../../../shared/herdr.ts'
import { withCanonicalTurns } from '../../../shared/herdr-projectors/turn-merge.ts'
import { reconcileMessagesById } from '../../../shared/message-equal.ts'
import type {
  EngineParseResult,
  FileSessionBinding,
  IndexedLine,
  ManualBinding,
  ParsedTranscript,
  SessionBinding,
  TranscriptIO,
} from '../parsers/types.ts'
import { hydrateLocalAgyTruncatedLines } from '../transcript-byte-io.ts'
import { hydrateAgyLines } from '../transcript-line-io.ts'
import { resolveDefaultTranscriptIdMode } from './addressing.ts'
import { toBindingTerminal } from './io.ts'
import type { TranscriptIdMode } from './types.ts'

export { type TranscriptIdMode, toBindingTerminal }

export type ResolvedActiveBinding = {
  terminal: HerdrTerminal
  binding: SessionBinding
  homeDir: string
  agyDataDir?: string
  idMode?: TranscriptIdMode
}

const LEADING_TITLE_SPINNER_RE = /^[\u2800-\u28ff✳✻✽✶✢·•⏳\s]+/

function normalizeBindingTitle(raw: string | undefined): string | null {
  if (!raw) return null
  const stripped = raw.replace(LEADING_TITLE_SPINNER_RE, '').trim()
  return stripped || null
}

function toPublicBinding(binding: SessionBinding): HerdrTranscriptBinding {
  if (binding.kind === 'file') {
    return {
      kind: 'file',
      engine: binding.engine,
      sessionId: binding.sessionId,
      source: binding.source,
    }
  }
  return binding
}

function pickTranscriptMeta(source?: {
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
}): {
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
} {
  if (!source) return {}
  return {
    ...(source.model ? { model: source.model } : {}),
    ...(source.effort ? { effort: source.effort } : {}),
    ...(source.permissionMode ? { permissionMode: source.permissionMode } : {}),
    ...(source.contextUsage ? { contextUsage: source.contextUsage } : {}),
  }
}

export function unboundTranscriptState(
  address: string,
  reason: string,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns({
    terminal: address,
    binding: { kind: 'unbound', engine: 'unknown', reason },
    messages: [],
    hasEarlier: false,
    totalLines: 0,
  })
}

export function emptyBindingState(
  address: string,
  binding: SessionBinding,
  error?: string,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns({
    terminal: address,
    binding: toPublicBinding(binding),
    messages: [],
    hasEarlier: false,
    totalLines: 0,
    ...(error ? { error } : {}),
  })
}

export function failedBindingState(
  address: string,
  binding: SessionBinding,
  cached: HerdrTranscriptState<Message> | undefined,
  error: unknown,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns({
    terminal: address,
    binding: toPublicBinding(binding),
    messages: cached?.messages ?? [],
    ...pickTranscriptMeta(cached),
    ...(cached?.sessionTitle ? { sessionTitle: cached.sessionTitle } : {}),
    hasEarlier: cached?.hasEarlier ?? false,
    totalLines: cached?.totalLines ?? 0,
    error: error instanceof Error ? error.message : String(error),
  })
}

export function parsedToTranscriptState(
  address: string,
  binding: SessionBinding,
  parsed: {
    messages: Message[]
    model?: string
    effort?: string
    permissionMode?: string
    contextUsage?: HerdrContextUsage
    hasEarlier: boolean
    totalLines: number
  },
  workspaceCwd?: string,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns(
    {
      terminal: address,
      binding: toPublicBinding(binding),
      messages: parsed.messages,
      ...pickTranscriptMeta(parsed),
      hasEarlier: parsed.hasEarlier,
      totalLines: parsed.totalLines,
    },
    workspaceCwd ? { workspaceCwd } : undefined,
  )
}

export function bindingKeyOf(binding: SessionBinding): string {
  if (binding.kind === 'file') {
    return `file:${binding.engine}:${binding.sessionId}:${binding.path}:${binding.source}`
  }
  if (binding.kind === 'vela-rpc') {
    return `vela:${binding.sessionId}:${binding.source}`
  }
  if (binding.kind === 'pending') {
    return `pending:${binding.engine}:${binding.sessionId ?? ''}:${binding.reason}`
  }
  return `unbound:${binding.engine}:${binding.reason}`
}

export function manualBindingKeyOf(
  manual: ManualBinding | undefined,
): string | null {
  return manual
    ? `${manual.engine}:${manual.sessionId}:${manual.path ?? ''}`
    : null
}

export function buildResolvedActiveBinding(
  terminal: HerdrTerminal,
  binding: SessionBinding,
  cached:
    | { bindingKey: string; reader?: { getIdMode(): TranscriptIdMode } }
    | undefined,
  io: Pick<TranscriptIO, 'homeDir' | 'agyDataDir' | 'isLocal'>,
): ResolvedActiveBinding {
  let idMode: TranscriptIdMode | undefined
  if (binding.kind === 'file') {
    idMode = resolveDefaultTranscriptIdMode({
      isLocal: io.isLocal(terminal.machine),
      path: binding.path,
    })
    if (cached?.reader && cached.bindingKey === bindingKeyOf(binding)) {
      idMode = cached.reader.getIdMode()
    }
  }
  return {
    terminal,
    binding,
    homeDir: io.homeDir,
    ...(io.agyDataDir ? { agyDataDir: io.agyDataDir } : {}),
    ...(idMode ? { idMode } : {}),
  }
}

export function terminalBindingSignature(terminal: HerdrTerminal): string {
  const fg = terminal.foreground
  return JSON.stringify([
    terminal.machine,
    terminal.cwd,
    terminal.state,
    terminal.engine ?? null,
    terminal.pid ?? null,
    fg?.pid ?? null,
    fg?.name ?? null,
    fg?.cwd ?? null,
    terminal.status?.app ?? null,
    normalizeBindingTitle(terminal.title),
    normalizeBindingTitle(terminal.status?.title),
    terminal.labels['vela.session'] ?? null,
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] ?? null,
    terminal.labels['alma.session'] ?? null,
    terminal.labels['pi.session_file'] ?? null,
    terminal.labels['herdr.resume'] ?? null,
    terminal.labels['hc.resume'] ?? null,
    terminal.labels['vela.keep_resume'] ?? null,
    terminal.records?.['7577']?.msg ?? null,
  ])
}

export function stateSignature(state: HerdrTranscriptState<Message>): string {
  const last = state.messages.at(-1)
  return JSON.stringify([
    state.binding,
    state.model ?? null,
    state.sessionTitle ?? null,
    state.effort ?? null,
    state.permissionMode ?? null,
    state.contextUsage?.usedTokens ?? null,
    state.contextUsage?.maxTokens ?? null,
    state.contextUsage?.percent ?? null,
    state.hasEarlier,
    state.totalLines,
    state.messages.length,
    last?.id ?? null,
    last?.text.length ?? 0,
    last?.tools?.length ?? 0,
    last?.tools?.at(-1)?.status ?? null,
    state.error ?? null,
  ])
}

export function isReusableTranscriptCache(
  terminal: HerdrTerminal | undefined,
  cached:
    | {
        binding: SessionBinding
        bindingSig: string
        manualKey: string | null
        state: HerdrTranscriptState<Message>
      }
    | undefined,
  manual: ManualBinding | undefined,
): boolean {
  return Boolean(
    terminal &&
      cached &&
      cached.binding.kind !== 'unbound' &&
      cached.binding.kind !== 'pending' &&
      !cached.state.error &&
      cached.bindingSig === terminalBindingSignature(terminal) &&
      cached.manualKey === manualBindingKeyOf(manual),
  )
}

/**
 * Ordered sparse line store with O(1) append fast path and Agy hydration raw-line
 * tracking, shared by `createTranscriptTailReader`.
 */
export class TranscriptLineBuffer {
  private readonly lineStore = new Map<number, IndexedLine>()
  readonly hydrated = new Set<number>()
  private readonly hydratedRawLines = new Map<number, string>()
  private sortedLines: IndexedLine[] | null = null
  private lastSortedLineNumber = 0

  store(lineNumber: number, text: string): boolean {
    const existing = this.lineStore.get(lineNumber)
    if (existing && existing.text === text) return false
    const entry: IndexedLine = { lineNumber, text }
    this.lineStore.set(lineNumber, entry)
    if (this.sortedLines !== null) {
      if (lineNumber > this.lastSortedLineNumber) {
        this.sortedLines.push(entry)
        this.lastSortedLineNumber = lineNumber
      } else {
        this.sortedLines = null
      }
    }
    return true
  }

  storeHydrated(lineNumber: number, fullText: string): boolean {
    const prevRaw = this.lineStore.get(lineNumber)?.text
    if (prevRaw !== undefined && !this.hydratedRawLines.has(lineNumber)) {
      this.hydratedRawLines.set(lineNumber, prevRaw)
    }
    return this.store(lineNumber, fullText)
  }

  get(lineNumber: number): string | undefined {
    return this.lineStore.get(lineNumber)?.text
  }

  getOverlapExpected(lineNumber: number): string | undefined {
    return (
      this.hydratedRawLines.get(lineNumber) ??
      this.lineStore.get(lineNumber)?.text
    )
  }

  ordered(): IndexedLine[] {
    if (this.sortedLines !== null) return this.sortedLines
    const ordered = [...this.lineStore.values()].sort(
      (a, b) => a.lineNumber - b.lineNumber,
    )
    this.sortedLines = ordered
    this.lastSortedLineNumber =
      ordered.length > 0 ? ordered[ordered.length - 1]!.lineNumber : 0
    return ordered
  }

  clear(): void {
    this.lineStore.clear()
    this.hydrated.clear()
    this.hydratedRawLines.clear()
    this.sortedLines = null
    this.lastSortedLineNumber = 0
  }
}

/**
 * Hydrates truncated Agy compact log lines from `transcript_full.jsonl` in
 * either line-indexed (`file.read`) or local byte-window (`O_NOFOLLOW` tail) mode.
 */
async function hydrateTruncatedAgyLines(input: {
  mode: 'line' | 'byte'
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  truncatedContentLines: readonly number[]
  buffer: TranscriptLineBuffer
}): Promise<boolean> {
  const { mode, binding, on, io, truncatedContentLines, buffer } = input
  if (truncatedContentLines.length === 0) return false
  if (mode === 'line') {
    return hydrateAgyLines({
      binding,
      on,
      io,
      lineNumbers: truncatedContentLines,
      storeLine: (lineNumber, fullText) =>
        buffer.storeHydrated(lineNumber, fullText),
      hydrated: buffer.hydrated,
    })
  }
  if (binding.engine !== 'agy' || !binding.fullPath || !io.isLocal(on)) {
    return false
  }
  const neededSteps = new Map<number, number>()
  for (const lineNumber of truncatedContentLines) {
    if (buffer.hydrated.has(lineNumber)) continue
    const raw = buffer.get(lineNumber)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (
        typeof parsed.step_index === 'number' &&
        Number.isSafeInteger(parsed.step_index)
      ) {
        neededSteps.set(parsed.step_index, lineNumber)
      }
    } catch {
      // Skip malformed lines.
    }
  }
  if (neededSteps.size === 0) return false
  const fullByLine = hydrateLocalAgyTruncatedLines({
    fullPath: binding.fullPath,
    homeDir: io.homeDir,
    agyDataDir: io.agyDataDir,
    neededSteps,
  })
  let changed = false
  for (const [lineNumber, fullText] of fullByLine) {
    buffer.hydrated.add(lineNumber)
    if (buffer.store(lineNumber, fullText)) changed = true
  }
  return changed
}

/**
 * Parses `buffer.ordered()`, hydrates any truncated Agy lines, reconciles
 * stable message references against `lastMessages`, and returns the next
 * `ParsedTranscript` snapshot along with pending Agy hydration status.
 */
export async function buildParsedTranscriptSnapshot(input: {
  mode: TranscriptIdMode
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  buffer: TranscriptLineBuffer
  lastMessages: Message[]
  firstLine: number
  totalLines: number
  nextOffset: number
  parse: (lines: readonly IndexedLine[]) => EngineParseResult
}): Promise<{
  snapshot: ParsedTranscript
  messages: Message[]
  hasPendingAgyHydration: boolean
}> {
  const {
    mode,
    binding,
    on,
    io,
    buffer,
    firstLine,
    totalLines,
    nextOffset,
    parse,
  } = input
  let result = parse(buffer.ordered())
  if (result.truncatedContentLines?.length) {
    const changed = await hydrateTruncatedAgyLines({
      mode,
      binding,
      on,
      io,
      truncatedContentLines: result.truncatedContentLines,
      buffer,
    })
    if (changed) {
      result = parse(buffer.ordered())
    }
  }
  const hasPendingAgyHydration =
    mode === 'line' &&
    binding.engine === 'agy' &&
    Boolean(binding.fullPath) &&
    Boolean(
      result.truncatedContentLines?.some((num) => !buffer.hydrated.has(num)),
    )
  const messages = reconcileMessagesById(input.lastMessages, result.messages)
  const snapshot: ParsedTranscript = {
    messages,
    ...(result.model ? { model: result.model } : {}),
    ...(result.effort ? { effort: result.effort } : {}),
    ...(result.permissionMode ? { permissionMode: result.permissionMode } : {}),
    ...(result.contextUsage ? { contextUsage: result.contextUsage } : {}),
    hasEarlier: firstLine > 1 && totalLines > 0,
    firstLine,
    totalLines,
    nextOffset,
  }
  return { snapshot, messages, hasPendingAgyHydration }
}

/** Loads the trailing `pageSize` zstd lines into `buffer` and computes bounds. */
export function populateBufferFromTailLines(
  buffer: TranscriptLineBuffer,
  lines: readonly IndexedLine[],
  pageSize: number,
): { firstLine: number; totalLines: number; nextOffset: number } {
  if (lines.length === 0) {
    return { firstLine: 1, totalLines: 0, nextOffset: 1 }
  }
  const start = Math.max(1, lines.length - pageSize + 1)
  for (let i = start - 1; i < lines.length; i++) {
    buffer.store(lines[i]!.lineNumber, lines[i]!.text)
  }
  return {
    firstLine: start,
    totalLines: lines.length,
    nextOffset: lines.length + 1,
  }
}
