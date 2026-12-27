/**
 * Shared option scanner and primitive validators for `vela project` arg parsers.
 */

import { PROJECT_SLUG_RE } from './types.ts'

export interface CommonFlags {
  project?: string
  agentDir?: string
  json: boolean
  help: boolean
}

export interface ScanState {
  readonly tokens: readonly string[]
  index: number
  inlineValue: string | undefined
  readonly common: CommonFlags
  readonly positionals: string[]
  readonly context: string
}

export function isHelpFlag(arg: string): boolean {
  return arg === '-h' || arg === '--help'
}

export function assertValidSlug(slug: string, label = '--project'): string {
  if (!PROJECT_SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid ${label} slug "${slug}": must be 1-64 lowercase letters, digits, or internal hyphens`,
    )
  }
  return slug
}

export function assertNonEmpty(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${label} requires a non-empty value`)
  return trimmed
}

export function parseBoundedInt(
  flag: string,
  raw: string,
  min: number,
  max: number,
): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function parseEnum<T extends string>(
  flag: string,
  raw: string,
  allowed: readonly T[],
): T {
  if ((allowed as readonly string[]).includes(raw)) return raw as T
  throw new Error(`${flag} must be one of: ${allowed.join(', ')}`)
}

/**
 * Splits `--flag=value` into `[flag, inlineValue]` when present, preserving
 * positional tokens and `--` terminators untouched.
 */
export function splitFlagToken(token: string): [string, string | undefined] {
  if (!token.startsWith('--')) return [token, undefined]
  const eq = token.indexOf('=')
  if (eq === -1) return [token, undefined]
  return [token.slice(0, eq), token.slice(eq + 1)]
}

export function takeValue(state: ScanState, flag: string): string {
  if (state.inlineValue !== undefined) {
    const val = state.inlineValue
    state.inlineValue = undefined
    return val
  }
  const next = state.tokens[++state.index]
  if (next === undefined) throw new Error(`${flag} requires a value`)
  return next
}

export function rejectInlineValue(state: ScanState, flag: string): void {
  if (state.inlineValue !== undefined) {
    throw new Error(`${flag} does not accept a value`)
  }
}

export function scanArgs(
  tokens: readonly string[],
  context: string,
  onFlag: (flag: string, state: ScanState) => boolean,
): ScanState {
  const state: ScanState = {
    tokens,
    index: 0,
    inlineValue: undefined,
    common: { json: false, help: false },
    positionals: [],
    context,
  }
  for (; state.index < state.tokens.length; state.index++) {
    const raw = state.tokens[state.index]!
    if (raw === '--') {
      state.positionals.push(...state.tokens.slice(state.index + 1))
      break
    }
    if (isHelpFlag(raw)) {
      state.common.help = true
      return state
    }
    const [flag, inline] = splitFlagToken(raw)
    state.inlineValue = inline
    if (flag === '--json') {
      rejectInlineValue(state, flag)
      state.common.json = true
      continue
    }
    if (flag === '--project') {
      state.common.project = assertValidSlug(takeValue(state, flag))
      continue
    }
    if (flag === '--agent-dir') {
      state.common.agentDir = assertNonEmpty(takeValue(state, flag), flag)
      continue
    }
    if (raw.startsWith('-') && raw !== '-') {
      if (!onFlag(flag, state)) {
        throw new Error(`Unknown ${context} option ${flag}`)
      }
      continue
    }
    state.positionals.push(raw)
  }
  return state
}

export function commonBase(common: CommonFlags): {
  project?: string
  json: boolean
} {
  return {
    ...(common.project !== undefined ? { project: common.project } : {}),
    json: common.json,
  }
}

export function rejectExtraPositionals(
  positionals: readonly string[],
  max: number,
  context: string,
): void {
  if (positionals.length > max) {
    throw new Error(
      `vela project ${context} does not accept extra positional argument "${positionals[max]}"`,
    )
  }
}
