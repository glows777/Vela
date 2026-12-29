/**
 * Startup/wake/restart input-box readiness & `pi` dropped-message / retry-backoff
 * delivery guards for `agy` and `pi` terminals:
 * 1. `waitForAgyStartupInputBox`: waits for `agy`'s TUI input box on freshly
 *    started/woken/restarted terminals, aborting immediately after 2 consecutive
 *    dialog reads (e.g. `agy` Trust Folder prompt) so the user's draft stays unsent.
 * 2. `waitForPiStartupReady`: waits up to `8000ms` for a freshly started/woken `pi`
 *    terminal's composer box to appear and remain still for `800ms`.
 * 3. `pi` `Retrying (N/M)` backoff wait + pre-`0.78.0` / untouched dropped-message
 *    detection & single resend recovery (`PI_DROPPED_MESSAGE`).
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import { getMainTranslator } from '../i18n.ts'
import { stripAnsi } from './ansi.ts'
import { isScreenDialog } from './approval-prompt-bare.ts'
import {
  extractPiComposer,
  isAgyInputBoxShows,
  isPickerOpen,
  PI_RULE_ROW_RE,
  waitsOnPerson,
} from './submit-screen.ts'

const FRESH_START_WINDOW_MS = 15_000
const FRESH_ENTRY_TTL_MS = 60_000
const AGY_INPUT_BOX_WAIT_MS = 15_000
const STARTUP_POLL_MS = 150
const PI_PICKER_CLOSE_TRIES = 3
const PI_PICKER_CLOSE_SETTLE_MS = 150
const PI_READY_TIMEOUT_MS = 8_000
const PI_STILL_MS = 800
const PI_DROP_MS = 1_500
const PI_DROP_POLL_MS = 300
const PI_MARK_LEN = 24
const MAX_TRACKED_ENTRIES = 512

export const PI_DROPPED_MESSAGE =
  "pi took the message out of its input box but didn't start on it. Send it again."

const PI_OLD_HEADER_RE = /\bpi v(\d+)\.(\d+)\.\d+/g
const PI_NEW_HEADER_RE = /[▀-▟]\s+v(\d+)\.(\d+)\.\d+/g
const PI_SPINNER_ROW_RE = /^\s*(?:[─━]{1,2}\s+)?[⠀-⣿]\s/
const PI_RETRYING_RE = /^\s*(?:[─━]{1,2}\s+)?[⠀-⣿]\s+Retrying \(\d+\/\d+\)/m
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export class HerdrAgentStartupBlockedError extends Error {
  readonly code = 'agent_blocked' as const

  constructor(message?: string, locale?: SupportedLocale) {
    super(
      message ??
        getMainTranslator(locale)('main.herdr.submit.agyStartupBlocked'),
    )
    this.name = 'HerdrAgentStartupBlockedError'
  }
}

const startedAtByAddress = new Map<string, number>()
const consumedCreatedKeys = new Map<string, number>()
const piKeeperPidByAddress = new Map<string, number>()

const TEST_RESET_HOOKS_KEY = Symbol.for('vela.test.afterEachResetHooks')
const testResetHooks = (
  globalThis as Record<symbol, Set<() => void> | undefined>
)[TEST_RESET_HOOKS_KEY]
testResetHooks?.add(() => {
  startedAtByAddress.clear()
  consumedCreatedKeys.clear()
  piKeeperPidByAddress.clear()
})

function pruneMapByAge(map: Map<string, number>, nowMs: number): void {
  if (map.size <= MAX_TRACKED_ENTRIES) return
  for (const [key, ts] of map) {
    if (nowMs - ts > FRESH_ENTRY_TTL_MS || map.size > MAX_TRACKED_ENTRIES) {
      map.delete(key)
    }
  }
}

/**
 * Records that an agent process just launched, resumed, or woke in `address`
 * so its very next GUI prompt waits for the CLI input box to settle.
 */
export function markTerminalAgentStarted(
  address: string,
  nowMs = Date.now(),
): void {
  const trimmed = address.trim()
  if (!trimmed) return
  pruneMapByAge(startedAtByAddress, nowMs)
  startedAtByAddress.set(trimmed, nowMs)
}

/**
 * Consumes a one-shot fresh-start marker for `address` (either explicitly recorded
 * via `markTerminalAgentStarted` or a newly created `turn === 0` terminal within `15s`).
 */
export function consumeTerminalFreshStart(
  address: string,
  terminal?: Pick<HerdrTerminal, 'created_ms' | 'turn'> | null,
  nowMs = Date.now(),
): boolean {
  const markedAt = startedAtByAddress.get(address)
  if (markedAt !== undefined) {
    startedAtByAddress.delete(address)
    if (nowMs - markedAt <= FRESH_START_WINDOW_MS) {
      if (terminal?.created_ms) {
        consumedCreatedKeys.set(`${address}:${terminal.created_ms}`, nowMs)
      }
      return true
    }
  }
  if (
    terminal &&
    (terminal.turn ?? 0) === 0 &&
    typeof terminal.created_ms === 'number' &&
    terminal.created_ms > 0
  ) {
    const age = nowMs - terminal.created_ms
    const key = `${address}:${terminal.created_ms}`
    if (
      age >= 0 &&
      age <= FRESH_START_WINDOW_MS &&
      !consumedCreatedKeys.has(key)
    ) {
      pruneMapByAge(consumedCreatedKeys, nowMs)
      consumedCreatedKeys.set(key, nowMs)
      return true
    }
  }
  return false
}

export type StartupScreenIO = {
  readScreen(): Promise<string | null>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * Waits up to `waitMs` (`15s`) for a freshly started/woken `agy` terminal to draw its
 * input box. Throws `HerdrAgentStartupBlockedError` immediately if a startup/trust
 * dialog stands in place of the input box on 2 consecutive reads.
 */
export async function waitForAgyStartupInputBox(
  io: StartupScreenIO,
  options?: { waitMs?: number; pollMs?: number },
): Promise<string | null> {
  const sleep = io.sleep ?? defaultSleep
  const now = io.now ?? Date.now
  const waitMs = Math.max(0, options?.waitMs ?? AGY_INPUT_BOX_WAIT_MS)
  const pollMs = Math.max(1, options?.pollMs ?? STARTUP_POLL_MS)
  const deadline = now() + waitMs
  let consecutiveDialogs = 0
  let lastScreen: string | null = null

  while (true) {
    const screen = await io.readScreen()
    if (screen === null) return lastScreen
    lastScreen = screen
    if (isAgyInputBoxShows(screen)) {
      return screen
    }
    if (waitsOnPerson(screen) || isScreenDialog(screen)) {
      consecutiveDialogs += 1
      if (consecutiveDialogs >= 2) {
        throw new HerdrAgentStartupBlockedError()
      }
    } else {
      consecutiveDialogs = 0
    }
    if (now() >= deadline) return lastScreen
    await sleep(pollMs)
  }
}

/**
 * Waits up to `readyMs` (`8s`) for a freshly started/woken `pi` terminal's composer box
 * to appear and stay still for `stillMs` (`800ms`), returning early if a dialog or picker opens.
 */
export async function waitForPiStartupReady(
  io: StartupScreenIO,
  options?: { readyMs?: number; stillMs?: number; pollMs?: number },
): Promise<string | null> {
  const sleep = io.sleep ?? defaultSleep
  const now = io.now ?? Date.now
  const readyMs = Math.max(0, options?.readyMs ?? PI_READY_TIMEOUT_MS)
  const stillMs = Math.max(0, options?.stillMs ?? PI_STILL_MS)
  const pollMs = Math.max(1, options?.pollMs ?? STARTUP_POLL_MS)

  const from = now()
  let lastScreen = ''
  let since = from

  while (true) {
    const screen = await io.readScreen()
    if (screen === null) return null
    if (screen !== lastScreen) {
      lastScreen = screen
      since = now()
    }
    if (waitsOnPerson(screen) || isPickerOpen(screen)) {
      return screen
    }
    if (extractPiComposer(screen) !== null && now() - since >= stillMs) {
      return screen
    }
    if (now() - from >= readyMs) {
      return screen
    }
    await sleep(pollMs)
  }
}

/**
 * Automatically closes a left-open `pi` `/model` or `/thinking` picker by sending `Esc`
 * up to 3 times (`150ms` settle) before delivering a normal user prompt.
 */
export async function closePiPickerIfOpen(input: {
  initialScreen: string | null
  hasInitialScreen: boolean
  readScreen: () => Promise<string | null>
  sendEsc: () => Promise<void>
  sleep?: (ms: number) => Promise<void>
  settleMs?: number
  maxTries?: number
}): Promise<string | null> {
  const sleep = input.sleep ?? defaultSleep
  const settleMs = Math.max(0, input.settleMs ?? PI_PICKER_CLOSE_SETTLE_MS)
  const maxTries = Math.max(1, input.maxTries ?? PI_PICKER_CLOSE_TRIES)

  let screen = input.hasInitialScreen
    ? input.initialScreen
    : await input.readScreen()
  let inspected = true

  for (let attempt = 0; attempt < maxTries; attempt++) {
    if (!inspected) {
      screen = await input.readScreen()
      inspected = true
    }
    if (screen === null || !isPickerOpen(screen)) break
    await input.sendEsc()
    inspected = false
    screen = null
    if (settleMs > 0) await sleep(settleMs)
  }

  return inspected ? screen : await input.readScreen()
}

export function isPiRetryingScreen(screen: string): boolean {
  if (!screen) return false
  return PI_RETRYING_RE.test(stripAnsi(screen, 'screen'))
}

/** Waits up to `maxWaitMs` (`8s`) while `pi` displays `Retrying (N/M)` backoff. */
export async function waitOutPiRetrying(
  io: StartupScreenIO,
  initialScreen: string,
  options?: { maxWaitMs?: number; pollMs?: number },
): Promise<string> {
  if (!isPiRetryingScreen(initialScreen)) return initialScreen
  const sleep = io.sleep ?? defaultSleep
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? PI_READY_TIMEOUT_MS)
  const pollMs = Math.max(1, options?.pollMs ?? STARTUP_POLL_MS)

  let current = initialScreen
  for (let waited = 0; waited < maxWaitMs; waited += pollMs) {
    await sleep(pollMs)
    const next = await io.readScreen()
    if (next === null) return current
    current = next
    if (!isPiRetryingScreen(current)) return current
  }
  return current
}

function parsePiKeepsEarly(screen: string): {
  keeps: boolean
  known: boolean
} {
  const plain = stripAnsi(screen, 'screen')
  let bestIdx = -1
  let major = ''
  let minor = ''
  for (const re of [PI_OLD_HEADER_RE, PI_NEW_HEADER_RE]) {
    re.lastIndex = 0
    for (let m = re.exec(plain); m; m = re.exec(plain)) {
      if (m.index > bestIdx) {
        bestIdx = m.index
        major = m[1]!
        minor = m[2]!
      }
    }
  }
  if (bestIdx < 0) return { keeps: false, known: false }
  return {
    keeps: major !== '0' || Number.parseInt(minor, 10) >= 78,
    known: true,
  }
}

function extractLettersAndDigits(text: string): string {
  let out = ''
  for (const ch of text) {
    if (LETTER_OR_DIGIT_RE.test(ch)) out += ch
  }
  return out
}

function extractPiMessageMark(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const clean = extractLettersAndDigits(line)
    if (clean.length > 0) {
      return [...clean].slice(0, PI_MARK_LEN).join('')
    }
  }
  return ''
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx < 0) return count
    count += 1
    pos = idx + needle.length
  }
}

function extractPiTalkRows(
  screen: string,
): { rows: string[]; box: string } | null {
  const box = extractPiComposer(screen)
  if (box === null) return null
  const all = stripAnsi(screen, 'screen')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  const rows: string[] = []
  let rules = 0
  for (let i = all.length - 1; i >= 0; i--) {
    if (PI_RULE_ROW_RE.test(all[i]!)) {
      rules += 1
      continue
    }
    if (rules < 2) continue
    const trimmed = all[i]!.trim()
    if (trimmed) rows.push(trimmed)
  }
  return { rows, box }
}

/**
 * True when nothing new was drawn above `pi`'s input box between `before` and `after`
 * and `after`'s box is empty (`pi` dropped the submitted message with no trace).
 */
function isPiScreenUntouched(before: string, after: string): boolean {
  const was = extractPiTalkRows(before)
  if (!was) return false
  const now = extractPiTalkRows(after)
  if (now?.box !== '') return false
  const still = was.rows.filter((row) => !PI_SPINNER_ROW_RE.test(row))
  const n = Math.min(still.length, now.rows.length)
  if (n === 0) return still.length === now.rows.length
  return still.slice(0, n).join('\n') === now.rows.slice(0, n).join('\n')
}

function isPiSpinnerVisible(screen: string): boolean {
  const plain = stripAnsi(screen, 'screen')
  return plain.split(/\r?\n/).some((row) => PI_SPINNER_ROW_RE.test(row))
}

export type PiSendTracker = {
  address: string
  text: string
  beforeScreen: string | null
  keeper: boolean
  drops: boolean
  mark: string
  marksBefore: number
}

export function preparePiSendTracker(input: {
  address: string
  text: string
  beforeScreen: string | null
  fgPid?: number | null
}): PiSendTracker {
  const { address, text, beforeScreen, fgPid } = input
  const mark = extractPiMessageMark(text)
  const knownKeeper =
    typeof fgPid === 'number' &&
    fgPid > 0 &&
    piKeeperPidByAddress.get(address) === fgPid
  if (knownKeeper || !mark || beforeScreen === null) {
    return {
      address,
      text,
      beforeScreen,
      keeper: knownKeeper,
      drops: false,
      mark,
      marksBefore: 0,
    }
  }
  const { keeps, known } = parsePiKeepsEarly(beforeScreen)
  if (keeps && typeof fgPid === 'number' && fgPid > 0) {
    piKeeperPidByAddress.set(address, fgPid)
  }
  const marksBefore = countOccurrences(
    extractLettersAndDigits(stripAnsi(beforeScreen, 'screen')),
    mark,
  )
  return {
    address,
    text,
    beforeScreen,
    keeper: keeps,
    drops: known && !keeps,
    mark,
    marksBefore,
  }
}

export async function checkPiPromptLanded(input: {
  tracker: PiSendTracker
  started: boolean | null
  io: StartupScreenIO
  resend: () => Promise<{ started: boolean | null }>
  dropWindowMs?: number
  dropPollMs?: number
}): Promise<{ resent: boolean; dropped: boolean }> {
  const { tracker, started, io } = input
  const sleep = io.sleep ?? defaultSleep
  const dropWindowMs = Math.max(0, input.dropWindowMs ?? PI_DROP_MS)
  const dropPollMs = Math.max(1, input.dropPollMs ?? PI_DROP_POLL_MS)

  const hasLanded = async (): Promise<boolean> => {
    for (let waited = 0; ; waited += dropPollMs) {
      const screen = await io.readScreen()
      if (screen === null) return true
      const nowMarks = countOccurrences(
        extractLettersAndDigits(stripAnsi(screen, 'screen')),
        tracker.mark,
      )
      if (nowMarks !== tracker.marksBefore) return true
      if (waited >= dropWindowMs) return false
      await sleep(dropPollMs)
    }
  }

  const stayedUntouched = async (): Promise<boolean> => {
    if (!tracker.beforeScreen) return false
    for (let waited = 0; ; waited += dropPollMs) {
      const screen = await io.readScreen()
      if (
        screen === null ||
        !isPiScreenUntouched(tracker.beforeScreen, screen)
      ) {
        return false
      }
      if (waited >= dropWindowMs) return true
      await sleep(dropPollMs)
    }
  }

  if (!tracker.drops) {
    if (
      started === false &&
      !tracker.keeper &&
      tracker.beforeScreen &&
      (await stayedUntouched())
    ) {
      return { resent: false, dropped: true }
    }
    return { resent: false, dropped: false }
  }

  if (
    started === true &&
    (!tracker.beforeScreen || !isPiSpinnerVisible(tracker.beforeScreen))
  ) {
    return { resent: false, dropped: false }
  }

  if (await hasLanded()) {
    return { resent: false, dropped: false }
  }

  const current = await io.readScreen()
  if (current !== null) {
    await waitOutPiRetrying(io, current)
  }
  await input.resend()
  if (!(await hasLanded())) {
    return { resent: true, dropped: true }
  }
  return { resent: true, dropped: false }
}
