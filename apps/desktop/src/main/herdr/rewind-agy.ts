/**
 * Antigravity (`agy`) native TUI rewind automation and screen verification
 * (`main/herdr/rewind-agy.ts`).
 *
 * - `both` drives `agy`'s interactive `/rewind` picker (reverts conversation
 *   and `agy`'s own file edits in place, optionally layering a shadow-Git
 *   checkpoint restore for external edits).
 * - `conversation` drives `agy`'s native double-`Esc` chat-only picker
 *   (`Rewind Conversation (chat only)`, available since Antigravity CLI 1.5.19
 *   in default inline mode with zero Git dependency and zero file edits). When
 *   double-`Esc` opens full-screen transcript mode (`altScreenMode: "always"`)
 *   or does not open the chat-only picker (older CLI), it cleanly exits any
 *   overlay and falls back to a pre-keystroke Git shadow snapshot + `/rewind`
 *   + restore when inside a Git repository.
 *
 * A mandatory header + selected-row prefix verification guardrail prevents
 * pressing Enter if the picker type or selection does not match the intent.
 */

import type {
  HerdrRewindMode,
  HerdrRewindResult,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { stripAnsi } from './ansi.ts'
import { isRule, trimFrame } from './approval-prompt-helpers.ts'
import type { HerdrCheckpointStore, WorktreeCheckpoint } from './checkpoints.ts'
import { inputBoxBelow } from './live-input-box.ts'
import {
  applyResolvedCodeCheckpoint,
  type ResolvedCodeCheckpoint,
} from './rewind-context.ts'
import {
  buildNonResizingAttachOptions,
  type HerdrPromptDeliveryClient,
} from './submit-guard.ts'

const AGY_REWIND_SEND_ENTER_DELAY_MS = 300
const AGY_REWIND_DOUBLE_ESC_DELAY_MS = 180
const AGY_REWIND_OPEN_POLL_MS = 250
const AGY_REWIND_OPEN_TIMEOUT_MS = 4_000
const AGY_REWIND_SELECT_SETTLE_MS = 300
const AGY_REWIND_CONFIRM_SETTLE_MS = 800

const MAX_ROW_MATCH_CHARS = 40
const TRANSCRIPT_MODE_TAIL_LINES = 12
const AGY_FULL_REWIND_TITLE_RE = /^\s*Rewind Conversation\s*$/i
const AGY_CHAT_ONLY_REWIND_TITLE_RE =
  /^\s*Rewind Conversation\s*\(chat only\)\s*$/i
const AGY_TRANSCRIPT_MODE_COLLAPSED_RE =
  /\btranscript\b.*\br\s+rewind\b.*\besc\s+close\b/i
const AGY_IDLE_CHROME_RE =
  /^\s*(?:\?\s+for\s+shortcuts\b|press\s+esc\s+again\s+to\b)/i
const AGY_SELECTED_ROW_RE = /^\s*[>❯›]\s+([^\n\r\u2028\u2029]*\S)\s*$/
const AGY_ROW_ELLIPSIS_RE = /(?:…|\.\.\.)$/

export type AgyRewindTiming = {
  sendEnterDelayMs: number
  doubleEscDelayMs: number
  openPollMs: number
  openTimeoutMs: number
  selectSettleMs: number
  confirmSettleMs: number
}

const DEFAULT_AGY_REWIND_TIMING: AgyRewindTiming = {
  sendEnterDelayMs: AGY_REWIND_SEND_ENTER_DELAY_MS,
  doubleEscDelayMs: AGY_REWIND_DOUBLE_ESC_DELAY_MS,
  openPollMs: AGY_REWIND_OPEN_POLL_MS,
  openTimeoutMs: AGY_REWIND_OPEN_TIMEOUT_MS,
  selectSettleMs: AGY_REWIND_SELECT_SETTLE_MS,
  confirmSettleMs: AGY_REWIND_CONFIRM_SETTLE_MS,
}

function isAgyRewindCurrentRow(row: string): boolean {
  return row.trim().toLowerCase() === '(current)'
}

/**
 * Returns the `up` key sequence to pick a message `back` turns from the end in
 * `agy`'s rewind list (which lists turns oldest-first and opens on `(current)`).
 */
export function buildAgyRewindUpKeys(back: number): string[] {
  const count = Math.max(1, Math.trunc(back))
  return Array.from({ length: count }, () => 'up')
}

/**
 * Returns true when `agy` opened full-screen transcript mode (triggered by
 * double-`Esc` under `altScreenMode: "always"`) instead of the inline
 * chat-only rewind picker.
 *
 * Inspects only the footer region below the last horizontal rule (when rules
 * are present) collapsed across line wraps so narrow panes still match while
 * chat scrollback quoting transcript help above the live input box never
 * false-triggers.
 */
export function isAgyTranscriptModeScreen(screen: string): boolean {
  const plain = stripAnsi(screen, 'screen')
  const lines = plain.split(/\r?\n/)
  let lastRuleIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isRule(trimFrame(lines[i]!))) {
      lastRuleIdx = i
      break
    }
  }
  const region = lastRuleIdx >= 0 ? lines.slice(lastRuleIdx + 1) : lines
  const nonEmpty = region
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-TRANSCRIPT_MODE_TAIL_LINES)
  if (nonEmpty.length === 0) return false
  return AGY_TRANSCRIPT_MODE_COLLAPSED_RE.test(nonEmpty.join(' '))
}

/**
 * Extracts the currently highlighted row from `agy`'s active rewind picker.
 *
 * Guardrails:
 * - Rejects full-screen transcript mode screens immediately.
 * - Locates the single bottom-most anchored rewind header (`Rewind Conversation`
 *   or `Rewind Conversation (chat only)`) first, then validates `options.chatOnly`
 *   against THAT header only — never climbing past an active incompatible picker
 *   into scrollback.
 * - Rejects scrollback headers above a live input box or idle chrome (`? for
 *   shortcuts` / `press esc again to ...`), and stops scanning at the next
 *   horizontal divider rule.
 */
export function parseAgyRewindSelectedRow(
  screen: string,
  options?: { chatOnly?: boolean },
): string | null {
  const plain = stripAnsi(screen, 'screen')
  if (isAgyTranscriptModeScreen(plain)) return null
  const lines = plain.split(/\r?\n/)
  let headerIdx = -1
  let headerIsChatOnly = false
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (AGY_CHAT_ONLY_REWIND_TITLE_RE.test(line)) {
      headerIdx = i
      headerIsChatOnly = true
      break
    }
    if (AGY_FULL_REWIND_TITLE_RE.test(line)) {
      headerIdx = i
      headerIsChatOnly = false
      break
    }
  }
  if (headerIdx < 0) return null
  if (options?.chatOnly === true && !headerIsChatOnly) return null
  if (options?.chatOnly === false && headerIsChatOnly) return null
  if (inputBoxBelow(lines, headerIdx)) return null

  let selected: string | null = null
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = trimFrame(line)
    if (isRule(trimmed)) break
    if (AGY_IDLE_CHROME_RE.test(trimmed)) return null
    if (selected === null) {
      const match = AGY_SELECTED_ROW_RE.exec(line)
      if (match?.[1]) selected = match[1]
    }
  }
  return selected
}

/**
 * Verifies whether a truncated single-line row from `agy`'s rewind picker
 * matches the intended user message (normalized whitespace, stripped trailing
 * ellipsis, up to 40 chars prefix comparison).
 */
export function agyRewindRowMatches(row: string, targetText: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
  const normalizedRow = normalize(row).replace(AGY_ROW_ELLIPSIS_RE, '').trim()
  const normalizedTarget = normalize(targetText)
  const len = Math.min(
    normalizedRow.length,
    normalizedTarget.length,
    MAX_ROW_MATCH_CHARS,
  )
  return (
    len > 0 && normalizedRow.slice(0, len) === normalizedTarget.slice(0, len)
  )
}

async function sendRewindSlashText(
  client: HerdrPromptDeliveryClient,
  terminal: HerdrTerminal,
  sendEnterDelayMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (client.attach) {
    const handle = await client.attach(
      buildNonResizingAttachOptions(terminal.address, terminal),
      { onData: () => {} },
    )
    try {
      handle.write('/rewind', handle.automaticInput)
    } finally {
      await handle.close()
    }
    if (sendEnterDelayMs > 0) await sleep(sendEnterDelayMs)
    await client.keys!(terminal.address, ['enter'])
    return
  }
  await client.send(terminal.address, '/rewind')
}

async function selectAndConfirmAgyRewindRow(input: {
  client: HerdrPromptDeliveryClient
  address: string
  back: number
  targetText: string
  chatOnly: boolean
  timing: AgyRewindTiming
  sleep: (ms: number) => Promise<void>
}): Promise<
  { ok: true } | { ok: false; code: 'rewind_failed'; message: string }
> {
  const t = getMainTranslator()
  const { client, address, back, targetText, chatOnly, timing, sleep } = input

  await client.keys!(address, buildAgyRewindUpKeys(back))
  if (timing.selectSettleMs > 0) await sleep(timing.selectSettleMs)
  const afterMove = await client.readScreen!(address)
  const selectedRow = parseAgyRewindSelectedRow(afterMove.text, { chatOnly })

  // Mandatory verification guardrail: abort cleanly with Esc on mismatch!
  if (!selectedRow || !agyRewindRowMatches(selectedRow, targetText)) {
    await client.keys!(address, ['esc']).catch(() => {})
    return {
      ok: false,
      code: 'rewind_failed',
      message: t('main.herdr.rewind.agyRowMismatch'),
    }
  }

  await client.keys!(address, ['enter'])
  if (timing.confirmSettleMs > 0) await sleep(timing.confirmSettleMs)
  // Once confirming Enter succeeded, agy has already rewound; keep trailing
  // input-box clearing best-effort so callers never skip post-rewind cleanup
  // (or Git shadow restore in fallback mode) after a transient `ctrl+u` error.
  await client.keys!(address, ['ctrl+u']).catch(() => {})
  return { ok: true }
}

/**
 * Attempts `agy`'s native double-`Esc` chat-only rewind picker (zero Git
 * dependency, leaves workspace and artifact files untouched).
 */
async function tryAgyNativeChatOnlyRewind(input: {
  client: HerdrPromptDeliveryClient
  terminal: HerdrTerminal
  back: number
  targetText: string
  sleep: (ms: number) => Promise<void>
  timing: AgyRewindTiming
}): Promise<
  | { kind: 'ok' }
  | { kind: 'fallback'; reason: 'transcript_mode' | 'not_opened' }
  | {
      kind: 'failed'
      result: { ok: false; code: 'rewind_failed'; message: string }
    }
> {
  const { client, terminal, back, targetText, sleep, timing } = input
  const address = terminal.address
  try {
    await client.keys!(address, ['ctrl+u'])
    await client.keys!(address, ['esc'])
    if (timing.doubleEscDelayMs > 0) await sleep(timing.doubleEscDelayMs)
    await client.keys!(address, ['esc'])

    const pollMs = Math.max(1, timing.openPollMs)
    for (let waited = 0; waited < timing.openTimeoutMs; waited += pollMs) {
      await sleep(pollMs)
      const screen = await client.readScreen!(address)
      if (isAgyTranscriptModeScreen(screen.text)) {
        await client.keys!(address, ['esc']).catch(() => {})
        if (timing.selectSettleMs > 0) await sleep(timing.selectSettleMs)
        return { kind: 'fallback', reason: 'transcript_mode' }
      }
      const chatOnlyRow = parseAgyRewindSelectedRow(screen.text, {
        chatOnly: true,
      })
      if (chatOnlyRow !== null && isAgyRewindCurrentRow(chatOnlyRow)) {
        const confirmed = await selectAndConfirmAgyRewindRow({
          client,
          address,
          back,
          targetText,
          chatOnly: true,
          timing,
          sleep,
        })
        return confirmed.ok
          ? { kind: 'ok' }
          : { kind: 'failed', result: confirmed }
      }
      // Older `agy` CLIs may open the file-reverting `/rewind` picker on
      // double-`Esc`; dismiss it cleanly before deciding whether Git fallback
      // is available so we never leave a file-reverting picker open on screen.
      const fullRow = parseAgyRewindSelectedRow(screen.text, {
        chatOnly: false,
      })
      if (fullRow !== null && isAgyRewindCurrentRow(fullRow)) {
        await client.keys!(address, ['esc']).catch(() => {})
        if (timing.selectSettleMs > 0) await sleep(timing.selectSettleMs)
        return { kind: 'fallback', reason: 'not_opened' }
      }
    }
    return { kind: 'fallback', reason: 'not_opened' }
  } catch (error) {
    return {
      kind: 'failed',
      result: {
        ok: false,
        code: 'rewind_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

/**
 * Drives `agy`'s interactive `/rewind` picker over `herdr-core` with mandatory
 * selected-row verification before confirming with Enter.
 */
async function executeAgyRewindKeystrokes(input: {
  client: HerdrPromptDeliveryClient
  terminal: HerdrTerminal
  back: number
  targetText: string
  sleep: (ms: number) => Promise<void>
  timing: AgyRewindTiming
}): Promise<
  { ok: true } | { ok: false; code: 'rewind_failed'; message: string }
> {
  const t = getMainTranslator()
  const { client, terminal, back, targetText, sleep, timing } = input
  const address = terminal.address

  try {
    // 1. Clear any draft text in agy's input line.
    await client.keys!(address, ['ctrl+u'])

    // 2. Write `/rewind` without premature Enter, wait 300ms, then press Enter.
    await sendRewindSlashText(client, terminal, timing.sendEnterDelayMs, sleep)

    // 3. Poll visible screen every 250ms up to 4000ms for the Rewind Conversation list on `(current)`.
    const pollMs = Math.max(1, timing.openPollMs)
    let opened = false
    for (let waited = 0; waited < timing.openTimeoutMs; waited += pollMs) {
      await sleep(pollMs)
      const screen = await client.readScreen!(address)
      const openedRow = parseAgyRewindSelectedRow(screen.text, {
        chatOnly: false,
      })
      if (openedRow !== null && isAgyRewindCurrentRow(openedRow)) {
        opened = true
        break
      }
    }
    if (!opened) {
      return {
        ok: false,
        code: 'rewind_failed',
        message: t('main.herdr.rewind.agyListNotOpened'),
      }
    }

    return await selectAndConfirmAgyRewindRow({
      client,
      address,
      back,
      targetText,
      chatOnly: false,
      timing,
      sleep,
    })
  } catch (error) {
    return {
      ok: false,
      code: 'rewind_failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Executes `both` or `conversation`-only rewind for a live `agy` terminal
 * (local or remote SSH). `conversation` prefers `agy`'s native double-`Esc`
 * chat-only picker (zero Git requirement, zero disk writes) and falls back to
 * a pre-keystroke Git shadow snapshot + `/rewind` + restore when double-`Esc`
 * opens full-screen transcript mode or is unsupported by an older CLI.
 */
export async function executeAgyRewindMode(input: {
  client: HerdrPromptDeliveryClient
  checkpoints: HerdrCheckpointStore
  terminal: HerdrTerminal
  cwd: string
  mode: Exclude<HerdrRewindMode, 'code'>
  back: number
  targetText: string
  codeCheckpoint: ResolvedCodeCheckpoint | null
  backupDir?: string
  sleep: (ms: number) => Promise<void>
  timing?: Partial<AgyRewindTiming>
  mapRestoreError: (error: unknown) => HerdrRewindResult
}): Promise<HerdrRewindResult> {
  const t = getMainTranslator()
  const { client, terminal, cwd, mode } = input

  if (terminal.state !== 'live') {
    return {
      ok: false,
      code: 'rewind_failed',
      message: t('main.herdr.rewind.terminalGone'),
    }
  }
  if (terminal.status?.state === 'working') {
    return {
      ok: false,
      code: 'agent_busy',
      message: t('main.herdr.rewind.agentBusy', { agent: 'agy' }),
    }
  }
  if (terminal.status?.state === 'blocked') {
    return {
      ok: false,
      code: 'agent_busy',
      message: t('main.herdr.rewind.agentBlocked', { agent: 'agy' }),
    }
  }
  if (!client.keys || !client.readScreen) {
    return {
      ok: false,
      code: 'rewind_failed',
      message: t('main.herdr.rewind.serviceUnavailable'),
    }
  }

  const timing: AgyRewindTiming = {
    ...DEFAULT_AGY_REWIND_TIMING,
    ...(input.timing ?? {}),
  }

  let keep: WorktreeCheckpoint | null = null
  if (mode === 'conversation') {
    const nativeChatOnly = await tryAgyNativeChatOnlyRewind({
      client,
      terminal,
      back: input.back,
      targetText: input.targetText,
      sleep: input.sleep,
      timing,
    })
    if (nativeChatOnly.kind === 'ok') {
      return {
        ok: true,
        mode: 'conversation',
        terminal,
        text: input.targetText,
        filesChanged: 0,
      }
    }
    if (nativeChatOnly.kind === 'failed') {
      return nativeChatOnly.result
    }

    const fallbackMsg =
      nativeChatOnly.reason === 'transcript_mode'
        ? t('main.herdr.rewind.agyAltScreenRequiresGit')
        : t('main.herdr.rewind.agyConversationRequiresGit')

    if (!cwd) {
      return {
        ok: false,
        code: 'unsupported_agent',
        message: fallbackMsg,
      }
    }
    try {
      keep = await input.checkpoints.snapshot(cwd, {
        force: true,
        machine: terminal.machine,
      })
    } catch (error) {
      return {
        ok: false,
        code: 'rewind_failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
    if (!keep) {
      return {
        ok: false,
        code: 'unsupported_agent',
        message: fallbackMsg,
      }
    }
  }

  const keyRes = await executeAgyRewindKeystrokes({
    client,
    terminal,
    back: input.back,
    targetText: input.targetText,
    sleep: input.sleep,
    timing,
  })
  if (!keyRes.ok) {
    return keyRes
  }

  if (keep) {
    try {
      await input.checkpoints.restore(cwd, keep.tree, {
        machine: terminal.machine,
      })
    } catch (error) {
      return input.mapRestoreError(error)
    }
    return {
      ok: true,
      mode: 'conversation',
      terminal,
      text: input.targetText,
      filesChanged: 0,
    }
  }

  let filesChanged = 0
  if (input.codeCheckpoint && cwd) {
    try {
      filesChanged = await applyResolvedCodeCheckpoint({
        checkpoints: input.checkpoints,
        cwd,
        checkpoint: input.codeCheckpoint,
        backupDir: input.backupDir,
        machine: terminal.machine,
      })
    } catch (error) {
      return input.mapRestoreError(error)
    }
  }

  return {
    ok: true,
    mode: 'both',
    terminal,
    text: input.targetText,
    filesChanged,
  }
}
