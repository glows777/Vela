/**
 * Fetches, caches, and merges per-engine Herdr slash commands & local Skills
 * alongside Vela's `/btw` and `/side` side-chat commands for `HerdrChatView`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HerdrSlashCommand,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type { SlashCommandItem } from '../components/slash-commands.ts'
import { HERDR_SIDE_CHAT_SLASH_COMMANDS } from './herdr-side-chat.tsx'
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

type CachedCommands = {
  commands: readonly HerdrSlashCommand[]
  expiresAtMs: number
}

const commandCache = new Map<string, CachedCommands>()

/** Extracts the lowercase command name from a leading `/command ...` draft. */
export function parseLeadingSlashCommandName(text: string): string | null {
  const match = /^\/([^\s]+)/.exec(text.trim())
  return match?.[1] ? match[1].toLowerCase() : null
}

/** Converts engine slash commands and Vela side-chat commands into `SlashMenu` items. */
export function toHerdrSlashMenuItems(
  commands: readonly HerdrSlashCommand[],
  supportsSideChat: boolean,
): SlashCommandItem[] {
  const out: SlashCommandItem[] = supportsSideChat
    ? [...HERDR_SIDE_CHAT_SLASH_COMMANDS]
    : []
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

export function useHerdrCommands(
  terminal: HerdrTerminal,
  enabled: boolean,
  supportsSideChat: boolean,
  snapshot?: HerdrSnapshot,
) {
  const engine = detectHerdrTerminalEngine(terminal) ?? ''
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

  const items = useMemo(() => {
    const merged = toHerdrSlashMenuItems(commands, supportsSideChat)
    return merged.length > 0 ? merged : undefined
  }, [commands, supportsSideChat])

  const tuiCommandNames = useMemo(() => {
    const set = new Set<string>()
    for (const cmd of commands) {
      if (cmd.opensTerminal) set.add(cmd.name.toLowerCase())
    }
    return set
  }, [commands])

  const isTuiCommand = useCallback(
    (text: string): boolean => {
      const name = parseLeadingSlashCommandName(text)
      if (!name) return false
      if (loaded) return tuiCommandNames.has(name)
      return DEFAULT_TUI_OPENING_COMMANDS.has(name)
    },
    [loaded, tuiCommandNames],
  )

  return { items, isTuiCommand }
}
