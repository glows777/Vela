/**
 * Per-engine Herdr slash command catalog, bounded local Skills/prompts discovery
 * (`O_NOFOLLOW`, strict path containment, 5-minute TTL cache), and IPC dispatch.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  type HerdrSlashCommand,
  type HerdrTerminal,
  normalizeHerdrEngine,
  terminalMachineOf,
} from '../../shared/herdr.ts'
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

type SupportedCommandEngine = 'claude' | 'codex' | 'pi' | 'agy' | 'vela'

function builtin(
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

const BUILTIN_COMMANDS: Readonly<
  Record<SupportedCommandEngine, readonly HerdrSlashCommand[]>
> = {
  claude: [
    builtin('compact', 'Compact conversation context to free up space'),
    builtin('clear', 'Clear conversation history and start fresh'),
    builtin('cost', 'Show token usage and session cost'),
    builtin('context', 'Inspect current context window usage'),
    builtin('doctor', 'Check Claude Code installation health', true),
    builtin('help', 'Show available Claude Code commands'),
    builtin('init', 'Initialize project CLAUDE.md guide'),
    builtin('login', 'Sign in or switch Anthropic account', true),
    builtin('logout', 'Sign out of Anthropic account', true),
    builtin('memory', 'View or edit CLAUDE.md memory files'),
    builtin('model', 'Switch or inspect active model'),
    builtin('effort', 'Set reasoning effort level'),
    builtin('permissions', 'View or edit tool permission rules', true),
    builtin('config', 'Open Claude Code configuration', true),
    builtin('resume', 'Resume a saved conversation', true),
    builtin('review', 'Request a code review of current changes'),
    builtin('plan', 'Switch to or inspect plan mode'),
    builtin('status', 'Show session, account, and connection status'),
    builtin('usage', 'Show current plan usage limits'),
    builtin('mcp', 'Manage MCP server connections', true),
    builtin('skills', 'List available skills'),
  ],
  codex: [
    builtin('compact', 'Compact conversation context to free up space'),
    builtin('clear', 'Clear conversation history and start fresh'),
    builtin('init', 'Initialize project AGENTS.md guide'),
    builtin('model', 'Switch or inspect active model'),
    builtin('permissions', 'Configure tool approval policy', true),
    builtin('plan', 'Switch to or inspect plan mode'),
    builtin('review', 'Review current repository changes'),
    builtin('resume', 'Resume a previous Codex session', true),
    builtin('status', 'Show session and model status'),
    builtin('mcp', 'Manage MCP server connections', true),
    builtin('skills', 'List available skills'),
    builtin('config', 'Open Codex configuration', true),
    builtin('login', 'Sign in to OpenAI account', true),
    builtin('logout', 'Sign out of OpenAI account', true),
    builtin('help', 'Show available Codex commands'),
  ],
  pi: [
    builtin('compact', 'Compact conversation context to free up space'),
    builtin('clear', 'Clear conversation history and start fresh'),
    builtin('model', 'Switch or inspect active model'),
    builtin('thinking', 'Set reasoning thinking level'),
    builtin('tree', 'Browse and switch conversation branches', true),
    builtin('fork', 'Fork conversation from a previous message'),
    builtin('resume', 'Resume a saved pi session', true),
    builtin('settings', 'Open pi settings', true),
    builtin('login', 'Sign in to a model provider', true),
    builtin('logout', 'Manage stored provider credentials', true),
    builtin('skills', 'List loaded skills'),
    builtin('status', 'Show session overview'),
    builtin('help', 'Show available pi commands'),
  ],
  agy: [
    builtin('compact', 'Compact conversation context to free up space'),
    builtin('clear', 'Clear conversation history and start fresh'),
    builtin('model', 'Switch or inspect active model'),
    builtin('plan', 'Switch to or inspect plan mode'),
    builtin('review', 'Review current repository changes'),
    builtin('status', 'Show session status'),
    builtin('skills', 'List available skills'),
    builtin('mcp', 'Manage MCP server connections', true),
    builtin('settings', 'Open Antigravity settings', true),
    builtin('login', 'Sign in to Antigravity', true),
    builtin('logout', 'Sign out of Antigravity', true),
    builtin('help', 'Show available Antigravity commands'),
  ],
  vela: [
    builtin('compact', 'Manually compact the session context (optional focus)'),
    builtin(
      'dream',
      'Consolidate memory against recent conversations in an isolated model call',
    ),
    builtin(
      'memory',
      'List memories (/memory search <keywords>, /memory lint)',
    ),
    builtin('tasks', "List this session's background tasks (/tasks stop <id>)"),
    builtin(
      'bashes',
      "List this session's background tasks (/tasks stop <id>)",
    ),
    builtin('name', 'Set the session name'),
    builtin('model', 'Select model (/model provider/id switches directly)'),
    builtin(
      'thinking',
      'Set reasoning thinking level (/thinking <level> switches directly)',
    ),
    builtin('new', 'Start a new session', true),
    builtin('resume', 'Resume a saved session', true),
    builtin('tree', 'Move to another point in the session tree', true),
    builtin('fork', 'Start a new session from before an earlier message', true),
    builtin('clone', 'Copy the current branch into a new session', true),
    builtin(
      'export',
      'Write the current branch as HTML (or .jsonl) [path]',
      true,
    ),
    builtin(
      'approve',
      'Review or resolve pending tool approvals (/approve [yes|no|cancel])',
      true,
    ),
    builtin('status', 'Show session overview', true),
    builtin('context', 'Show context window usage', true),
    builtin('usage', 'Show token usage and cost', true),
    builtin('skill', 'List skills (run one with /skill:<name>)', true),
    builtin('skills', 'List skills (run one with /skill:<name>)', true),
    builtin('extensions', 'Show loaded extensions', true),
    builtin('channel', 'Manage channels', true),
    builtin('hooks', 'Show registered hooks', true),
    builtin('hotkeys', 'Show keyboard shortcuts', true),
    builtin('login', 'Sign in to a provider or store its API key', true),
    builtin('logout', "Remove a provider's stored credential", true),
    builtin('update', 'Review an update for this installation', true),
    builtin(
      'reconnect',
      'Reconnect to the daemon, starting it if needed',
      true,
    ),
  ],
}

function isSupportedCommandEngine(
  engine: string | null | undefined,
): engine is SupportedCommandEngine {
  return Boolean(engine && Object.hasOwn(BUILTIN_COMMANDS, engine))
}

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
  return engine === 'claude' || engine === 'codex'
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
  const normalized = normalizeHerdrEngine(engine)
  if (!isSupportedCommandEngine(normalized)) return []
  return BUILTIN_COMMANDS[normalized].map((cmd) => ({ ...cmd }))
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

function scanSkillDirectories(
  dir: { path: string; realPath: string },
  prefixSkill: boolean,
  out: HerdrSlashCommand[],
  seenNames: Set<string>,
  maxTotal: number,
): void {
  for (const entry of listSafeDirEntries(dir.path)) {
    if (out.length >= maxTotal) return
    const subPath = join(dir.path, entry)
    let subStat: ReturnType<typeof lstatSync>
    try {
      subStat = lstatSync(subPath, { throwIfNoEntry: false })
    } catch {
      continue
    }
    if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) continue
    let realSub: string
    try {
      realSub = realpathSync(subPath)
    } catch {
      continue
    }
    if (!isStrictlyInside(dir.realPath, realSub)) continue

    const content = readContainedRegularFile(
      dir.realPath,
      join(subPath, 'SKILL.md'),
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

type ScanSpec = {
  baseDir: string
  segments: readonly string[]
  kind: 'markdown' | 'skills'
}

function buildScanSpecs(
  engine: SupportedCommandEngine,
  homeDir: string,
  cwd: string,
): ScanSpec[] {
  switch (engine) {
    case 'claude':
      return [
        ...(cwd
          ? [
              {
                baseDir: cwd,
                segments: ['.claude', 'commands'],
                kind: 'markdown' as const,
              },
              {
                baseDir: cwd,
                segments: ['.claude', 'skills'],
                kind: 'skills' as const,
              },
            ]
          : []),
        {
          baseDir: homeDir,
          segments: ['.claude', 'commands'],
          kind: 'markdown',
        },
        {
          baseDir: homeDir,
          segments: ['.claude', 'skills'],
          kind: 'skills',
        },
        {
          baseDir: homeDir,
          segments: ['.agents', 'skills'],
          kind: 'skills',
        },
      ]
    case 'codex':
      return [
        {
          baseDir: homeDir,
          segments: ['.codex', 'skills'],
          kind: 'skills',
        },
        {
          baseDir: homeDir,
          segments: ['.agents', 'skills'],
          kind: 'skills',
        },
      ]
    case 'pi':
      return [
        {
          baseDir: homeDir,
          segments: ['.pi', 'agent', 'prompts'],
          kind: 'markdown',
        },
        {
          baseDir: homeDir,
          segments: ['.agents', 'skills'],
          kind: 'skills',
        },
      ]
    case 'agy':
    case 'vela':
      return [
        {
          baseDir: homeDir,
          segments: ['.agents', 'skills'],
          kind: 'skills',
        },
      ]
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
  const normalized = normalizeHerdrEngine(options.engine)
  if (!isSupportedCommandEngine(normalized)) return []
  const builtins = getBuiltinHerdrCommands(normalized)
  const seenNames = new Set(builtins.map((cmd) => cmd.name.toLowerCase()))
  const discovered: HerdrSlashCommand[] = []
  const limit = Math.max(
    0,
    Math.min(
      HERDR_MAX_DISCOVERED_COMMANDS,
      options.maxDiscovered ?? HERDR_MAX_DISCOVERED_COMMANDS,
    ),
  )
  const prefixSkill = normalized === 'pi' || normalized === 'vela'
  const specs = buildScanSpecs(
    normalized,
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
      scanSkillDirectories(resolved, prefixSkill, discovered, seenNames, limit)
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
    if (!isSupportedCommandEngine(engine)) return []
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
