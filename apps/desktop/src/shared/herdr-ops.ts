/**
 * Pure shared operations primitives for Herdr Slice C3:
 * - Idle Auto-Sleep state types & explicit per-engine CLI launch flag allowlist
 * - macOS PTY headroom calculations (`kern.tty.ptmx_max`, reserve, sweep caps)
 * - Controlled exponential-backoff transport retry classifier (strict exclusion list)
 * - `10s` `chatMissGrace` disconnect anti-blanking helper
 *
 * Strictly zero Node/Electron imports so main, bridge, renderer, and tests share one source.
 */

import { normalizeHerdrEngine, unwrapHerdrShellArgv } from './herdr.ts'
import type { HerdrPtyHeadroom } from './herdr-ops-types.ts'
import type { ResumableEngineId } from './herdr-resume.ts'

export const DEFAULT_AUTO_SLEEP_MINUTES = 0
export const MAX_AUTO_SLEEP_MINUTES = 1440
export const CHAT_MISS_GRACE_MS = 10_000
export const DEFAULT_MACOS_PTMX_MAX = 511
const PTY_RESERVE_MIN = 96
export const PTY_RECLAIM_MAX_PER_SWEEP = 32
export const PTY_LAUNCH_MAX_RETRIES = 5

export const TRANSPORT_RETRY_DELAYS_MS = [
  2_000, 5_000, 15_000, 30_000, 60_000,
] as const
export const MAX_TRANSPORT_RETRIES = TRANSPORT_RETRY_DELAYS_MS.length

// ---------------------------------------------------------------------------
// macOS PTY Headroom Calculations
// ---------------------------------------------------------------------------

/**
 * Reserves `max(floor(max / 5), 96)` free PTYs (capped at `floor(max / 2)` for
 * small custom ceilings) so new tabs, interactive shells, and other macOS apps
 * do not hit `ENXIO` (`os error 6`). On macOS default `511`, reserves `102`.
 */
export function computePtyReserve(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 0
  const floorMax = Math.floor(max)
  const reserve = Math.max(Math.floor(floorMax / 5), PTY_RESERVE_MIN)
  return Math.min(reserve, Math.floor(floorMax / 2))
}

/** Number of PTYs to reclaim so at least `computePtyReserve(max)` remain free. */
export function computePtysToFree(used: number, max: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return 0
  const targetUsed = Math.floor(max) - computePtyReserve(max)
  return Math.max(0, Math.floor(used) - targetUsed)
}

export function computePtyHeadroom(
  used: number,
  max: number,
): HerdrPtyHeadroom {
  const safeMax = Math.max(0, Math.floor(max))
  const safeUsed = Math.max(0, Math.floor(used))
  const reserve = computePtyReserve(safeMax)
  const free = Math.max(0, safeMax - safeUsed)
  return {
    used: safeUsed,
    max: safeMax,
    free,
    reserve,
    low: safeMax > 0 && free < reserve,
  }
}

// ---------------------------------------------------------------------------
// 10s `chatMissGrace` Disconnect Anti-Blanking
// ---------------------------------------------------------------------------

const IMMEDIATE_GRACE_REASONS = new Set([
  'terminal_not_found',
  'pane_not_found',
  'read_failed',
  'disconnected',
  'no_session_proof',
  'empty_page',
])

export type ChatMissDecision = {
  keep: boolean
  missSinceMs: number
  remainingMs: number
}

/**
 * Evaluates whether a populated Herdr chat view should retain its last valid
 * transcript across a transient disconnect, `pane_not_found`, `terminal_not_found`,
 * `read_failed`, or empty snapshot hiccup during the `10s` `chatMissGrace` window.
 */
export function evaluateChatMissGrace(input: {
  hasValidContent: boolean
  explicitlyClosed: boolean
  reason: string
  missSinceMs: number | null
  nowMs: number
  graceMs?: number
}): ChatMissDecision {
  const graceMs = Math.max(0, input.graceMs ?? CHAT_MISS_GRACE_MS)
  if (
    !input.hasValidContent ||
    input.explicitlyClosed ||
    graceMs === 0 ||
    input.reason === 'disposed'
  ) {
    return { keep: false, missSinceMs: input.nowMs, remainingMs: 0 }
  }
  const startedAt = input.missSinceMs ?? input.nowMs
  const elapsed = Math.max(0, input.nowMs - startedAt)
  const remainingMs = Math.max(0, graceMs - elapsed)
  const keep = remainingMs > 0 && IMMEDIATE_GRACE_REASONS.has(input.reason)
  return { keep, missSinceMs: startedAt, remainingMs }
}

// ---------------------------------------------------------------------------
// Controlled Exponential-Backoff Transport Auto-Retry Classifier
// ---------------------------------------------------------------------------

const MAX_TRANSPORT_REPLY_CHARS = 600

// Strict exclusion list evaluated BEFORE any retryable pattern:
// rate limits, auth/login, client 4xx, billing/credits, and context length MUST NEVER retry.
const NON_RETRYABLE_EXCLUSIONS: ReadonlyArray<{
  reason: string
  pattern: RegExp
}> = [
  {
    reason: 'rate_limit',
    pattern:
      /\b429\b|rate[\s_-]?limit|too many requests|requests?\s+per\s+minute|tokens?\s+per\s+minute|usage\s+limit|hit\s+your\s+limit|limit\s+reached/i,
  },
  {
    reason: 'auth_login',
    pattern:
      /\/login\b|\blog\s*in\b|\blogged\s+in\b|\b401\b|\b403\b|\bunauthorized\b|\bforbidden\b|invalid[\s_-]?api[\s_-]?key|authentication\s+(?:failed|error|required)|expired\s+token|re-?authenticate|sign\s+in\b/i,
  },
  {
    reason: 'billing_credits',
    pattern:
      /insufficient[\s_-]?quota|quota\s+exceeded|out\s+of\s+credits|no\s+credits|\bcredits?\b|billing|payment\s+required|\b402\b|subscription\s+(?:expired|inactive|required)|account\s+(?:suspended|disabled|blocked|refused)|region\s+(?:blocked|not\s+supported|restricted)/i,
  },
  {
    reason: 'context_length',
    pattern:
      /prompt\s+is\s+too\s+long|context[\s_-]?length[\s_-]?exceeded|maximum\s+context\s+length|too\s+many\s+tokens|input\s+is\s+too\s+long|exceeds?\s+(?:the\s+)?context\s+window|context\s+window\s+exceeded/i,
  },
  {
    reason: 'client_4xx',
    pattern:
      /\b(?:HTTP\s*)?(?:400|404|413|422)\b|bad\s+request|payload\s+too\s+large|unprocessable\s+entity|invalid[\s_-]?request|model[\s_-]?not[\s_-]?found|not\s+allowed/i,
  },
]

const TRANSPORT_ERROR_LEAD_RE =
  /^(?:api\s+error\b|error\b|stream\s+(?:disconnected|error|closed|interrupted)\b|request\s+failed\b|connection\s+(?:dropped|lost|reset|refused|error|closed|terminated)\b|network\s+error\b|fetch\s+failed\b|http\s*5\d\d\b|5(?:00|02|03|04|29)\b|overloaded\b|internal\s+server\s+error\b|bad\s+gateway\b|service\s+unavailable\b|gateway\s+time-?out\b)/i

const TRANSIENT_TRANSPORT_SIGNAL_RE =
  /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+|ERR_STREAM_\w+)\b|socket\s+hang\s+up|connection\s+(?:dropped|lost|reset|refused|error|closed|terminated)|stopped\s+arriving|server\s+error\s+mid-response|stream\s+(?:disconnected|closed|error|interrupted|terminated)|unexpected\s+end\s+of\s+(?:stream|json|input)|premature\s+close|\b(?:HTTP\s*)?(?:500|502|503|504|529)\b|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time-?out|timed?\s*out|overloaded(?:_error)?|network\s+error|fetch\s+failed/i

export type TransportErrorClassification =
  | { retryable: true; errorText: string }
  | { retryable: false; reason: string }

/**
 * Classifies a turn-end assistant reply or status error message for controlled
 * transport auto-retry. Evaluates the strict exclusion matrix first so rate limits,
 * auth/login, client 4xx, billing/credits, and context-length errors NEVER retry.
 */
export function classifyTransportError(
  rawText: string | null | undefined,
  options?: { fromStatusError?: boolean },
): TransportErrorClassification {
  const text = (rawText ?? '').trim()
  if (!text) return { retryable: false, reason: 'empty' }
  if (text.length > MAX_TRANSPORT_REPLY_CHARS) {
    return { retryable: false, reason: 'too_long' }
  }
  for (const exclusion of NON_RETRYABLE_EXCLUSIONS) {
    if (exclusion.pattern.test(text)) {
      return { retryable: false, reason: exclusion.reason }
    }
  }
  if (!options?.fromStatusError && !TRANSPORT_ERROR_LEAD_RE.test(text)) {
    return { retryable: false, reason: 'no_error_lead' }
  }
  if (!TRANSIENT_TRANSPORT_SIGNAL_RE.test(text)) {
    return { retryable: false, reason: 'no_transient_signal' }
  }
  return { retryable: true, errorText: text }
}

// ---------------------------------------------------------------------------
// Explicit Per-Engine CLI Launch Flag Allowlist (Zero Arbitrary/Secret Replay)
// ---------------------------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL controls in CLI flag values
const FLAG_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const MAX_FLAG_VALUE_LEN = 4096
const MAX_ALLOWED_FLAGS_TOKENS = 64

type EngineFlagAllowlist = {
  readonly binNames: readonly string[]
  readonly packageFragments?: readonly string[]
  readonly boolean: ReadonlySet<string>
  readonly value: ReadonlySet<string>
  readonly variadic: ReadonlySet<string>
  readonly dropSubcommands?: ReadonlySet<string>
  readonly validateValue?: (flagName: string, value: string) => boolean
}

const CODEX_CONFIG_PAIR_RE = /^([A-Za-z0-9_.-]+)\s*=\s*([\s\S]+)$/
const UNSAFE_CODEX_CONFIG_KEY_RE =
  /(?:api[_-]?key|secret|token|password|passwd|auth|credential|bearer|command|args|env)/i

function isSafeCodexConfigOverride(raw: string): boolean {
  const match = CODEX_CONFIG_PAIR_RE.exec(raw.trim())
  if (!match?.[1] || !match[2]?.trim()) return false
  return !UNSAFE_CODEX_CONFIG_KEY_RE.test(match[1])
}

function parseCodexConfigKey(raw: string): string | null {
  const eq = raw.indexOf('=')
  if (eq <= 0) return null
  return raw.slice(0, eq).trim().toLowerCase() || null
}

const ENGINE_FLAG_ALLOWLISTS: Readonly<
  Record<ResumableEngineId, EngineFlagAllowlist>
> = {
  claude: {
    binNames: ['claude', 'claude-code'],
    packageFragments: ['@anthropic-ai/claude-code/'],
    boolean: new Set([
      '--dangerously-skip-permissions',
      '--allow-dangerously-skip-permissions',
      '--verbose',
      '--ide',
      '--chrome',
      '--no-chrome',
      '--strict-mcp-config',
      '--debug',
    ]),
    value: new Set([
      '--model',
      '--permission-mode',
      '--settings',
      '--agent',
      '--agents',
      '--fallback-model',
      '--setting-sources',
      '--plugin-dir',
      '--max-turns',
      '--name',
      '--effort',
    ]),
    variadic: new Set([
      '--add-dir',
      '--allowedTools',
      '--allowed-tools',
      '--disallowedTools',
      '--disallowed-tools',
      '--betas',
      '--tools',
    ]),
  },
  codex: {
    binNames: ['codex'],
    packageFragments: ['@openai/codex/'],
    boolean: new Set([
      '--yolo',
      '--dangerously-bypass-approvals-and-sandbox',
      '--full-auto',
      '--search',
      '--oss',
      '--no-alt-screen',
      '--no-daemon',
      '--approve-for-me',
      '--strict-config',
      '--cloud',
    ]),
    value: new Set([
      '-m',
      '--model',
      '-c',
      '--config',
      '-p',
      '--profile',
      '-s',
      '--sandbox',
      '-a',
      '--ask-for-approval',
      '-C',
      '--cd',
      '--local-provider',
      // Omit `--add-dir`: `codex resume` exits 1 ("Cannot confirm --add-dir in the current workspace before resuming").
      '--enable',
      '--disable',
    ]),
    variadic: new Set([]),
    dropSubcommands: new Set(['resume', 'fork']),
    validateValue: (flagName, value) =>
      flagName === '-c' || flagName === '--config'
        ? isSafeCodexConfigOverride(value)
        : true,
  },
  pi: {
    binNames: ['pi'],
    packageFragments: ['@mariozechner/pi-coding-agent/'],
    boolean: new Set([
      '--no-tools',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-themes',
      '--no-context-files',
      '--offline',
      '--verbose',
      '--approve',
      '-a',
      '--no-approve',
      '-na',
    ]),
    value: new Set([
      '--provider',
      '--model',
      '--thinking',
      '--session-dir',
      '--mode',
      '-n',
      '--name',
      '--tools',
      '-e',
      '--extension',
      '--use-theme',
      '--tui-mode',
    ]),
    variadic: new Set(['--models']),
  },
  agy: {
    binNames: ['agy', 'antigravity', 'antigravity-cli'],
    packageFragments: ['@google/antigravity-cli/', '/antigravity-cli/'],
    boolean: new Set([
      '--dangerously-skip-permissions',
      '--sandbox',
      '--no-server',
      '--remote-agent',
      '--remote-control',
      '--disable-slash-commands',
    ]),
    value: new Set([
      '--agent',
      '--effort',
      '--mode',
      '--model',
      '--project',
      '--settings',
      '--log-file',
    ]),
    variadic: new Set(['--add-dir']),
  },
  vela: {
    binNames: ['vela'],
    packageFragments: ['packages/vela/src/cli/main', '@glows777/vela/'],
    boolean: new Set([
      '--verbose',
      '--offline',
      '--no-tools',
      '--approve',
      '--no-approve',
    ]),
    value: new Set([
      '--model',
      '--provider',
      '--thinking',
      '--effort',
      '--mode',
    ]),
    variadic: new Set([]),
  },
}

function isSafeFlagValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_FLAG_VALUE_LEN &&
    !FLAG_CONTROL_CHARS_RE.test(value)
  )
}

const PATH_VARIADIC_FLAGS = new Set(['--add-dir'])
const TOOL_VARIADIC_FLAGS = new Set([
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--tools',
])
const TOOL_SPEC_TOKEN_RE = /^[A-Za-z_][\w.:*,-]*(?:\([^)]*\))?$/

function looksLikePathContinuation(token: string): boolean {
  if (
    token === '.' ||
    token === '..' ||
    token === '~' ||
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~/')
  ) {
    return true
  }
  return !/\s/.test(token) && token.includes('/')
}

function isVariadicContinuation(flagName: string, token: string): boolean {
  if (PATH_VARIADIC_FLAGS.has(flagName)) {
    return looksLikePathContinuation(token)
  }
  if (TOOL_VARIADIC_FLAGS.has(flagName)) {
    return TOOL_SPEC_TOKEN_RE.test(token)
  }
  return !/\s/.test(token)
}

function isFlagToken(token: string): boolean {
  return token.startsWith('-') && token !== '-'
}

function findEngineProgramIndex(
  engine: ResumableEngineId,
  argv: readonly string[],
): number {
  const allowlist = ENGINE_FLAG_ALLOWLISTS[engine]
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    const norm = normalizeHerdrEngine(token)
    if (norm === engine || (norm && allowlist.binNames.includes(norm))) {
      return i
    }
    if (i < 6 && allowlist.packageFragments?.length) {
      const slashNorm = token.replaceAll('\\', '/')
      if (allowlist.packageFragments.some((frag) => slashNorm.includes(frag))) {
        return i
      }
    }
  }
  return -1
}

/** True when `argv` (after unwrapping shell wrappers) names `engine`'s binary or CLI package entrypoint. */
export function hasEngineProgramInArgv(
  engine: ResumableEngineId,
  argv: readonly string[],
): boolean {
  return findEngineProgramIndex(engine, unwrapHerdrShellArgv(argv)) >= 0
}

function locateEngineArgvTail(
  engine: ResumableEngineId,
  argv: readonly string[],
): readonly string[] {
  const unwrapped = unwrapHerdrShellArgv(argv)
  const idx = findEngineProgramIndex(engine, unwrapped)
  return idx >= 0 ? unwrapped.slice(idx + 1) : []
}

const PERMISSION_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--yolo',
  '--dangerously-bypass-approvals-and-sandbox',
  '--full-auto',
  '--approve-for-me',
  '--approve',
  '--no-approve',
  '-na',
])

const PERMISSION_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--permission-mode',
  '--ask-for-approval',
  '--mode',
])

/**
 * Strips previous permission-tier launch flags from an extracted `flags` array
 * before applying a new `Ask` or `Bypass` tier on restart-with-resume.
 */
export function stripPermissionLaunchFlags(
  engine: ResumableEngineId,
  flags: readonly string[],
): string[] {
  const out: string[] = []
  for (let i = 0; i < flags.length; i++) {
    const token = flags[i]!
    const eqIdx = token.indexOf('=')
    const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined

    if (
      PERMISSION_BOOLEAN_FLAGS.has(flagName) ||
      (engine === 'agy' && flagName === '--sandbox')
    ) {
      continue
    }
    if (engine === 'codex' && (flagName === '-s' || flagName === '--sandbox')) {
      if (
        inlineVal === undefined &&
        i + 1 < flags.length &&
        !isFlagToken(flags[i + 1]!)
      ) {
        i++
      }
      continue
    }
    if (flagName === '-a') {
      if (
        engine === 'codex' &&
        inlineVal === undefined &&
        i + 1 < flags.length &&
        !isFlagToken(flags[i + 1]!)
      ) {
        i++
      }
      continue
    }
    if (PERMISSION_VALUE_FLAGS.has(flagName)) {
      if ((engine === 'pi' || engine === 'vela') && flagName === '--mode') {
        out.push(token)
        if (
          inlineVal === undefined &&
          i + 1 < flags.length &&
          !isFlagToken(flags[i + 1]!)
        ) {
          out.push(flags[++i]!)
        }
        continue
      }
      if (
        inlineVal === undefined &&
        i + 1 < flags.length &&
        !isFlagToken(flags[i + 1]!)
      ) {
        i++
      }
      continue
    }
    if (engine === 'codex' && (flagName === '-c' || flagName === '--config')) {
      const cfgVal =
        inlineVal !== undefined
          ? inlineVal
          : i + 1 < flags.length && !isFlagToken(flags[i + 1]!)
            ? flags[i + 1]!
            : ''
      const key = parseCodexConfigKey(cfgVal)
      if (
        key === 'approval_policy' ||
        key === 'sandbox_mode' ||
        key === 'features.guardian_approval'
      ) {
        if (inlineVal === undefined && cfgVal) i++
        continue
      }
    }
    out.push(token)
  }
  return out
}

/**
 * Extracts ONLY explicitly allowlisted safe CLI flags from a running/launched
 * agent's `argv`. Unknown flags, secret-bearing flags (`--api-key`, `--token`,
 * `--secret`, `-c api_key=...`), session-creating flags (`--session-id`,
 * `--resume`, `-c`/`--continue`, `--fork`), positional prompts, and tokens after
 * `--` are strictly dropped.
 */
export function extractAllowedLaunchFlags(
  engine: ResumableEngineId,
  argv: readonly string[],
): string[] {
  const allowlist = ENGINE_FLAG_ALLOWLISTS[engine]
  const words = locateEngineArgvTail(engine, argv)
  const out: string[] = []
  const isAllowedValue = (flagName: string, val: string): boolean =>
    isSafeFlagValue(val) &&
    (allowlist.validateValue ? allowlist.validateValue(flagName, val) : true)

  const pushSafe = (token: string): boolean => {
    if (out.length >= MAX_ALLOWED_FLAGS_TOKENS || !isSafeFlagValue(token)) {
      return false
    }
    out.push(token)
    return true
  }

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (word === '--') break
    if (!isFlagToken(word)) {
      if (allowlist.dropSubcommands?.has(word)) {
        while (i + 1 < words.length && !isFlagToken(words[i + 1]!)) i++
      }
      continue
    }

    const eqIdx = word.indexOf('=')
    const flagName = eqIdx >= 0 ? word.slice(0, eqIdx) : word
    const inlineVal = eqIdx >= 0 ? word.slice(eqIdx + 1) : undefined

    if (allowlist.boolean.has(flagName)) {
      if (inlineVal === undefined) {
        pushSafe(flagName)
      }
      continue
    }

    if (allowlist.value.has(flagName)) {
      if (inlineVal !== undefined) {
        if (isAllowedValue(flagName, inlineVal)) {
          pushSafe(`${flagName}=${inlineVal}`)
        }
      } else if (i + 1 < words.length) {
        const next = words[i + 1]!
        if (!isFlagToken(next)) {
          if (isAllowedValue(flagName, next)) {
            if (out.length + 2 <= MAX_ALLOWED_FLAGS_TOKENS) {
              out.push(flagName, next)
            }
          }
          i++
        }
      }
      continue
    }

    if (allowlist.variadic.has(flagName)) {
      if (inlineVal !== undefined) {
        if (isSafeFlagValue(inlineVal)) {
          pushSafe(`${flagName}=${inlineVal}`)
        }
        continue
      }
      const collected: string[] = []
      while (i + 1 < words.length && !isFlagToken(words[i + 1]!)) {
        const val = words[i + 1]!
        if (allowlist.dropSubcommands?.has(val)) break
        if (collected.length > 0 && !isVariadicContinuation(flagName, val)) {
          break
        }
        i++
        if (isSafeFlagValue(val)) collected.push(val)
      }
      if (
        collected.length > 0 &&
        out.length + 1 + collected.length <= MAX_ALLOWED_FLAGS_TOKENS
      ) {
        out.push(flagName, ...collected)
      }
      continue
    }

    // Unknown or excluded flag: if not inline, skip an immediate non-flag argument
    // so values belonging to secret/excluded flags are never misinterpreted.
    if (
      inlineVal === undefined &&
      i + 1 < words.length &&
      !isFlagToken(words[i + 1]!)
    ) {
      i++
    }
  }

  return out
}

/**
 * Rebuilds a clean, injection-free resume `argv` for `engine` by re-validating
 * `allowedFlags` through the strict allowlist before appending the engine's
 * canonical resume invocation.
 */
export function buildResumedEngineArgv(
  engine: ResumableEngineId,
  sessionId: string,
  allowedFlags: readonly string[] = [],
  piPath?: string,
): string[] {
  const targetId = engine === 'pi' ? piPath?.trim() || sessionId : sessionId
  if (!targetId || targetId.startsWith('-') || !isSafeFlagValue(targetId)) {
    throw new Error(`Invalid resume session target for ${engine}`)
  }
  const sanitizedFlags = extractAllowedLaunchFlags(engine, [
    engine,
    ...allowedFlags,
  ])
  switch (engine) {
    case 'claude':
      return ['claude', ...sanitizedFlags, '--resume', targetId]
    case 'codex':
      return ['codex', ...sanitizedFlags, 'resume', targetId]
    case 'pi':
      return ['pi', ...sanitizedFlags, '--session', targetId]
    case 'agy':
      return ['agy', ...sanitizedFlags, '--resume', targetId]
    case 'vela':
      return ['vela', ...sanitizedFlags, '--session', targetId]
  }
}
