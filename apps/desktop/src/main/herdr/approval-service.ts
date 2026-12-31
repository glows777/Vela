/**
 * Truth-driven approval reader & resolver for Herdr terminals, unified onto
 * `PreparedScreen` and `pollScreenUntil<T>()`.
 */

import type {
  HerdrApprovalSnapshot,
  HerdrParsedApproval,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  clearClientApprovalScroll,
  isAgyWriteInLabel,
  isFreeTextPlaceholderLabel,
  isWriteInOpenLabel,
  mergeAndEnrichClientApproval,
} from '../../shared/herdr-approval-scroll.ts'
import { getMainTranslator } from '../i18n.ts'
import {
  encodeApprovalKeysToBytes,
  engineOfTerminal,
  isAgySubagentDenyChord,
  isWriteInOpenOnScreen,
  parseLiveScreenPrompt,
  sanitizeInlineApprovalText,
} from './approval-live-screen.ts'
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
import {
  defaultScreenSleep,
  pollScreenUntil,
  prepareScreen,
} from './screen-state/index.ts'
import { buildNonResizingAttachOptions } from './submit-guard.ts'

export { encodeApprovalKeysToBytes }

export type HerdrApprovalClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'attach'
>
export type GetHerdrApprovalOptions = {
  probeUnreported?: boolean
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>
}
export type ResolveHerdrApprovalOptions = {
  stepSettleMs?: number
  writeInPollMs?: number
  writeInMaxPolls?: number
  sleep?: (ms: number) => Promise<void>
  readPendingCalls?: (address: string) => Promise<PendingApprovalToolCall[]>
}

const fail = (reason: string, stale = false): HerdrResolveApprovalResult => ({
  ok: false,
  stale,
  reason,
})
const PROMPT_CHANGED = fail('prompt_changed', true)
const CURSOR_UNKNOWN = fail('cursor_unknown', true)

function staleReasonOf(
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
): string | null {
  if (live.state !== 'live') return 'terminal_not_live'
  if (input.allowUnreported !== true && live.status?.state !== 'blocked')
    return 'not_blocked'
  if (live.turn !== input.expectedTurn) return 'turn_changed'
  return (live.foreground?.pid ?? null) !== input.expectedForegroundPid
    ? 'foreground_changed'
    : null
}

async function verifyLive(
  client: HerdrApprovalClient,
  input: HerdrResolveApprovalInput,
) {
  const live = await client.get(input.terminal).catch(() => null)
  if (!live)
    return { ok: false as const, result: fail('terminal_not_found', true) }
  const reason = staleReasonOf(live, input)
  return reason
    ? { ok: false as const, result: fail(reason, true) }
    : { ok: true as const, live }
}

export async function getHerdrApproval(
  client: HerdrApprovalClient,
  address: string,
  options?: GetHerdrApprovalOptions,
): Promise<HerdrApprovalSnapshot | null> {
  const probe = options?.probeUnreported === true
  const find = () =>
    client.getSnapshot().terminals.find((t) => t.address === address)
  const initial = find()
  if (
    initial?.state !== 'live' ||
    (!probe && initial.status?.state !== 'blocked') ||
    (probe && normalizeEngine(engineOfTerminal(initial)) === 'shell')
  )
    return null
  const read = await client.readScreen(address)
  const latest = find() ?? initial
  if (latest.state !== 'live' || (!probe && latest.status?.state !== 'blocked'))
    return null
  const { parsed, statusKind, unreported } = await parseLiveScreenPrompt({
    screen: read.text,
    terminal: latest,
    allowUnreported: probe,
    readPendingCalls: options?.readPendingCalls,
  })
  if (!parsed) {
    clearClientApprovalScroll(client, address)
    return null
  }
  return mergeAndEnrichClientApproval(
    client,
    {
      address,
      foregroundPid: latest.foreground?.pid ?? null,
      turn: latest.turn,
      statusKind,
      parsed,
      observedAtMs: Date.now(),
      ...(unreported ? { unreported: true } : {}),
    },
    encodePromptKey,
  )
}

async function attachWrite(
  client: HerdrApprovalClient,
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
  payload: Uint8Array | string,
  onlyAuto: boolean,
): Promise<HerdrResolveApprovalResult | null> {
  const { resumed: _r, ...opts } = buildNonResizingAttachOptions(
    input.terminal,
    live,
  )
  const handle = await client.attach(opts, { onData: () => {} })
  try {
    const stale = staleReasonOf(handle.terminal, input)
    if (stale) return fail(stale, true)
    if (onlyAuto && !handle.automaticInput) return null
    handle.write(payload, handle.automaticInput)
    return { ok: true, via: handle.automaticInput ? 'automatic_input' : 'keys' }
  } finally {
    await handle.close()
  }
}

async function dispatchKeys(
  client: HerdrApprovalClient,
  live: HerdrTerminal,
  input: HerdrResolveApprovalInput,
  keys: string[],
  opts?: ResolveHerdrApprovalOptions,
): Promise<HerdrResolveApprovalResult> {
  if (keys.length === 0) return fail('empty_keys')
  if (
    normalizeEngine(engineOfTerminal(live)) === 'agy' &&
    isAgySubagentDenyChord(keys)
  ) {
    const settleMs = Math.max(0, opts?.stepSettleMs ?? 700)
    const sleep = opts?.sleep ?? defaultScreenSleep
    await client.keys(input.terminal, [keys[0]!])
    if (settleMs > 0) await sleep(settleMs)
    const chk = await verifyLive(client, input)
    if (!chk.ok) return chk.result
    await client.keys(input.terminal, [keys[1]!])
    if (settleMs > 0) await sleep(settleMs)
    const beforeEsc = await client.get(input.terminal).catch(() => null)
    if (
      beforeEsc?.state === 'live' &&
      (beforeEsc.foreground?.pid ?? null) === input.expectedForegroundPid
    )
      await client.keys(input.terminal, [keys[2]!])
    return { ok: true, via: 'keys' }
  }
  const bytes = client.getSnapshot().features.includes('automatic_input')
    ? encodeApprovalKeysToBytes(keys)
    : null
  if (bytes) {
    const attached = await attachWrite(client, live, input, bytes, true)
    if (attached) return attached
  }
  const recheck = await verifyLive(client, input)
  if (!recheck.ok) return recheck.result
  await client.keys(input.terminal, keys)
  return { ok: true, via: 'keys' }
}

const isCustomChord = (o: { number?: string; keys: string[] }) =>
  o.keys.length > 0 &&
  !(
    o.number &&
    o.keys.length === 2 &&
    o.keys[0] === o.number &&
    o.keys[1] === 'enter'
  ) &&
  !o.keys.every((k) => k === 'up' || k === 'down' || k === 'enter')

export async function resolveHerdrApproval(
  client: HerdrApprovalClient,
  input: HerdrResolveApprovalInput,
  opts?: ResolveHerdrApprovalOptions,
): Promise<HerdrResolveApprovalResult> {
  if (
    input.action.kind !== 'scroll' &&
    input.action.kind !== 'toggle' &&
    input.action.kind !== 'cycle'
  )
    clearClientApprovalScroll(client, input.terminal)
  const init = await verifyLive(client, input)
  if (!init.ok) return init.result
  const { live } = init
  const allowUnreported = input.allowUnreported === true
  const expected = input.expectedPromptKey
    ? decodePromptKey(input.expectedPromptKey)
    : null
  const isDirect = input.action.kind === 'keys' || input.action.kind === 'text'

  let prompt: HerdrParsedApproval | null = null
  let screenText = ''
  if (expected || !isDirect) {
    try {
      screenText = (await client.readScreen(input.terminal)).text
    } catch {
      return fail('screen_unreachable')
    }
    prompt = (
      await parseLiveScreenPrompt({
        screen: screenText,
        terminal: live,
        allowUnreported: allowUnreported || live.status?.state !== 'blocked',
        readPendingCalls: opts?.readPendingCalls,
      })
    ).parsed
    if (expected) {
      const same = prompt
        ? prompt.fromCall
          ? Boolean(expected.fromCall) &&
            isSameApprovalAsk(prompt, expected) &&
            (isPromptShownOnScreen(
              prompt,
              prepareScreen(screenText).cleanText,
            ) ||
              allowUnreported)
          : expected.fromCall
            ? prompt.title === expected.title
            : isSameApprovalAsk(prompt, expected)
        : false
      if (!same) return PROMPT_CHANGED
    } else if (!prompt) return PROMPT_CHANGED
  }

  const send = (keys: string[]) => dispatchKeys(client, live, input, keys, opts)
  const moveRow = (row: number, key?: string) => {
    const steps = prompt ? stepsToRow(prompt, row) : null
    return steps === null
      ? null
      : send(key ? [...moveKeys(steps), key] : moveKeys(steps))
  }
  const targetOption = (optionIndex: number) => {
    if (!prompt?.options?.length) return null
    const idx = resolvePromptOptionIndex(optionIndex, expected, prompt)
    const option = prompt.options[idx]
    return option
      ? { prompt, idx, option, row: rowOfApprovalOption(prompt, idx) }
      : null
  }

  const { action } = input
  if (action.kind === 'text') {
    if (!action.text.trim()) return fail('empty_text')
    await client.send(input.terminal, action.text, { force: true })
    return { ok: true, via: 'send' }
  }
  if (action.kind === 'keys') return send(action.keys)
  if (action.kind === 'cancel') return send(['esc'])
  if (action.kind === 'submit') {
    if (!prompt) return PROMPT_CHANGED
    if (prompt.spaceToggles && !prompt.submit) return send(['enter'])
    return prompt.submit
      ? ((await moveRow(prompt.submit.row, 'enter')) ?? PROMPT_CHANGED)
      : PROMPT_CHANGED
  }
  if (action.kind === 'scroll') {
    if (!prompt?.options?.length) return PROMPT_CHANGED
    if (action.delta === 0) return { ok: true, via: 'keys' }
    const expAbove =
      action.expectedMoreAbove ?? expected?.moreAbove ?? prompt.moreAbove ?? 0
    const base =
      action.delta < 0
        ? action.delta
        : (expected?.options?.length ?? prompt.options.length) -
          1 +
          action.delta
    const steps = stepsToRow(prompt, base + expAbove - (prompt.moreAbove ?? 0))
    return steps === null || steps === 0
      ? CURSOR_UNKNOWN
      : send(moveKeys(steps))
  }

  const t = targetOption(action.optionIndex)
  if (action.kind === 'select') {
    if (!t) {
      const offRow = prompt
        ? resolveOffWindowScrolledRow(action.optionIndex, expected, prompt)
        : null
      return offRow === null
        ? PROMPT_CHANGED
        : ((await moveRow(offRow, 'enter')) ?? CURSOR_UNKNOWN)
    }
    if (isCustomChord(t.option)) return send(t.option.keys)
    return (
      (await moveRow(t.row, 'enter')) ??
      send(t.option.number ? [t.option.number, 'enter'] : t.option.keys)
    )
  }
  if (!t) return PROMPT_CHANGED
  if (action.kind === 'toggle') {
    return (
      (await moveRow(t.row, t.prompt.spaceToggles ? 'space' : 'enter')) ??
      send(t.option.number ? [t.option.number] : t.option.keys)
    )
  }
  if (action.kind === 'cycle') {
    const dir = action.direction === 'left' ? 'left' : 'right'
    return t.option.free
      ? send([dir])
      : ((await moveRow(t.row, dir)) ?? CURSOR_UNKNOWN)
  }

  // inline-text
  const words = sanitizeInlineApprovalText(action.text)
  if (!words) return fail('empty_text')
  const writeRaw = async (enter: boolean) =>
    (await attachWrite(
      client,
      live,
      input,
      enter ? `${words}\r` : words,
      false,
    )) ?? fail('terminal_not_found', true)

  if (isAgyWriteInLabel(t.option.label)) {
    if (
      !isWriteInOpenLabel(t.option.label) &&
      !isWriteInOpenOnScreen(screenText)
    ) {
      const openStep =
        (await moveRow(t.row, 'enter')) ??
        (t.option.number ? await send([t.option.number]) : CURSOR_UNKNOWN)
      if (!openStep.ok) return openStep
      let readFailed = false
      const opened = await pollScreenUntil<boolean>({
        read: async () => {
          try {
            return (await client.readScreen(input.terminal)).text
          } catch {
            readFailed = true
            return null
          }
        },
        maxAttempts: Math.max(1, opts?.writeInMaxPolls ?? 12),
        intervalMs: Math.max(0, opts?.writeInPollMs ?? 150),
        delayFirst: true,
        sleep: opts?.sleep,
        check: ({ screen }) =>
          isWriteInOpenOnScreen(screen)
            ? { done: true, value: true }
            : { done: false },
        fallback: () => false,
      })
      if (readFailed) return fail('screen_unreachable')
      if (!opened)
        return fail(getMainTranslator()('main.herdr.approval.writeInShut'))
    }
    const written = await writeRaw(false)
    return !written.ok || t.prompt.submit ? written : send(['enter'])
  }

  const steps = stepsToRow(t.prompt, t.row)
  if (steps !== null) {
    const erase = isFreeTextPlaceholderLabel(t.option.label)
      ? 0
      : [...t.option.label].length
    const nav = [
      ...moveKeys(steps),
      ...Array.from({ length: erase }, () => 'backspace'),
    ]
    if (nav.length > 0) {
      const moved = await send(nav)
      if (!moved.ok) return moved
    }
  } else if (t.prompt.fromCall && t.option.number) {
    const jumped = await send([t.option.number])
    if (!jumped.ok) return jumped
  } else return CURSOR_UNKNOWN
  return writeRaw(!t.prompt.submit)
}
