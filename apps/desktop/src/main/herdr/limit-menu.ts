/**
 * Claude Code usage-limit menu detection (`isClaudeLimitMenuOpen`) and automatic
 * `Esc` dismissal (`closeClaudeLimitMenu`) before model switches or follow-up sends.
 */

import { stripAnsi } from './ansi.ts'
import { blankHcNotes } from './approval-prompt-helpers.ts'
import { inputBoxBelow, inputBoxShows } from './live-input-box.ts'
import { waitsOnPerson } from './submit-screen.ts'

const LIMIT_MENU_ROW_RE =
  /^[ \t]*(?:[❯›>][ \t]*)?([0-9]{1,2})[.)][ \t]+stop and wait\b.*\blimit\b/i
const NEXT_NUMBERED_ROW_RE = /^[ \t]*(?:[❯›>][ \t]*)?[0-9]{1,2}[.)][ \t]+\S/

const MAX_CLOSE_ATTEMPTS = 3
const DEFAULT_SETTLE_MS = 200

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export type CloseLimitMenuIO = {
  readScreen(): Promise<string | null>
  sendEsc(): Promise<void>
  sleep?: (ms: number) => Promise<void>
  settleMs?: number
  maxAttempts?: number
}

export type CloseLimitMenuResult = {
  screen: string
  closed: boolean
  attempts: number
}

/**
 * True when Claude Code's post-limit interactive menu ("What do you want to do?
 * 1. Stop and wait for limit to reset ...") is open on screen.
 */
export function isClaudeLimitMenuOpen(screen: string): boolean {
  if (!screen) return false
  const plain = stripAnsi(screen, 'screen')
  const lines = blankHcNotes(plain.split(/\r?\n/))
  const own = lines.join('\n')

  let limitRow = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    if (LIMIT_MENU_ROW_RE.test(lines[i]!)) {
      limitRow = i
      break
    }
  }
  if (limitRow < 0) return false
  if (inputBoxBelow(lines, limitRow) || inputBoxShows(own)) return false
  if (waitsOnPerson(own)) return true

  // Also detect Claude's numbered usage-limit menu when footer hints scrolled out of view.
  for (let j = limitRow + 1; j < Math.min(lines.length, limitRow + 8); j++) {
    if (NEXT_NUMBERED_ROW_RE.test(lines[j]!)) return true
  }
  return false
}

/**
 * Auto-dismisses Claude Code's usage-limit menu by sending `Esc` up to 3 times
 * (`200ms` settle between reads) before continuing with model switches or sends.
 */
export async function closeClaudeLimitMenu(
  io: CloseLimitMenuIO,
  initialScreen: string,
): Promise<CloseLimitMenuResult> {
  const sleep = io.sleep ?? defaultSleep
  const settleMs = Math.max(0, io.settleMs ?? DEFAULT_SETTLE_MS)
  const maxAttempts = Math.max(1, io.maxAttempts ?? MAX_CLOSE_ATTEMPTS)

  let screen = initialScreen
  let attempts = 0

  while (attempts < maxAttempts && isClaudeLimitMenuOpen(screen)) {
    try {
      await io.sendEsc()
    } catch {
      return { screen, closed: false, attempts }
    }
    attempts++
    if (settleMs > 0) await sleep(settleMs)
    const after = await io.readScreen()
    if (after === null) {
      return { screen, closed: false, attempts }
    }
    screen = after
  }

  return {
    screen,
    closed: attempts > 0 && !isClaudeLimitMenuOpen(screen),
    attempts,
  }
}

/**
 * Convenience wrapper for clients exposing `readScreen` + `keys` (e.g. `HerdrModelControlService`).
 * No-op when `engine !== 'claude'` or no Claude usage-limit menu is open on `initialScreen`.
 */
export async function dismissClaudeLimitMenuForKeysClient(input: {
  engine: string | null | undefined
  address: string
  initialScreen: string
  readScreen: () => Promise<string | null>
  sendEsc: () => Promise<void>
  sleep?: (ms: number) => Promise<void>
}): Promise<CloseLimitMenuResult> {
  if (
    input.engine !== 'claude' ||
    !isClaudeLimitMenuOpen(input.initialScreen)
  ) {
    return { screen: input.initialScreen, closed: false, attempts: 0 }
  }
  return closeClaudeLimitMenu(
    {
      readScreen: input.readScreen,
      sendEsc: input.sendEsc,
      sleep: input.sleep,
    },
    input.initialScreen,
  )
}
