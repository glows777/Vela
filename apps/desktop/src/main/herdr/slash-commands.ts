/**
 * Per-engine Herdr slash command catalog, bounded local Skills/prompts discovery
 * (`O_NOFOLLOW`, strict path containment, 5-minute TTL cache), and IPC dispatch.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { isMacTccSymlinkSafeSync } from '@glows777/vela/internal/shared/macos-tcc-guard'
import {
  type HerdrSlashCommand,
  type HerdrTerminal,
  normalizeHerdrEngine,
  terminalMachineOf,
} from '../../shared/herdr.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import type { HerdrClient } from './client.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from './safe-fs.ts'
import { toBindingTerminal } from './transcript-watch.ts'

export const HERDR_COMMANDS_CACHE_TTL_MS = 5 * 60 * 1000
export const HERDR_MAX_DISCOVERED_COMMANDS = 100

const MAX_COMMAND_FILE_BYTES = 64 * 1024
const MAX_FRONTMATTER_BYTES = 4096
const MAX_DESCRIPTION_CHARS = 160
const MAX_CACHE_ENTRIES = 64
const MAX_TERMINAL_LENGTH = 256
const VALID_COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls in terminal identifiers
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/

/** Resolve the canonical engine for slash command & mention handling. */
function resolveHerdrSlashEngine(terminal: HerdrTerminal): string | null {
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  if (detected !== 'unknown') return detected
  return normalizeHerdrEngine(terminal.engine)
}

/** True for CLIs (`claude`, `codex`) whose `@file` mention popup can swallow Enter. */
export function shouldCloseMentionForAddress(
  client: Pick<HerdrClient, 'getSnapshot'>,
  address: string,
): boolean {
  const terminal = client
    .getSnapshot()
    .terminals.find((item) => item.address === address)
  if (!terminal) return false
  const engine = resolveHerdrSlashEngine(terminal)
  return getHerdrEngineAdapter(engine)?.capabilities.closesMention ?? false
}

const TRAILING_MENTION_RE = /(?:^|\s)@\S+$/

/** Appends a trailing space when a non-slash prompt ends with `@mention` so CLI autocomplete does not swallow Enter. */
export function closeMention(text: string): string {
  const trimmed = text.trimEnd()
  if (!trimmed || trimmed.trimStart().startsWith('/')) return text
  if (!TRAILING_MENTION_RE.test(trimmed)) return text
  return text[trimmed.length] === ' ' ? text : `${trimmed} `
}

/** Return a copy of curated built-in commands for the given engine (or `[]` if unsupported). */
export function getBuiltinHerdrCommands(
  engine: string | null | undefined,
): HerdrSlashCommand[] {
  const adapter = getHerdrEngineAdapter(engine)
  return adapter ? adapter.builtinCommands.map((cmd) => ({ ...cmd })) : []
}

function isSafeEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith('.') &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  )
}

function resolveContainedDirectory(
  baseDir: string,
  segments: readonly string[],
): { path: string; realPath: string } | null {
  if (!baseDir || baseDir.includes('\0') || !isAbsolute(baseDir)) return null
  let baseStat: ReturnType<typeof lstatSync>
  try {
    baseStat = lstatSync(baseDir, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return null
  }
  let realBase: string
  try {
    realBase = realpathSync(baseDir)
  } catch {
    return null
  }
  let current = resolve(baseDir)
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('\0')
    )
      return null
    current = join(current, segment)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current, { throwIfNoEntry: false })
    } catch {
      return null
    }
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null
  }
  let realDir: string
  try {
    realDir = realpathSync(current)
  } catch {
    return null
  }
  if (!isStrictlyInside(realBase, realDir)) return null
  return { path: current, realPath: realDir }
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function cleanDescription(raw: string): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= MAX_DESCRIPTION_CHARS) return oneLine
  return `${oneLine.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`
}

function parseFrontmatterAndBody(content: string): {
  name?: string
  description?: string
  body: string
} {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) {
    return { body: content }
  }
  const head = content.slice(0, MAX_FRONTMATTER_BYTES)
  const endMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(head.slice(3))
  if (!endMatch) return { body: content }
  const yamlBlock = head.slice(3, 3 + endMatch.index)
  const body = content.slice(3 + endMatch.index + endMatch[0].length)
  const lines = yamlBlock.split(/\r?\n/)
  let name: string | undefined
  let description: string | undefined

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    let val = match[2]!.trim()
    if (val === '>' || val === '|' || val === '>-' || val === '|-') {
      const folded: string[] = []
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
        i++
        const nextLine = lines[i]!.trim()
        if (nextLine) folded.push(nextLine)
      }
      val = folded.join(' ')
    } else {
      val = unquoteYamlValue(val)
    }
    if (key === 'name' && val) name = val
    if (key === 'description' && val) description = val
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    body,
  }
}

function fallbackDescriptionFromBody(body: string, fallback: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^#+\s*/, '')
      .trim()
    if (!cleaned || cleaned.startsWith('```') || cleaned.startsWith('<!--')) {
      continue
    }
    return cleanDescription(cleaned)
  }
  return fallback
}

function normalizeCommandName(raw: string): string | null {
  const stripped = raw.trim().replace(/^\/+/, '')
  if (
    !stripped ||
    stripped.includes('..') ||
    !VALID_COMMAND_NAME_RE.test(stripped)
  ) {
    return null
  }
  return stripped
}

function readContainedRegularFile(
  realRoot: string,
  filePath: string,
): string | null {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(filePath, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_COMMAND_FILE_BYTES
  ) {
    return null
  }
  let realFile: string
  try {
    realFile = realpathSync(filePath)
  } catch {
    return null
  }
  if (!isStrictlyInside(realRoot, realFile)) return null
  return readLocalBoundedNoFollow(filePath, MAX_COMMAND_FILE_BYTES, {
    rejectOversize: true,
  })
}

function listSafeDirEntries(dirPath: string): string[] {
  try {
    return readdirSync(dirPath).sort().filter(isSafeEntryName)
  } catch {
    return []
  }
}

function scanMarkdownCommands(
  dir: { path: string; realPath: string },
  out: HerdrSlashCommand[],
  seenNames: Set<string>,
  maxTotal: number,
): void {
  for (const entry of listSafeDirEntries(dir.path)) {
    if (out.length >= maxTotal) return
    if (!entry.toLowerCase().endsWith('.md')) continue
    const content = readContainedRegularFile(
      dir.realPath,
      join(dir.path, entry),
    )
    if (content === null) continue
    const parsed = parseFrontmatterAndBody(content)
    const stem = entry.slice(0, -3)
    const name = normalizeCommandName(parsed.name ?? stem)
    if (!name) continue
    const key = name.toLowerCase()
    if (seenNames.has(key)) continue
    seenNames.add(key)
    const description = parsed.description
      ? cleanDescription(parsed.description)
      : fallbackDescriptionFromBody(parsed.body, 'Custom command')
    out.push({ name, description, source: 'prompt' })
  }
}

function resolveSkillSubdir(
  dirRealPath: string,
  subPath: string,
  allowedSharedRoot: string | null,
  homeDir: string,
): { path: string; realRoot: string } | null {
  let subStat: ReturnType<typeof lstatSync>
  try {
    subStat = lstatSync(subPath, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!subStat) return null

  if (subStat.isSymbolicLink()) {
    // Allow managed home-level skill symlinks (e.g. ~/.gemini/config/skills/<id>
    // -> ~/.agents/skills/<id>) ONLY when the resolved target is a real directory
    // strictly inside the verified non-symlink ~/.agents/skills root.
    if (!allowedSharedRoot) return null
    if (!isMacTccSymlinkSafeSync(subPath, { homeDir })) return null
    let realSub: string
    try {
      realSub = realpathSync(subPath)
    } catch {
      return null
    }
    if (!isStrictlyInside(allowedSharedRoot, realSub)) return null
    let targetStat: ReturnType<typeof lstatSync>
    try {
      targetStat = lstatSync(realSub, { throwIfNoEntry: false })
    } catch {
      return null
    }
    if (
      !targetStat ||
      targetStat.isSymbolicLink() ||
      !targetStat.isDirectory()
    ) {
      return null
    }
    return { path: realSub, realRoot: realSub }
  }

  if (!subStat.isDirectory()) return null
  let realSub: string
  try {
    realSub = realpathSync(subPath)
  } catch {
    return null
  }
  if (!isStrictlyInside(dirRealPath, realSub)) return null
  return { path: subPath, realRoot: dirRealPath }
}

function scanSkillDirectories(
  dir: { path: string; realPath: string },
  prefixSkill: boolean,
  out: HerdrSlashCommand[],
  seenNames: Set<string>,
  maxTotal: number,
  allowedSharedRoot: string | null,
  homeDir: string,
): void {
  for (const entry of listSafeDirEntries(dir.path)) {
    if (out.length >= maxTotal) return
    const target = resolveSkillSubdir(
      dir.realPath,
      join(dir.path, entry),
      allowedSharedRoot,
      homeDir,
    )
    if (!target) continue

    const content = readContainedRegularFile(
      target.realRoot,
      join(target.path, 'SKILL.md'),
    )
    if (content === null) continue
    const parsed = parseFrontmatterAndBody(content)
    const baseName = normalizeCommandName(parsed.name ?? entry)
    if (!baseName) continue
    const fullName =
      prefixSkill && !baseName.startsWith('skill:')
        ? `skill:${baseName}`
        : baseName
    const key = fullName.toLowerCase()
    if (seenNames.has(key)) continue
    seenNames.add(key)
    const description = parsed.description
      ? cleanDescription(parsed.description)
      : fallbackDescriptionFromBody(parsed.body, `Run ${baseName} skill`)
    out.push({ name: fullName, description, source: 'skill' })
  }
}

/**
 * Safely discover local slash commands and skills for a supported engine.
 * Enforces `O_NOFOLLOW`, path containment, symlink rejection, and the 100-entry cap.
 */
export function discoverLocalHerdrCommands(options: {
  engine: string | null | undefined
  homeDir: string
  cwd?: string
  maxDiscovered?: number
}): HerdrSlashCommand[] {
  const adapter = getHerdrEngineAdapter(options.engine)
  if (!adapter) return []
  const builtins = adapter.builtinCommands.map((cmd) => ({ ...cmd }))
  const seenNames = new Set(builtins.map((cmd) => cmd.name.toLowerCase()))
  const discovered: HerdrSlashCommand[] = []
  const limit = Math.max(
    0,
    Math.min(
      HERDR_MAX_DISCOVERED_COMMANDS,
      options.maxDiscovered ?? HERDR_MAX_DISCOVERED_COMMANDS,
    ),
  )
  const prefixSkill = adapter.prefixDiscoveredSkills ?? false
  const resolvedHome =
    options.homeDir && isAbsolute(options.homeDir)
      ? resolve(options.homeDir)
      : ''
  const sharedSkillsRoot =
    resolveContainedDirectory(options.homeDir, ['.agents', 'skills'])
      ?.realPath ?? null
  const specs = adapter.buildCommandScanSpecs(
    options.homeDir,
    options.cwd?.trim() ?? '',
  )
  for (const spec of specs) {
    if (discovered.length >= limit) break
    const resolved = resolveContainedDirectory(spec.baseDir, spec.segments)
    if (!resolved) continue
    if (spec.kind === 'markdown') {
      scanMarkdownCommands(resolved, discovered, seenNames, limit)
    } else {
      const allowedSharedRoot =
        resolvedHome && resolve(spec.baseDir) === resolvedHome
          ? sharedSkillsRoot
          : null
      scanSkillDirectories(
        resolved,
        prefixSkill,
        discovered,
        seenNames,
        limit,
        allowedSharedRoot,
        options.homeDir,
      )
    }
  }
  return [...builtins, ...discovered]
}

type CacheEntry = {
  commands: readonly HerdrSlashCommand[]
  expiresAtMs: number
}

export type HerdrSlashCommandServiceOptions = {
  homeDir?: string
  ttlMs?: number
  now?: () => number
}

export type HerdrSlashCommandServiceLike = {
  listForTerminal(terminal: HerdrTerminal): HerdrSlashCommand[]
}

/** TTL-cached `(engine, cwd)` command and skill discovery service for Herdr terminals. */
export class HerdrSlashCommandService implements HerdrSlashCommandServiceLike {
  private readonly homeDir: string
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly cache = new Map<string, CacheEntry>()

  constructor(options?: HerdrSlashCommandServiceOptions) {
    this.homeDir = options?.homeDir ?? homedir()
    this.ttlMs = options?.ttlMs ?? HERDR_COMMANDS_CACHE_TTL_MS
    this.now = options?.now ?? (() => Date.now())
  }

  listForTerminal(terminal: HerdrTerminal): HerdrSlashCommand[] {
    const engine = resolveHerdrSlashEngine(terminal)
    if (!engine || !getHerdrEngineAdapter(engine)) return []
    if (
      terminal.machine !== null ||
      terminalMachineOf(terminal.address) !== null
    ) {
      return getBuiltinHerdrCommands(engine)
    }
    const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
    const key = `${engine}\0${cwd}`
    const currentNow = this.now()
    const cached = this.cache.get(key)
    if (cached && cached.expiresAtMs > currentNow) {
      return cached.commands.map((cmd) => ({ ...cmd }))
    }
    const commands = discoverLocalHerdrCommands({
      engine,
      homeDir: this.homeDir,
      cwd,
    })
    this.cache.delete(key)
    this.cache.set(key, { commands, expiresAtMs: currentNow + this.ttlMs })
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    return commands.map((cmd) => ({ ...cmd }))
  }

  clear(): void {
    this.cache.clear()
  }
}

/** Validate and dispatch `listCommands` IPC requests on behalf of `ipc-dispatch.ts`. */
export function dispatchHerdrListCommands(
  client: Pick<HerdrClient, 'getSnapshot'>,
  request: Record<string, unknown>,
  service?: HerdrSlashCommandServiceLike,
): HerdrSlashCommand[] {
  const raw = request.terminal
  if (typeof raw !== 'string') {
    throw new TypeError('terminal must be a string')
  }
  if (raw.length > MAX_TERMINAL_LENGTH) {
    throw new RangeError(`terminal exceeds ${MAX_TERMINAL_LENGTH} characters`)
  }
  if (raw.length === 0 || CONTROL_CHARS_RE.test(raw)) {
    throw new TypeError('terminal must be a non-empty valid identifier')
  }
  const terminal = client
    .getSnapshot()
    .terminals.find((item) => item.address === raw)
  if (!terminal) return []
  if (service) return service.listForTerminal(terminal)
  return getBuiltinHerdrCommands(resolveHerdrSlashEngine(terminal))
}
