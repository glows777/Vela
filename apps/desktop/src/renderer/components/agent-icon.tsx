/**
 * Offline brand-color agent icons and engine-name/title helpers for Herdr & Home surfaces.
 *
 * Third-party brand SVG assets bundled in `src/assets/agents/`:
 * - `antigravity.svg`, `claude.svg`, `codex.svg`: from `lobehub/lobe-icons` (MIT License)
 * - `pi.svg`: from `pi.dev/logo.svg` / `mariozechner/pi-mono` (MIT License)
 */

import { Terminal } from 'lucide-react'
import antigravityIconUrl from '../../assets/agents/antigravity.svg'
import claudeIconUrl from '../../assets/agents/claude.svg'
import codexIconUrl from '../../assets/agents/codex.svg'
import piIconUrl from '../../assets/agents/pi.svg'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { cn } from '../ui/cn.ts'

export type AgentIconEngine =
  | 'agy'
  | 'claude'
  | 'codex'
  | 'pi'
  | 'vela'
  | 'shell'

const AGENT_DISPLAY_NAMES: Readonly<Record<AgentIconEngine, string>> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'pi',
  vela: 'Vela',
  shell: 'Terminal',
}

const AGENT_ICON_URLS: Readonly<
  Record<Exclude<AgentIconEngine, 'shell'>, string>
> = {
  agy: antigravityIconUrl,
  claude: claudeIconUrl,
  codex: codexIconUrl,
  pi: piIconUrl,
  vela: velaFaceUrl,
}

const KNOWN_ICON_ENGINES = new Set<string>([
  'agy',
  'claude',
  'codex',
  'pi',
  'vela',
])

const SHELL_ENGINE_NAMES = new Set<string>([
  'shell',
  'zsh',
  'bash',
  'sh',
  'fish',
  'nu',
  'nushell',
  'pwsh',
  'tcsh',
  'csh',
  'ksh',
  'dash',
  'login',
])

/**
 * Strips a redundant leading spinner glyph and/or CLI brand prefix injected by agent terminals
 * into OSC window titles (e.g. `Antigravity CLI · Desktop UI Bug Fixes` -> `Desktop UI Bug Fixes`,
 * `Claude Code · Fix tests` -> `Fix tests`, `✳ Fix tests` -> `Fix tests`).
 * Requires whitespace around dashes (` - `) and after colons (`: `) so kebab-case repo/branch
 * names (`vela-leader`, `pi-mono`, `claude-code`, `codex-cli`) are never corrupted.
 * Strips at most one spinner glyph and at most one brand prefix, and never returns empty.
 */
const LEADING_SPINNER_RE = /^[✳✽✢✶✻✺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠐⠂⠈⠁]\s+/
const BRAND_SEP = '(?:\\s*[·•|]\\s*|:\\s+|\\s+[-—–]\\s+)'
const OSC_BRAND_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:antigravity(?:\\s+cli)?|agy(?:\\s+cli)?)${BRAND_SEP}`, 'i'),
  new RegExp(`^(?:claude(?:\\s+code)?(?:\\s+cli)?)${BRAND_SEP}`, 'i'),
  new RegExp(`^(?:openai\\s+)?codex(?:\\s+cli)?${BRAND_SEP}`, 'i'),
  new RegExp(`^(?:pi(?:\\s+coding\\s+agent|\\s+cli)?)${BRAND_SEP}`, 'i'),
  new RegExp(`^vela(?:\\s+cli)?${BRAND_SEP}`, 'i'),
]

export function normalizeAgentIconEngine(raw?: string | null): AgentIconEngine {
  const normalized = normalizeHerdrEngine(raw)
  if (normalized && KNOWN_ICON_ENGINES.has(normalized)) {
    return normalized as AgentIconEngine
  }
  return 'shell'
}

export function isKnownAgentIconEngine(raw?: string | null): boolean {
  const normalized = normalizeHerdrEngine(raw)
  return Boolean(normalized && KNOWN_ICON_ENGINES.has(normalized))
}

export function agentDisplayName(raw?: string | null): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return AGENT_DISPLAY_NAMES.shell
  const normalized = normalizeHerdrEngine(trimmed)
  if (normalized && KNOWN_ICON_ENGINES.has(normalized)) {
    return AGENT_DISPLAY_NAMES[normalized as AgentIconEngine]
  }
  if (
    SHELL_ENGINE_NAMES.has(trimmed.toLowerCase()) ||
    (normalized && SHELL_ENGINE_NAMES.has(normalized))
  ) {
    return AGENT_DISPLAY_NAMES.shell
  }
  return normalized ?? trimmed
}

export function stripAgentTitlePrefix(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) return ''
  let current = trimmed
  const withoutSpinner = current.replace(LEADING_SPINNER_RE, '').trim()
  if (withoutSpinner && withoutSpinner !== current) {
    current = withoutSpinner
  }
  for (const pattern of OSC_BRAND_PREFIX_PATTERNS) {
    const next = current.replace(pattern, '').trim()
    if (next !== current) {
      return next || current
    }
  }
  return current || trimmed
}

/**
 * Renders the brand-color vector mark for a supported agent (`agy`, `claude`, `codex`, `pi`, `vela`),
 * falling back to Lucide `Terminal` for shells or generic commands.
 * Static SVG assets render via `<img>` so multi-instance gradients/masks never collide in DOM IDs.
 */
export function AgentIcon({
  engine,
  size = 14,
  className,
  title,
}: {
  engine?: string | null
  size?: number
  className?: string
  title?: string
}) {
  const resolved = normalizeAgentIconEngine(engine)
  if (resolved === 'shell') {
    return (
      <span
        className={cn(
          'inline-flex flex-none items-center justify-center',
          className,
        )}
        style={{ width: size, height: size }}
        data-agent-icon="shell"
        title={title}
        aria-hidden="true"
      >
        <Terminal size={size} aria-hidden="true" />
      </span>
    )
  }
  return (
    <span
      className={cn(
        'inline-flex flex-none items-center justify-center select-none',
        className,
      )}
      style={{ width: size, height: size }}
      data-agent-icon={resolved}
      title={title}
      aria-hidden="true"
    >
      <img
        src={AGENT_ICON_URLS[resolved]}
        alt=""
        draggable={false}
        className={cn(
          'block size-full',
          resolved === 'vela'
            ? 'rounded-[var(--vela-radius-round)] object-cover bg-nav-selected'
            : 'object-contain',
        )}
      />
    </span>
  )
}
