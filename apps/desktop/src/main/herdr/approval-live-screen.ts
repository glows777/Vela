/**
 * Live screen approval parser & transcript aligner shared by `getHerdrApproval`
 * and `resolveHerdrApproval`, reusing `PreparedScreen` (zero redundant ANSI stripping).
 */

import type {
  HerdrApprovalKind,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { AGY_WRITE_IN_OPEN_PREFIX } from '../../shared/herdr-approval-scroll.ts'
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
import { inspectTerminalScreen, prepareScreen } from './screen-state/index.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 control bytes before raw PTY write
const INLINE_TEXT_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]+/g
const AGY_WRITE_IN_ROW_RE = /^\s*(?:[>❯›]\s*)?\d+\.\s*Write-in(?:\.\.\.|…)\s*$/u
const AGY_YOUR_ANSWER_RE = /^\s*Your answer:/
const NAMED_KEY_BYTES: Readonly<Record<string, number>> = {
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
}

export const sanitizeInlineApprovalText = (raw: string): string =>
  raw
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(INLINE_TEXT_CONTROL_RE, '')
    .trim()

export const isAgySubagentDenyChord = (keys: readonly string[]): boolean =>
  keys.length === AGY_SUBAGENT_DENY_KEYS.length &&
  keys.every((key, idx) => key.toLowerCase() === AGY_SUBAGENT_DENY_KEYS[idx])

export function isWriteInOpenOnScreen(screen: string): boolean {
  const p = prepareScreen(screen)
  if (p.cleanText.includes(AGY_WRITE_IN_OPEN_PREFIX)) return true
  for (let i = 0; i < p.cleanRows.length; i++) {
    if (!AGY_WRITE_IN_ROW_RE.test(p.cleanRows[i]!)) continue
    const next = p.cleanRows.slice(i + 1).find((l) => l.trim())
    if (next && AGY_YOUR_ANSWER_RE.test(next)) return true
  }
  return false
}

export function encodeApprovalKeysToBytes(
  keys: readonly string[],
): Uint8Array | null {
  if (keys.length === 0) return null
  const out: number[] = []
  for (const key of keys) {
    const low = key.toLowerCase()
    const b = Object.hasOwn(NAMED_KEY_BYTES, low)
      ? NAMED_KEY_BYTES[low]!
      : key.length === 1 &&
          key.charCodeAt(0) >= 0x20 &&
          key.charCodeAt(0) <= 0x7e
        ? key.charCodeAt(0)
        : -1
    if (b < 0) return null
    out.push(b)
  }
  return new Uint8Array(out)
}

export const engineOfTerminal = (t: HerdrTerminal): string =>
  t.engine || t.status?.app || t.foreground?.name || 'unknown'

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
  const rawKind = terminal.status?.kind
  const statusKind: HerdrApprovalKind | null =
    rawKind === 'permission' || rawKind === 'question' || rawKind === 'auth'
      ? rawKind
      : null
  const engine = engineOfTerminal(terminal)
  const normEngine = normalizeEngine(engine)
  const { facts } = inspectTerminalScreen({ screen, engine, terminal })
  const plain = prepareScreen(screen).cleanText
  const empty = { parsed: null, statusKind, unreported: false }
  const parseOpts = (kind: HerdrApprovalKind | null) => ({
    screen,
    kind,
    engine,
    msg: terminal.status?.msg,
  })

  if (terminal.status?.state === 'blocked') {
    if (normEngine === 'agy' && facts.agyInputBoxVisible) return empty
    const raw = parseApprovalScreen(parseOpts(statusKind))
    const calls = await safeReadPendingCalls(terminal.address, readPendingCalls)
    if (raw.mode === 'inline-terminal') {
      const fromCall = buildPromptFromCall(
        calls,
        plain,
        statusKind ?? 'question',
      )
      return fromCall
        ? { parsed: fromCall, statusKind: 'question', unreported: false }
        : { parsed: raw, statusKind, unreported: false }
    }
    return {
      parsed: alignApprovalPrompt(raw, calls) ?? raw,
      statusKind,
      unreported: false,
    }
  }

  if (!allowUnreported || normEngine === 'shell') return empty
  const direct = parseUnreportedApprovalScreen(
    parseOpts(statusKind ?? 'question'),
  )
  const calls = await safeReadPendingCalls(terminal.address, readPendingCalls)
  if (direct) {
    const aligned = alignApprovalPrompt(direct, calls) ?? direct
    return {
      parsed: aligned,
      statusKind: statusKind ?? aligned.kind,
      unreported: true,
    }
  }
  if (!hasUnansweredAskUserQuestion(calls) || facts.inputBoxVisible)
    return empty
  const raw = parseApprovalScreen(parseOpts('question'))
  if (raw.mode !== 'inline-terminal')
    return {
      parsed: alignApprovalPrompt(raw, calls) ?? raw,
      statusKind: 'question',
      unreported: true,
    }
  const fromCall = buildPromptFromCall(calls, plain, 'question')
  const st = terminal.status?.state
  return fromCall &&
    (isPromptShownOnScreen(fromCall, plain) ||
      (normEngine === 'claude' && (st === 'done' || st === 'idle')))
    ? { parsed: fromCall, statusKind: 'question', unreported: true }
    : empty
}
