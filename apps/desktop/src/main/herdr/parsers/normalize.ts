import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { normalizeUserTurnDisplay } from '../../../shared/display-projection/plain-preview.ts'
import {
  type HerdrContextUsage,
  unwrapHerdrShellArgv,
} from '../../../shared/herdr.ts'
import { stripHerdrAttachmentsForTitle } from '../../../shared/herdr-attachments.ts'
import { extractInlineShellEnv } from '../../../shared/herdr-helpers.ts'
import { stripPlainMark } from '../../../shared/herdr-plain-prompt.ts'
import { extractArgvFlagValue } from '../../../shared/herdr-resume.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from '../safe-fs.ts'
import type {
  BindingTerminal,
  IndexedLine,
  NormalizedEngine,
  TranscriptEngine,
} from './types.ts'

const parsedLineCache = new WeakMap<
  IndexedLine,
  Record<string, unknown> | null
>()

/** Parse and cache a JSONL `IndexedLine` as a read-only plain object, keyed by line object identity. */
export function parseIndexedLineRecord(
  line: IndexedLine,
): Record<string, unknown> | null {
  if (parsedLineCache.has(line)) return parsedLineCache.get(line) ?? null
  const trimmed = line.text.trim()
  if (!trimmed) {
    parsedLineCache.set(line, null)
    return null
  }
  let value: unknown
  try {
    value = JSON.parse(trimmed)
  } catch {
    parsedLineCache.set(line, null)
    return null
  }
  const rec = asRecord(value)
  parsedLineCache.set(line, rec)
  return rec
}

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const VELA_SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/
const SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'nu'])
const RUNTIME_WRAPPERS = new Set(['node', 'bun'])
const TRANSCRIPT_ENGINES = new Set<TranscriptEngine>([
  'claude',
  'agy',
  'pi',
  'codex',
])
const MAX_CLAUDE_PROJECT_NAME = 200
const DEFAULT_MAX_DATA_URI_BYTES = 32 * 1024
export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 32_768
const MAX_SANITIZE_DEPTH = 16

const DATA_URI_RE =
  /data:([a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+)(?:;[a-zA-Z0-9.+_-]+=[^;,]+)*;base64,([A-Za-z0-9+/=]+)/g
const HC_TAG_RE = /<hc\b([^>]*)>([\s\S]*?)<\/hc>/g
const ATTR_RE = /\b([a-zA-Z_][\w-]*)=(?:"([^"]*)"|'([^']*)')/g

export function isTranscriptEngine(engine: string): engine is TranscriptEngine {
  return TRANSCRIPT_ENGINES.has(engine as TranscriptEngine)
}

export function normalizeEngine(raw?: string | null): NormalizedEngine {
  if (!raw) return 'unknown'
  const base = posix
    .basename(raw.trim().replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '')
    .replace(/^-/, '')
  if (base === 'claude' || base === 'claude-code') return 'claude'
  if (base === 'antigravity' || base === 'agy') return 'agy'
  if (base === 'pi') return 'pi'
  if (base === 'codex') return 'codex'
  if (base === 'vela') return 'vela'
  if (SHELL_NAMES.has(base)) return 'shell'
  return 'unknown'
}

function engineFromArgv(argv: readonly string[]): NormalizedEngine {
  const effective = unwrapHerdrShellArgv(argv)
  if (effective.length === 0) return 'unknown'
  const first = normalizeEngine(effective[0])
  if (first !== 'unknown') return first
  const cmd = posix
    .basename((effective[0] ?? '').trim().replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '')
  if (RUNTIME_WRAPPERS.has(cmd) && effective[1]) {
    return normalizeEngine(effective[1])
  }
  return 'unknown'
}

/** Resolve the currently active engine from foreground process and OSC 7501 status. */
export function detectTerminalEngine(
  terminal: BindingTerminal,
): NormalizedEngine {
  const fg = terminal.foreground
  const fgFromArgv = fg?.argv.length ? engineFromArgv(fg.argv) : 'unknown'
  const fgFromName = fg ? normalizeEngine(fg.name) : 'unknown'
  const fgEngine =
    fgFromArgv !== 'unknown' && fgFromArgv !== 'shell'
      ? fgFromArgv
      : fgFromName !== 'unknown'
        ? fgFromName
        : fgFromArgv
  const statusEngine = normalizeEngine(terminal.status?.app)
  const activeStatus =
    terminal.status?.state === 'working' || terminal.status?.state === 'blocked'

  if (fgEngine !== 'unknown' && fgEngine !== 'shell') return fgEngine
  if (activeStatus && statusEngine !== 'unknown' && statusEngine !== 'shell') {
    return statusEngine
  }
  if (fgEngine === 'shell') return 'shell'
  if (statusEngine !== 'unknown') return statusEngine
  return engineFromArgv(terminal.argv)
}

function javaStringHash(text: string): number {
  let hash = 0
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0
  }
  return hash
}

/** Encode a working directory the same way Claude Code names `~/.claude/projects/<dir>`. */
export function encodeClaudeCwd(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  if (name.length <= MAX_CLAUDE_PROJECT_NAME) return name
  const suffix = Math.abs(javaStringHash(cwd)).toString(36)
  return `${name.slice(0, MAX_CLAUDE_PROJECT_NAME)}-${suffix}`
}

/** Encode a working directory the same way `pi` names `~/.pi/agent/sessions/<dir>`. */
export function encodePiCwd(cwd: string): string {
  const cleaned = cwd.length > 1 ? cwd.replace(/[/\\]+$/, '') : cwd
  const safe = cleaned.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')
  return `--${safe}--`
}

export function isValidSessionId(value: string): boolean {
  return (
    SESSION_ID_RE.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..')
  )
}

/** Strict Vela CLI session ID validator (no leading dash or dots, matching `vela sessions`). */
export function isValidVelaSessionId(value: string): boolean {
  return VELA_SESSION_ID_RE.test(value)
}

export function isValidPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

const MISSING_TRANSCRIPT_RE =
  /\b(?:enoent|no such file|not found|does not exist)\b/i

/** True when a transcript file or newly launched session row has not materialized on disk/DB yet. */
export function isMissingTranscriptError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; kind?: unknown }
    if (rec.code === 'ENOENT' || rec.kind === 'not_found') return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return MISSING_TRANSCRIPT_RE.test(message)
}

export function allowedRootRelative(engine: TranscriptEngine): string {
  switch (engine) {
    case 'claude':
      return '.claude/projects'
    case 'agy':
      return '.gemini/antigravity-cli/brain'
    case 'pi':
      return '.pi/agent/sessions'
    case 'codex':
      return '.codex/sessions'
  }
}

export type AllowedRootExtras = {
  piSessionDir?: string
  claudeConfigDir?: string
}

function expandDirPath(raw: string, homeDir: string, cwd?: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return resolve(homeDir)
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homeDir, trimmed.slice(2))
  }
  if (isAbsolute(trimmed)) return resolve(trimmed)
  return resolve(cwd || homeDir, trimmed)
}

function readPiSettingsSessionDir(
  agentDir: string,
  homeDir: string,
  cwd?: string,
): string | undefined {
  try {
    const settingsText = readLocalBoundedNoFollow(
      join(agentDir, 'settings.json'),
      64 * 1024,
      { rejectOversize: true },
    )
    if (!settingsText) return undefined
    const parsed = asRecord(JSON.parse(settingsText))
    const rawSetting =
      typeof parsed?.sessionDir === 'string' ? parsed.sessionDir.trim() : ''
    if (rawSetting && !rawSetting.includes('\0')) {
      return expandDirPath(rawSetting, homeDir, cwd)
    }
  } catch {
    // Ignore missing or unreadable settings.json and fall back to <agentDir>/sessions.
  }
  return undefined
}

/**
 * Resolves `pi`'s session storage root following `pi`'s own precedence:
 * `--session-dir` > `PI_CODING_AGENT_SESSION_DIR` > `<agentDir>/settings.json#sessionDir`
 * > `<agentDir>/sessions` (where `<agentDir>` is `--agent-dir` > `PI_CODING_AGENT_DIR` > `~/.pi/agent`).
 * Returns `undefined` when the default `~/.pi/agent/sessions` root applies.
 */
export function resolvePiSessionDir(input: {
  argv?: readonly string[]
  rawArgv?: readonly string[]
  cwd?: string
  homeDir: string
  env?: Record<string, string | undefined>
  piSessionDir?: string
  readLocalSettings?: boolean
}): string | undefined {
  const { homeDir, cwd, env } = input
  if (!homeDir || homeDir.includes('\0')) return undefined
  const inlineEnv = input.rawArgv ? extractInlineShellEnv(input.rawArgv) : {}
  const effectiveArgv = input.argv
    ? unwrapHerdrShellArgv(input.argv)
    : input.rawArgv
      ? unwrapHerdrShellArgv(input.rawArgv)
      : []

  const flagSessionDir = extractArgvFlagValue(effectiveArgv, ['--session-dir'])
  if (flagSessionDir && !flagSessionDir.includes('\0')) {
    return expandDirPath(flagSessionDir, homeDir, cwd)
  }

  const envSessionDir =
    inlineEnv.PI_CODING_AGENT_SESSION_DIR?.trim() ||
    env?.PI_CODING_AGENT_SESSION_DIR?.trim()
  if (envSessionDir && !envSessionDir.includes('\0')) {
    return expandDirPath(envSessionDir, homeDir, cwd)
  }

  const flagAgentDir = extractArgvFlagValue(effectiveArgv, ['--agent-dir'])
  const envAgentDir =
    inlineEnv.PI_CODING_AGENT_DIR?.trim() || env?.PI_CODING_AGENT_DIR?.trim()
  const customAgentDir =
    flagAgentDir && !flagAgentDir.includes('\0')
      ? expandDirPath(flagAgentDir, homeDir, cwd)
      : envAgentDir && !envAgentDir.includes('\0')
        ? expandDirPath(envAgentDir, homeDir, cwd)
        : undefined

  if (customAgentDir) {
    const fromSettings =
      input.readLocalSettings !== false
        ? readPiSettingsSessionDir(customAgentDir, homeDir, cwd)
        : undefined
    return fromSettings ?? resolve(customAgentDir, 'sessions')
  }

  if (input.piSessionDir?.trim() && !input.piSessionDir.includes('\0')) {
    return expandDirPath(input.piSessionDir, homeDir, cwd)
  }

  if (input.readLocalSettings !== false) {
    return readPiSettingsSessionDir(
      resolve(homeDir, '.pi', 'agent'),
      homeDir,
      cwd,
    )
  }

  return undefined
}

export function allowedRootPath(
  engine: TranscriptEngine,
  homeDir: string,
  agyDataDir?: string,
  codexHome?: string,
  extra?: AllowedRootExtras,
): string {
  if (engine === 'agy' && agyDataDir) {
    return resolve(agyDataDir, 'brain')
  }
  if (engine === 'codex' && codexHome) {
    return resolve(codexHome, 'sessions')
  }
  if (engine === 'pi' && extra?.piSessionDir) {
    return resolve(extra.piSessionDir)
  }
  if (engine === 'claude' && extra?.claudeConfigDir) {
    return resolve(extra.claudeConfigDir, 'projects')
  }
  return resolve(homeDir, allowedRootRelative(engine))
}

function assertNoLocalSymlinks(root: string, candidate: string): void {
  const rel = relative(root, candidate)
  const segments = rel.split(sep).filter(Boolean)
  let current = root
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  const realRoot = rootStat ? realpathSync(root) : null

  for (const segment of segments) {
    current = join(current, segment)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) break
    if (entry.isSymbolicLink()) {
      throw new Error(`Transcript path must not traverse symlink: ${current}`)
    }
  }

  const leaf = lstatSync(candidate, { throwIfNoEntry: false })
  if (!leaf) return
  if (leaf.isSymbolicLink() || !leaf.isFile()) {
    throw new Error(`Transcript path must be a regular file: ${candidate}`)
  }
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  const fd = openSync(candidate, flags)
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Transcript path is not a regular file: ${candidate}`)
    }
  } finally {
    closeSync(fd)
  }
  if (realRoot && !isStrictlyInside(realRoot, realpathSync(candidate))) {
    throw new Error(`Transcript realpath escapes allowed root: ${candidate}`)
  }
}

/**
 * Validate that a transcript path contains no traversal or NUL bytes and lies strictly
 * inside the engine's allowlisted session directory. When `verifyLocal` is true, also
 * rejects symlinks and non-regular files using `O_NOFOLLOW` and `realpath`.
 */
export function assertUnderAllowedRoot(
  engine: TranscriptEngine,
  relOrAbsPath: string,
  homeDir: string,
  options?: {
    agyDataDir?: string
    codexHome?: string
    piSessionDir?: string
    claudeConfigDir?: string
    verifyLocal?: boolean
  },
): string {
  if (
    !relOrAbsPath ||
    relOrAbsPath.includes('\0') ||
    relOrAbsPath.includes('\\')
  ) {
    throw new Error(`Invalid transcript path for ${engine}`)
  }
  if (!homeDir || homeDir.includes('\0')) {
    throw new Error(`Invalid home directory for ${engine}`)
  }
  if (relOrAbsPath.split('/').some((segment) => segment === '..')) {
    throw new Error(`Transcript path traversal is forbidden: ${relOrAbsPath}`)
  }
  const root = allowedRootPath(
    engine,
    homeDir,
    options?.agyDataDir,
    options?.codexHome,
    {
      piSessionDir: options?.piSessionDir,
      claudeConfigDir: options?.claudeConfigDir,
    },
  )
  const candidate = isAbsolute(relOrAbsPath)
    ? resolve(relOrAbsPath)
    : resolve(homeDir, relOrAbsPath)
  if (!isStrictlyInside(root, candidate)) {
    throw new Error(
      `Transcript path escapes ${engine} session root (${root}): ${relOrAbsPath}`,
    )
  }
  if (options?.verifyLocal) {
    assertNoLocalSymlinks(root, candidate)
  }
  return candidate
}

/** Convert an absolute path inside `homeDir` to a POSIX path relative to `$HOME`. */
export function toHomeRelative(absPath: string, homeDir: string): string {
  const rel = relative(resolve(homeDir), resolve(absPath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path is outside home directory: ${absPath}`)
  }
  return rel.split(sep).join('/')
}

/** Read a small regular local file without following symlinks or blocking on FIFOs. */
export function readLocalFileNoFollow(
  filePath: string,
  maxBytes = 8 * 1024 * 1024,
): string | null {
  return readLocalBoundedNoFollow(filePath, maxBytes, { rejectOversize: true })
}

/** Slice a string to at most `maxChars` UTF-16 code units without splitting surrogate pairs. */
export function truncateUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const code = text.charCodeAt(maxChars - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars
  return text.slice(0, end)
}

export function stripLargeDataUris(
  text: string,
  maxBytes = DEFAULT_MAX_DATA_URI_BYTES,
): string {
  if (!text.includes('data:') || !text.includes(';base64,')) return text
  return text.replace(DATA_URI_RE, (match, mime: string, payload: string) => {
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
    const bytes = Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
    if (bytes <= maxBytes) return match
    return `[omitted base64 ${mime} (${Math.max(1, Math.round(bytes / 1024))} KiB)]`
  })
}

export function sanitizeText(
  text: string,
  maxChars?: number,
  maxDataUriBytes = DEFAULT_MAX_DATA_URI_BYTES,
): string {
  const cleaned = stripPlainMark(stripLargeDataUris(text, maxDataUriBytes))
  if (maxChars === undefined || cleaned.length <= maxChars) return cleaned
  return `${truncateUtf16(cleaned, maxChars)}\n… [truncated]`
}

export function sanitizeToolOutput(
  text: string,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS,
): string {
  return sanitizeText(text, maxChars)
}

export function sanitizeInput(
  value: unknown,
  maxStringChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  depth = 0,
): unknown {
  if (typeof value === 'string') return sanitizeText(value, maxStringChars)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_SANITIZE_DEPTH) return '[max depth reached]'
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeInput(item, maxStringChars, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = sanitizeInput(item, maxStringChars, depth + 1)
  }
  return out
}

type HcTag = {
  from: string
  reach?: string
  body: string
}

export type HcSegment =
  | { kind: 'text'; text: string }
  | { kind: 'hc'; tag: HcTag }

function parseHcAttributes(raw: string): { from?: string; reach?: string } {
  const attrs: { from?: string; reach?: string } = {}
  ATTR_RE.lastIndex = 0
  for (let match = ATTR_RE.exec(raw); match; match = ATTR_RE.exec(raw)) {
    const name = match[1]
    const value = (match[2] ?? match[3] ?? '').trim()
    if (name === 'from' && value) attrs.from = value
    if (name === 'reach' && value) attrs.reach = value
  }
  return attrs
}

/** Split text into plain prose and parsed `<hc from="..." reach="...">...</hc>` blocks. */
export function parseHcTags(text: string): HcSegment[] {
  if (!text.includes('<hc')) return text ? [{ kind: 'text', text }] : []
  const segments: HcSegment[] = []
  let cursor = 0
  HC_TAG_RE.lastIndex = 0
  for (let match = HC_TAG_RE.exec(text); match; match = HC_TAG_RE.exec(text)) {
    const attrs = parseHcAttributes(match[1] ?? '')
    if (!attrs.from) continue
    if (match.index > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, match.index) })
    }
    const body = (match[2] ?? '').trim()
    segments.push({
      kind: 'hc',
      tag: {
        from: attrs.from,
        ...(attrs.reach ? { reach: attrs.reach } : {}),
        body,
      },
    })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) })
  }
  return segments
}

/** Render `<hc>` sub-agent messages as clean Markdown blockquotes without raw XML. */
export function formatHcText(text: string): string {
  if (!text.includes('<hc')) return text
  const segments = parseHcTags(text)
  if (!segments.some((segment) => segment.kind === 'hc')) return text
  return segments
    .map((segment) => {
      if (segment.kind === 'text') return segment.text
      const { from, reach, body } = segment.tag
      const header = reach
        ? `> **From \`${from}\`** (${reach})`
        : `> **From \`${from}\`**`
      if (!body) return header
      const quoted = body
        .split(/\r?\n/)
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n')
      return `${header}\n${quoted}`
    })
    .join('\n')
    .trim()
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function readTimestamp(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  return ''
}

const MAX_TITLE_CHARS = 80
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL control chars from extracted session titles
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g

/** Normalizes a raw extracted title: strips Herdr upload paths, control chars & markdown noise, collapses spaces, caps at 80 chars. */
export function normalizeSessionTitle(raw: string): string | undefined {
  const cleaned = stripHerdrAttachmentsForTitle(
    normalizeUserTurnDisplay(raw).displayText,
  )
  let text = cleaned.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  text = text
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+)+/, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return undefined
  if (text.length <= MAX_TITLE_CHARS) return text
  return `${truncateUtf16(text, MAX_TITLE_CHARS - 1).trimEnd()}…`
}

export function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (const item of value) {
    const rec = asRecord(item)
    if (rec?.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text)
    }
  }
  return parts.join('\n')
}

export function readNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null
}

export function readPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null
}

const ONE_MILLION_MODEL_RE = /\[1m\]|(?:^|[-_/\s])1m$/i

/** Returns true when a model identifier explicitly denotes a 1M context window variant. */
export function isOneMillionModel(model?: string): boolean {
  return Boolean(model && ONE_MILLION_MODEL_RE.test(model.trim()))
}

/**
 * Best-effort known context window lookup for well-known model identifiers.
 * Returns `null` when the model family is unrecognized so callers avoid bogus percentages.
 */
export function inferKnownContextWindow(model?: string): number | null {
  if (!model) return null
  const trimmed = model.trim()
  if (!trimmed) return null
  if (isOneMillionModel(trimmed)) return 1_000_000
  const lower = trimmed.toLowerCase()
  const base = lower.includes('/')
    ? lower.slice(lower.lastIndexOf('/') + 1)
    : lower
  if (base.startsWith('claude-')) return 200_000
  if (/^gemini-(?:1\.5|2|3|4)/.test(base)) return 1_000_000
  if (base.startsWith('gpt-4.1')) return 1_000_000
  if (base.startsWith('gpt-5') || base.includes('codex')) return 272_000
  if (/^o[134](?:[-.]|$)/.test(base)) return 200_000
  if (base.startsWith('gpt-4o')) return 128_000
  if (base.startsWith('deepseek')) return 128_000
  return null
}

/** Constructs a validated `HerdrContextUsage` snapshot from token counts. */
export function buildContextUsage(
  usedTokens: number,
  maxTokens: number | null,
): HerdrContextUsage | undefined {
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return undefined
  const used = Math.round(usedTokens)
  const max =
    maxTokens !== null && Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.round(maxTokens)
      : null
  const percent =
    max !== null
      ? Math.min(100, Math.max(0, Math.round((used / max) * 100)))
      : null
  return { usedTokens: used, maxTokens: max, percent }
}
