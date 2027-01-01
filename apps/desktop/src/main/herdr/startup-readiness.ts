/**
 * Startup/wake/restart input-box readiness & `pi` dropped-message / retry-backoff
 * delivery guards across all 5 engines (`agy`, `claude`, `codex`, `pi`, `vela`),
 * unified onto `PreparedScreen` and `pollScreenUntil<T>()`.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { PI_RULE_ROW_RE } from './live-input-box.ts'
import {
  ENGINE_SCREEN_RULES,
  evaluateDeliveryGate,
  HerdrAgentStartupBlockedError,
  inspectTerminalScreen,
  isPiRetryingOn,
  isPiSpinnerOn,
  normalizeScreenEngine,
  PI_SPINNER_ROW_RE,
  pollScreenUntil,
  prepareScreen,
  retryScreenAction,
} from './screen-state/index.ts'

export { HerdrAgentStartupBlockedError }

export const PI_DROPPED_MESSAGE =
  "pi took the message out of its input box but didn't start on it. Send it again."

const PI_HEADER_RES = [
  /\bpi v(\d+)\.(\d+)\.\d+/g,
  /[▀-▟]\s+v(\d+)\.(\d+)\.\d+/g,
]
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu

const startedAt = new Map<string, number>()
const consumedCreated = new Map<string, number>()
const blockedStartup = new Set<string>()
const piKeeperPid = new Map<string, number>()

;(globalThis as Record<symbol, Set<() => void> | undefined>)[
  Symbol.for('vela.test.afterEachResetHooks')
]?.add(() => {
  startedAt.clear()
  consumedCreated.clear()
  blockedStartup.clear()
  piKeeperPid.clear()
})

function pruneMap(map: Map<string, number>, nowMs: number): void {
  if (map.size <= 512) return
  for (const [k, ts] of map)
    if (nowMs - ts > 60_000 || map.size > 512) map.delete(k)
}

export const isStartupGuardedEngine = (
  engine: string | null | undefined,
): boolean => ENGINE_SCREEN_RULES[normalizeScreenEngine(engine)].startupGuarded

export function markTerminalAgentStarted(
  address: string,
  nowMs = Date.now(),
): void {
  const trimmed = address.trim()
  if (!trimmed) return
  pruneMap(startedAt, nowMs)
  startedAt.set(trimmed, nowMs)
}

export function markTerminalStartupBlocked(
  address: string,
  blocked: boolean,
  nowMs = Date.now(),
): void {
  const trimmed = address.trim()
  if (!trimmed) return
  if (blocked) {
    blockedStartup.add(trimmed)
    markTerminalAgentStarted(trimmed, nowMs)
  } else {
    blockedStartup.delete(trimmed)
  }
}

export function forgetTerminalStartupState(address: string): void {
  const trimmed = address.trim()
  if (!trimmed) return
  startedAt.delete(trimmed)
  blockedStartup.delete(trimmed)
  piKeeperPid.delete(trimmed)
  const prefix = `${trimmed}:`
  for (const key of [...consumedCreated.keys()]) {
    if (key.startsWith(prefix)) consumedCreated.delete(key)
  }
}

export function migrateTerminalStartupState(
  oldAddress: string,
  newAddress: string,
  nowMs = Date.now(),
): void {
  const prev = oldAddress.trim()
  const next = newAddress.trim()
  if (prev && prev !== next) forgetTerminalStartupState(prev)
  if (next) markTerminalAgentStarted(next, nowMs)
}

export type StartupScreenIO = {
  readScreen(): Promise<string | null>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export type StartupTimingOpts = {
  freshStart?: boolean
  startupWaitMs?: number
  piReadyMs?: number
  piStillMs?: number
  pollMs?: number
  piPickerSettleMs?: number
  piDropWindowMs?: number
  piDropPollMs?: number
}

function isAutoFreshStartup(
  address: string,
  terminal: Pick<HerdrTerminal, 'state' | 'created_ms' | 'turn'> | undefined,
  nowMs: number,
): boolean {
  if (blockedStartup.has(address)) return true
  const marked = startedAt.get(address)
  if (marked !== undefined) {
    if (nowMs - marked <= 15_000) return true
    startedAt.delete(address)
    return false
  }
  if (
    !terminal ||
    (terminal.turn ?? 0) !== 0 ||
    typeof terminal.created_ms !== 'number' ||
    terminal.created_ms <= 0
  )
    return false
  const age = nowMs - terminal.created_ms
  return (
    age >= 0 &&
    age <= 15_000 &&
    !consumedCreated.has(`${address}:${terminal.created_ms}`)
  )
}

export async function ensureTerminalStartupReady(
  address: string,
  engine: string | null,
  terminal: Pick<HerdrTerminal, 'state' | 'created_ms' | 'turn'> | undefined,
  io: StartupScreenIO,
  opts?: StartupTimingOpts,
): Promise<void> {
  const now = io.now ?? Date.now
  const autoFresh =
    opts?.freshStart === undefined &&
    isAutoFreshStartup(address, terminal, now())
  if (!(opts?.freshStart ?? autoFresh)) return

  const resolved = normalizeScreenEngine(engine)
  const rule = ENGINE_SCREEN_RULES[resolved]
  if (!rule.startupGuarded) return

  const stillMs = rule.usesPiStillnessStartup
    ? Math.max(0, opts?.piStillMs ?? 800)
    : 0
  const timeoutMs = Math.max(
    0,
    rule.usesPiStillnessStartup
      ? (opts?.piReadyMs ?? 8_000)
      : (opts?.startupWaitMs ?? 15_000),
  )
  let dialogs = 0
  try {
    await pollScreenUntil<string | null>({
      read: () => io.readScreen(),
      timeoutMs,
      intervalMs: Math.max(1, opts?.pollMs ?? 150),
      clockMode: 'clock',
      now: io.now,
      sleep: io.sleep,
      check: ({ screen, stillMs: curStill }) => {
        const d = evaluateDeliveryGate({
          screen,
          engine: resolved,
          address,
          phase: 'startup',
        })
        if (d.action === 'dismiss_overlay') return { done: true, value: screen }
        if (d.action === 'block') {
          if (++dialogs >= 2)
            throw new HerdrAgentStartupBlockedError({
              engine: d.engine,
              dialogKind: d.dialogKind,
              reason: d.reason,
              message: d.message,
            })
          return { done: false }
        }
        dialogs = 0
        return d.action === 'allow' &&
          (stillMs <= 0 ||
            (d.classification.facts.composer !== null && curStill >= stillMs))
          ? { done: true, value: screen }
          : { done: false }
      },
      fallback: ({ lastScreen, reason }) =>
        reason === 'null' && stillMs > 0 ? null : lastScreen,
    })
  } catch (error) {
    if (autoFresh) {
      blockedStartup.add(address)
      markTerminalAgentStarted(address, now())
    }
    throw error
  }

  if (autoFresh) {
    blockedStartup.delete(address)
    startedAt.delete(address)
    if (typeof terminal?.created_ms === 'number' && terminal.created_ms > 0) {
      const doneMs = now()
      pruneMap(consumedCreated, doneMs)
      consumedCreated.set(`${address}:${terminal.created_ms}`, doneMs)
    }
  }
}

export async function closePiPickerIfOpen(
  initialScreen: string | null,
  hasInitialScreen: boolean,
  readScreen: () => Promise<string | null>,
  sendEsc: () => Promise<void>,
  sleep?: (ms: number) => Promise<void>,
  settleMs = 150,
): Promise<string | null> {
  return (
    await retryScreenAction({
      read: readScreen,
      initialScreen,
      hasInitialScreen,
      maxAttempts: 3,
      settleMs,
      sleep,
      needsAction: (screen) =>
        inspectTerminalScreen({ screen, engine: 'pi' }).facts
          .piDismissiblePickerOpen,
      act: sendEsc,
    })
  ).screen
}

export const isPiRetryingScreen = (screen: string): boolean =>
  Boolean(screen) && isPiRetryingOn(prepareScreen(screen))

export function waitOutPiRetrying(
  io: StartupScreenIO,
  initialScreen: string,
  maxWaitMs = 8_000,
  pollMs = 150,
): Promise<string> {
  if (!isPiRetryingScreen(initialScreen)) return Promise.resolve(initialScreen)
  return pollScreenUntil<string>({
    read: () => io.readScreen(),
    timeoutMs: Math.max(0, maxWaitMs),
    intervalMs: Math.max(1, pollMs),
    delayFirst: true,
    clockMode: 'steps',
    sleep: io.sleep,
    check: ({ screen, prepared }) =>
      !isPiRetryingOn(prepared)
        ? { done: true, value: screen }
        : { done: false },
    fallback: ({ lastScreen }) => lastScreen ?? initialScreen,
  })
}

const alnum = (text: string) => text.replace(NON_ALNUM_RE, '')

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  for (
    let pos = haystack.indexOf(needle);
    pos >= 0;
    pos = haystack.indexOf(needle, pos + needle.length)
  )
    count++
  return count
}

function isPiScreenUntouched(before: string, after: string): boolean {
  const talkRows = (screen: string) => {
    const { facts } = inspectTerminalScreen({ screen, engine: 'pi' })
    if (facts.composer === null) return null
    const all = prepareScreen(screen).cleanRows
    const rows: string[] = []
    for (let i = all.length - 1, rules = 0; i >= 0; i--) {
      if (PI_RULE_ROW_RE.test(all[i]!)) rules++
      else if (rules >= 2 && all[i]!.trim()) rows.push(all[i]!.trim())
    }
    return { rows, box: facts.draft }
  }
  const was = talkRows(before)
  const now = was ? talkRows(after) : null
  if (!was || now?.box !== '') return false
  const still = was.rows.filter((r) => !PI_SPINNER_ROW_RE.test(r))
  const n = Math.min(still.length, now.rows.length)
  return n === 0
    ? still.length === now.rows.length
    : still.slice(0, n).join('\n') === now.rows.slice(0, n).join('\n')
}

export type PiSendTracker = {
  beforeScreen: string | null
  keeper: boolean
  drops: boolean
  mark: string
  marksBefore: number
}

export function preparePiSendTracker(
  address: string,
  text: string,
  beforeScreen: string | null,
  fgPid?: number | null,
): PiSendTracker {
  const firstClean = text
    .split(/\r?\n/)
    .map(alnum)
    .find((s) => s.length > 0)
  const mark = firstClean ? [...firstClean].slice(0, 24).join('') : ''
  const validPid = typeof fgPid === 'number' && fgPid > 0
  const knownKeeper = validPid && piKeeperPid.get(address) === fgPid
  if (knownKeeper || !mark || beforeScreen === null)
    return {
      beforeScreen,
      keeper: knownKeeper,
      drops: false,
      mark,
      marksBefore: 0,
    }
  const plain = prepareScreen(beforeScreen).cleanText
  let bestIdx = -1
  let keeps = false
  for (const re of PI_HEADER_RES) {
    re.lastIndex = 0
    for (let m = re.exec(plain); m; m = re.exec(plain)) {
      if (m.index > bestIdx) {
        bestIdx = m.index
        keeps = m[1] !== '0' || Number(m[2]) >= 78
      }
    }
  }
  if (keeps && validPid) piKeeperPid.set(address, fgPid)
  return {
    beforeScreen,
    keeper: keeps,
    drops: bestIdx >= 0 && !keeps,
    mark,
    marksBefore: countOccurrences(alnum(plain), mark),
  }
}

export async function checkPiPromptLanded(
  tracker: PiSendTracker,
  started: boolean | null,
  io: StartupScreenIO,
  resend: () => Promise<{ started: boolean | null }>,
  opts?: Pick<StartupTimingOpts, 'piDropWindowMs' | 'piDropPollMs'>,
): Promise<{ resent: boolean; dropped: boolean }> {
  const pollLanded = (checkMarks: boolean) =>
    pollScreenUntil<boolean>({
      read: () => io.readScreen(),
      timeoutMs: Math.max(0, opts?.piDropWindowMs ?? 1_500),
      intervalMs: Math.max(1, opts?.piDropPollMs ?? 300),
      clockMode: 'steps',
      sleep: io.sleep,
      check: ({ screen, prepared }) => {
        const touched =
          (checkMarks &&
            countOccurrences(alnum(prepared.cleanText), tracker.mark) !==
              tracker.marksBefore) ||
          (tracker.beforeScreen !== null &&
            !isPiScreenUntouched(tracker.beforeScreen, screen))
        return touched ? { done: true, value: true } : { done: false }
      },
      fallback: ({ reason }) => reason === 'null',
    })

  if (!tracker.drops) {
    return {
      resent: false,
      dropped:
        started === false &&
        !tracker.keeper &&
        Boolean(tracker.beforeScreen) &&
        !(await pollLanded(false)),
    }
  }
  if (
    started === true &&
    (!tracker.beforeScreen ||
      !isPiSpinnerOn(prepareScreen(tracker.beforeScreen)))
  )
    return { resent: false, dropped: false }
  if (await pollLanded(true)) return { resent: false, dropped: false }
  const current = await io.readScreen()
  if (current !== null) await waitOutPiRetrying(io, current)
  await resend()
  return { resent: true, dropped: !(await pollLanded(true)) }
}
