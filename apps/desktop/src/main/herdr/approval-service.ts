/**
 * Truth-driven approval reader & resolver for `blocked` Herdr terminals.
 * Enforces stale/race guards (`state`, `status.state`, `turn`, `foreground.pid`),
 * always reads screens with `lines: 0`, prefers framed `AUTOMATIC_INPUT` (kind 6)
 * when negotiated on both `hello` and `attach`, and supports `agy` `text-input`
 * via `terminal.send(..., { force: true })`.
 */

import type {
  HerdrApprovalKind,
  HerdrApprovalSnapshot,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  AGY_SUBAGENT_DENY_KEYS,
  parseApprovalScreen,
} from './approval-parser.ts'
import type { HerdrClient } from './client.ts'
import { normalizeEngine } from './parsers/normalize.ts'

export type HerdrApprovalClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'attach'
>

export type ResolveHerdrApprovalOptions = {
  /** Pause between multi-step key chords (e.g. `alt+j` -> settle -> `2` -> `esc`). */
  stepSettleMs?: number
  sleep?: (ms: number) => Promise<void>
}

const AGY_SUBAGENT_STEP_SETTLE_MS = 700

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

function isAgySubagentDenyChord(keys: readonly string[]): boolean {
  return (
    keys.length === AGY_SUBAGENT_DENY_KEYS.length &&
    keys.every((key, idx) => key.toLowerCase() === AGY_SUBAGENT_DENY_KEYS[idx])
  )
}

const NAMED_KEY_BYTES: Readonly<Record<string, number>> = {
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
}

function normalizeStatusKind(
  raw: string | null | undefined,
): HerdrApprovalKind | null {
  if (raw === 'permission' || raw === 'question' || raw === 'auth') return raw
  return null
}

function engineOf(terminal: HerdrTerminal): string {
  return (
    terminal.engine ||
    terminal.status?.app ||
    terminal.foreground?.name ||
    'unknown'
  )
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

function staleReasonOf(
  live: HerdrTerminal,
  expectedForegroundPid: number | null,
  expectedTurn: number,
): string | null {
  if (live.state !== 'live') return 'terminal_not_live'
  if (live.status?.state !== 'blocked') return 'not_blocked'
  if (live.turn !== expectedTurn) return 'turn_changed'
  if ((live.foreground?.pid ?? null) !== expectedForegroundPid) {
    return 'foreground_changed'
  }
  return null
}

/** Read and parse a `blocked` terminal's current screen (`lines: 0`). */
export async function getHerdrApproval(
  client: HerdrApprovalClient,
  address: string,
): Promise<HerdrApprovalSnapshot | null> {
  const initial = client
    .getSnapshot()
    .terminals.find((item) => item.address === address)
  if (initial?.state !== 'live' || initial.status?.state !== 'blocked') {
    return null
  }

  // `HerdrClient.readScreen` always sends `lines: 0` (never scrolls full-screen TUIs).
  const read = await client.readScreen(address)
  const latest =
    client.getSnapshot().terminals.find((item) => item.address === address) ??
    initial
  if (latest.state !== 'live' || latest.status?.state !== 'blocked') {
    return null
  }

  const statusKind = normalizeStatusKind(latest.status.kind)
  const parsed = parseApprovalScreen({
    screen: read.text,
    kind: statusKind,
    engine: engineOf(latest),
    msg: latest.status.msg,
  })

  return {
    address,
    foregroundPid: latest.foreground?.pid ?? null,
    turn: latest.turn,
    statusKind,
    parsed,
    observedAtMs: Date.now(),
  }
}

/**
 * Re-verify live terminal state and deliver a user approval response.
 * Refuses to write anything if the prompt became stale (`foreground.pid`, `turn`, or `state` moved).
 */
export async function resolveHerdrApproval(
  client: HerdrApprovalClient,
  input: HerdrResolveApprovalInput,
  options?: ResolveHerdrApprovalOptions,
): Promise<HerdrResolveApprovalResult> {
  let live: HerdrTerminal
  try {
    live = await client.get(input.terminal)
  } catch {
    return { ok: false, stale: true, reason: 'terminal_not_found' }
  }

  const staleReason = staleReasonOf(
    live,
    input.expectedForegroundPid,
    input.expectedTurn,
  )
  if (staleReason) {
    return { ok: false, stale: true, reason: staleReason }
  }

  if (input.action.kind === 'text') {
    if (!input.action.text.trim()) {
      return { ok: false, stale: false, reason: 'empty_text' }
    }
    await client.send(input.terminal, input.action.text, { force: true })
    return { ok: true, via: 'send' }
  }

  const keys = input.action.keys
  if (keys.length === 0) {
    return { ok: false, stale: false, reason: 'empty_keys' }
  }

  // Antigravity's subagent deny chord (`alt+j` -> settle -> `2` -> settle -> `esc`)
  // must pause for the management overlay to mount and re-check staleness before denying.
  if (
    normalizeEngine(engineOf(live)) === 'agy' &&
    isAgySubagentDenyChord(keys)
  ) {
    const settleMs = Math.max(
      0,
      options?.stepSettleMs ?? AGY_SUBAGENT_STEP_SETTLE_MS,
    )
    const sleep = options?.sleep ?? defaultSleep

    await client.keys(input.terminal, [keys[0]!])
    if (settleMs > 0) await sleep(settleMs)

    const beforeDeny = await client.get(input.terminal).catch(() => null)
    if (!beforeDeny) {
      return { ok: false, stale: true, reason: 'terminal_not_found' }
    }
    const denyStale = staleReasonOf(
      beforeDeny,
      input.expectedForegroundPid,
      input.expectedTurn,
    )
    if (denyStale) {
      return { ok: false, stale: true, reason: denyStale }
    }

    await client.keys(input.terminal, [keys[1]!])
    if (settleMs > 0) await sleep(settleMs)

    // Pressing `2` resolves the block, so `status.state` may already have moved on;
    // only require the same live foreground process before sending `esc` to close the view.
    const beforeEsc = await client.get(input.terminal).catch(() => null)
    if (
      beforeEsc &&
      beforeEsc.state === 'live' &&
      (beforeEsc.foreground?.pid ?? null) === input.expectedForegroundPid
    ) {
      await client.keys(input.terminal, [keys[2]!])
    }
    return { ok: true, via: 'keys' }
  }

  const supportsAutomaticInput = client
    .getSnapshot()
    .features.includes('automatic_input')
  const rawBytes = supportsAutomaticInput
    ? encodeApprovalKeysToBytes(keys)
    : null

  if (supportsAutomaticInput && rawBytes) {
    const cols = Math.max(1, live.cols || 80)
    const rows = Math.max(1, live.rows || 24)
    const handle = await client.attach(
      {
        terminal: input.terminal,
        cols,
        rows,
        observe: false,
        resizeNotifications: false,
        history: 0,
      },
      { onData: () => {} },
    )
    try {
      const attachStale = staleReasonOf(
        handle.terminal,
        input.expectedForegroundPid,
        input.expectedTurn,
      )
      if (attachStale) {
        return { ok: false, stale: true, reason: attachStale }
      }
      if (handle.automaticInput) {
        handle.write(rawBytes, true)
        return { ok: true, via: 'automatic_input' }
      }
    } finally {
      await handle.close()
    }
  }

  // Re-check once more before falling back to `terminal.keys`.
  const rechecked = await client.get(input.terminal).catch(() => null)
  if (!rechecked) {
    return { ok: false, stale: true, reason: 'terminal_not_found' }
  }
  const fallbackStale = staleReasonOf(
    rechecked,
    input.expectedForegroundPid,
    input.expectedTurn,
  )
  if (fallbackStale) {
    return { ok: false, stale: true, reason: fallbackStale }
  }

  await client.keys(input.terminal, keys)
  return { ok: true, via: 'keys' }
}
