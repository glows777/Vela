/**
 * Shared helpers for vertical Herdr engine adapters (flag parsing, path validation,
 * bounded file discovery, and candidate title extraction).
 */

import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, posix } from 'node:path'

export { extractArgvFlagValue } from '../../../shared/herdr-resume.ts'

import type { HerdrSlashCommand } from '../../../shared/herdr.ts'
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
import { readLocalBoundedNoFollow } from '../safe-fs.ts'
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
import type { EngineCapabilityDriver } from './engine-driver-types.ts'

const FIND_TIMEOUT_SEC = 5
const MAX_CWD_CHARS = 512
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in cwd metadata
const CWD_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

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
    if (flags.has(arg)) return true
    const eq = arg.indexOf('=')
    if (eq > 0 && flags.has(arg.slice(0, eq))) return true
  }
  return false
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

async function remoteFindFiles(
  on: string,
  relRoot: string,
  maxDepth: number,
  nameGlob: string,
  io: TranscriptIO,
): Promise<string[]> {
  const res = await io
    .exec({
      on,
      argv: [
        'find',
        relRoot,
        '-maxdepth',
        String(maxDepth),
        '-type',
        'f',
        '-name',
        nameGlob,
      ],
      timeout: FIND_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (res?.code !== 0) return []
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

async function remoteListDirEntries(
  on: string,
  relDir: string,
  io: TranscriptIO,
): Promise<string[]> {
  const res = await io
    .exec({
      on,
      argv: ['ls', '-1', '--', relDir],
      timeout: FIND_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (res?.code !== 0) return []
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !line.includes('/'))
}

const CODEX_FORK_TAIL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl(?:\.zst)?$/i

function selectPreferredUniquePath(
  engine: 'pi' | 'codex' | 'claude',
  paths: readonly string[],
): string | null {
  if (paths.length === 1) return paths[0]!
  if (engine === 'codex' && paths.length > 1) {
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
      if (idx < 0) return false
      return CODEX_FORK_TAIL_RE.test(name.slice(idx + suffix.length))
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
  if (io.isLocal(on)) {
    const root = allowedRootPath(
      engine,
      io.homeDir,
      io.agyDataDir,
      io.codexHome,
      {
        piSessionDir: io.piSessionDir,
        claudeConfigDir: io.claudeConfigDir,
      },
    )
    const hits = await walkLocalFiles(
      subDir ? join(root, subDir) : root,
      depth,
      matchesName,
    )
    const chosen = selectPreferredUniquePath(
      engine,
      hits.map((h) => h.path),
    )
    return chosen ? validateTranscriptPath(engine, chosen, on, io) : null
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
    if (fromLook.hit) {
      return fromLook.path
        ? validateTranscriptPath(engine, fromLook.path, on, io)
        : null
    }
  }
  const rel = subDir
    ? `${allowedRootRelative(engine)}/${subDir}`
    : allowedRootRelative(engine)
  if (!isCodex && subDir) {
    const names = await remoteListDirEntries(on, rel, io)
    const hits = names.filter(matchesName).map((name) => `${rel}/${name}`)
    return hits.length === 1
      ? validateTranscriptPath(engine, hits[0]!, on, io)
      : null
  }
  const glob = isCodexForkPrefix
    ? `rollout-*${suffix}*.jsonl`
    : isCodex
      ? `rollout-*${codexStemSuffix}.jsonl`
      : isClaude
        ? suffix
        : `*${suffix}`
  let rawHits = await remoteFindFiles(on, rel, depth, glob, io)
  let hits = rawHits.filter((hit) => matchesName(posix.basename(hit)))
  if (isCodex && hits.length === 0) {
    rawHits = await remoteFindFiles(on, rel, depth, `${glob}.zst`, io)
    hits = rawHits.filter((hit) => matchesName(posix.basename(hit)))
  }
  const chosen = selectPreferredUniquePath(engine, hits)
  return chosen ? validateTranscriptPath(engine, chosen, on, io) : null
}

function sanitizeCandidateCwd(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.length > MAX_CWD_CHARS ||
    !trimmed.startsWith('/') ||
    CWD_CONTROL_CHARS_RE.test(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

function extractCwdFromJsonlHead(
  engine: TranscriptEngine,
  headText: string,
): string | undefined {
  if (engine === 'agy') return undefined
  for (const line of headText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (!rec) continue
    if (engine === 'codex') {
      if (rec.type === 'session_meta') {
        const cwd = sanitizeCandidateCwd(asRecord(rec.payload)?.cwd)
        if (cwd) return cwd
      }
      continue
    }
    if (engine === 'pi') {
      if (rec.type === 'session') {
        const cwd = sanitizeCandidateCwd(rec.cwd)
        if (cwd) return cwd
      }
      continue
    }
    const cwd = sanitizeCandidateCwd(rec.cwd)
    if (cwd) return cwd
  }
  return undefined
}

export async function listEngineFileCandidates(input: {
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
  const recordCandidate = (item: {
    sessionId: string
    path: string
    updatedAtMs?: number
  }) => {
    const existing = bySession.get(item.sessionId)
    if (!existing) {
      bySession.set(item.sessionId, item)
      return
    }
    const existingZst = isZstdTranscriptPath(existing.path)
    const itemZst = isZstdTranscriptPath(item.path)
    if (existingZst && !itemZst) {
      bySession.set(item.sessionId, item)
    } else if (
      existingZst === itemZst &&
      (item.updatedAtMs ?? 0) > (existing.updatedAtMs ?? 0)
    ) {
      bySession.set(item.sessionId, item)
    }
  }

  if (io.isLocal(on)) {
    const root = allowedRootPath(
      engine,
      io.homeDir,
      io.agyDataDir,
      io.codexHome,
      {
        piSessionDir: io.piSessionDir,
        claudeConfigDir: io.claudeConfigDir,
      },
    )
    for (const file of await walkLocalFiles(root, depth, localFilter)) {
      const abs = validateTranscriptPath(engine, file.path, on, io)
      const sessionId = abs ? idFromPath(abs) : null
      if (abs && sessionId) {
        recordCandidate({ sessionId, path: abs, updatedAtMs: file.mtimeMs })
      }
    }
  } else if (on !== null) {
    for (const hit of await remoteFindFiles(
      on,
      allowedRootRelative(engine),
      depth,
      remoteGlob,
      io,
    )) {
      if (!localFilter(posix.basename(hit))) continue
      const abs = validateTranscriptPath(engine, hit, on, io)
      const sessionId = abs ? idFromPath(abs) : null
      if (abs && sessionId) {
        recordCandidate({
          sessionId,
          path: boundTranscriptPath(abs, on, io),
        })
      }
    }
  }

  const raw = [...bySession.values()]
  if (io.isLocal(on)) {
    raw.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
  } else {
    raw.sort((a, b) => b.path.localeCompare(a.path))
  }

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
        .resolveTitle({
          binding,
          on,
          io,
        })
        .catch(() => undefined)
      let head: string | null = null
      if (!extractedTitle || engine !== 'agy') {
        if (isZstdTranscriptPath(item.path)) {
          head = (
            await readTranscriptHeadAndTail({
              engine,
              filePath: item.path,
              on,
              io,
              headBytes: 16 * 1024,
              remoteHeadLines: 6,
            }).catch(() => ({ head: null }))
          ).head
        } else if (io.isLocal(on)) {
          head = readLocalBoundedNoFollow(item.path, 16 * 1024)
        } else {
          const res = await io
            .readLines({ on, path: item.path, offset: 1, limit: 6 })
            .catch(() => null)
          head = res && res.last >= res.first ? res.text : null
        }
      }
      const title =
        extractedTitle ??
        (head ? driver.title.extractFromHead(head) : undefined)
      const cwd = head ? extractCwdFromJsonlHead(engine, head) : undefined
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

export function commandScanSpec(
  baseDir: string,
  segments: readonly string[],
  kind: 'markdown' | 'skills',
): {
  readonly baseDir: string
  readonly segments: readonly string[]
  readonly kind: 'markdown' | 'skills'
} {
  return { baseDir, segments, kind }
}

export function builtinCommand(
  name: string,
  description: string,
  opensTerminal = false,
): HerdrSlashCommand {
  return {
    name,
    description,
    source: 'builtin',
    ...(opensTerminal ? { opensTerminal: true } : {}),
  }
}

/** Shared claim collection for adapters with a P2 live proof and P4 argv hint. */
export async function collectLiveAndArgvClaims(input: {
  readonly phase?: 'live' | 'fallback' | 'all'
  readonly isLive: boolean
  readonly probePid: number | null
  readonly collectLive: (pid: number) => Promise<IdentityClaim | null>
  readonly collectArgv: () => Promise<IdentityClaim | null>
}): Promise<IdentityClaim[]> {
  const phase = input.phase ?? 'all'
  const claims: IdentityClaim[] = []
  let hasConfirmedLive = false

  if (
    (phase === 'all' || phase === 'live') &&
    input.isLive &&
    typeof input.probePid === 'number' &&
    Number.isInteger(input.probePid) &&
    input.probePid > 0
  ) {
    const liveClaim = await input.collectLive(input.probePid)
    if (liveClaim) {
      claims.push(liveClaim)
      if (!liveClaim.pending) hasConfirmedLive = true
    }
  }

  if ((phase === 'all' || phase === 'fallback') && !hasConfirmedLive) {
    const argvClaim = await input.collectArgv()
    if (argvClaim) claims.push(argvClaim)
  }

  return claims
}

/**
 * Resolves a single adapter's factual `IdentityClaim`s through the canonical
 * `resolveSessionIdentity` arbiter so adapters never implement divergent priority logic.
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
    readonly id: string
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
