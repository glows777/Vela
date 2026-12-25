/**
 * Truth-driven approval reader & resolver for Herdr terminals.
 * Supports blocked approvals AND unreported-dialog probes (incl. Claude unanswered
 * `AskUserQuestion` fake `done`), aligns prompts with pending transcript & subagent
 * tool calls, re-verifies live screen prompt identity before dispatching ANY keystroke,
 * and handles all 4 rich prompt modes (multi-select checkboxes, inline `"Type something"`,
 * scrollable long menus, and cycleable field rows) plus `AUTOMATIC_INPUT` framing.
 */

import type {
  HerdrApprovalSnapshot,
  HerdrParsedApproval,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import {
  engineOfTerminal,
  parseLiveScreenPrompt,
} from './approval-live-screen.ts'
import { AGY_SUBAGENT_DENY_KEYS } from './approval-parser.ts'
import {
  decodePromptKey,
  encodePromptKey,
  isPromptShownOnScreen,
  isSameApprovalAsk,
  moveKeys,
  type PendingApprovalToolCall,
  resolveOffWindowScrolledRow,
  resolvePromptOptionIndex,
  rowOfApprovalOption,
  stepsToRow,
} from './approval-prompt-align.ts'
import type { HerdrClient } from './client.ts'
import { normalizeEngine } from './parsers/normalize.ts'

export type HerdrApprovalClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'attach'
>

export type GetHerdrApprovalOptions = {
  /** When true, also probes non-`blocked` live agent panes for unreported dialogs & fake `done`. */
  probeUnreported?: boolean
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>
}

export type ResolveHerdrApprovalOptions = {
  /** Pause between multi-step key chords (e.g. `alt+j` -> settle -> `2` -> `esc`). */
  stepSettleMs?: number
  sleep?: (ms: number) => Promise<void>
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>
}

const AGY_SUBAGENT_STEP_SETTLE_MS = 700
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 control bytes before raw PTY write
const INLINE_TEXT_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]+/g

function sanitizeInlineApprovalText(raw: string): string {
  return raw
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(INLINE_TEXT_CONTROL_RE, '')
    .trim()
}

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
  allowUnreported = false,
): string | null {
  if (live.state !== 'live') return 'terminal_not_live'
  if (!allowUnreported && live.status?.state !== 'blocked') return 'not_blocked'
  if (live.turn !== expectedTurn) return 'turn_changed'
  if ((live.foreground?.pid ?? null) !== expectedForegroundPid) {
    return 'foreground_changed'
  }
  return null
}

/**
 * Read and parse a terminal's current approval/question screen (`lines: 0`),
 * aligned with pending transcript & subagent tool calls.
 * When `probeUnreported` is false (default), skips `readScreen` unless `status.state === 'blocked'`.
 */
export async function getHerdrApproval(
  client: HerdrApprovalClient,
  address: string,
  options?: GetHerdrApprovalOptions,
): Promise<HerdrApprovalSnapshot | null> {
  const probeUnreported = options?.probeUnreported === true
  const initial = client
    .getSnapshot()
    .terminals.find((item) => item.address === address)
  if (initial?.state !== 'live') return null
  if (!probeUnreported && initial.status?.state !== 'blocked') {
    return null
  }
  if (
    probeUnreported &&
    normalizeEngine(engineOfTerminal(initial)) === 'shell'
  ) {
    return null
  }

  // `HerdrClient.readScreen` always sends `lines: 0` (never scrolls full-screen TUIs).
  const read = await client.readScreen(address)
  const latest =
    client.getSnapshot().terminals.find((item) => item.address === address) ??
    initial
  if (latest.state !== 'live') return null
  if (!probeUnreported && latest.status?.state !== 'blocked') {
    return null
  }

  const { parsed, statusKind, unreported } = await parseLiveScreenPrompt({
    screen: read.text,
    terminal: latest,
    allowUnreported: probeUnreported,
    readPendingCalls: options?.readPendingCalls,
  })
  if (!parsed) return null

  return {
    address,
    foregroundPid: latest.foreground?.pid ?? null,
    turn: latest.turn,
    statusKind,
    parsed,
    observedAtMs: Date.now(),
    ...(unreported ? { unreported: true } : {}),
    promptKey: encodePromptKey(parsed),
  }
}

async function attachAndWriteAutomatic(
  client: HerdrApprovalClient,
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
  writePayload: (automaticInput: boolean) => {
    payload: Uint8Array | string
    onlyIfAutomatic: boolean
  },
): Promise<HerdrResolveApprovalResult | null> {
  const allowUnreported = input.allowUnreported === true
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
      allowUnreported,
    )
    if (attachStale) {
      return { ok: false, stale: true, reason: attachStale }
    }
    const { payload, onlyIfAutomatic } = writePayload(handle.automaticInput)
    if (onlyIfAutomatic && !handle.automaticInput) {
      return null
    }
    handle.write(payload, handle.automaticInput)
    return {
      ok: true,
      via: handle.automaticInput ? 'automatic_input' : 'keys',
    }
  } finally {
    await handle.close()
  }
}

async function dispatchKeysToTerminal(
  client: HerdrApprovalClient,
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
  keys: string[],
  options?: ResolveHerdrApprovalOptions,
): Promise<HerdrResolveApprovalResult> {
  if (keys.length === 0) {
    return { ok: false, stale: false, reason: 'empty_keys' }
  }
  const allowUnreported = input.allowUnreported === true

  // Antigravity's subagent deny chord (`alt+j` -> settle -> `2` -> settle -> `esc`)
  // must pause for the management overlay to mount and re-check staleness before denying.
  if (
    normalizeEngine(engineOfTerminal(live)) === 'agy' &&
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
      allowUnreported,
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
    const attached = await attachAndWriteAutomatic(client, live, input, () => ({
      payload: rawBytes,
      onlyIfAutomatic: true,
    }))
    if (attached) return attached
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
    allowUnreported,
  )
  if (fallbackStale) {
    return { ok: false, stale: true, reason: fallbackStale }
  }

  await client.keys(input.terminal, keys)
  return { ok: true, via: 'keys' }
}

async function writeRawTextAndOptionalEnter(
  client: HerdrApprovalClient,
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
  text: string,
  pressEnter: boolean,
): Promise<HerdrResolveApprovalResult> {
  const result = await attachAndWriteAutomatic(client, live, input, () => ({
    payload: pressEnter ? `${text}\r` : text,
    onlyIfAutomatic: false,
  }))
  return result ?? { ok: false, stale: true, reason: 'terminal_not_found' }
}

async function moveToOptionAndPress(
  client: HerdrApprovalClient,
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
  prompt: HerdrParsedApproval,
  idx: number,
  actionKey: string,
  options?: ResolveHerdrApprovalOptions,
): Promise<HerdrResolveApprovalResult | null> {
  const steps = stepsToRow(prompt, rowOfApprovalOption(prompt, idx))
  if (steps === null) return null
  return dispatchKeysToTerminal(
    client,
    live,
    input,
    [...moveKeys(steps), actionKey],
    options,
  )
}

const PROMPT_CHANGED_RESULT: HerdrResolveApprovalResult = {
  ok: false,
  stale: true,
  reason: 'prompt_changed',
}

async function withResolvedTarget(
  livePrompt: HerdrParsedApproval | null,
  expectedPrompt: HerdrParsedApproval | null,
  optionIndex: number,
  run: (target: {
    prompt: HerdrParsedApproval
    idx: number
    option: NonNullable<HerdrParsedApproval['options']>[number]
  }) => Promise<HerdrResolveApprovalResult>,
): Promise<HerdrResolveApprovalResult> {
  if (!livePrompt?.options?.length) return PROMPT_CHANGED_RESULT
  const idx = resolvePromptOptionIndex(optionIndex, expectedPrompt, livePrompt)
  const option = livePrompt.options[idx]
  if (!option) return PROMPT_CHANGED_RESULT
  return run({ prompt: livePrompt, idx, option })
}

function isCustomKeyChord(option: {
  number?: string
  keys: string[]
}): boolean {
  if (option.keys.length === 0) return false
  if (
    option.number &&
    option.keys.length === 2 &&
    option.keys[0] === option.number &&
    option.keys[1] === 'enter'
  ) {
    return false
  }
  // Ignore plain arrow+enter keys generated for bare menus; live steps are recomputed on re-read.
  const onlyNavAndEnter = option.keys.every(
    (k) => k === 'up' || k === 'down' || k === 'enter',
  )
  return !onlyNavAndEnter
}

/**
 * Re-verify live terminal state and live screen prompt identity before delivering
 * an approval response. Aborts cleanly with `{ ok: false, stale: true, reason: 'prompt_changed' }`
 * if the terminal prompt changed, never sending stale keystrokes.
 */
export async function resolveHerdrApproval(
  client: HerdrApprovalClient,
  input: HerdrResolveApprovalInput,
  options?: ResolveHerdrApprovalOptions,
): Promise<HerdrResolveApprovalResult> {
  const allowUnreported = input.allowUnreported === true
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
    allowUnreported,
  )
  if (staleReason) {
    return { ok: false, stale: true, reason: staleReason }
  }

  const expectedPrompt = input.expectedPromptKey
    ? decodePromptKey(input.expectedPromptKey)
    : null
  const needsLivePrompt =
    Boolean(input.expectedPromptKey) ||
    (input.action.kind !== 'keys' && input.action.kind !== 'text')

  let livePrompt: HerdrParsedApproval | null = null
  if (needsLivePrompt) {
    let screenText: string
    try {
      const read = await client.readScreen(input.terminal)
      screenText = read.text
    } catch {
      return { ok: false, stale: false, reason: 'screen_unreachable' }
    }
    const verified = await parseLiveScreenPrompt({
      screen: screenText,
      terminal: live,
      allowUnreported: allowUnreported || live.status?.state !== 'blocked',
      readPendingCalls: options?.readPendingCalls,
    })
    livePrompt = verified.parsed

    if (expectedPrompt) {
      let same = false
      if (livePrompt) {
        if (livePrompt.fromCall) {
          same =
            Boolean(expectedPrompt.fromCall) &&
            isSameApprovalAsk(livePrompt, expectedPrompt) &&
            (isPromptShownOnScreen(
              livePrompt,
              stripAnsi(screenText, 'basic'),
            ) ||
              allowUnreported)
        } else if (expectedPrompt.fromCall) {
          same = livePrompt.title === expectedPrompt.title
        } else {
          same = isSameApprovalAsk(livePrompt, expectedPrompt)
        }
      }
      if (!same) {
        return { ok: false, stale: true, reason: 'prompt_changed' }
      }
    } else if (
      !livePrompt &&
      input.action.kind !== 'keys' &&
      input.action.kind !== 'text'
    ) {
      return { ok: false, stale: true, reason: 'prompt_changed' }
    }
  }

  switch (input.action.kind) {
    case 'text': {
      if (!input.action.text.trim()) {
        return { ok: false, stale: false, reason: 'empty_text' }
      }
      await client.send(input.terminal, input.action.text, { force: true })
      return { ok: true, via: 'send' }
    }

    case 'keys':
      return dispatchKeysToTerminal(
        client,
        live,
        input,
        input.action.keys,
        options,
      )

    case 'cancel':
      return dispatchKeysToTerminal(client, live, input, ['esc'], options)

    case 'select': {
      if (livePrompt?.options?.length) {
        const inWindowIdx = resolvePromptOptionIndex(
          input.action.optionIndex,
          expectedPrompt,
          livePrompt,
        )
        if (inWindowIdx < 0) {
          const offRow = resolveOffWindowScrolledRow(
            input.action.optionIndex,
            expectedPrompt,
            livePrompt,
          )
          if (offRow === null) return PROMPT_CHANGED_RESULT
          const steps = stepsToRow(livePrompt, offRow)
          if (steps === null) {
            return { ok: false, stale: true, reason: 'cursor_unknown' }
          }
          return dispatchKeysToTerminal(
            client,
            live,
            input,
            [...moveKeys(steps), 'enter'],
            options,
          )
        }
      }
      return withResolvedTarget(
        livePrompt,
        expectedPrompt,
        input.action.optionIndex,
        async ({ prompt, idx, option }) => {
          if (isCustomKeyChord(option)) {
            return dispatchKeysToTerminal(
              client,
              live,
              input,
              option.keys,
              options,
            )
          }
          const moved = await moveToOptionAndPress(
            client,
            live,
            input,
            prompt,
            idx,
            'enter',
            options,
          )
          if (moved) return moved
          const fallbackKeys = option.number
            ? [option.number, 'enter']
            : option.keys
          return dispatchKeysToTerminal(
            client,
            live,
            input,
            fallbackKeys,
            options,
          )
        },
      )
    }

    case 'toggle':
      return withResolvedTarget(
        livePrompt,
        expectedPrompt,
        input.action.optionIndex,
        async ({ prompt, idx, option }) => {
          const toggleKey = prompt.spaceToggles ? 'space' : 'enter'
          const moved = await moveToOptionAndPress(
            client,
            live,
            input,
            prompt,
            idx,
            toggleKey,
            options,
          )
          if (moved) return moved
          return dispatchKeysToTerminal(
            client,
            live,
            input,
            option.number ? [option.number] : option.keys,
            options,
          )
        },
      )

    case 'inline-text': {
      const words = sanitizeInlineApprovalText(input.action.text)
      if (!words) {
        return { ok: false, stale: false, reason: 'empty_text' }
      }
      return withResolvedTarget(
        livePrompt,
        expectedPrompt,
        input.action.optionIndex,
        async ({ prompt, idx, option }) => {
          const steps = stepsToRow(prompt, rowOfApprovalOption(prompt, idx))
          if (steps !== null) {
            const eraseCount = option.label.startsWith('Type something')
              ? 0
              : [...option.label].length
            const navKeys = [
              ...moveKeys(steps),
              ...Array.from({ length: eraseCount }, () => 'backspace'),
            ]
            if (navKeys.length > 0) {
              const moved = await dispatchKeysToTerminal(
                client,
                live,
                input,
                navKeys,
                options,
              )
              if (!moved.ok) return moved
            }
          } else if (prompt.fromCall && option.number) {
            const jumped = await dispatchKeysToTerminal(
              client,
              live,
              input,
              [option.number],
              options,
            )
            if (!jumped.ok) return jumped
          } else {
            return { ok: false, stale: true, reason: 'cursor_unknown' }
          }
          return writeRawTextAndOptionalEnter(
            client,
            live,
            input,
            words,
            !prompt.submit,
          )
        },
      )
    }

    case 'cycle': {
      const dirKey = input.action.direction === 'left' ? 'left' : 'right'
      return withResolvedTarget(
        livePrompt,
        expectedPrompt,
        input.action.optionIndex,
        async ({ prompt, idx, option }) => {
          if (option.free) {
            return dispatchKeysToTerminal(
              client,
              live,
              input,
              [dirKey],
              options,
            )
          }
          const moved = await moveToOptionAndPress(
            client,
            live,
            input,
            prompt,
            idx,
            dirKey,
            options,
          )
          return moved ?? { ok: false, stale: true, reason: 'cursor_unknown' }
        },
      )
    }

    case 'scroll': {
      if (!livePrompt?.options?.length) {
        return { ok: false, stale: true, reason: 'prompt_changed' }
      }
      const delta = input.action.delta
      if (delta === 0) return { ok: true, via: 'keys' }
      const expectedAbove =
        input.action.expectedMoreAbove ??
        expectedPrompt?.moreAbove ??
        livePrompt.moreAbove ??
        0
      const liveAbove = livePrompt.moreAbove ?? 0
      const baseTarget =
        delta < 0
          ? delta
          : (expectedPrompt?.options?.length ?? livePrompt.options.length) -
            1 +
            delta
      const steps = stepsToRow(
        livePrompt,
        baseTarget + expectedAbove - liveAbove,
      )
      if (steps === null || steps === 0) {
        return { ok: false, stale: true, reason: 'cursor_unknown' }
      }
      return dispatchKeysToTerminal(
        client,
        live,
        input,
        moveKeys(steps),
        options,
      )
    }

    case 'submit': {
      if (!livePrompt) {
        return { ok: false, stale: true, reason: 'prompt_changed' }
      }
      if (livePrompt.spaceToggles && !livePrompt.submit) {
        return dispatchKeysToTerminal(client, live, input, ['enter'], options)
      }
      if (livePrompt.submit) {
        const steps = stepsToRow(livePrompt, livePrompt.submit.row)
        if (steps !== null) {
          return dispatchKeysToTerminal(
            client,
            live,
            input,
            [...moveKeys(steps), 'enter'],
            options,
          )
        }
      }
      return { ok: false, stale: true, reason: 'prompt_changed' }
    }
  }
}
