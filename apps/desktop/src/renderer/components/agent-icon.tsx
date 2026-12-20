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

type MonochromeBrandEngine = Exclude<AgentIconEngine, 'shell' | 'vela'>

const MONO_VECTOR_SPEC: Readonly<
  Record<
    MonochromeBrandEngine,
    {
      viewBox: string
      paths: ReadonlyArray<{
        d: string
        opacity?: number
        fillRule?: 'nonzero' | 'evenodd'
      }>
    }
  >
> = {
  agy: {
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z',
      },
    ],
  },
  claude: {
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z',
        fillRule: 'nonzero',
      },
    ],
  },
  codex: {
    viewBox: '2.5 2.5 19 19',
    paths: [
      {
        d: 'M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z',
      },
    ],
  },
  pi: {
    viewBox: '110 110 580 580',
    paths: [
      {
        d: 'M165.29 165.29H517.36V400H400V282.65H165.29Z',
        opacity: 0.95,
      },
      {
        d: 'M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z',
        opacity: 0.68,
      },
      {
        d: 'M517.36 400H634.72V634.72H517.36Z',
        opacity: 0.82,
      },
    ],
  },
}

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
 * When `inactiveMuted` is set (sidebar agent rows), unselected icons stay monochrome/desaturated
 * and crossfade smoothly to full brand color only when their parent `group/nav-row` is selected.
 */
export function AgentIcon({
  engine,
  size = 14,
  inactiveMuted = false,
  className,
  title,
}: {
  engine?: string | null
  size?: number
  inactiveMuted?: boolean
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

  if (inactiveMuted && resolved !== 'vela') {
    const mono = MONO_VECTOR_SPEC[resolved]
    return (
      <span
        className={cn(
          'relative inline-flex flex-none items-center justify-center select-none',
          className,
        )}
        style={{ width: size, height: size }}
        data-agent-icon={resolved}
        data-inactive-muted="true"
        title={title}
        aria-hidden="true"
      >
        <svg
          viewBox={mono.viewBox}
          fill="currentColor"
          aria-hidden="true"
          data-agent-icon-layer="mono"
          className="absolute inset-0 block size-full text-subtle opacity-100 [transition:opacity_140ms_var(--vela-ease-standard),color_140ms_var(--vela-ease-standard)] group-hover/nav-row:text-muted group-aria-[current=page]/nav-row:opacity-0"
        >
          {mono.paths.map((path) => (
            <path
              key={path.d}
              d={path.d}
              opacity={path.opacity}
              fillRule={path.fillRule}
            />
          ))}
        </svg>
        <img
          src={AGENT_ICON_URLS[resolved]}
          alt=""
          draggable={false}
          data-agent-icon-layer="brand"
          className="absolute inset-0 block size-full object-contain opacity-0 [transition:opacity_140ms_var(--vela-ease-standard)] group-aria-[current=page]/nav-row:opacity-100"
        />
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
      data-inactive-muted={inactiveMuted ? 'true' : undefined}
      title={title}
      aria-hidden="true"
    >
      <img
        src={AGENT_ICON_URLS[resolved]}
        alt=""
        draggable={false}
        data-agent-icon-layer={inactiveMuted ? 'brand' : undefined}
        className={cn(
          'block size-full',
          resolved === 'vela'
            ? 'rounded-[var(--vela-radius-round)] object-cover bg-nav-selected'
            : 'object-contain',
          inactiveMuted &&
            resolved === 'vela' &&
            'grayscale contrast-[0.95] opacity-70 [transition:opacity_140ms_var(--vela-ease-standard),filter_140ms_var(--vela-ease-standard)] group-hover/nav-row:opacity-85 group-aria-[current=page]/nav-row:grayscale-0 group-aria-[current=page]/nav-row:contrast-100 group-aria-[current=page]/nav-row:opacity-100',
        )}
      />
    </span>
  )
}
