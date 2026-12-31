/**
 * Pure TOML `[projects."<path>"]` section editing, path containment checks, and
 * CLI trust-flag injection helpers shared by local and remote worktree auto-trust.
 * Strictly zero filesystem/Node I/O so logic is deterministic and trivially testable.
 */

import path from 'node:path'
import { PROTOCOL_CONTROL_CHARS_RE } from '../../shared/protocol/common.ts'

export type ManagedTrustEngine = 'claude' | 'codex' | 'agy' | 'pi' | 'vela'

export type ManagedTrustPolicy =
  | { kind: 'inherit'; parentRepoPath: string }
  | { kind: 'vela_owned_project_dir'; projectsRoot?: string }
  | { kind: 'vela_project_worktree' }

export type PrepareManagedTrustInput = {
  engine: ManagedTrustEngine
  machine: string | null
  targetPath: string
  policy: ManagedTrustPolicy
}

export type PrepareManagedTrustResult = {
  trusted: boolean
  mode: 'none' | 'config_write' | 'cli_flag'
  extraArgv: string[]
  reason?: string
  error?: string
}

const MANAGED_TRUST_ENGINES = new Set<string>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])

export function isManagedTrustEngine(
  engine: string | null | undefined,
): engine is ManagedTrustEngine {
  return Boolean(engine && MANAGED_TRUST_ENGINES.has(engine))
}

export function hasInvalidControlChars(value: string): boolean {
  return !value || value.length > 4096 || PROTOCOL_CONTROL_CHARS_RE.test(value)
}

/**
 * Returns true when `candidate` is strictly contained inside `rootDir`
 * (never equal to `rootDir`, never escaping via `..`).
 */
export function isStrictlyInsideDir(
  candidate: string,
  rootDir: string,
  machine: string | null,
): boolean {
  const pathImpl = machine === null ? path : path.posix
  const normRoot = pathImpl.resolve(rootDir)
  const normCand = pathImpl.resolve(candidate)
  const rel = pathImpl.relative(normRoot, normCand)
  return (
    rel.length > 0 &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${pathImpl.sep}`) &&
    !pathImpl.isAbsolute(rel)
  )
}

/**
 * Fast syntactic check for whether `rawPath` looks like a Vela-managed worktree
 * under `<home>/.vela/herdr-worktrees/<entry>`.
 */
export function looksLikeManagedWorktreePath(
  rawPath: string | undefined,
  machine: string | null,
  homeDir?: string,
): boolean {
  const trimmed = rawPath?.trim()
  if (!trimmed || hasInvalidControlChars(trimmed)) return false
  if (machine === null && homeDir) {
    const root = path.join(path.resolve(homeDir), '.vela', 'herdr-worktrees')
    return isStrictlyInsideDir(trimmed, root, null)
  }
  const norm = path.posix.normalize(trimmed)
  const marker = '/.vela/herdr-worktrees/'
  const idx = norm.indexOf(marker)
  return idx >= 0 && idx + marker.length < norm.length
}

const PROJECT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

/**
 * Checks whether `targetPath` is an exact Project Main workspace directory
 * (`<projectsRoot>/<slug>/workspace`), rejecting legacy `<projectsRoot>/<slug>`,
 * `memory/`, `library/`, and nested subdirectories.
 */
export function isProjectWorkspaceDirUnderRoot(
  targetPath: string,
  projectsRoot: string,
): boolean {
  const rel = path.relative(
    path.resolve(projectsRoot),
    path.resolve(targetPath),
  )
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  const parts = rel.split(path.sep).filter(Boolean)
  return (
    parts.length === 2 &&
    PROJECT_SLUG_RE.test(parts[0]!) &&
    parts[1] === 'workspace'
  )
}

/**
 * Fast syntactic check for whether `rawPath` is a Vela-owned Project Main
 * workspace directory (`<home>/.vela/projects/<slug>/workspace`).
 */
export function looksLikeManagedProjectDir(
  rawPath: string | undefined,
  machine: string | null,
  homeDir?: string,
): boolean {
  const trimmed = rawPath?.trim()
  if (!trimmed || machine !== null || !homeDir) return false
  if (hasInvalidControlChars(trimmed)) return false
  const root = path.join(path.resolve(homeDir), '.vela', 'projects')
  return isProjectWorkspaceDirUnderRoot(trimmed, root)
}

// ---------------------------------------------------------------------------
// Codex `~/.codex/config.toml` `[projects."<path>"]` surgical parser/editor
// ---------------------------------------------------------------------------

type ParsedTomlSection = {
  /** Index of the `[header]` line in `lines`. */
  startLine: number
  /** Exclusive end line index (next section header or `lines.length`). */
  endLine: number
  /** Decoded project path if this section is `[projects.<quoted-path>]`, else `null`. */
  projectPath: string | null
  /** Decoded `trust_level` value inside this section, if present. */
  trustLevel: string | null
  /** Line index of `trust_level = ...`, if present. */
  trustLevelLine: number | null
  /** All `trust_level = ...` line indices in this section. */
  trustLevelLines: number[]
  /** True when the section contains any non-comment, non-blank line other than `trust_level`. */
  hasOtherKeys: boolean
}

/** Encodes a string as a TOML basic string (`"..."`) with strict escaping. */
function tomlBasicString(value: string): string {
  let out = '"'
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    const code = ch.charCodeAt(0)
    if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (ch === '\b') out += '\\b'
    else if (ch === '\t') out += '\\t'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\f') out += '\\f'
    else if (ch === '\r') out += '\\r'
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += ch
    }
  }
  return `${out}"`
}

function decodeTomlBasicString(inner: string): string | null {
  let out = ''
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch !== '\\') {
      if (ch === '"') return null
      out += ch
      continue
    }
    if (i + 1 >= inner.length) return null
    const esc = inner[++i]!
    if (esc === '"') out += '"'
    else if (esc === '\\') out += '\\'
    else if (esc === 'b') out += '\b'
    else if (esc === 't') out += '\t'
    else if (esc === 'n') out += '\n'
    else if (esc === 'f') out += '\f'
    else if (esc === 'r') out += '\r'
    else if (esc === 'e') out += '\x1b'
    else if (esc === 'x' || esc === 'u' || esc === 'U') {
      const len = esc === 'x' ? 2 : esc === 'u' ? 4 : 8
      const hex = inner.slice(i + 1, i + 1 + len)
      if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return null
      const cp = Number.parseInt(hex, 16)
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null
      out += String.fromCodePoint(cp)
      i += len
    } else {
      return null
    }
  }
  return out
}

function decodeTomlQuoted(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return null
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = trimmed.slice(1, -1)
    return inner.includes("'") ? null : inner
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return decodeTomlBasicString(trimmed.slice(1, -1))
  }
  return null
}

function stripTomlLineComment(line: string): string {
  let inDouble = false
  let inSingle = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (inDouble) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '#') return line.slice(0, i)
  }
  return line
}

type QuoteScanState = {
  inDouble: boolean
  inSingle: boolean
  escaped: boolean
}

function stepSingleLineQuote(state: QuoteScanState, ch: string): boolean {
  if (state.inDouble) {
    if (state.escaped) state.escaped = false
    else if (ch === '\\') state.escaped = true
    else if (ch === '"') state.inDouble = false
    return true
  }
  if (state.inSingle) {
    if (ch === "'") state.inSingle = false
    return true
  }
  return false
}

function isValidTomlTableHeaderInner(inner: string): boolean {
  if (!inner) return false
  const qs: QuoteScanState = {
    inDouble: false,
    inSingle: false,
    escaped: false,
  }
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (stepSingleLineQuote(qs, ch)) continue
    if (ch === '"') qs.inDouble = true
    else if (ch === "'") qs.inSingle = true
    else if (!/[A-Za-z0-9_.\-\s]/.test(ch)) return false
  }
  return !qs.inDouble && !qs.inSingle
}

function advanceTomlMultilineState(
  line: string,
  state: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let cur = state
  const qs: QuoteScanState = {
    inDouble: false,
    inSingle: false,
    escaped: false,
  }
  for (let i = 0; i < line.length; i++) {
    if (cur === '"""') {
      if (qs.escaped) {
        qs.escaped = false
        continue
      }
      if (line[i] === '\\') {
        qs.escaped = true
        continue
      }
      if (line.startsWith('"""', i)) {
        cur = null
        i += 2
      }
      continue
    }
    if (cur === "'''") {
      if (line.startsWith("'''", i)) {
        cur = null
        i += 2
      }
      continue
    }
    const ch = line[i]!
    if (stepSingleLineQuote(qs, ch)) continue
    if (ch === '#') break
    if (line.startsWith('"""', i)) {
      cur = '"""'
      i += 2
    } else if (line.startsWith("'''", i)) {
      cur = "'''"
      i += 2
    } else if (ch === '"') {
      qs.inDouble = true
    } else if (ch === "'") {
      qs.inSingle = true
    }
  }
  return cur
}

function parseProjectHeader(line: string): {
  isHeader: boolean
  projectPath: string | null
  unparseableProjectHeader: boolean
} {
  const code = stripTomlLineComment(line).trim()
  if (!code.startsWith('[') || !code.endsWith(']')) {
    return {
      isHeader: false,
      projectPath: null,
      unparseableProjectHeader: false,
    }
  }
  if (code.startsWith('[[') && code.endsWith(']]')) {
    const inner = code.slice(2, -2).trim()
    return {
      isHeader: isValidTomlTableHeaderInner(inner),
      projectPath: null,
      unparseableProjectHeader: false,
    }
  }
  const inner = code.slice(1, -1).trim()
  if (!isValidTomlTableHeaderInner(inner)) {
    return {
      isHeader: false,
      projectPath: null,
      unparseableProjectHeader: false,
    }
  }
  const match = /^projects\s*\.\s*(.+)$/.exec(inner)
  if (!match) {
    return {
      isHeader: true,
      projectPath: null,
      unparseableProjectHeader: false,
    }
  }
  const decoded = decodeTomlQuoted(match[1]!)
  return {
    isHeader: true,
    projectPath: decoded,
    unparseableProjectHeader: decoded === null,
  }
}

function parseTrustLevelAssignment(line: string): string | null {
  const code = stripTomlLineComment(line).trim()
  const match = /^trust_level\s*=\s*(.+)$/.exec(code)
  if (!match) return null
  return decodeTomlQuoted(match[1]!)
}

function parseCodexSections(content: string): {
  eol: '\r\n' | '\n'
  lines: string[]
  sections: ParsedTomlSection[]
  hasUnparseableProjectHeader: boolean
} {
  const eol: '\r\n' | '\n' = content.includes('\r\n') ? '\r\n' : '\n'
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.length === 0 ? [] : normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  const sections: ParsedTomlSection[] = []
  let current: ParsedTomlSection | null = null
  let multilineState: '"""' | "'''" | null = null
  let hasUnparseableProjectHeader = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (multilineState !== null) {
      multilineState = advanceTomlMultilineState(line, multilineState)
      if (current?.projectPath !== null && current !== null) {
        current.hasOtherKeys = true
      }
      continue
    }
    const header = parseProjectHeader(line)
    if (header.isHeader) {
      if (header.unparseableProjectHeader) hasUnparseableProjectHeader = true
      if (current) current.endLine = i
      current = {
        startLine: i,
        endLine: lines.length,
        projectPath: header.projectPath,
        trustLevel: null,
        trustLevelLine: null,
        trustLevelLines: [],
        hasOtherKeys: false,
      }
      sections.push(current)
      continue
    }
    multilineState = advanceTomlMultilineState(line, null)
    if (current?.projectPath !== null && current !== null) {
      const code = stripTomlLineComment(line).trim()
      if (code.length === 0) continue
      const level = parseTrustLevelAssignment(line)
      if (level !== null) {
        current.trustLevel = level
        current.trustLevelLine = i
        current.trustLevelLines.push(i)
      } else {
        current.hasOtherKeys = true
      }
    }
  }
  return { eol, lines, sections, hasUnparseableProjectHeader }
}

function matchesCandidatePath(
  projectPath: string,
  candidatePaths: ReadonlySet<string>,
  normalizePath?: (rawPath: string) => string | null,
): boolean {
  if (candidatePaths.has(projectPath)) return true
  if (!normalizePath || !path.isAbsolute(projectPath)) return false
  const canonical = normalizePath(projectPath)
  return canonical !== null && candidatePaths.has(canonical)
}

/** Returns true if any `[projects."<path>"]` entry matching `candidatePaths` has `trust_level = "trusted"`. */
export function isCodexProjectTrustedInToml(
  content: string,
  candidatePaths: ReadonlySet<string>,
  normalizePath?: (rawPath: string) => string | null,
): boolean {
  const { sections } = parseCodexSections(content)
  let trusted = false
  for (const sec of sections) {
    if (
      sec.projectPath === null ||
      !matchesCandidatePath(sec.projectPath, candidatePaths, normalizePath)
    ) {
      continue
    }
    trusted = sec.trustLevel === 'trusted'
  }
  return trusted
}

/**
 * Surgically sets `trust_level = "trusted"` for `[projects."<targetPath>"]` in a
 * Codex `config.toml` document while preserving comments and all other sections.
 */
export function upsertCodexProjectTrustInToml(
  content: string,
  targetPath: string,
): { next: string; changed: boolean; blocked?: boolean } {
  const { eol, lines, sections, hasUnparseableProjectHeader } =
    parseCodexSections(content)
  const matching = sections.filter((s) => s.projectPath === targetPath)
  const last = matching[matching.length - 1]

  if (last) {
    if (last.trustLevel === 'trusted') {
      return { next: content, changed: false }
    }
    const nextLines = [...lines]
    if (last.trustLevelLine !== null) {
      nextLines[last.trustLevelLine] = 'trust_level = "trusted"'
    } else {
      nextLines.splice(last.startLine + 1, 0, 'trust_level = "trusted"')
    }
    return { next: `${nextLines.join(eol)}${eol}`, changed: true }
  }
  if (hasUnparseableProjectHeader) {
    return { next: content, changed: false, blocked: true }
  }

  const nextLines = [...lines]
  while (
    nextLines.length > 0 &&
    nextLines[nextLines.length - 1]!.trim() === ''
  ) {
    nextLines.pop()
  }
  if (nextLines.length > 0) nextLines.push('')
  nextLines.push(`[projects.${tomlBasicString(targetPath)}]`)
  nextLines.push('trust_level = "trusted"')
  return { next: `${nextLines.join(eol)}${eol}`, changed: true }
}

/**
 * Removes `[projects."<path>"]` section(s) matching `candidatePaths` from Codex
 * `config.toml` while leaving all other sections and comments intact.
 */
export function removeCodexProjectTrustInToml(
  content: string,
  candidatePaths: ReadonlySet<string>,
  normalizePath?: (rawPath: string) => string | null,
): { next: string; changed: boolean } {
  const { eol, lines, sections } = parseCodexSections(content)
  const toRemove = sections.filter(
    (s) =>
      s.projectPath !== null &&
      matchesCandidatePath(s.projectPath, candidatePaths, normalizePath),
  )
  if (toRemove.length === 0) {
    return { next: content, changed: false }
  }

  const dropIndices = new Set<number>()
  for (const sec of toRemove) {
    if (sec.hasOtherKeys) {
      for (const idx of sec.trustLevelLines) {
        dropIndices.add(idx)
      }
      continue
    }
    // Preserve trailing comments and blank lines that belong to the next section.
    let trimEnd = sec.endLine
    while (trimEnd > sec.startLine + 1) {
      const trimmed = lines[trimEnd - 1]!.trim()
      if (trimmed === '' || trimmed.startsWith('#')) {
        trimEnd -= 1
      } else {
        break
      }
    }
    for (let i = sec.startLine; i < trimEnd; i++) {
      dropIndices.add(i)
    }
    // Also remove at most one trailing separator blank line right after the dropped block
    // when no comments follow immediately, avoiding orphaned double blanks.
    if (
      trimEnd < sec.endLine &&
      lines[trimEnd]!.trim() === '' &&
      (trimEnd + 1 >= sec.endLine ||
        !lines[trimEnd + 1]!.trim().startsWith('#'))
    ) {
      dropIndices.add(trimEnd)
    }
  }
  if (dropIndices.size === 0) {
    return { next: content, changed: false }
  }
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!dropIndices.has(i)) kept.push(lines[i]!)
  }
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') {
    kept.pop()
  }
  const next = kept.length === 0 ? '' : `${kept.join(eol)}${eol}`
  return { next, changed: true }
}

// ---------------------------------------------------------------------------
// CLI argv injection for zero-disk-mutation engines (`agy`, `pi`, `vela`)
// ---------------------------------------------------------------------------

function findDoubleDashIndex(argv: readonly string[]): number {
  const idx = argv.indexOf('--', 1)
  return idx >= 0 ? idx : argv.length
}

function hasAnyFlagBefore(
  argv: readonly string[],
  limit: number,
  flags: ReadonlySet<string>,
): boolean {
  for (let i = 1; i < limit; i++) {
    const tok = argv[i]!
    const name = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok
    if (flags.has(name)) return true
  }
  return false
}

const PI_APPROVE_FLAGS = new Set(['--approve', '-a', '--no-approve', '-na'])
const VELA_APPROVE_FLAGS = new Set(['--approve', '--no-approve'])

function mergeAgySettingsArgv(
  argv: readonly string[],
  limit: number,
  targetPath: string,
): string[] {
  const next = [...argv]
  for (let i = 1; i < limit; i++) {
    const tok = next[i]!
    let rawJson: string | null = null
    let inline = false
    if (tok === '--settings' && i + 1 < limit) {
      rawJson = next[i + 1]!
    } else if (tok.startsWith('--settings=')) {
      rawJson = tok.slice('--settings='.length)
      inline = true
    }
    if (rawJson === null) continue
    try {
      const parsed = JSON.parse(rawJson) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return next
      }
      const rec = { ...(parsed as Record<string, unknown>) }
      const existing = Array.isArray(rec.trustedWorkspaces)
        ? rec.trustedWorkspaces.filter(
            (v): v is string => typeof v === 'string',
          )
        : []
      if (!existing.includes(targetPath)) {
        rec.trustedWorkspaces = [...existing, targetPath]
      }
      const serialized = JSON.stringify(rec)
      if (inline) next[i] = `--settings=${serialized}`
      else next[i + 1] = serialized
      return next
    } catch {
      // Caller passed a file path or non-JSON `--settings`: never clobber it.
      return next
    }
  }
  next.splice(
    1,
    0,
    '--settings',
    JSON.stringify({ trustedWorkspaces: [targetPath] }),
  )
  return next
}

export function applyApproveTrustArgv(
  argv: readonly string[],
  extraArgv: readonly string[],
  conflictFlags: ReadonlySet<string>,
): string[] {
  if (argv.length === 0 || extraArgv.length === 0) return [...argv]
  const limit = findDoubleDashIndex(argv)
  if (hasAnyFlagBefore(argv, limit, conflictFlags)) return [...argv]
  const next = [...argv]
  next.splice(1, 0, ...extraArgv)
  return next
}

export function applyAgySettingsTrustArgv(
  argv: readonly string[],
  extraArgv: readonly string[],
): string[] {
  if (argv.length === 0 || extraArgv.length === 0) return [...argv]
  const limit = findDoubleDashIndex(argv)
  if (extraArgv.length === 2 && extraArgv[0] === '--settings') {
    try {
      const parsed = JSON.parse(extraArgv[1]!) as {
        trustedWorkspaces?: unknown
      }
      const target = Array.isArray(parsed.trustedWorkspaces)
        ? parsed.trustedWorkspaces[0]
        : null
      if (typeof target === 'string' && target.length > 0) {
        return mergeAgySettingsArgv(argv, limit, target)
      }
    } catch {
      return [...argv]
    }
  }
  return [...argv]
}

/**
 * Merges trust `extraArgv` cleanly into a prepared engine `argv` before `--`,
 * respecting explicit caller overrides (`--no-approve`, custom `--settings`).
 */
export function applyManagedTrustArgv(
  engine: ManagedTrustEngine,
  argv: readonly string[],
  extraArgv: readonly string[],
): string[] {
  if (engine === 'pi') {
    return applyApproveTrustArgv(argv, extraArgv, PI_APPROVE_FLAGS)
  }
  if (engine === 'vela') {
    return applyApproveTrustArgv(argv, extraArgv, VELA_APPROVE_FLAGS)
  }
  if (engine === 'agy') {
    return applyAgySettingsTrustArgv(argv, extraArgv)
  }
  return [...argv]
}

/**
 * Serializes asynchronous operations sharing `key` through `queues` without
 * holding stale map entries once the tail finishes.
 */
export async function withAsyncKeyLock<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => next)
  queues.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (queues.get(key) === chained) {
      queues.delete(key)
    }
  }
}
