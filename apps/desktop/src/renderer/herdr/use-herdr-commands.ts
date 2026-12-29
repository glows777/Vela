/**
 * Fetches, caches, and merges per-engine Herdr slash commands & local Skills
 * alongside Vela's `/btw` and `/side` side-chat commands for `HerdrChatView`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type HerdrSlashCommand,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { plainPrompt } from '../../shared/herdr-plain-prompt.ts'
import { isNonJsonlSlashCommand } from '../../shared/herdr-slash-echo.ts'
import {
  createTranslator,
  type TranslateFn,
} from '../../shared/i18n/translate.ts'
import type { ComposerSkillItem } from '../components/mention-trigger.ts'
import type { SlashCommandItem } from '../components/slash-commands.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { localizedUiSlashCommand } from '../intelligent-ui/ui-command.ts'
import { isHerdrNativeRewindEngine } from './herdr-message-actions.tsx'
import { localizedHerdrSideChatSlashCommands } from './herdr-side-chat.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import { detectHerdrTerminalEngine } from './view-helpers.ts'

const RENDERER_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 32

const DEFAULT_TUI_OPENING_COMMANDS: ReadonlySet<string> = new Set([
  'login',
  'logout',
  'settings',
  'config',
  'permissions',
  'mcp',
  'doctor',
  'resume',
  'tree',
])

const DEFAULT_VELA_TUI_OPENING_COMMANDS: ReadonlySet<string> = new Set([
  'new',
  'resume',
  'tree',
  'fork',
  'clone',
  'export',
  'approve',
  'status',
  'context',
  'usage',
  'skill',
  'skills',
  'extensions',
  'channel',
  'hooks',
  'hotkeys',
  'login',
  'logout',
  'update',
  'reconnect',
])

/** Vela commands that open an interactive picker or TUI-only notice when invoked bare, but run inline with arguments. */
const VELA_BARE_TUI_COMMANDS: ReadonlySet<string> = new Set([
  'model',
  'thinking',
  'name',
])

/** Vela built-in inline slash commands that never persist a `role: 'user'` message row in `vela.db`. */
const VELA_NON_PROMPT_INLINE_COMMANDS: ReadonlySet<string> = new Set([
  'dream',
  'memory',
  'tasks',
  'bashes',
  'compact',
  'name',
  'model',
  'thinking',
])

type CachedCommands = {
  commands: readonly HerdrSlashCommand[]
  expiresAtMs: number
}

const commandCache = new Map<string, CachedCommands>()

/** Extracts the lowercase command name and trimmed arguments from a leading `/command ...` draft. */
export function parseLeadingSlashCommand(
  text: string,
): { name: string; args: string } | null {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match?.[1]) return null
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
  }
}

/** Extracts the lowercase command name from a leading `/command ...` draft. */
export function parseLeadingSlashCommandName(text: string): string | null {
  return parseLeadingSlashCommand(text)?.name ?? null
}

/** True when submitting `text` to `engine` should switch to the interactive Terminal pane. */
export function isHerdrTuiCommand(input: {
  text: string
  engine: string | null | undefined
  loaded: boolean
  tuiCommandNames: ReadonlySet<string>
}): boolean {
  const parsed = parseLeadingSlashCommand(input.text)
  if (!parsed) return false
  const engine = normalizeHerdrEngine(input.engine)
  if (engine === 'vela') {
    if (!parsed.args && VELA_BARE_TUI_COMMANDS.has(parsed.name)) return true
    if (input.loaded) return input.tuiCommandNames.has(parsed.name)
    return DEFAULT_VELA_TUI_OPENING_COMMANDS.has(parsed.name)
  }
  if (input.loaded) return input.tuiCommandNames.has(parsed.name)
  return DEFAULT_TUI_OPENING_COMMANDS.has(parsed.name)
}

const DEFAULT_IMMEDIATE_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  ...DEFAULT_TUI_OPENING_COMMANDS,
  ...DEFAULT_VELA_TUI_OPENING_COMMANDS,
  'new',
  'clear',
  'compact',
  'model',
  'effort',
  'thinking',
  'plan',
  'status',
  'help',
  'cost',
  'context',
  'usage',
  'memory',
  'skills',
  'name',
  'dream',
  'tasks',
  'bashes',
])

/** True when a leading `/` command should bypass the follow-up queue and run immediately. */
function isHerdrImmediateSlashCommand(input: {
  text: string
  engine: string | null | undefined
  loaded: boolean
  tuiCommandNames: ReadonlySet<string>
  builtinCommandNames: ReadonlySet<string>
}): boolean {
  if (isHerdrTuiCommand(input)) return true
  const parsed = parseLeadingSlashCommand(input.text)
  if (!parsed) return false
  if (input.loaded) return input.builtinCommandNames.has(parsed.name)
  return DEFAULT_IMMEDIATE_SLASH_COMMANDS.has(parsed.name)
}

/**
 * True when submitting `text` should NOT enqueue an optimistic user chat bubble because
 * the engine handles it as a non-prompt built-in command without writing a user row.
 */
export function shouldSkipHerdrOptimisticBubble(
  text: string,
  engine: string | null | undefined,
): boolean {
  if (isNonJsonlSlashCommand(text, engine)) return true
  const normEngine = normalizeHerdrEngine(engine)
  if (normEngine === 'claude') {
    const trimmed = text.trim()
    if (trimmed.startsWith('!') && plainPrompt(trimmed) === trimmed) {
      return true
    }
  }
  if (normEngine !== 'vela') return false
  const parsed = parseLeadingSlashCommand(text)
  if (!parsed) return false
  return VELA_NON_PROMPT_INLINE_COMMANDS.has(parsed.name)
}

const DEFAULT_COMPACT_CAPABLE_ENGINES: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'pi',
  'agy',
  'vela',
])

/** Extracts bare skill items for `$` skill autocomplete from Herdr commands. */
function extractHerdrSkills(
  commands: readonly HerdrSlashCommand[],
): ComposerSkillItem[] {
  const seen = new Set<string>()
  const out: ComposerSkillItem[] = []
  for (const cmd of commands) {
    if (cmd.source !== 'skill') continue
    const raw = cmd.name.trim()
    const name = raw.toLowerCase().startsWith('skill:')
      ? raw.slice('skill:'.length).trim()
      : raw
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, description: cmd.description })
  }
  return out
}

/** Converts engine slash commands, `/ui`, `/rewind`, and Vela side-chat commands into `SlashMenu` items. */
export function toHerdrSlashMenuItems(
  commands: readonly HerdrSlashCommand[],
  supportsSideChat: boolean,
  t: TranslateFn = createTranslator(getLocaleState().locale),
  supportsRewind = false,
): SlashCommandItem[] {
  const uiSlashCommand = localizedUiSlashCommand(t)
  const rewindCommand: SlashCommandItem[] = supportsRewind
    ? [
        {
          name: 'rewind',
          description: t('herdr.rewind.slashDesc'),
          category: 'builtin',
        },
      ]
    : []
  const out: SlashCommandItem[] = supportsSideChat
    ? [
        ...localizedHerdrSideChatSlashCommands(t),
        ...rewindCommand,
        uiSlashCommand,
      ]
    : [...rewindCommand, uiSlashCommand]
  const seen = new Set(out.map((item) => item.name.toLowerCase()))

  for (const cmd of commands) {
    const key = cmd.name.toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    const category =
      cmd.source === 'skill'
        ? 'skill'
        : cmd.source === 'prompt'
          ? 'prompt'
          : cmd.opensTerminal
            ? 'terminal'
            : 'builtin'
    out.push({
      name: cmd.name,
      description: cmd.description,
      category,
    })
  }
  return out
}

function readCached(key: string): readonly HerdrSlashCommand[] | null {
  const hit = commandCache.get(key)
  if (!hit) return null
  if (hit.expiresAtMs <= Date.now()) {
    commandCache.delete(key)
    return null
  }
  return hit.commands
}

function writeCached(
  key: string,
  commands: readonly HerdrSlashCommand[],
): void {
  commandCache.delete(key)
  commandCache.set(key, {
    commands,
    expiresAtMs: Date.now() + RENDERER_CACHE_TTL_MS,
  })
  while (commandCache.size > MAX_CACHE_ENTRIES) {
    const oldest = commandCache.keys().next().value
    if (oldest === undefined) break
    commandCache.delete(oldest)
  }
}

/** True when a Herdr terminal supports native GUI `/rewind` in Composer and slash menu. */
export function supportsHerdrRewindCommand(
  terminal: Pick<HerdrTerminal, 'machine' | 'state'>,
  engine: string | null | undefined,
  enabled = true,
): boolean {
  return (
    enabled &&
    terminal.state === 'live' &&
    isHerdrNativeRewindEngine(engine, terminal.machine === null)
  )
}

export function useHerdrCommands(
  terminal: HerdrTerminal,
  enabled: boolean,
  supportsSideChat: boolean,
  snapshot?: HerdrSnapshot,
  boundEngine?: string,
) {
  const { t } = useI18n()
  const engine =
    normalizeHerdrEngine(boundEngine) ??
    detectHerdrTerminalEngine(terminal) ??
    ''
  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
  const inSnapshot =
    !snapshot ||
    snapshot.terminals.some((item) => item.address === terminal.address)
  const scopeKey = `${terminal.address}\0${engine}\0${cwd}`

  const [trackedScope, setTrackedScope] = useState(scopeKey)
  const [commands, setCommands] = useState<readonly HerdrSlashCommand[]>(
    () => (enabled ? readCached(scopeKey) : null) ?? [],
  )
  const [loaded, setLoaded] = useState(() =>
    Boolean(enabled && readCached(scopeKey)),
  )
  const seqRef = useRef(0)

  if (trackedScope !== scopeKey) {
    setTrackedScope(scopeKey)
    const hit = enabled ? readCached(scopeKey) : null
    setCommands(hit ?? [])
    setLoaded(Boolean(hit))
  }

  useEffect(() => {
    const seq = ++seqRef.current
    if (!enabled) {
      setCommands([])
      setLoaded(false)
      return
    }
    const cached = readCached(scopeKey)
    if (cached) {
      setCommands(cached)
      setLoaded(true)
      return
    }
    if (!inSnapshot) {
      setCommands([])
      setLoaded(false)
      return
    }
    const bridge = getHerdrBridge()
    if (typeof bridge?.listCommands !== 'function') {
      setCommands([])
      setLoaded(false)
      return
    }
    void bridge
      .listCommands(terminal.address)
      .then((list) => {
        if (seq !== seqRef.current) return
        const safe = Array.isArray(list) ? list : []
        if (safe.length === 0) {
          setCommands([])
          setLoaded(false)
          return
        }
        writeCached(scopeKey, safe)
        setCommands(safe)
        setLoaded(true)
      })
      .catch(() => {
        if (seq !== seqRef.current) return
        setCommands([])
        setLoaded(false)
      })
    return () => {
      seqRef.current++
    }
  }, [enabled, inSnapshot, scopeKey, terminal.address])

  const supportsRewind = supportsHerdrRewindCommand(terminal, engine, enabled)

  const items = useMemo(() => {
    if (!enabled) return undefined
    const merged = toHerdrSlashMenuItems(
      commands,
      supportsSideChat,
      t,
      supportsRewind,
    )
    return merged.length > 0 ? merged : undefined
  }, [enabled, commands, supportsSideChat, t, supportsRewind])

  const skills = useMemo(() => {
    if (!enabled) return []
    return extractHerdrSkills(commands)
  }, [enabled, commands])

  const supportsCompact = useMemo(() => {
    if (!enabled) return false
    if (loaded) {
      return commands.some((cmd) => cmd.name.toLowerCase() === 'compact')
    }
    return DEFAULT_COMPACT_CAPABLE_ENGINES.has(engine)
  }, [enabled, loaded, commands, engine])

  const tuiCommandNames = useMemo(() => {
    const set = new Set<string>()
    for (const cmd of commands) {
      if (cmd.opensTerminal) set.add(cmd.name.toLowerCase())
    }
    return set
  }, [commands])

  const builtinCommandNames = useMemo(() => {
    const set = new Set<string>()
    for (const cmd of commands) {
      if (cmd.source === 'builtin') set.add(cmd.name.toLowerCase())
    }
    return set
  }, [commands])

  const isTuiCommand = useCallback(
    (text: string): boolean =>
      isHerdrTuiCommand({ text, engine, loaded, tuiCommandNames }),
    [engine, loaded, tuiCommandNames],
  )

  const isImmediateSlashCommand = useCallback(
    (text: string): boolean =>
      isHerdrImmediateSlashCommand({
        text,
        engine,
        loaded,
        tuiCommandNames,
        builtinCommandNames,
      }),
    [engine, loaded, tuiCommandNames, builtinCommandNames],
  )

  const shouldSkipOptimisticBubble = useCallback(
    (text: string): boolean => shouldSkipHerdrOptimisticBubble(text, engine),
    [engine],
  )

  return {
    items,
    skills,
    supportsCompact,
    supportsRewind,
    isTuiCommand,
    isImmediateSlashCommand,
    shouldSkipOptimisticBubble,
  }
}

/** Intercepts `/rewind` in Herdr Composer and rejects attachments cleanly. */
export function tryInterceptHerdrRewindSlash(
  text: string,
  attachments: readonly unknown[] | undefined,
  onOpenRewind: (() => void) | undefined,
  t: TranslateFn,
): { handled: false } | { handled: true; accepted: boolean; notice?: string } {
  if (!onOpenRewind || parseLeadingSlashCommand(text)?.name !== 'rewind') {
    return { handled: false }
  }
  if (attachments?.length) {
    return {
      handled: true,
      accepted: false,
      notice: t('herdr.rewind.slashNoAttachments'),
    }
  }
  onOpenRewind()
  return { handled: true, accepted: true }
}
