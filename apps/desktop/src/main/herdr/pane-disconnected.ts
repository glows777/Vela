/**
 * Pure bare-shell disconnected coding-agent detector (`DisconnectedInfo`).
 *
 * Detects when a live shell-hosted Herdr terminal that previously ran an agent
 * (or carries agent labels/identity) has dropped back to a bare interactive
 * shell prompt (`zsh`/`bash`/`fish`/POSIX/PowerShell/cmd) after printing a
 * reconnect/resume banner or crashing unexpectedly.
 *
 * Security & precision invariants:
 * - Strictly rejects active agent TUIs, modals/pickers, sleeping/resting panes,
 *   blocking confirmation/password prompts, and code/diff/log output.
 * - Strictly validates every extracted session ID against `isValidSessionId` /
 *   `isValidVelaSessionId` (never passing raw screen text to shell evaluation).
 * - Never duplicates `#1290` rate-limit / `Snoozed` detection.
 */

import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrDisconnectedInfo,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { stripAnsi } from './ansi.ts'
import {
  isValidSessionId,
  isValidVelaSessionId,
  UUID_RE,
} from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { hasBlockingShellPrompt } from './shell-rest.ts'
import {
  extractClaudeComposer,
  extractCodexComposer,
  extractGrokComposer,
  extractPiComposer,
  isScreenBlockedOrModal,
} from './submit-screen.ts'

export type DisconnectedParseContext = {
  /** Prior normalized agent engine observed or inferred from terminal metadata. */
  priorAgent?: string | null
  /** Validated prior session ID from terminal identity/binding when available. */
  priorSessionId?: string | null
  /** True when the terminal dropped to bare shell directly from `working`/`blocked`. */
  unexpectedExit?: boolean
  /** When true (weak provenance such as `reported: true` only), require an explicit resume banner. */
  bannerOnly?: boolean
}

export type ParsedDisconnectedScreen = Omit<
  HerdrDisconnectedInfo,
  'detectedAtMs'
> & {
  /** True when matched from an explicit agent resume/reconnect banner. */
  fromBanner: boolean
}

const SHELL_COMMANDS = new Set([
  'zsh',
  'bash',
  'fish',
  'sh',
  'dash',
  'ksh',
  'tcsh',
  'csh',
  'ash',
  'nu',
  'nushell',
  'pwsh',
  'powershell',
  'cmd',
])

const KNOWN_AGENT_ENGINES = new Set([
  'claude',
  'codex',
  'pi',
  'omp',
  'agy',
  'vela',
  'grok',
])

const RESUMABLE_ENGINE_SET = new Set<string>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])

const WIN_SHELL_PROMPT_RE =
  /^(?:PS\s+[A-Za-z]:\\[^>]*>|PS\s+[^>]*>|[A-Za-z]:\\[^>]*>)$/
const STRICT_SHELL_END_RE = /[%$#>❯➜λ»→]$/
const STRICT_SHELL_HEAD_RE = /^[➜❯λ]\s/
const MARKDOWN_QUOTE_RE = /^>\s+\S/
const AGENT_FOOTER_NOTICE_RE =
  /(?:\?\s*for shortcuts|shift\+tab\s+to\s+cycle|\besc(?:ape)?\s+to\s+cancel\b|\benter\s+to\s+(?:confirm|select|submit)\b|\bpress enter to confirm\b)/i
const SLEEP_NOTICE_RE = /(?:\[(?:Alma|Vela)\]\s+Asleep:|vela-rest\.sh)/i

// Earlier shell command lines used as an upward stop boundary so scrollback
// from previous manual commands (e.g. `cat`, `git diff`, `echo`) never leaks
// into disconnect detection.
const EARLIER_SHELL_CMD_RE =
  /^(?:PS\s+[^>]*>\s+\S|[A-Za-z]:\\[^>]*>\s+\S|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+[^\n]*?[%$#>]\s+\S|(?:bash|zsh|sh|dash|ksh)(?:-[\d.]+)?[$%#]\s+\S|[$%#]\s+\S|[➜❯λ]\s+\S.*?\s+(?:cat|echo|printf|git|rg|grep|head|tail|sed|awk|less|more|bat|bun|node|python3?|vim|nvim|ls|cd|rm|cp|mv)\b)/i

// Reject diff hunks, line-numbered code views, comments, and source assignments
// so ordinary code/diff output mentioning resume strings never triggers a match.
const CODE_OR_DIFF_LINE_RE =
  /^(?:[+-](?:[^\s-]|[+-]{2})|@@\s|\d+\s*[│|:]\s|\/\/|\/\*|\*\s|(?:export\s+)?(?:const|let|var|func|function|return|expect|test|it)\b|re[A-Z]\w*\s*=)/

const LINE_LEAD = '(?:^|\\n)\\s*(?:[■⚠✕✗•·│]\\s*)?'
const BANNER_LEAD = `(?:${LINE_LEAD}|[.!?;]\\s+)`
const RESUME_LEAD_PHRASE =
  '(?:resume\\s+this\\s+session\\s+with:?|to\\s+continue(?:\\s+this\\s+session)?,\\s*run:?|to\\s+reconnect,\\s*run:?)'
const CODEX_DISCONNECTED_RE = /disconnected from this task\b[^\n]*/i
const CODEX_RESUME_RE = new RegExp(
  `${BANNER_LEAD}(${RESUME_LEAD_PHRASE})\\s*(?:\\n\\s*)?codex(?:\\.exe)?\\s+resume\\s+([^\\s]+(?:\\n[0-9a-f-]+)?)([^\\n]*)`,
  'i',
)
const CLAUDE_RESUME_RE = new RegExp(
  `${BANNER_LEAD}${RESUME_LEAD_PHRASE}\\s*(?:\\n\\s*)?claude(?:\\.exe)?\\s+(?:--resume|-r)\\s+([^\\s]+)([^\\n]*)`,
  'i',
)
const PI_RESUME_WITH_LEAD_RE = new RegExp(
  `${BANNER_LEAD}${RESUME_LEAD_PHRASE}\\s*(?:\\n\\s*)?(pi|omp)(?:\\.exe)?\\s+(?:--session|--resume)\\s+([^\\s]+)([^\\n]*)`,
  'i',
)
const PI_RESUME_BARE_RE = new RegExp(
  `${LINE_LEAD}(pi|omp)(?:\\.exe)?\\s+(?:--session|--resume)\\s+([^\\s]+)([^\\n]*)`,
  'i',
)
const AGY_RESUME_RE = new RegExp(
  `(?:${BANNER_LEAD}${RESUME_LEAD_PHRASE}\\s*(?:\\n\\s*)?|${LINE_LEAD})agy(?:\\.exe)?\\s+(?:--resume|-r|--conversation)\\s+([^\\s]+)([^\\n]*)`,
  'i',
)
const VELA_RESUME_RE = new RegExp(
  `(?:${BANNER_LEAD}${RESUME_LEAD_PHRASE}\\s*(?:\\n\\s*)?|${LINE_LEAD})vela(?:\\.exe)?\\s+--session\\s+([^\\s]+)([^\\n]*)`,
  'i',
)
const TRAILING_RESUME_PHRASE_RE =
  /\s*(?:resume\s+this\s+session\s+with:?|to\s+continue(?:\s+this\s+session)?,\s*run:?|to\s+reconnect,\s*run:?).*$/i
const SHELL_META_RE = /[;|&$`<>]/

const DISCONNECTED_HINT_RE =
  /(?:disconnected from this task|connection (?:closed|lost|reset|dropped|terminated)|session (?:disconnected|terminated|crashed|aborted)|exited unexpectedly|to reconnect,\s*run:)/i

const GENERIC_CRASH_OR_DISCONNECT_RE =
  /(?:disconnected from this task|connection (?:closed|lost|reset|dropped|terminated)|session (?:disconnected|terminated|crashed|aborted)|exited unexpectedly|terminated (?:unexpectedly|by signal)|segmentation fault|bus error|illegal instruction|abort trap|\bfatal error:|\bpanic:|\bkilled(?::\s*\d+)?$)/i

const MAX_TAIL_LINES = 16
const MAX_REASON_CHARS = 180

export function isResumableDisconnectedEngine(
  raw: string | null | undefined,
): raw is ResumableEngineId {
  const norm = normalizeHerdrEngine(raw)
  return Boolean(norm && RESUMABLE_ENGINE_SET.has(norm))
}

export function isValidDisconnectedSessionId(
  agent: string,
  sessionId: string | null | undefined,
): sessionId is string {
  if (!sessionId || sessionId.startsWith('-')) return false
  if (agent === 'vela') return isValidVelaSessionId(sessionId)
  return isValidSessionId(sessionId)
}

export function extractDisconnectedBindingRef(
  binding: SessionBinding | null | undefined,
): { agent: ResumableEngineId; sessionId: string; path?: string } | null {
  if (!binding) return null
  if (binding.kind === 'file' || binding.kind === 'vela-rpc') {
    if (!isValidDisconnectedSessionId(binding.engine, binding.sessionId)) {
      return null
    }
    return {
      agent: binding.engine,
      sessionId: binding.sessionId,
      ...(binding.kind === 'file' ? { path: binding.path } : {}),
    }
  }
  return null
}

export function canQuoteResumeArgvForShell(
  shellArgv: readonly string[],
  resumeArgv: readonly string[],
): boolean {
  const shellName = normalizeHerdrEngine(shellArgv[0])
  if (shellName === 'fish') {
    // Fish treats `\'` inside single quotes differently from POSIX `'\''`.
    return resumeArgv.every((arg) => !arg.includes("'") && !arg.includes('\\'))
  }
  return true
}

export function hasAgentProvenanceLabel(
  labels: Readonly<Record<string, string>>,
): boolean {
  return Boolean(
    labels[HERDR_GUI_LAUNCH_LABEL] === '1' ||
      labels['vela.session']?.trim() ||
      labels['alma.session']?.trim() ||
      labels['pi.session_file']?.trim() ||
      labels['herdr.resume']?.trim() ||
      labels['hc.resume']?.trim() ||
      labels['vela.keep_resume']?.trim(),
  )
}

export function formatCanonicalResumeCommand(
  agent: string,
  sessionId: string,
): string | undefined {
  if (!isValidDisconnectedSessionId(agent, sessionId)) return undefined
  switch (agent) {
    case 'codex':
      return `codex resume ${sessionId}`
    case 'claude':
      return `claude --resume ${sessionId}`
    case 'pi':
      return `pi --session ${sessionId}`
    case 'omp':
      return `omp --session ${sessionId}`
    case 'agy':
      return `agy --resume ${sessionId}`
    case 'vela':
      return `vela --session ${sessionId}`
    default:
      return undefined
  }
}

function isShellCommandName(raw: string | null | undefined): boolean {
  const norm = normalizeHerdrEngine(raw)
  return norm !== null && SHELL_COMMANDS.has(norm)
}

function isShellArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false
  const effective = unwrapHerdrShellArgv(argv)
  return isShellCommandName(effective[0])
}

/**
 * True when `terminal` is live and currently sitting at its host interactive
 * shell foreground (never matching a subshell spawned under a live agent).
 */
export function isShellForegroundTerminal(
  terminal: Pick<HerdrTerminal, 'state' | 'pid' | 'foreground' | 'argv'>,
): boolean {
  if (terminal.state !== 'live') return false
  const fg = terminal.foreground
  if (!fg) return false
  const fgName = fg.name.trim()
  const fgIsShell = fgName
    ? isShellCommandName(fgName)
    : isShellCommandName(fg.argv[0])
  if (!fgIsShell) return false
  if (terminal.pid !== null) {
    return fg.pid === terminal.pid
  }
  return isShellArgv(terminal.argv)
}

/**
 * Resolves the currently running coding-agent engine from live foreground /
 * active status / launch argv (ignoring any projected shell fallback).
 */
export function detectRunningAgentEngine(
  terminal: Pick<
    HerdrTerminal,
    'state' | 'pid' | 'foreground' | 'status' | 'argv'
  >,
): string | null {
  if (terminal.state !== 'live') return null
  if (isShellForegroundTerminal(terminal)) return null
  const fgArgv0 = terminal.foreground?.argv.length
    ? normalizeHerdrEngine(unwrapHerdrShellArgv(terminal.foreground.argv)[0])
    : null
  const fgName = normalizeHerdrEngine(terminal.foreground?.name)
  const statusApp = normalizeHerdrEngine(terminal.status?.app)
  const argv0 = normalizeHerdrEngine(unwrapHerdrShellArgv(terminal.argv)[0])
  for (const cand of [fgArgv0, fgName, statusApp, argv0]) {
    if (cand && KNOWN_AGENT_ENGINES.has(cand)) return cand
  }
  return null
}

function lastNonEmptyLine(clean: string): string {
  const lines = clean.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function looksLikeBarePromptLine(line: string): boolean {
  if (!line) return false
  if (WIN_SHELL_PROMPT_RE.test(line)) return true
  if (MARKDOWN_QUOTE_RE.test(line)) return false
  if (line.endsWith('>') && line.includes('<')) return false
  return STRICT_SHELL_END_RE.test(line) || STRICT_SHELL_HEAD_RE.test(line)
}

/**
 * Reports whether `screen` ends at a bare interactive shell prompt with no
 * active agent composer, footer, picker, approval dialog, blocking shell
 * prompt, or intentional sleep notice.
 */
export function isBareShellScreen(screen: string): boolean {
  if (!screen) return false
  const clean = stripAnsi(screen, 'screen')
  const bottom = lastNonEmptyLine(clean)
  if (!looksLikeBarePromptLine(bottom)) return false
  if (hasBlockingShellPrompt(screen) !== null) return false
  if (isScreenBlockedOrModal(screen)) return false
  if (extractClaudeComposer(screen) !== null) return false
  if (extractCodexComposer(screen) !== null) return false
  if (extractGrokComposer(screen) !== null) return false
  if (extractPiComposer(screen) !== null) return false

  const rawLines = clean.split(/\r?\n/)
  for (let i = rawLines.length - 1, seen = 0; i >= 0 && seen < 8; i--) {
    const t = rawLines[i]!.trim()
    if (!t) continue
    seen++
    if (seen <= 6 && AGENT_FOOTER_NOTICE_RE.test(t)) return false
    if (SLEEP_NOTICE_RE.test(t)) return false
  }
  return true
}

function collectScreenTailAbovePrompt(clean: string): string[] {
  const rawLines = clean.split(/\r?\n/)
  const tail: string[] = []
  let seenPrompt = false
  for (
    let i = rawLines.length - 1;
    i >= 0 && tail.length < MAX_TAIL_LINES;
    i--
  ) {
    const trimmed = rawLines[i]!.trim()
    if (!trimmed) continue
    if (!seenPrompt) {
      seenPrompt = true
      continue
    }
    if (EARLIER_SHELL_CMD_RE.test(trimmed)) break
    tail.push(trimmed)
  }
  tail.reverse()
  return tail
}

function filterCleanBannerLines(lines: readonly string[]): string[] {
  return lines.filter((line) => !CODE_OR_DIFF_LINE_RE.test(line))
}

function normalizeCandidateId(raw: string): string {
  let trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1)
  }
  if (SHELL_META_RE.test(trimmed)) return ''
  const withoutTrailingPunct = trimmed.replace(/[.,)]+$/, '')
  if (UUID_RE.test(withoutTrailingPunct)) {
    return withoutTrailingPunct.toLowerCase()
  }
  return withoutTrailingPunct
}

function hasUnsafeTrailingText(tail: string | undefined): boolean {
  return Boolean(tail && SHELL_META_RE.test(tail))
}

function extractCodexSessionIdToken(rawToken: string): string | null {
  if (rawToken.includes('\n')) {
    const parts = rawToken.split('\n').map((p) => p.trim())
    const first = normalizeCandidateId(parts[0] ?? '')
    if (UUID_RE.test(first)) return first
    const joined = parts.join('').replace(/\s+/g, '')
    const head36 = joined.slice(0, 36)
    if (UUID_RE.test(head36)) return head36.toLowerCase()
    return isValidDisconnectedSessionId('codex', first) ? first : null
  }
  const candidate = normalizeCandidateId(rawToken)
  return isValidDisconnectedSessionId('codex', candidate) ? candidate : null
}

function extractPiOrOmpSessionIdToken(
  agent: 'pi' | 'omp',
  rawToken: string,
): string | null {
  const cleaned = normalizeCandidateId(rawToken)
  if (!cleaned || cleaned.startsWith('-')) return null
  if (
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    cleaned.endsWith('.jsonl')
  ) {
    const norm = cleaned.replaceAll('\\', '/')
    const base = norm.slice(norm.lastIndexOf('/') + 1)
    if (!base.endsWith('.jsonl')) return null
    const stem = base.slice(0, -6)
    const idx = stem.lastIndexOf('_')
    const uuid = idx >= 0 ? stem.slice(idx + 1) : stem
    return UUID_RE.test(uuid) ? uuid.toLowerCase() : null
  }
  return isValidDisconnectedSessionId(agent, cleaned) ? cleaned : null
}

function clampReason(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (compact.length <= MAX_REASON_CHARS) return compact
  return `${compact.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…`
}

function findReasonLine(
  lines: readonly string[],
  pattern: RegExp,
): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!pattern.test(line)) continue
    const stripped = line
      .replace(/^[■⚠✕✗•·│\s]+/, '')
      .replace(TRAILING_RESUME_PHRASE_RE, '')
      .trim()
    if (stripped) return clampReason(stripped)
  }
  return null
}

export function computeDisconnectedProbeSignature(
  terminal: Pick<HerdrTerminal, 'foreground' | 'turn' | 'status_ms' | 'labels'>,
  rememberedSeenAtMs?: number,
): string {
  return [
    terminal.foreground?.pid ?? 0,
    terminal.turn,
    terminal.status_ms ?? 0,
    rememberedSeenAtMs ?? 0,
    terminal.labels['vela.session'] ?? '',
  ].join(':')
}

/**
 * Inspects a live terminal screen for an abnormal agent disconnect/exit back
 * to a bare interactive shell prompt.
 */
export function parseScreenDisconnected(
  screen: string,
  context?: DisconnectedParseContext,
): ParsedDisconnectedScreen | null {
  if (!isBareShellScreen(screen)) return null
  const clean = stripAnsi(screen, 'screen')
  const tail = collectScreenTailAbovePrompt(clean)
  const cleanLines = filterCleanBannerLines(tail)
  const block = cleanLines.join('\n')

  if (block) {
    const codexMatch = CODEX_RESUME_RE.exec(block)
    if (codexMatch?.[2] && !hasUnsafeTrailingText(codexMatch[3])) {
      const sessionId = extractCodexSessionIdToken(codexMatch[2])
      if (sessionId) {
        const isReconnect = /reconnect/i.test(codexMatch[1] ?? '')
        const rawReasonLine = CODEX_DISCONNECTED_RE.exec(block)?.[0]
        const reasonLine = rawReasonLine
          ?.replace(TRAILING_RESUME_PHRASE_RE, '')
          .trim()
        const reason = reasonLine
          ? clampReason(reasonLine)
          : isReconnect
            ? 'Disconnected from task'
            : 'Session exited'
        return {
          agent: 'codex',
          sessionId,
          command: formatCanonicalResumeCommand('codex', sessionId),
          reason,
          fromBanner: true,
        }
      }
    }

    const claudeMatch = CLAUDE_RESUME_RE.exec(block)
    if (claudeMatch?.[1] && !hasUnsafeTrailingText(claudeMatch[2])) {
      const sessionId = normalizeCandidateId(claudeMatch[1])
      if (isValidDisconnectedSessionId('claude', sessionId)) {
        const reason =
          findReasonLine(cleanLines, DISCONNECTED_HINT_RE) ?? 'Session exited'
        return {
          agent: 'claude',
          sessionId,
          command: formatCanonicalResumeCommand('claude', sessionId),
          reason,
          fromBanner: true,
        }
      }
    }

    const piLeadMatch = PI_RESUME_WITH_LEAD_RE.exec(block)
    const piBareMatch =
      !piLeadMatch && DISCONNECTED_HINT_RE.test(block)
        ? PI_RESUME_BARE_RE.exec(block)
        : null
    const piMatch = piLeadMatch ?? piBareMatch
    if (piMatch?.[1] && piMatch[2] && !hasUnsafeTrailingText(piMatch[3])) {
      const agent = piMatch[1].toLowerCase() === 'omp' ? 'omp' : 'pi'
      const sessionId = extractPiOrOmpSessionIdToken(agent, piMatch[2])
      if (sessionId) {
        const reason =
          findReasonLine(cleanLines, DISCONNECTED_HINT_RE) ?? 'Session exited'
        return {
          agent,
          sessionId,
          command: formatCanonicalResumeCommand(agent, sessionId),
          reason,
          fromBanner: true,
        }
      }
    }

    if (DISCONNECTED_HINT_RE.test(block)) {
      const agyMatch = AGY_RESUME_RE.exec(block)
      if (agyMatch?.[1] && !hasUnsafeTrailingText(agyMatch[2])) {
        const sessionId = normalizeCandidateId(agyMatch[1])
        if (isValidDisconnectedSessionId('agy', sessionId)) {
          const reason =
            findReasonLine(cleanLines, DISCONNECTED_HINT_RE) ?? 'Session exited'
          return {
            agent: 'agy',
            sessionId,
            command: formatCanonicalResumeCommand('agy', sessionId),
            reason,
            fromBanner: true,
          }
        }
      }

      const velaMatch = VELA_RESUME_RE.exec(block)
      if (velaMatch?.[1] && !hasUnsafeTrailingText(velaMatch[2])) {
        const sessionId = normalizeCandidateId(velaMatch[1])
        if (isValidDisconnectedSessionId('vela', sessionId)) {
          const reason =
            findReasonLine(cleanLines, DISCONNECTED_HINT_RE) ?? 'Session exited'
          return {
            agent: 'vela',
            sessionId,
            command: formatCanonicalResumeCommand('vela', sessionId),
            reason,
            fromBanner: true,
          }
        }
      }
    }
  }

  if (context?.bannerOnly) return null

  const priorAgent = normalizeHerdrEngine(context?.priorAgent)
  if (!priorAgent || !KNOWN_AGENT_ENGINES.has(priorAgent)) return null

  const crashLine = block
    ? findReasonLine(cleanLines, GENERIC_CRASH_OR_DISCONNECT_RE)
    : null
  if (!crashLine && !context?.unexpectedExit) return null

  const validPriorId = isValidDisconnectedSessionId(
    priorAgent,
    context?.priorSessionId,
  )
    ? context!.priorSessionId!
    : undefined
  const command = validPriorId
    ? formatCanonicalResumeCommand(priorAgent, validPriorId)
    : undefined

  return {
    agent: priorAgent,
    ...(validPriorId ? { sessionId: validPriorId } : {}),
    ...(command ? { command } : {}),
    reason: crashLine ?? 'Agent exited to shell unexpectedly',
    fromBanner: false,
  }
}
