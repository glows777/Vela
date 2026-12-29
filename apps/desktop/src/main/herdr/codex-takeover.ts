/**
 * Codex `0.180+` delivery guards:
 * 1. Read-only `"🔒 This conversation is open in another app"` takeover (`press 'r'`,
 *    poll `200ms` up to `5000ms` until Codex reopens its live prompt row, throwing
 *    `HerdrCodexOpenElsewhereError` if still held so zero prompt bytes fork/quit Codex).
 * 2. `"Resume paused goal?"` popup auto-dismissal (single `Esc` + bounded settle so
 *    resumed sessions do not swallow incoming messages or restart a paused goal).
 */

import type { SupportedLocale } from '../../shared/i18n/index.ts'
import { getMainTranslator } from '../i18n.ts'
import { stripAnsi } from './ansi.ts'
import { blankHcNotes } from './approval-prompt-helpers.ts'
import { isCodexGoalPromptOpen } from './submit-screen.ts'

export const CODEX_OPEN_ELSEWHERE_CODE = 'open_elsewhere' as const

const CODEX_TAKEOVER_TIMEOUT_MS = 5_000
const CODEX_TAKEOVER_POLL_MS = 200
const CODEX_GOAL_CLOSE_POLL_MS = 200
const CODEX_GOAL_CLOSE_POLLS = 5
const CODEX_FOOT_NON_EMPTY_ROWS = 12

const HELD_NOTE_RE =
  /🔒\s*This conversation is open in another app\b.*?\bClose it there and press R to continue here\./
const CODEX_INPUT_ROW_RE = /^[ \t]*[❯›>](?:[ \t]|$)/m

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export class HerdrCodexOpenElsewhereError extends Error {
  readonly code = CODEX_OPEN_ELSEWHERE_CODE

  constructor(message?: string, locale?: SupportedLocale) {
    super(
      message ??
        getMainTranslator(locale)('main.herdr.submit.codexOpenElsewhere'),
    )
    this.name = 'HerdrCodexOpenElsewhereError'
  }
}

function codexScreenFoot(screen: string, maxRows: number): string[] {
  const plain = stripAnsi(screen, 'screen')
  const rows = blankHcNotes(plain.split(/\r?\n/))
  const foot: string[] = []
  for (let i = rows.length - 1; i >= 0 && foot.length < maxRows; i--) {
    if (rows[i]!.trim() !== '') {
      foot.push(rows[i]!)
    }
  }
  foot.reverse()
  return foot
}

/**
 * True when Codex replaces its input box with the read-only lock banner
 * (`🔒 This conversation is open in another app ... Close it there and press R to continue here.`)
 * in the bottom 12 non-empty rows, with `<hc>` notes blanked and no live `[❯›>]` prompt row below.
 */
export function isCodexHeldElsewhere(screen: string): boolean {
  if (!screen) return false
  const foot = codexScreenFoot(screen, CODEX_FOOT_NON_EMPTY_ROWS)
  for (let i = foot.length - 1; i >= 0; i--) {
    if (foot[i]!.includes('🔒')) {
      const tail = foot.slice(i).join('\n')
      return (
        !CODEX_INPUT_ROW_RE.test(tail) &&
        HELD_NOTE_RE.test(tail.replace(/\s+/g, ' '))
      )
    }
  }
  return false
}

export type CodexTakeoverIO = {
  readScreen(): Promise<string | null>
  pressR(): Promise<void>
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
  pollMs?: number
}

export type CodexTakeoverResult = {
  screen: string
  tookOver: boolean
}

/**
 * Presses `'r'` when Codex is held open in another app and polls up to `5000ms` (`200ms` step)
 * until the lock banner clears AND Codex redraws its `[❯›>]` prompt row.
 * Throws `HerdrCodexOpenElsewhereError` if another app still holds the conversation.
 */
export async function takeOverCodexIfHeldElsewhere(
  io: CodexTakeoverIO,
  initialScreen: string,
): Promise<CodexTakeoverResult> {
  if (!isCodexHeldElsewhere(initialScreen)) {
    return { screen: initialScreen, tookOver: false }
  }
  await io.pressR()
  const sleep = io.sleep ?? defaultSleep
  const timeoutMs = Math.max(0, io.timeoutMs ?? CODEX_TAKEOVER_TIMEOUT_MS)
  const pollMs = Math.max(1, io.pollMs ?? CODEX_TAKEOVER_POLL_MS)

  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    await sleep(pollMs)
    const after = await io.readScreen()
    if (
      after !== null &&
      !isCodexHeldElsewhere(after) &&
      CODEX_INPUT_ROW_RE.test(
        codexScreenFoot(after, CODEX_FOOT_NON_EMPTY_ROWS).join('\n'),
      )
    ) {
      return { screen: after, tookOver: true }
    }
  }

  throw new HerdrCodexOpenElsewhereError()
}

export type CloseCodexGoalPromptIO = {
  readScreen(): Promise<string | null>
  sendEsc(): Promise<void>
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
  maxPolls?: number
}

export type CloseCodexGoalPromptResult = {
  screen: string
  closed: boolean
}

/**
 * Dismisses Codex's `"Resume paused goal?"` popup by sending a single `Esc`
 * (never a second `Esc`, which would open Codex's message-edit history) and
 * polling until the popup closes.
 */
export async function closeCodexGoalPrompt(
  io: CloseCodexGoalPromptIO,
  initialScreen: string,
): Promise<CloseCodexGoalPromptResult> {
  if (!isCodexGoalPromptOpen(initialScreen)) {
    return { screen: initialScreen, closed: false }
  }
  const sleep = io.sleep ?? defaultSleep
  const pollMs = Math.max(0, io.pollMs ?? CODEX_GOAL_CLOSE_POLL_MS)
  const maxPolls = Math.max(1, io.maxPolls ?? CODEX_GOAL_CLOSE_POLLS)

  try {
    await io.sendEsc()
  } catch {
    return { screen: initialScreen, closed: false }
  }

  let screen = initialScreen
  for (let i = 0; i < maxPolls && isCodexGoalPromptOpen(screen); i++) {
    if (pollMs > 0) await sleep(pollMs)
    const after = await io.readScreen()
    if (after === null) break
    screen = after
  }

  return {
    screen,
    closed: !isCodexGoalPromptOpen(screen),
  }
}
