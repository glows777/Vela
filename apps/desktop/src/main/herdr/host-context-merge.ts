/**
 * Safe, bounded, fail-closed local user prompt-overlay reader and TOML top-level
 * `developer_instructions` extractor for launch-time host-context merging.
 *
 * Why this exists:
 * - `pi` and `vela` replace `~/.pi/agent/APPEND_SYSTEM.md` / `~/.vela/APPEND_SYSTEM.md`
 *   whenever `--append-system-prompt` is passed on the CLI.
 * - `codex` overrides top-level `developer_instructions` in `~/.codex/config.toml`
 *   whenever `-c developer_instructions=...` is passed on the CLI.
 *
 * Security & prompt-cache invariants:
 * - Read-only: never writes any file on launch and never touches `AGENTS.md` / `CLAUDE.md`.
 * - Static only: only merges static user instructions with static Vela context.
 * - Local only: callers must skip this helper for remote `--on` SSH launches.
 * - Bounded & non-blocking: `O_RDONLY | O_NONBLOCK`, caps user prompt text at 32 KiB
 *   (well below Linux's 128 KiB single-arg `MAX_ARG_STRLEN`) and `config.toml` at 256 KiB.
 * - Fail-closed: returns `{ status: 'blocked' }` on unreadable, oversized, NUL-bearing,
 *   non-regular, or syntactically corrupt config files so Vela never clobbers user config.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { extractArgvFlagValue } from '../../shared/herdr-resume.ts'

export const MAX_LOCAL_PROMPT_MERGE_BYTES = 32 * 1024
export const MAX_CODEX_CONFIG_BYTES = 256 * 1024
/** Hard UTF-8 byte ceiling on the encoded `developer_instructions="..."` argv token (half of Linux 128 KiB `MAX_ARG_STRLEN`). */
export const MAX_CODEX_ENCODED_ARG_BYTES = 64 * 1024

type LocalPromptMergeEngine = 'pi' | 'vela' | 'codex'

export type BlockedLocalPromptOverlay = {
  readonly engine: LocalPromptMergeEngine
  readonly sourcePath: string
  readonly reason: string
}

type LocalUserPromptOverlayOptions = {
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly velaAgentDir?: string
  readonly argv?: readonly string[]
  readonly onBlocked?: (info: BlockedLocalPromptOverlay) => void
}

type LocalUserPromptOverlayResult =
  | { readonly status: 'absent' }
  | {
      readonly status: 'found'
      readonly text: string
      readonly sourcePath: string
    }
  | {
      readonly status: 'blocked'
      readonly reason: string
      readonly sourcePath: string
    }

type ParsedTomlStringResult =
  | { readonly status: 'absent' }
  | { readonly status: 'found'; readonly value: string }
  | { readonly status: 'invalid'; readonly reason: string }

/**
 * Encodes a string as a valid TOML 1.0 basic string literal (`"..."`).
 * `JSON.stringify` matches TOML 1.0 basic string escapes except literal U+007F (DEL),
 * which TOML forbids unescaped.
 */
export function encodeTomlBasicString(value: string): string {
  return JSON.stringify(value).replaceAll('\x7f', '\\u007F')
}

/**
 * Surfaces an actionable fail-closed diagnostic when local user prompt merging
 * is skipped (via caller hook or `console.warn`).
 */
export function reportBlockedOverlay(
  info: BlockedLocalPromptOverlay,
  onBlocked?: (info: BlockedLocalPromptOverlay) => void,
): void {
  if (onBlocked) {
    onBlocked(info)
    return
  }
  console.warn(
    `[vela:host-context] Skipping ${info.engine} prompt merge for ${info.sourcePath}: ${info.reason}`,
  )
}

/**
 * Builds `developer_instructions=<toml-string>` while enforcing `MAX_CODEX_ENCODED_ARG_BYTES`
 * on the final UTF-8 argv token so TOML escape expansion cannot trigger `E2BIG`.
 * Returns `null` (after emitting a diagnostic) if the encoded token exceeds the ceiling.
 */
export function encodeCodexDeveloperInstructionsArg(
  text: string,
  sourcePath: string,
  onBlocked?: (info: BlockedLocalPromptOverlay) => void,
): string | null {
  const arg = `developer_instructions=${encodeTomlBasicString(text)}`
  const byteLength = Buffer.byteLength(arg, 'utf8')
  if (byteLength > MAX_CODEX_ENCODED_ARG_BYTES) {
    reportBlockedOverlay(
      {
        engine: 'codex',
        sourcePath,
        reason: `Encoded developer_instructions argument (${byteLength} bytes) exceeds ${MAX_CODEX_ENCODED_ARG_BYTES}-byte argv limit.`,
      },
      onBlocked,
    )
    return null
  }
  return arg
}

/**
 * Combines existing static user instructions with static Vela context without
 * duplicating Vela context if already present verbatim.
 */
export function mergeStaticPromptContext(
  existingUserText: string | null | undefined,
  velaContext: string,
): string {
  const existing = existingUserText?.trim() ?? ''
  if (!existing) return velaContext
  if (existing.includes(velaContext)) return existing
  return `${existing}\n\n${velaContext}`
}

function resolveConfigDir(
  rawDir: string | undefined,
  fallbackPath: string,
  homeDir: string,
): string {
  const trimmed = rawDir?.trim()
  if (!trimmed) return fallbackPath
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2))
  }
  return resolve(trimmed)
}

function resolveTargetConfigPath(
  engine: LocalPromptMergeEngine,
  options?: LocalUserPromptOverlayOptions,
): string {
  const env = options?.env ?? process.env
  const homeDir = resolve(
    options?.home?.trim() ||
      env.HOME?.trim() ||
      env.USERPROFILE?.trim() ||
      homedir(),
  )
  const argv = options?.argv ?? []

  if (engine === 'pi') {
    const dir = resolveConfigDir(
      extractArgvFlagValue(argv, ['--agent-dir']) ?? env.PI_CODING_AGENT_DIR,
      join(homeDir, '.pi', 'agent'),
      homeDir,
    )
    return join(dir, 'APPEND_SYSTEM.md')
  }

  if (engine === 'vela') {
    const dir = resolveConfigDir(
      options?.velaAgentDir ??
        extractArgvFlagValue(argv, ['--agent-dir']) ??
        env.VELA_DIR,
      join(homeDir, '.vela'),
      homeDir,
    )
    return join(dir, 'APPEND_SYSTEM.md')
  }

  const dir = resolveConfigDir(env.CODEX_HOME, join(homeDir, '.codex'), homeDir)
  return join(dir, 'config.toml')
}

type BoundedReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'ok'; readonly text: string }
  | { readonly status: 'blocked'; readonly reason: string }

function readLocalRegularFileBounded(
  filePath: string,
  maxBytes: number,
): BoundedReadResult {
  if (!filePath || filePath.includes('\0') || maxBytes <= 0) {
    return { status: 'blocked', reason: 'Invalid local config path.' }
  }
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(filePath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'absent' }
    }
    return {
      status: 'blocked',
      reason: `Could not open local config (${code ?? 'error'}).`,
    }
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) {
      return {
        status: 'blocked',
        reason: 'Local config is not a regular file.',
      }
    }
    if (info.size > maxBytes) {
      return {
        status: 'blocked',
        reason: `Local config exceeds ${maxBytes}-byte limit.`,
      }
    }
    if (info.size === 0) return { status: 'absent' }
    const buf = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const n = readSync(fd, buf, offset, info.size - offset, offset)
      if (n <= 0) break
      offset += n
    }
    const slice = buf.subarray(0, offset)
    if (slice.includes(0)) {
      return { status: 'blocked', reason: 'Local config contains NUL bytes.' }
    }
    const text = slice.toString('utf8').replace(/^\uFEFF/, '')
    return { status: 'ok', text }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return {
      status: 'blocked',
      reason: `Could not read local config (${code ?? 'error'}).`,
    }
  } finally {
    closeSync(fd)
  }
}

// ---------------------------------------------------------------------------
// Strict TOML 1.0 top-level `developer_instructions` scanner
// ---------------------------------------------------------------------------

function isBareKeyChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d ||
    code === 0x5f
  )
}

function isDisallowedSingleLineControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09) || code === 0x7f
}

function isDisallowedMultilineControl(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    code === 0x7f
  )
}

function decodeHexScalar(hex: string): string | null {
  if (!/^[0-9A-Fa-f]+$/.test(hex)) return null
  const cp = Number.parseInt(hex, 16)
  if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null
  return String.fromCodePoint(cp)
}

/**
 * Extracts top-level `developer_instructions` from a Codex `config.toml` document.
 * Stops at the first `[table]` / `[[array]]` header so profile/agent/project table
 * keys are never mistaken for top-level `developer_instructions`. Fails closed
 * (`status: 'invalid'`) on malformed top-level TOML, non-string values, or duplicates.
 */
export function extractCodexTopLevelDeveloperInstructions(
  configText: string,
): ParsedTomlStringResult {
  const src = configText.replace(/^\uFEFF/, '')
  if (src.includes('\0')) {
    return { status: 'invalid', reason: 'NUL byte in config.toml.' }
  }

  let pos = 0
  const len = src.length
  let foundValue: string | null = null

  const skipInlineWs = (): void => {
    while (pos < len && (src[pos] === ' ' || src[pos] === '\t')) pos++
  }

  const skipCommentToEol = (): void => {
    while (pos < len && src[pos] !== '\n' && src[pos] !== '\r') pos++
  }

  const skipWsAndComments = (): void => {
    while (pos < len) {
      const ch = src[pos]!
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        pos++
      } else if (ch === '#') {
        skipCommentToEol()
      } else {
        break
      }
    }
  }

  const parseEscape = (): string | null => {
    if (pos >= len) return null
    const esc = src[pos++]!
    switch (esc) {
      case 'b':
        return '\b'
      case 't':
        return '\t'
      case 'n':
        return '\n'
      case 'f':
        return '\f'
      case 'r':
        return '\r'
      case '"':
        return '"'
      case '\\':
        return '\\'
      case 'u': {
        if (pos + 4 > len) return null
        const hex = src.slice(pos, pos + 4)
        pos += 4
        return decodeHexScalar(hex)
      }
      case 'U': {
        if (pos + 8 > len) return null
        const hex = src.slice(pos, pos + 8)
        pos += 8
        return decodeHexScalar(hex)
      }
      default:
        return null
    }
  }

  const parseBasicString = (): string | null => {
    if (src[pos] !== '"') return null
    pos++
    let out = ''
    while (pos < len) {
      const ch = src[pos]!
      if (ch === '"') {
        pos++
        return out
      }
      if (ch === '\n' || ch === '\r') return null
      if (ch === '\\') {
        pos++
        const decoded = parseEscape()
        if (decoded === null) return null
        out += decoded
        continue
      }
      if (isDisallowedSingleLineControl(ch.charCodeAt(0))) return null
      out += ch
      pos++
    }
    return null
  }

  const parseMultilineBasicString = (): string | null => {
    if (!src.startsWith('"""', pos)) return null
    pos += 3
    if (src[pos] === '\r' && src[pos + 1] === '\n') pos += 2
    else if (src[pos] === '\n') pos++

    let out = ''
    while (pos < len) {
      if (src.startsWith('"""', pos)) {
        let quotes = 0
        while (pos + quotes < len && src[pos + quotes] === '"') quotes++
        if (quotes > 5) return null
        out += '"'.repeat(quotes - 3)
        pos += quotes
        return out
      }
      const ch = src[pos]!
      if (ch === '\\') {
        pos++
        let look = pos
        while (look < len && (src[look] === ' ' || src[look] === '\t')) look++
        if (
          src[look] === '\n' ||
          (src[look] === '\r' && src[look + 1] === '\n')
        ) {
          pos = look
          while (
            pos < len &&
            (src[pos] === ' ' ||
              src[pos] === '\t' ||
              src[pos] === '\r' ||
              src[pos] === '\n')
          ) {
            pos++
          }
          continue
        }
        const decoded = parseEscape()
        if (decoded === null) return null
        out += decoded
        continue
      }
      if (ch === '\r' && src[pos + 1] !== '\n') return null
      if (isDisallowedMultilineControl(ch.charCodeAt(0))) return null
      out += ch
      pos++
    }
    return null
  }

  const parseLiteralString = (): string | null => {
    if (src[pos] !== "'") return null
    pos++
    let out = ''
    while (pos < len) {
      const ch = src[pos]!
      if (ch === "'") {
        pos++
        return out
      }
      if (ch === '\n' || ch === '\r') return null
      if (isDisallowedSingleLineControl(ch.charCodeAt(0))) return null
      out += ch
      pos++
    }
    return null
  }

  const parseMultilineLiteralString = (): string | null => {
    if (!src.startsWith("'''", pos)) return null
    pos += 3
    if (src[pos] === '\r' && src[pos + 1] === '\n') pos += 2
    else if (src[pos] === '\n') pos++

    let out = ''
    while (pos < len) {
      if (src.startsWith("'''", pos)) {
        let quotes = 0
        while (pos + quotes < len && src[pos + quotes] === "'") quotes++
        if (quotes > 5) return null
        out += "'".repeat(quotes - 3)
        pos += quotes
        return out
      }
      const ch = src[pos]!
      if (ch === '\r' && src[pos + 1] !== '\n') return null
      if (isDisallowedMultilineControl(ch.charCodeAt(0))) return null
      out += ch
      pos++
    }
    return null
  }

  const parseStringValue = (): string | null => {
    if (src.startsWith('"""', pos)) return parseMultilineBasicString()
    if (src.startsWith("'''", pos)) return parseMultilineLiteralString()
    if (src[pos] === '"') return parseBasicString()
    if (src[pos] === "'") return parseLiteralString()
    return null
  }

  const parseKeySegment = (): string | null => {
    if (pos >= len) return null
    if (src[pos] === '"') return parseBasicString()
    if (src[pos] === "'") return parseLiteralString()
    const start = pos
    while (pos < len && isBareKeyChar(src[pos]!)) pos++
    return pos > start ? src.slice(start, pos) : null
  }

  const parseKeyPath = (): string[] | null => {
    const segs: string[] = []
    const first = parseKeySegment()
    if (first === null) return null
    segs.push(first)
    while (true) {
      skipInlineWs()
      if (src[pos] !== '.') break
      pos++
      skipInlineWs()
      const next = parseKeySegment()
      if (next === null) return null
      segs.push(next)
    }
    return segs
  }

  const skipDelimitedContainer = (
    open: '[' | '{',
    close: ']' | '}',
  ): boolean => {
    if (src[pos] !== open) return false
    pos++
    const stack: string[] = [close]
    while (pos < len && stack.length > 0) {
      const ch = src[pos]!
      if (ch === '#') {
        skipCommentToEol()
        continue
      }
      if (src.startsWith('"""', pos)) {
        if (parseMultilineBasicString() === null) return false
        continue
      }
      if (src.startsWith("'''", pos)) {
        if (parseMultilineLiteralString() === null) return false
        continue
      }
      if (ch === '"') {
        if (parseBasicString() === null) return false
        continue
      }
      if (ch === "'") {
        if (parseLiteralString() === null) return false
        continue
      }
      if (ch === '[') stack.push(']')
      else if (ch === '{') stack.push('}')
      else if (ch === ']' || ch === '}') {
        if (stack.pop() !== ch) return false
      }
      pos++
    }
    return stack.length === 0
  }

  const skipNonTargetValue = (): boolean => {
    if (pos >= len) return false
    const ch = src[pos]!
    if (ch === '"' || ch === "'") return parseStringValue() !== null
    if (ch === '[') return skipDelimitedContainer('[', ']')
    if (ch === '{') return skipDelimitedContainer('{', '}')
    const start = pos
    while (
      pos < len &&
      src[pos] !== '#' &&
      src[pos] !== '\n' &&
      src[pos] !== '\r'
    ) {
      pos++
    }
    return src.slice(start, pos).trim().length > 0
  }

  const consumeEndOfStatement = (): boolean => {
    skipInlineWs()
    if (pos >= len) return true
    if (src[pos] === '#') {
      skipCommentToEol()
      return true
    }
    if (src[pos] === '\r') {
      pos++
      if (src[pos] === '\n') pos++
      return true
    }
    if (src[pos] === '\n') {
      pos++
      return true
    }
    return false
  }

  while (pos < len) {
    skipWsAndComments()
    if (pos >= len) break
    // First `[table]` or `[[array]]` marks the end of top-level keys.
    if (src[pos] === '[') break

    const keyPath = parseKeyPath()
    if (!keyPath) {
      return {
        status: 'invalid',
        reason: 'Malformed top-level key in config.toml.',
      }
    }
    skipInlineWs()
    if (src[pos] !== '=') {
      return { status: 'invalid', reason: 'Expected "=" in config.toml.' }
    }
    pos++
    skipInlineWs()

    const isDevInstr =
      keyPath.length === 1 && keyPath[0] === 'developer_instructions'
    if (isDevInstr) {
      if (foundValue !== null) {
        return {
          status: 'invalid',
          reason: 'Duplicate top-level developer_instructions in config.toml.',
        }
      }
      const parsed = parseStringValue()
      if (parsed === null) {
        return {
          status: 'invalid',
          reason:
            'Invalid or non-string developer_instructions in config.toml.',
        }
      }
      if (!consumeEndOfStatement()) {
        return {
          status: 'invalid',
          reason:
            'Trailing tokens after developer_instructions in config.toml.',
        }
      }
      foundValue = parsed
    } else {
      if (!skipNonTargetValue() || !consumeEndOfStatement()) {
        return {
          status: 'invalid',
          reason: 'Malformed top-level value in config.toml.',
        }
      }
    }
  }

  return foundValue === null
    ? { status: 'absent' }
    : { status: 'found', value: foundValue }
}

/**
 * Reads any existing local user static prompt instructions that would otherwise
 * be clobbered by launch-time CLI flags for `pi`, `vela`, or `codex`.
 */
export function readLocalUserPromptOverlay(
  engine: LocalPromptMergeEngine,
  options?: LocalUserPromptOverlayOptions,
): LocalUserPromptOverlayResult {
  const sourcePath = resolveTargetConfigPath(engine, options)

  if (engine === 'pi' || engine === 'vela') {
    const read = readLocalRegularFileBounded(
      sourcePath,
      MAX_LOCAL_PROMPT_MERGE_BYTES,
    )
    if (read.status === 'absent') return { status: 'absent' }
    if (read.status === 'blocked') {
      return { status: 'blocked', reason: read.reason, sourcePath }
    }
    const trimmed = read.text.trim()
    return trimmed
      ? { status: 'found', text: trimmed, sourcePath }
      : { status: 'absent' }
  }

  const read = readLocalRegularFileBounded(sourcePath, MAX_CODEX_CONFIG_BYTES)
  if (read.status === 'absent') return { status: 'absent' }
  if (read.status === 'blocked') {
    return { status: 'blocked', reason: read.reason, sourcePath }
  }
  const extracted = extractCodexTopLevelDeveloperInstructions(read.text)
  if (extracted.status === 'absent') return { status: 'absent' }
  if (extracted.status === 'invalid') {
    return { status: 'blocked', reason: extracted.reason, sourcePath }
  }
  const trimmed = extracted.value.trim()
  if (!trimmed) return { status: 'absent' }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_LOCAL_PROMPT_MERGE_BYTES) {
    return {
      status: 'blocked',
      reason: `developer_instructions exceeds ${MAX_LOCAL_PROMPT_MERGE_BYTES}-byte merge limit.`,
      sourcePath,
    }
  }
  return { status: 'found', text: trimmed, sourcePath }
}

/**
 * Merges any readable local user prompt overlay (`APPEND_SYSTEM.md` for `pi`/`vela`
 * or top-level `developer_instructions` for `codex`) ahead of `basePrompt`.
 * Surfaces actionable diagnostics and marks `blocked: true` when local config is
 * unreadable, corrupt, or exceeds decoded/encoded size limits so callers fail closed
 * without silently clobbering user config or emitting `E2BIG` argv tokens.
 */
export function mergeLocalUserPromptOverlay(
  engine: string,
  basePrompt: string,
  options?: LocalUserPromptOverlayOptions,
): { readonly text: string; readonly blocked: boolean } {
  if (engine !== 'pi' && engine !== 'vela' && engine !== 'codex') {
    return { text: basePrompt, blocked: false }
  }
  const overlay = readLocalUserPromptOverlay(engine, options)
  if (overlay.status === 'blocked') {
    reportBlockedOverlay(
      {
        engine,
        sourcePath: overlay.sourcePath,
        reason: overlay.reason,
      },
      options?.onBlocked,
    )
    return { text: basePrompt, blocked: true }
  }
  if (overlay.status === 'found') {
    const merged = mergeStaticPromptContext(overlay.text, basePrompt)
    if (
      engine === 'codex' &&
      encodeCodexDeveloperInstructionsArg(
        merged,
        overlay.sourcePath,
        options?.onBlocked,
      ) === null
    ) {
      return { text: basePrompt, blocked: true }
    }
    return { text: merged, blocked: false }
  }
  return { text: basePrompt, blocked: false }
}
