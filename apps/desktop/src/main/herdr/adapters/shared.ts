/**
 * Shared helpers for vertical Herdr engine adapters (flag parsing, path validation,
 * bounded file discovery, and candidate title extraction).
 */

import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, posix } from 'node:path'

export { extractArgvFlagValue } from '../../../shared/herdr-resume.ts'

import type {
  HerdrOngoingState,
  HerdrSlashCommand,
} from '../../../shared/herdr.ts'
import {
  allowedRootPath,
  allowedRootRelative,
  asRecord,
  assertUnderAllowedRoot,
  toHomeRelative,
} from '../parsers/normalize.ts'
import type {
  FileSessionBinding,
  PendingSessionBinding,
  SessionBinding,
  SessionCandidate,
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'
import {
  lookupRemoteUniqueEngineFile,
  type RemoteMachineLook,
} from '../remote-look.ts'
import {
  type IdentityClaim,
  identityToSessionBinding,
  resolveSessionIdentity,
} from '../session-identity.ts'
import {
  isTranscriptFilePath,
  isZstdTranscriptPath,
  stripTranscriptExtension,
} from '../transcript-store/addressing.ts'
import { readTranscriptHeadAndTail } from '../transcript-store/io.ts'
import type {
  EngineCapabilityDriver,
  HerdrEngineId,
} from './engine-driver-types.ts'

const FIND_TIMEOUT_SEC = 5
const MAX_CWD_CHARS = 512
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in cwd metadata
const CWD_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const CODEX_FORK_TAIL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl(?:\.zst)?$/i

export const boundTranscriptPath = (
  abs: string,
  on: string | null,
  io: TranscriptIO,
): string => (io.isLocal(on) ? abs : toHomeRelative(abs, io.homeDir))

export function validateTranscriptPath(
  engine: TranscriptEngine,
  target: string,
  on: string | null,
  io: TranscriptIO,
): string | null {
  try {
    const isLocal = io.isLocal(on)
    return assertUnderAllowedRoot(engine, target, io.homeDir, {
      agyDataDir: isLocal ? io.agyDataDir : undefined,
      codexHome: isLocal ? io.codexHome : undefined,
      piSessionDir: isLocal ? io.piSessionDir : undefined,
      claudeConfigDir: isLocal ? io.claudeConfigDir : undefined,
      verifyLocal: isLocal,
    })
  } catch {
    return null
  }
}

export function makeFileBinding(
  engine: TranscriptEngine,
  sessionId: string,
  abs: string,
  source: FileSessionBinding['source'],
  on: string | null,
  io: TranscriptIO,
): FileSessionBinding {
  return {
    kind: 'file',
    engine,
    sessionId,
    path: boundTranscriptPath(abs, on, io),
    source,
  }
}

export function makePendingBinding(
  engine: string,
  sessionId?: string,
): PendingSessionBinding {
  return {
    kind: 'pending',
    engine,
    ...(sessionId ? { sessionId } : {}),
    reason: 'awaiting_transcript',
  }
}

export type EngineLaunchPrepInput = {
  readonly argv: readonly string[]
  readonly labels: Readonly<Record<string, string>>
  readonly bypassPermissions: boolean
  readonly permissionMode?: 'ask' | 'bypass'
  readonly injectHostContext?: boolean
  readonly projectContextRole?: 'main' | 'thread'
  readonly on?: string
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly piTelemetryExtensionPath?: string
  readonly telemetry?: boolean
  readonly idGenerator: () => string
}

export type EngineLaunchPrepResult = {
  readonly argv: string[]
  readonly labels: Record<string, string>
}

export function hasFlagBeforeDoubleDash(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    const eq = arg.indexOf('=')
    if (flags.has(arg) || (eq > 0 && flags.has(arg.slice(0, eq)))) return true
  }
  return false
}

function resolveLocalRoot(engine: TranscriptEngine, io: TranscriptIO): string {
  return allowedRootPath(engine, io.homeDir, io.agyDataDir, io.codexHome, {
    piSessionDir: io.piSessionDir,
    claudeConfigDir: io.claudeConfigDir,
  })
}

async function walkLocalFiles(
  root: string,
  maxDepth: number,
  match: (name: string) => boolean,
): Promise<{ path: string; mtimeMs: number }[]> {
  const out: { path: string; mtimeMs: number }[] = []
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory() && depth < maxDepth) {
        await visit(full, depth + 1)
      } else if (entry.isFile() && match(entry.name)) {
        const info = await stat(full).catch(() => null)
        if (info?.isFile()) out.push({ path: full, mtimeMs: info.mtimeMs })
      }
    }
  }
  await visit(root, 1)
  return out
}

async function runRemoteLines(
  on: string,
  argv: string[],
  io: TranscriptIO,
): Promise<string[]> {
  const res = await io
    .exec({ on, argv, timeout: FIND_TIMEOUT_SEC })
    .catch(() => null)
  if (res?.code !== 0) return []
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function remoteFindFiles(
  on: string,
  relRoot: string,
  maxDepth: number,
  nameGlob: string,
  io: TranscriptIO,
): Promise<string[]> {
  return runRemoteLines(
    on,
    [
      'find',
      relRoot,
      '-maxdepth',
      String(maxDepth),
      '-type',
      'f',
      '-name',
      nameGlob,
    ],
    io,
  )
}

function selectPreferredUniquePath(
  preferUncompressed: boolean,
  paths: readonly string[],
): string | null {
  if (paths.length === 1) return paths[0]!
  if (preferUncompressed && paths.length > 1) {
    const uncompressed = paths.filter((p) => !isZstdTranscriptPath(p))
    if (uncompressed.length === 1) return uncompressed[0]!
  }
  return null
}

export async function findUniqueEngineFile(
  engine: 'pi' | 'codex' | 'claude',
  suffix: string,
  maxDepth: number,
  on: string | null,
  io: TranscriptIO,
  subDir?: string,
  remoteLook?: RemoteMachineLook,
  sessionId?: string,
): Promise<string | null> {
  const depth = subDir ? Math.max(1, maxDepth - 1) : maxDepth
  const isCodex = engine === 'codex'
  const isClaude = engine === 'claude'
  const isCodexForkPrefix = isCodex && suffix.endsWith('_')
  const codexStemSuffix =
    isCodex && !isCodexForkPrefix ? stripTranscriptExtension(suffix) : suffix
  const matchesName = (name: string): boolean => {
    if (isClaude) return name === suffix
    if (isCodexForkPrefix) {
      if (!name.startsWith('rollout-') || !isTranscriptFilePath(name)) {
        return false
      }
      const idx = name.indexOf(suffix)
      return (
        idx >= 0 && CODEX_FORK_TAIL_RE.test(name.slice(idx + suffix.length))
      )
    }
    if (isCodex) {
      return (
        name.startsWith('rollout-') &&
        isTranscriptFilePath(name) &&
        stripTranscriptExtension(name).endsWith(codexStemSuffix)
      )
    }
    return name.endsWith(suffix)
  }

  const accept = (p: string | null) =>
    p ? validateTranscriptPath(engine, p, on, io) : null

  if (io.isLocal(on)) {
    const root = resolveLocalRoot(engine, io)
    const hits = await walkLocalFiles(
      subDir ? join(root, subDir) : root,
      depth,
      matchesName,
    )
    return accept(
      selectPreferredUniquePath(
        isCodex,
        hits.map((h) => h.path),
      ),
    )
  }
  if (on === null) return null
  if (remoteLook) {
    const fromLook = lookupRemoteUniqueEngineFile(
      remoteLook,
      engine,
      matchesName,
      subDir,
      sessionId,
    )
    if (fromLook.hit) return accept(fromLook.path)
  }
  const rel = subDir
    ? `${allowedRootRelative(engine)}/${subDir}`
    : allowedRootRelative(engine)
  if (!isCodex && subDir) {
    const names = (
      await runRemoteLines(on, ['ls', '-1', '--', rel], io)
    ).filter((line) => !line.includes('/'))
    const hits = names.filter(matchesName).map((name) => `${rel}/${name}`)
    return accept(hits.length === 1 ? hits[0]! : null)
  }
  const glob = isCodexForkPrefix
    ? `rollout-*${suffix}*.jsonl`
    : isCodex
      ? `rollout-*${codexStemSuffix}.jsonl`
      : isClaude
        ? suffix
        : `*${suffix}`
  const findFiltered = async (pattern: string) =>
    (await remoteFindFiles(on, rel, depth, pattern, io)).filter((hit) =>
      matchesName(posix.basename(hit)),
    )
  let hits = await findFiltered(glob)
  if (isCodex && hits.length === 0) hits = await findFiltered(`${glob}.zst`)
  return accept(selectPreferredUniquePath(isCodex, hits))
}

function sanitizeCandidateCwd(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed &&
    trimmed.length <= MAX_CWD_CHARS &&
    trimmed.startsWith('/') &&
    !CWD_CONTROL_CHARS_RE.test(trimmed)
    ? trimmed
    : undefined
}

function extractCwdFromJsonlHead(
  extractFromRecord: ((rec: Record<string, unknown>) => unknown) | undefined,
  headText: string,
): string | undefined {
  if (!extractFromRecord) return undefined
  for (const line of headText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = asRecord(JSON.parse(trimmed))
      const cwd = rec ? sanitizeCandidateCwd(extractFromRecord(rec)) : undefined
      if (cwd) return cwd
    } catch {
      // Ignore partial or malformed lines.
    }
  }
  return undefined
}

async function listEngineFileCandidates(input: {
  engine: TranscriptEngine
  depth: number
  localFilter: (name: string) => boolean
  remoteGlob: string
  driver: Pick<EngineCapabilityDriver, 'transcript' | 'title'>
  on: string | null
  io: TranscriptIO
  limit: number
}): Promise<SessionCandidate[]> {
  const { engine, depth, localFilter, remoteGlob, driver, on, io, limit } =
    input
  const idFromPath = driver.transcript.idFromPath
  if (limit <= 0 || !idFromPath) return []
  const bySession = new Map<
    string,
    { sessionId: string; path: string; updatedAtMs?: number }
  >()
  const ingest = (rawPath: string, updatedAtMs?: number) => {
    const abs = validateTranscriptPath(engine, rawPath, on, io)
    const sessionId = abs ? idFromPath(abs) : null
    if (!abs || !sessionId) return
    const nextPath = io.isLocal(on) ? abs : boundTranscriptPath(abs, on, io)
    const existing = bySession.get(sessionId)
    const existingZst = existing ? isZstdTranscriptPath(existing.path) : false
    const itemZst = isZstdTranscriptPath(nextPath)
    if (
      !existing ||
      (existingZst && !itemZst) ||
      (existingZst === itemZst &&
        (updatedAtMs ?? 0) > (existing.updatedAtMs ?? 0))
    ) {
      bySession.set(sessionId, {
        sessionId,
        path: nextPath,
        ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      })
    }
  }

  if (io.isLocal(on)) {
    for (const file of await walkLocalFiles(
      resolveLocalRoot(engine, io),
      depth,
      localFilter,
    )) {
      ingest(file.path, file.mtimeMs)
    }
  } else if (on !== null) {
    for (const hit of await remoteFindFiles(
      on,
      allowedRootRelative(engine),
      depth,
      remoteGlob,
      io,
    )) {
      if (localFilter(posix.basename(hit))) ingest(hit)
    }
  }

  const raw = [...bySession.values()].sort((a, b) =>
    io.isLocal(on)
      ? (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)
      : b.path.localeCompare(a.path),
  )

  return Promise.all(
    raw.slice(0, Math.min(limit, 50)).map(async (item) => {
      const binding: FileSessionBinding = {
        kind: 'file',
        engine,
        sessionId: item.sessionId,
        path: item.path,
        source: 'manual',
      }
      const extractedTitle = await driver.title
        .resolveTitle({ binding, on, io })
        .catch(() => undefined)
      const head =
        !extractedTitle || driver.transcript.extractCwdFromRecord
          ? (
              await readTranscriptHeadAndTail({
                engine,
                filePath: item.path,
                on,
                io,
                headBytes: 16 * 1024,
                remoteHeadLines: 6,
              }).catch(() => ({ head: null }))
            ).head
          : null
      const title =
        extractedTitle ??
        (head ? driver.title.extractFromHead(head) : undefined)
      const cwd = head
        ? extractCwdFromJsonlHead(driver.transcript.extractCwdFromRecord, head)
        : undefined
      return {
        engine,
        sessionId: item.sessionId,
        path: item.path,
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(item.updatedAtMs !== undefined
          ? { updatedAtMs: item.updatedAtMs }
          : {}),
      }
    }),
  )
}

export function makeFileCandidateLister(spec: {
  engine: TranscriptEngine
  depth: number
  localFilter: (name: string) => boolean
  remoteGlob: string
  driver: Pick<EngineCapabilityDriver, 'transcript' | 'title'>
}) {
  return (ctx: { on: string | null; io: TranscriptIO; limit: number }) =>
    listEngineFileCandidates({ ...spec, ...ctx })
}

export function commandScanSpec(
  baseDir: string,
  segments: readonly string[],
  kind: 'markdown' | 'skills',
) {
  return { baseDir, segments, kind }
}

export function builtinCommands(
  rows: readonly (
    | readonly [string, string]
    | readonly [string, string, true]
  )[],
): HerdrSlashCommand[] {
  return rows.map(([name, description, opensTerminal]) => ({
    name,
    description,
    source: 'builtin',
    ...(opensTerminal ? { opensTerminal: true } : {}),
  }))
}

export function fileIdentityClaim(
  tier: IdentityClaim['tier'],
  source: IdentityClaim['source'],
  bound: FileSessionBinding,
): IdentityClaim {
  return {
    engine: bound.engine,
    sessionId: bound.sessionId,
    tier,
    source,
    path: bound.path,
    ...(bound.fullPath ? { fullPath: bound.fullPath } : {}),
    binding: bound,
  }
}

export function pendingIdentityClaim(
  engine: HerdrEngineId,
  sessionId: string,
  tier: IdentityClaim['tier'],
  source: IdentityClaim['source'],
): IdentityClaim {
  return {
    engine,
    sessionId,
    tier,
    source,
    pending: true,
    binding: makePendingBinding(engine, sessionId),
  }
}

export function fileOngoingDriver<TState>(
  scanner: {
    createState(): TState
    shouldParseLine?(raw: string | Buffer, state: TState): boolean
    foldLine(state: TState, line: string, nowMs: number): void
  },
  evaluate: (state: TState, nowMs: number) => HerdrOngoingState | null,
) {
  return {
    evaluate(host: {
      readonly binding: SessionBinding | null
      readonly nowMs: number
      scanFile<S>(
        filePath: string,
        s: {
          createState(): S
          shouldParseLine?(raw: string | Buffer, state: S): boolean
          foldLine(state: S, line: string, nowMs: number): void
        },
      ): S | null
    }): HerdrOngoingState | null {
      if (host.binding?.kind !== 'file') return null
      const state = host.scanFile(host.binding.path, scanner)
      return state ? evaluate(state, host.nowMs) : null
    },
  }
}

/** Shared claim collection for adapters with a P2 live proof and P4 argv hint. */
export async function collectLiveAndArgvClaims(
  adapter: {
    argvHint?: (argv: readonly string[]) => { sessionId?: string } | null
    resolveById?: (
      sessionId: string,
      cwd: string,
      source: FileSessionBinding['source'],
      on: string | null,
      io: TranscriptIO,
      remoteLook?: RemoteMachineLook,
    ) => Promise<FileSessionBinding | null>
  },
  ctx: {
    readonly claimPhase?: 'live' | 'fallback' | 'all'
    readonly isLive: boolean
    readonly probePid: number | null
    readonly argv: readonly string[]
    readonly cwd: string
    readonly on: string | null
    readonly io: TranscriptIO
    readonly remoteLook?: RemoteMachineLook
  },
  collectLive: (pid: number) => Promise<IdentityClaim | null>,
): Promise<IdentityClaim[]> {
  const phase = ctx.claimPhase ?? 'all'
  const claims: IdentityClaim[] = []
  let hasConfirmedLive = false

  if (
    (phase === 'all' || phase === 'live') &&
    ctx.isLive &&
    typeof ctx.probePid === 'number' &&
    Number.isInteger(ctx.probePid) &&
    ctx.probePid > 0
  ) {
    const liveClaim = await collectLive(ctx.probePid)
    if (liveClaim) {
      claims.push(liveClaim)
      if (!liveClaim.pending) hasConfirmedLive = true
    }
  }

  if ((phase === 'all' || phase === 'fallback') && !hasConfirmedLive) {
    const sid = adapter.argvHint?.(ctx.argv)?.sessionId
    const bound = sid
      ? await adapter.resolveById?.(
          sid,
          ctx.cwd,
          'argv',
          ctx.on,
          ctx.io,
          ctx.remoteLook,
        )
      : null
    if (bound) claims.push(fileIdentityClaim('P4', 'launch_argv', bound))
  }
  return claims
}

/**
 * Resolves a single adapter's factual `IdentityClaim`s through the canonical
 * `resolveSessionIdentity` arbiter.
 */
export async function resolveAdapterClaimsBinding<
  TCtx extends {
    readonly terminal: { readonly labels: Readonly<Record<string, string>> }
    readonly isLive: boolean
    readonly isGuiLaunch: boolean
    readonly claimPhase?: 'live' | 'fallback' | 'all'
  },
>(
  adapter: {
    readonly id: HerdrEngineId
    collectIdentityClaims(ctx: TCtx): Promise<IdentityClaim[]>
  },
  ctx: TCtx,
  unboundReason?: string,
): Promise<SessionBinding> {
  const claims = await adapter.collectIdentityClaims({
    ...ctx,
    claimPhase: ctx.claimPhase ?? 'all',
  })
  const identity = resolveSessionIdentity(claims, {
    currentVelaSessionLabel: ctx.terminal.labels['vela.session'],
  })
  return identityToSessionBinding(identity, {
    engine: adapter.id,
    isLive: ctx.isLive,
    isGuiLaunch: ctx.isGuiLaunch,
    unboundReason,
  })
}
