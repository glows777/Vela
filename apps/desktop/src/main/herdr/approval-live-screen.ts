/**
 * Live screen approval parser & transcript aligner shared by `getHerdrApproval`
 * and `resolveHerdrApproval` (handles blocked screens, Agy false-blocked suppression,
 * unreported interactive dialogs, and Claude unanswered `AskUserQuestion` fake `done`).
 */

import type {
  HerdrApprovalKind,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { AGY_WRITE_IN_OPEN_PREFIX } from '../../shared/herdr-approval-scroll.ts'
import { stripAnsi } from './ansi.ts'
import {
  AGY_SUBAGENT_DENY_KEYS,
  parseApprovalScreen,
  parseUnreportedApprovalScreen,
} from './approval-parser.ts'
import {
  alignApprovalPrompt,
  buildPromptFromCall,
  hasUnansweredAskUserQuestion,
  isPromptShownOnScreen,
  type PendingApprovalToolCall,
} from './approval-prompt-align.ts'
import { normalizeEngine } from './parsers/normalize.ts'
import { inspectTerminalScreen } from './screen-state/index.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 control bytes before raw PTY write
const INLINE_TEXT_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]+/g

const NAMED_KEY_BYTES: Readonly<Record<string, number>> = {
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
}

export function sanitizeInlineApprovalText(raw: string): string {
  return raw
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(INLINE_TEXT_CONTROL_RE, '')
    .trim()
}

export function isAgySubagentDenyChord(keys: readonly string[]): boolean {
  return (
    keys.length === AGY_SUBAGENT_DENY_KEYS.length &&
    keys.every((key, idx) => key.toLowerCase() === AGY_SUBAGENT_DENY_KEYS[idx])
  )
}

const AGY_WRITE_IN_ROW_RE = /^\s*(?:[>❯›]\s*)?\d+\.\s*Write-in(?:\.\.\.|…)\s*$/u
const AGY_YOUR_ANSWER_RE = /^\s*Your answer:/

/**
 * True when `screen` shows an open Antigravity write-in text field: either the
 * older `"Write-in reply"` row label, or `agy 1.6.4`'s `"Your answer:"` row
 * rendered directly beneath the `Write-in...` option.
 */
export function isWriteInOpenOnScreen(screen: string): boolean {
  const plain = stripAnsi(screen, 'basic')
  if (plain.includes(AGY_WRITE_IN_OPEN_PREFIX)) return true
  const lines = plain.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!AGY_WRITE_IN_ROW_RE.test(lines[i]!)) continue
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j]!.trim()) continue
      if (AGY_YOUR_ANSWER_RE.test(lines[j]!)) return true
      break
    }
  }
  return false
}

/**
 * Map a key sequence into raw PTY bytes for framed `AUTOMATIC_INPUT` (kind 6).
 * Returns `null` if any key requires terminal.keys translation (e.g. arrows or modifiers).
 */
export function encodeApprovalKeysToBytes(
  keys: readonly string[],
): Uint8Array | null {
  if (keys.length === 0) return null
  const out: number[] = []
  for (const key of keys) {
    const lower = key.toLowerCase()
    if (Object.hasOwn(NAMED_KEY_BYTES, lower)) {
      out.push(NAMED_KEY_BYTES[lower]!)
      continue
    }
    if (key.length === 1) {
      const code = key.charCodeAt(0)
      if (code >= 0x20 && code <= 0x7e) {
        out.push(code)
        continue
      }
    }
    return null
  }
  return new Uint8Array(out)
}

function normalizeStatusKind(
  raw: string | null | undefined,
): HerdrApprovalKind | null {
  if (raw === 'permission' || raw === 'question' || raw === 'auth') return raw
  return null
}

export function engineOfTerminal(terminal: HerdrTerminal): string {
  return (
    terminal.engine ||
    terminal.status?.app ||
    terminal.foreground?.name ||
    'unknown'
  )
}

async function safeReadPendingCalls(
  address: string,
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>,
): Promise<PendingApprovalToolCall[]> {
  if (!readPendingCalls) return []
  try {
    return await readPendingCalls(address)
  } catch {
    return []
  }
}

export async function parseLiveScreenPrompt(input: {
  screen: string
  terminal: HerdrTerminal
  allowUnreported: boolean
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>
}): Promise<{
  parsed: HerdrParsedApproval | null
  statusKind: HerdrApprovalKind | null
  unreported: boolean
}> {
  const { screen, terminal, allowUnreported, readPendingCalls } = input
  const isBlocked = terminal.status?.state === 'blocked'
  const statusKind = normalizeStatusKind(terminal.status?.kind)
  const engine = engineOfTerminal(terminal)
  const normEngine = normalizeEngine(engine)
  const inspection = inspectTerminalScreen({ screen, engine, terminal })

  if (isBlocked) {
    if (normEngine === 'agy' && inspection.facts.agyInputBoxVisible) {
      return { parsed: null, statusKind, unreported: false }
    }
    const rawParsed = parseApprovalScreen({
      screen,
      kind: statusKind,
      engine,
      msg: terminal.status?.msg,
    })
    const calls = await safeReadPendingCalls(terminal.address, readPendingCalls)
    if (rawParsed.mode === 'inline-terminal') {
      const fromCall = buildPromptFromCall(
        calls,
        stripAnsi(screen, 'basic'),
        statusKind ?? 'question',
      )
      if (fromCall) {
        return { parsed: fromCall, statusKind: 'question', unreported: false }
      }
      return { parsed: rawParsed, statusKind, unreported: false }
    }
    const aligned = alignApprovalPrompt(rawParsed, calls) ?? rawParsed
    return { parsed: aligned, statusKind, unreported: false }
  }

  if (!allowUnreported || normEngine === 'shell') {
    return { parsed: null, statusKind, unreported: false }
  }

  // 1. Check screen directly for unreported interactive dialogs (trust, pi menus, agy quota).
  const direct = parseUnreportedApprovalScreen({
    screen,
    kind: statusKind ?? 'question',
    engine,
    msg: terminal.status?.msg,
  })
  const calls = await safeReadPendingCalls(terminal.address, readPendingCalls)
  if (direct) {
    const aligned = alignApprovalPrompt(direct, calls) ?? direct
    return {
      parsed: aligned,
      statusKind: statusKind ?? aligned.kind,
      unreported: true,
    }
  }

  // 2. Catch Claude (or agy) unanswered AskUserQuestion where herdr-core prematurely reported `done`/`idle`.
  if (
    hasUnansweredAskUserQuestion(calls) &&
    !inspection.facts.inputBoxVisible
  ) {
    const plain = stripAnsi(screen, 'basic')
    const rawParsed = parseApprovalScreen({
      screen,
      kind: 'question',
      engine,
      msg: terminal.status?.msg,
    })
    if (rawParsed.mode !== 'inline-terminal') {
      const aligned = alignApprovalPrompt(rawParsed, calls) ?? rawParsed
      return { parsed: aligned, statusKind: 'question', unreported: true }
    }
    const fromCall = buildPromptFromCall(calls, plain, 'question')
    const state = terminal.status?.state
    if (
      fromCall &&
      (isPromptShownOnScreen(fromCall, plain) ||
        (normEngine === 'claude' && (state === 'done' || state === 'idle')))
    ) {
      return { parsed: fromCall, statusKind: 'question', unreported: true }
    }
  }

  return { parsed: null, statusKind, unreported: false }
}
