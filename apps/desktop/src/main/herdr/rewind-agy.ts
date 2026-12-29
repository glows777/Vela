/**
 * Antigravity (`agy`) native `/rewind` TUI automation and screen verification
 * (`main/herdr/rewind-agy.ts`).
 *
 * `agy` rewinds both its conversation and its own file edits in place via the
 * interactive `/rewind` picker. To support `conversation`-only rewind (and
 * destructive Retry / Edit-and-Resend), we snapshot the Git worktree before
 * sending any keystrokes and immediately restore that snapshot after `/rewind`
 * completes. A mandatory selected-row prefix verification guardrail prevents
 * pressing Enter if the picker selection does not match the intended prompt.
 */

import type {
  HerdrRewindMode,
  HerdrRewindResult,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import type { HerdrCheckpointStore, WorktreeCheckpoint } from './checkpoints.ts'
import {
  applyResolvedCodeCheckpoint,
  type ResolvedCodeCheckpoint,
} from './rewind-context.ts'
import {
  buildNonResizingAttachOptions,
  type HerdrPromptDeliveryClient,
} from './submit-guard.ts'

const AGY_REWIND_SEND_ENTER_DELAY_MS = 300
const AGY_REWIND_OPEN_POLL_MS = 250
const AGY_REWIND_OPEN_TIMEOUT_MS = 4_000
const AGY_REWIND_SELECT_SETTLE_MS = 300
const AGY_REWIND_CONFIRM_SETTLE_MS = 800

const MAX_ROW_MATCH_CHARS = 40
const AGY_REWIND_TITLE_RE = /^\s*Rewind Conversation\b/
const AGY_SELECTED_ROW_RE = /^\s*[>❯›]\s+([^\n\r\u2028\u2029]*\S)\s*$/
const AGY_ROW_ELLIPSIS_RE = /(?:…|\.\.\.)$/

export type AgyRewindTiming = {
  sendEnterDelayMs: number
  openPollMs: number
  openTimeoutMs: number
  selectSettleMs: number
  confirmSettleMs: number
}

const DEFAULT_AGY_REWIND_TIMING: AgyRewindTiming = {
  sendEnterDelayMs: AGY_REWIND_SEND_ENTER_DELAY_MS,
  openPollMs: AGY_REWIND_OPEN_POLL_MS,
  openTimeoutMs: AGY_REWIND_OPEN_TIMEOUT_MS,
  selectSettleMs: AGY_REWIND_SELECT_SETTLE_MS,
  confirmSettleMs: AGY_REWIND_CONFIRM_SETTLE_MS,
}

/**
 * Returns the `up` key sequence to pick a message `back` turns from the end in
 * `agy`'s `/rewind` list (which lists turns oldest-first and opens on `(current)`).
 */
export function buildAgyRewindUpKeys(back: number): string[] {
  const count = Math.max(1, Math.trunc(back))
  return Array.from({ length: count }, () => 'up')
}

/**
 * Extracts the currently highlighted row from `agy`'s `/rewind` picker screen.
 * Returns `null` when the `"Rewind Conversation"` header or selected row is absent.
 */
export function parseAgyRewindSelectedRow(screen: string): string | null {
  const lines = screen.split(/\r?\n/)
  const headerIdx = lines.findIndex((line) => AGY_REWIND_TITLE_RE.test(line))
  if (headerIdx < 0) return null
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const match = AGY_SELECTED_ROW_RE.exec(lines[i]!)
    if (match?.[1]) return match[1]
  }
  return null
}

/**
 * Verifies whether a truncated single-line row from `agy`'s `/rewind` picker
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
  timing?: Partial<AgyRewindTiming>
}): Promise<
  { ok: true } | { ok: false; code: 'rewind_failed'; message: string }
> {
  const t = getMainTranslator()
  const { client, terminal, back, targetText, sleep } = input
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
  const address = terminal.address

  try {
    // 1. Clear any draft text in agy's input line.
    await client.keys(address, ['ctrl+u'])

    // 2. Write `/rewind` without premature Enter, wait 300ms, then press Enter.
    await sendRewindSlashText(client, terminal, timing.sendEnterDelayMs, sleep)

    // 3. Poll visible screen every 250ms up to 4000ms for the Rewind Conversation list.
    const pollMs = Math.max(1, timing.openPollMs)
    let opened = false
    for (let waited = 0; waited < timing.openTimeoutMs; waited += pollMs) {
      await sleep(pollMs)
      const screen = await client.readScreen(address)
      if (parseAgyRewindSelectedRow(screen.text) !== null) {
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

    // 4. Move selection `back` turns up from `(current)` and inspect selected row.
    await client.keys(address, buildAgyRewindUpKeys(back))
    if (timing.selectSettleMs > 0) await sleep(timing.selectSettleMs)
    const afterMove = await client.readScreen(address)
    const selectedRow = parseAgyRewindSelectedRow(afterMove.text)

    // 5. Mandatory verification guardrail: abort cleanly with Esc on mismatch!
    if (!selectedRow || !agyRewindRowMatches(selectedRow, targetText)) {
      await client.keys(address, ['esc']).catch(() => {})
      return {
        ok: false,
        code: 'rewind_failed',
        message: t('main.herdr.rewind.agyRowMismatch'),
      }
    }

    // 6. Confirmed match: press Enter, wait 800ms, and clear agy's input box.
    await client.keys(address, ['enter'])
    if (timing.confirmSettleMs > 0) await sleep(timing.confirmSettleMs)
    // Once confirming Enter succeeded, agy has already rewound both conversation
    // and its file edits; keep trailing input-box clearing best-effort so callers
    // never skip restoring `keep.tree` after a transient `ctrl+u` error.
    await client.keys(address, ['ctrl+u']).catch(() => {})
    return { ok: true }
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
 * (local or remote SSH), protecting workspace files via a pre-keystroke Git
 * shadow snapshot for `conversation`-only rewind and optionally layering a
 * shadow checkpoint restore after `both` to cover files modified outside
 * `agy`'s own tools.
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
  const { terminal, cwd, mode } = input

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

  // For `conversation`-only rewind, capture a fresh non-coalesced snapshot BEFORE sending any keystrokes!
  let keep: WorktreeCheckpoint | null = null
  if (mode === 'conversation') {
    if (!cwd) {
      return {
        ok: false,
        code: 'unsupported_agent',
        message: t('main.herdr.rewind.agyConversationRequiresGit'),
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
        message: t('main.herdr.rewind.agyConversationRequiresGit'),
      }
    }
  }

  const keyRes = await executeAgyRewindKeystrokes({
    client: input.client,
    terminal,
    back: input.back,
    targetText: input.targetText,
    sleep: input.sleep,
    timing: input.timing,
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
