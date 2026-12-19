import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, posix } from 'node:path'
import {
  HERDR_GUI_LAUNCH_LABEL,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import { findAgyPresenceLock } from './agy-lock.ts'
import {
  findCodexOpenSession,
  isStaleUncorroboratedCodexLaunch,
} from './codex-fd.ts'
import { stripAgyUserEnvelope } from './parsers/agy.ts'
import {
  allowedRootPath,
  allowedRootRelative,
  asRecord,
  assertUnderAllowedRoot,
  detectTerminalEngine,
  encodeClaudeCwd,
  encodePiCwd,
  extractTextContent,
  isTranscriptEngine,
  isValidPid,
  isValidSessionId,
  isValidVelaSessionId,
  normalizeEngine,
  readLocalFileNoFollow,
  toHomeRelative,
  UUID_RE,
} from './parsers/normalize.ts'
import type {
  BindingTerminal,
  FileSessionBinding,
  ManualBinding,
  NormalizedEngine,
  PendingSessionBinding,
  SessionBinding,
  SessionCandidate,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import { listRemoteVelaCandidates } from './vela-remote.ts'

export type LocalVelaCandidatesLister = (
  cwd: string,
  limit: number,
) => Promise<SessionCandidate[]>

const MAX_META_BYTES = 64 * 1024
const FIND_TIMEOUT_SEC = 5
const DEFAULT_LIMIT = 15
const MAX_TITLE_CHARS = 120
const AGY_LOG_SUFFIX = '.system_generated/logs/transcript.jsonl'
const AGY_PATH_RE =
  /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/
const CODEX_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

type LabelRef = {
  engine: TranscriptEngine | 'vela'
  sessionId?: string
  path?: string
}

type BindSource = FileSessionBinding['source']

const boundPath = (abs: string, on: string | null, io: TranscriptIO) =>
  io.isLocal(on) ? abs : toHomeRelative(abs, io.homeDir)

function validate(
  engine: TranscriptEngine,
  target: string,
  on: string | null,
  io: TranscriptIO,
): string | null {
  try {
    return assertUnderAllowedRoot(engine, target, io.homeDir, {
      agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
      verifyLocal: io.isLocal(on),
    })
  } catch {
    return null
  }
}

function fileBinding(
  engine: TranscriptEngine,
  sessionId: string,
  abs: string,
  source: BindSource,
  on: string | null,
  io: TranscriptIO,
): FileSessionBinding {
  return {
    kind: 'file',
    engine,
    sessionId,
    path: boundPath(abs, on, io),
    source,
  }
}

function buildAgyBinding(
  sessionId: string,
  source: BindSource,
  on: string | null,
  io: TranscriptIO,
  overridePath?: string,
): FileSessionBinding | null {
  const defaultPath =
    io.isLocal(on) && io.agyDataDir
      ? join(io.agyDataDir, 'brain', sessionId, AGY_LOG_SUFFIX)
      : `${allowedRootRelative('agy')}/${sessionId}/${AGY_LOG_SUFFIX}`
  const compactAbs = validate('agy', overridePath ?? defaultPath, on, io)
  if (!compactAbs) return null
  const fullAbs = validate(
    'agy',
    posix.join(posix.dirname(compactAbs), 'transcript_full.jsonl'),
    on,
    io,
  )
  return {
    ...fileBinding('agy', sessionId, compactAbs, source, on, io),
    ...(fullAbs ? { fullPath: boundPath(fullAbs, on, io) } : {}),
  }
}

function idFromPath(engine: TranscriptEngine, filePath: string): string | null {
  if (engine === 'agy') {
    const id = AGY_PATH_RE.exec(filePath.replaceAll('\\', '/'))?.[1]
    return id && isValidSessionId(id) ? id : null
  }
  const name = basename(filePath)
  if (!name.endsWith('.jsonl')) return null
  const stem = name.slice(0, -6)
  if (engine === 'claude') return isValidSessionId(stem) ? stem : null
  if (engine === 'pi') {
    const idx = stem.lastIndexOf('_')
    const id = idx >= 0 ? stem.slice(idx + 1) : stem
    return isValidSessionId(id) ? id : null
  }
  const uuid = CODEX_UUID_RE.exec(stem)?.[1]
  if (uuid) return uuid
  if (!stem.startsWith('rollout-')) return null
  const tail = stem.slice(stem.lastIndexOf('-') + 1)
  return isValidSessionId(tail) ? tail : null
}

async function walkLocal(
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

async function remoteFind(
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

async function remoteListDir(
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

async function findUniqueFile(
  engine: 'pi' | 'codex',
  suffix: string,
  maxDepth: number,
  on: string | null,
  io: TranscriptIO,
  subDir?: string,
): Promise<string | null> {
  const depth = subDir ? Math.max(1, maxDepth - 1) : maxDepth
  const isCodex = engine === 'codex'
  if (io.isLocal(on)) {
    const root = allowedRootPath(engine, io.homeDir)
    const hits = await walkLocal(
      subDir ? join(root, subDir) : root,
      depth,
      (name) =>
        (!isCodex || name.startsWith('rollout-')) && name.endsWith(suffix),
    )
    return hits.length === 1 ? validate(engine, hits[0]!.path, on, io) : null
  }
  if (on === null) return null
  const rel = subDir
    ? `${allowedRootRelative(engine)}/${subDir}`
    : allowedRootRelative(engine)
  if (!isCodex && subDir) {
    const names = await remoteListDir(on, rel, io)
    const hits = names
      .filter((name) => name.endsWith(suffix))
      .map((name) => `${rel}/${name}`)
    return hits.length === 1 ? validate(engine, hits[0]!, on, io) : null
  }
  const glob = isCodex ? `rollout-*${suffix}` : `*${suffix}`
  const hits = await remoteFind(on, rel, depth, glob, io)
  return hits.length === 1 ? validate(engine, hits[0]!, on, io) : null
}

async function resolveById(
  engine: TranscriptEngine,
  sessionId: string,
  cwd: string,
  source: BindSource,
  on: string | null,
  io: TranscriptIO,
): Promise<FileSessionBinding | null> {
  if (!isValidSessionId(sessionId)) return null
  if (engine === 'claude') {
    const rel = `${allowedRootRelative('claude')}/${encodeClaudeCwd(cwd)}/${sessionId}.jsonl`
    const abs = validate('claude', rel, on, io)
    return abs ? fileBinding('claude', sessionId, abs, source, on, io) : null
  }
  if (engine === 'agy') return buildAgyBinding(sessionId, source, on, io)
  if (engine === 'pi') {
    const suffix = `_${sessionId}.jsonl`
    const found =
      (await findUniqueFile('pi', suffix, 2, on, io, encodePiCwd(cwd))) ??
      (await findUniqueFile('pi', suffix, 2, on, io))
    return found ? fileBinding('pi', sessionId, found, source, on, io) : null
  }
  const found = await findUniqueFile('codex', `-${sessionId}.jsonl`, 4, on, io)
  return found ? fileBinding('codex', sessionId, found, source, on, io) : null
}

function parseLabelValue(
  raw: string,
  fallback: NormalizedEngine,
  fileOnly = false,
): LabelRef | null {
  const value = raw.trim()
  if (!value) return null
  const typed = /^([a-zA-Z0-9_-]+):(id|file):(.+)$/.exec(value)
  if (typed) {
    const engine = normalizeEngine(typed[1])
    if (engine !== 'vela' && !isTranscriptEngine(engine)) return null
    const target = typed[3]!.trim()
    if (!target || (typed[2] === 'file' && engine === 'vela')) return null
    return typed[2] === 'id'
      ? { engine, sessionId: target }
      : { engine, path: target }
  }
  const colon = /^([a-zA-Z0-9_-]+):([^:/]+)$/.exec(value)
  if (colon) {
    const engine = normalizeEngine(colon[1])
    if (engine === 'vela' || isTranscriptEngine(engine)) {
      return { engine, sessionId: colon[2]!.trim() }
    }
  }
  if (fallback !== 'vela' && !isTranscriptEngine(fallback)) return null
  if (fileOnly || (fallback !== 'vela' && value.endsWith('.jsonl'))) {
    return fallback === 'vela' ? null : { engine: fallback, path: value }
  }
  return { engine: fallback, sessionId: value }
}

function pendingBinding(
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

async function resolveRef(
  ref: LabelRef,
  cwd: string,
  source: 'manual' | 'label',
  on: string | null,
  io: TranscriptIO,
  allowPending = false,
): Promise<SessionBinding | null> {
  if (ref.engine === 'vela') {
    if (!ref.sessionId || !isValidVelaSessionId(ref.sessionId)) return null
    return {
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: ref.sessionId,
      source,
    }
  }
  if (ref.path) {
    const abs = validate(ref.engine, ref.path, on, io)
    const id = abs ? (ref.sessionId ?? idFromPath(ref.engine, abs)) : null
    if (!abs || !id || !isValidSessionId(id)) return null
    return ref.engine === 'agy'
      ? buildAgyBinding(id, source, on, io, abs)
      : fileBinding(ref.engine, id, abs, source, on, io)
  }
  if (!ref.sessionId) return null
  const found = await resolveById(
    ref.engine,
    ref.sessionId,
    cwd,
    source,
    on,
    io,
  )
  if (found) return found
  if (
    allowPending &&
    (ref.engine === 'pi' || ref.engine === 'codex') &&
    isValidSessionId(ref.sessionId)
  ) {
    return pendingBinding(ref.engine, ref.sessionId)
  }
  return null
}

async function resolveClaudePid(
  pid: number,
  on: string | null,
  io: TranscriptIO,
): Promise<FileSessionBinding | null> {
  if (!isValidPid(pid)) return null
  const rel = `.claude/sessions/${pid}.json`
  const text = io.isLocal(on)
    ? await io
        .readLocalFile(join(io.homeDir, rel), MAX_META_BYTES)
        .catch(() => null)
    : await io
        .readLines({ on, path: rel, offset: 1, limit: 200 })
        .then((res) => (res.last >= res.first ? res.text : null))
        .catch(() => null)
  if (!text || text.length > MAX_META_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const rec = asRecord(parsed)
  if (!rec || (rec.pid !== undefined && rec.pid !== pid)) return null
  if (typeof rec.sessionId !== 'string' || !isValidSessionId(rec.sessionId)) {
    return null
  }
  if (typeof rec.cwd !== 'string' || !isAbsolute(rec.cwd)) return null
  const path = `${allowedRootRelative('claude')}/${encodeClaudeCwd(rec.cwd)}/${rec.sessionId}.jsonl`
  const abs = validate('claude', path, on, io)
  return abs ? fileBinding('claude', rec.sessionId, abs, 'pid', on, io) : null
}

function flagValue(
  argv: readonly string[],
  flags: readonly string[],
): string | null {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    for (const flag of flags) {
      if (arg === flag) {
        const next = argv[i + 1]
        return next && !next.startsWith('-') ? next : null
      }
      if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1)
        return value && !value.startsWith('-') ? value : null
      }
    }
  }
  return null
}

function argvHint(
  engine: TranscriptEngine | 'vela',
  argv: readonly string[],
): { sessionId?: string; path?: string } | null {
  if (argv.length < 2) return null
  if (engine === 'vela') {
    const val = flagValue(argv, ['--session'])
    return val && isValidVelaSessionId(val) ? { sessionId: val } : null
  }
  if (engine === 'claude') {
    const val = flagValue(argv, ['--resume', '-r', '--session-id'])
    return val && isValidSessionId(val) ? { sessionId: val } : null
  }
  if (engine === 'agy') {
    const val = flagValue(argv, ['--conversation', '--resume', '-r'])
    return val && isValidSessionId(val) ? { sessionId: val } : null
  }
  if (engine === 'pi') {
    const val = flagValue(argv, ['--session', '--session-id'])
    if (!val) return null
    if (val.endsWith('.jsonl') || val.includes('/')) return { path: val }
    return isValidSessionId(val) ? { sessionId: val } : null
  }
  const val = flagValue(argv, ['--resume', '-r'])
  if (val && isValidSessionId(val)) return { sessionId: val }
  const idx = argv.indexOf('resume', 1)
  const next = idx >= 1 ? argv[idx + 1] : undefined
  return next && !next.startsWith('-') && isValidSessionId(next)
    ? { sessionId: next }
    : null
}

/**
 * Strictly resolve a terminal's bound transcript without guessing by `cwd + mtime`.
 * Priority: manual -> explicit label -> runtime proof (PID/lock/FD) -> argv hint -> pending (GUI launch) -> unbound.
 */
export async function resolveSessionBinding(input: {
  terminal: BindingTerminal
  io: TranscriptIO
  manual?: ManualBinding | null
}): Promise<SessionBinding> {
  const { terminal, io, manual } = input
  const on = terminal.machine
  const cwd = terminal.foreground?.cwd || terminal.cwd
  const engine = detectTerminalEngine(terminal)
  const isLive = (terminal.state ?? 'live') === 'live'
  const isGuiLaunch = terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1'

  if (manual) {
    return (
      (await resolveRef(manual, cwd, 'manual', on, io, false)) ?? {
        kind: 'unbound',
        engine: manual.engine,
        reason: 'invalid_manual_binding',
      }
    )
  }

  if (engine === 'shell') {
    return { kind: 'unbound', engine: 'shell', reason: 'shell_terminal' }
  }

  const labelChecks: [string | undefined, NormalizedEngine, boolean][] = [
    [terminal.labels['vela.session'], engine, false],
    ...(engine === 'pi' || terminal.labels['pi.session_file']
      ? ([
          [terminal.labels['pi.session_file'], 'pi', true],
          [terminal.labels['alma.session'], 'pi', false],
        ] as [string | undefined, NormalizedEngine, boolean][])
      : []),
  ]
  let pendingFromLabel: PendingSessionBinding | null = null
  for (const [raw, fallback, fileOnly] of labelChecks) {
    const ref = raw ? parseLabelValue(raw, fallback, fileOnly) : null
    const bound = ref
      ? await resolveRef(ref, cwd, 'label', on, io, isLive)
      : null
    if (bound?.kind === 'pending') {
      pendingFromLabel ??= bound
      continue
    }
    if (bound) return bound
  }

  if (pendingFromLabel) return pendingFromLabel
  if (engine === 'vela') {
    const velaArgv = unwrapHerdrShellArgv(
      terminal.foreground?.argv.length
        ? terminal.foreground.argv
        : terminal.argv,
    )
    const hint = argvHint('vela', velaArgv)
    if (hint?.sessionId) {
      return {
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: hint.sessionId,
        source: 'argv',
      }
    }
    if (isGuiLaunch && isLive) {
      return pendingBinding('vela')
    }
    return {
      kind: 'unbound',
      engine: 'vela',
      reason: 'missing_vela_session_label',
    }
  }
  if (!isTranscriptEngine(engine)) {
    return { kind: 'unbound', engine, reason: 'unknown_engine' }
  }

  const argv = unwrapHerdrShellArgv(
    terminal.foreground?.argv.length ? terminal.foreground.argv : terminal.argv,
  )
  const probePid = terminal.foreground?.pid ?? (isLive ? terminal.pid : null)
  if (isValidPid(probePid)) {
    if (engine === 'claude') {
      const bound = await resolveClaudePid(probePid, on, io)
      if (bound) return bound
    } else if (engine === 'agy') {
      const lock = await findAgyPresenceLock({ pid: probePid, on, io })
      if (lock && UUID_RE.test(lock.sessionId)) {
        // Remote probes verify containment under remote $HOME and return a home-relative dataDir.
        const compact = io.isLocal(on)
          ? join(lock.dataDir, 'brain', lock.sessionId, AGY_LOG_SUFFIX)
          : undefined
        const bound = buildAgyBinding(lock.sessionId, 'lock', on, io, compact)
        if (bound) return bound
      }
    } else if (engine === 'codex') {
      const open = await findCodexOpenSession({ pid: probePid, on, io })
      if (open?.kind === 'rollout') {
        if (
          !isStaleUncorroboratedCodexLaunch({
            open,
            isGuiLaunch,
            createdMs: terminal.created_ms,
            argv,
            local: io.isLocal(on),
          })
        ) {
          const abs = validate('codex', open.path, on, io)
          if (abs) {
            return fileBinding('codex', open.sessionId, abs, 'pid', on, io)
          }
        }
      } else if (open?.kind === 'lock') {
        const bound = await resolveById(
          'codex',
          open.sessionId,
          cwd,
          'lock',
          on,
          io,
        )
        if (bound) return bound
        if (isLive) return pendingBinding('codex', open.sessionId)
      }
    }
  }

  const hint = argvHint(engine, argv)
  if (hint?.path) {
    const abs = validate(engine, hint.path, on, io)
    const id = abs ? idFromPath(engine, abs) : null
    if (abs && id) return fileBinding(engine, id, abs, 'argv', on, io)
  } else if (hint?.sessionId) {
    const bound = await resolveById(engine, hint.sessionId, cwd, 'argv', on, io)
    if (bound) return bound
    if (isLive && (engine === 'pi' || engine === 'codex')) {
      return pendingBinding(engine, hint.sessionId)
    }
  }

  if (isGuiLaunch && isLive) {
    return pendingBinding(engine)
  }

  return { kind: 'unbound', engine, reason: 'no_session_proof' }
}

function summarize(text: string): string | undefined {
  const single = text.replace(/\s+/g, ' ').trim()
  if (!single) return undefined
  return single.length <= MAX_TITLE_CHARS
    ? single
    : `${single.slice(0, MAX_TITLE_CHARS - 1)}…`
}

function codexUserText(value: unknown): string {
  const plain = extractTextContent(value)
  if (plain) return plain
  if (!Array.isArray(value)) return ''
  return value
    .map((item) => {
      const rec = asRecord(item)
      return rec &&
        typeof rec.text === 'string' &&
        (rec.type === 'input_text' || rec.type === 'text')
        ? rec.text
        : ''
    })
    .filter((t) => t && !t.trimStart().startsWith('<environment_context>'))
    .join(' ')
}

function titleFromHead(
  engine: TranscriptEngine,
  text: string,
): string | undefined {
  for (const line of text.split('\n')) {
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
    let candidate = ''
    if (engine === 'claude') {
      if (rec.type === 'summary' && typeof rec.summary === 'string') {
        candidate = rec.summary
      } else if (rec.type === 'user') {
        candidate = extractTextContent(asRecord(rec.message)?.content)
      }
    } else if (engine === 'agy' && rec.type === 'USER_INPUT') {
      if (typeof rec.content === 'string')
        candidate = stripAgyUserEnvelope(rec.content)
    } else if (engine === 'pi') {
      if (rec.type === 'session_info' && typeof rec.name === 'string') {
        candidate = rec.name
      } else if (rec.type === 'message') {
        const msg = asRecord(rec.message)
        if (msg?.role === 'user') candidate = extractTextContent(msg.content)
      }
    } else if (engine === 'codex') {
      const payload = asRecord(rec.payload)
      if (rec.type === 'event_msg' && payload?.type === 'user_message') {
        candidate = codexUserText(payload.message)
      } else if (
        rec.type === 'response_item' &&
        payload?.type === 'message' &&
        payload.role === 'user'
      ) {
        candidate = codexUserText(payload.content)
      }
    }
    const title = summarize(candidate)
    if (title) return title
  }
  return undefined
}

async function readTitle(
  engine: TranscriptEngine,
  filePath: string,
  on: string | null,
  io: TranscriptIO,
): Promise<string | undefined> {
  if (io.isLocal(on)) {
    const head = readLocalFileNoFollow(filePath, 16 * 1024)
    if (head) return titleFromHead(engine, head)
  }
  const res = await io
    .readLines({ on, path: filePath, offset: 1, limit: 6 })
    .catch(() => null)
  return res && res.last >= res.first
    ? titleFromHead(engine, res.text)
    : undefined
}

/** List up to `limit` recent candidate transcript sessions for the `Bind transcript` picker. */
export async function listCandidates(
  terminal: BindingTerminal,
  io: TranscriptIO,
  limit = DEFAULT_LIMIT,
  options?: { listLocalVelaCandidates?: LocalVelaCandidatesLister },
): Promise<SessionCandidate[]> {
  if (limit <= 0) return []
  const engine = detectTerminalEngine(terminal)
  const on = terminal.machine
  if (engine === 'vela') {
    const cwd = terminal.foreground?.cwd || terminal.cwd
    const capped = Math.min(limit, 50)
    if (io.isLocal(on)) {
      return options?.listLocalVelaCandidates
        ? options.listLocalVelaCandidates(cwd, capped)
        : []
    }
    return on !== null ? listRemoteVelaCandidates(io, on, cwd, capped) : []
  }
  if (!isTranscriptEngine(engine)) return []
  const raw: { sessionId: string; path: string; updatedAtMs?: number }[] = []

  if (io.isLocal(on)) {
    const root = allowedRootPath(engine, io.homeDir, io.agyDataDir)
    const depth = engine === 'agy' || engine === 'codex' ? 4 : 2
    const filter = (name: string) =>
      engine === 'agy' ? name === 'transcript.jsonl' : name.endsWith('.jsonl')
    for (const file of await walkLocal(root, depth, filter)) {
      const abs = validate(engine, file.path, on, io)
      const sessionId = abs ? idFromPath(engine, abs) : null
      if (abs && sessionId) {
        raw.push({ sessionId, path: abs, updatedAtMs: file.mtimeMs })
      }
    }
    raw.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
  } else if (on !== null) {
    const depth = engine === 'agy' || engine === 'codex' ? 4 : 2
    const glob = engine === 'agy' ? 'transcript.jsonl' : '*.jsonl'
    for (const hit of await remoteFind(
      on,
      allowedRootRelative(engine),
      depth,
      glob,
      io,
    )) {
      const abs = validate(engine, hit, on, io)
      const sessionId = abs ? idFromPath(engine, abs) : null
      if (abs && sessionId)
        raw.push({ sessionId, path: boundPath(abs, on, io) })
    }
    raw.sort((a, b) => b.path.localeCompare(a.path))
  }

  return Promise.all(
    raw.slice(0, Math.min(limit, 50)).map(async (item) => {
      const title = await readTitle(engine, item.path, on, io)
      return {
        engine,
        sessionId: item.sessionId,
        path: item.path,
        ...(title ? { title } : {}),
        ...(item.updatedAtMs !== undefined
          ? { updatedAtMs: item.updatedAtMs }
          : {}),
      }
    }),
  )
}
