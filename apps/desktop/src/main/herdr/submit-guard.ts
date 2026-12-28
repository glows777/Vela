/**
 * Herdr CLI prompt delivery hardening (`submit-guard`):
 * 1. `ensureSubmitted`: post-send lost-Enter detection & bounded retry (`claude`, `codex`, `pi`, `grok`).
 * 2. `clearDraftBytes`: pre-send stale CLI draft cleanup without disturbing dialogs/placeholders.
 * 3. Engine-aware single-line slash command split: raw-typed for `claude`, bracketed-paste for `pi`/`omp`.
 *
 * Kept leaf-level (zero `electron`, `client.ts`, or `commands.ts` imports) to avoid circular dependencies.
 */

import {
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrKeysResult,
  type HerdrReadResult,
  type HerdrSendOptions,
  type HerdrSendResult,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { closeClaudeLimitMenu, isClaudeLimitMenuOpen } from './limit-menu.ts'
import {
  composerDraft,
  composerHolds,
  isScreenBlockedOrModal,
  toSubmitGuardEngine,
} from './submit-screen.ts'

const SUBMIT_SETTLE_MS = 1_500
const SUBMIT_TRIES = 3
const ENTER_WATCH_MS = 1_200
const ENTER_POLL_MS = 150
const TYPED_SLASH_GAP_MS = 200
const CLEAR_DRAFT_SETTLE_MS = 80
const PI_ESC_SPLIT_MS = 60
const PI_SLASH_RETRY_SETTLE_MS = 250
const PI_SLASH_RETRY_TRIES = 2
const MAX_CLEAR_DRAFT_LINES = 12
const SLASH_COMMAND_HEAD_RE = /^\/[\w:-]+/

export const BRACKETED_PASTE_START = '\x1b[200~'
export const BRACKETED_PASTE_END = '\x1b[201~'

export const NOT_SUBMITTED_MESSAGE =
  "The message reached the agent's input box, but Enter didn't send it. It is still there: press Enter in the agent's terminal to send it."

export type PromptDeliveryMode =
  | 'claude-raw-slash'
  | 'pi-pasted-slash'
  | 'standard'

export class HerdrPromptNotSubmittedError extends Error {
  readonly code = 'not_submitted' as const

  constructor(message = NOT_SUBMITTED_MESSAGE) {
    super(message)
    this.name = 'HerdrPromptNotSubmittedError'
  }
}

export type SubmitGuardIO = {
  readScreen(): Promise<string | null>
  pressEnter(): Promise<void>
  isBlocked?: () => boolean
  sleep?: (ms: number) => Promise<void>
}

export type EnsureSubmittedOptions = {
  engine?: string | null
  settleMs?: number
  tries?: number
  watchMs?: number
  pollMs?: number
}

export type EnsureSubmittedResult = {
  retried: boolean
  attempts: number
}

export type HerdrPromptDeliveryClient = {
  getSnapshot(): Pick<HerdrSnapshot, 'terminals'>
  send(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult>
  readScreen?(terminal: string): Promise<HerdrReadResult>
  attach?(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
  keys?(terminal: string, keys: string[]): Promise<HerdrKeysResult>
}

export type DeliverHardenedPromptOptions = {
  sendOpts?: HerdrSendOptions
  terminal?: HerdrTerminal
  clearDraft?: boolean
  skipEnsureSubmitted?: boolean
  settleMs?: number
  tries?: number
  watchMs?: number
  pollMs?: number
  slashGapMs?: number
  clearDraftSettleMs?: number
  piSlashRetrySettleMs?: number
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

function resolveTerminalEngine(
  terminal: HerdrTerminal | undefined,
): string | null {
  if (!terminal) return null
  const candidates = [
    terminal.foreground?.argv[0],
    terminal.foreground?.name,
    terminal.status?.app,
    terminal.engine,
    terminal.argv[0],
  ]
  for (const raw of candidates) {
    const engine = toSubmitGuardEngine(raw)
    if (engine) return engine
  }
  return (
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    null
  )
}

/**
 * Builds terminal control bytes to clear a stale CLI draft (`\x15\x0b`, capped at 12 lines,
 * with a leading `\x1b` only when dismissing `pi`'s slash autocomplete popup — never `Ctrl+C`).
 */
export type HerdrMainSendDecorator = (
  address: string,
  text: string,
) => { wireText: string; onDelivered: () => void } | null

export function clearDraftBytes(draft: string, piSlash: boolean): string {
  const lines = Math.min(
    MAX_CLEAR_DRAFT_LINES,
    Math.max(1, draft.split('\n').length),
  )
  const prefix = piSlash ? '\x1b' : ''
  if (lines <= 1) return `${prefix}\x15\x0b`
  return `${prefix}${'\x15\x0b\x7f\x0b'.repeat(lines - 1)}\x15\x0b`
}

/** True for `/compact`, `/model foo`, `/skill:bar` — false for file paths like `/tmp/a.png`. */
export function isSlashCommand(text: string): boolean {
  const trimmed = text.trimStart()
  const match = SLASH_COMMAND_HEAD_RE.exec(trimmed)
  if (!match) return false
  const rest = trimmed.slice(match[0]!.length)
  return rest === '' || /^\s/.test(rest)
}

/** True for single-line slash commands (<= 500 chars, no CR/LF) eligible for engine-specific delivery. */
export function isSingleLineSlashCommand(text: string): boolean {
  return text.length <= 500 && !/[\r\n]/.test(text) && isSlashCommand(text)
}

/** True when a single-line slash command carries non-empty arguments (e.g. `/model sonnet`). */
export function hasSlashArg(text: string): boolean {
  if (!isSingleLineSlashCommand(text)) return false
  const trimmed = text.trim()
  const match = SLASH_COMMAND_HEAD_RE.exec(trimmed)
  return Boolean(match && trimmed.slice(match[0]!.length).trim().length > 0)
}

/** Selects raw-typed (`claude`), bracketed-paste (`pi`/`omp`), or standard `terminal.send` delivery. */
export function resolvePromptDeliveryMode(
  engine: string | null | undefined,
  text: string,
): PromptDeliveryMode {
  if (!isSingleLineSlashCommand(text)) return 'standard'
  const norm = toSubmitGuardEngine(engine)
  if (norm === 'claude') return 'claude-raw-slash'
  if (norm === 'pi') return 'pi-pasted-slash'
  return 'standard'
}

/**
 * Verifies that a submitted prompt cleared the CLI composer box within `settleMs`;
 * if it remains stuck (and not blocked/modal), re-presses Enter up to `tries` times
 * and throws `HerdrPromptNotSubmittedError` if still unsubmitted.
 */
export async function ensureSubmitted(
  io: SubmitGuardIO,
  text: string,
  options?: EnsureSubmittedOptions,
): Promise<EnsureSubmittedResult> {
  if (!text.trim() || isSlashCommand(text)) {
    return { retried: false, attempts: 0 }
  }
  const settleMs = Math.max(0, options?.settleMs ?? SUBMIT_SETTLE_MS)
  const tries = Math.max(0, options?.tries ?? SUBMIT_TRIES)
  const watchMs = Math.max(0, options?.watchMs ?? ENTER_WATCH_MS)
  const pollMs = Math.max(1, options?.pollMs ?? ENTER_POLL_MS)
  const sleep = io.sleep ?? defaultSleep

  const holds = async (): Promise<boolean> => {
    if (io.isBlocked?.()) return false
    const screen = await io.readScreen()
    return screen !== null && composerHolds(screen, text, options?.engine)
  }

  const goes = async (windowMs: number): Promise<boolean> => {
    for (let waited = 0; ; waited += pollMs) {
      if (!(await holds())) return true
      if (waited >= windowMs) return false
      await sleep(pollMs)
    }
  }

  if (await goes(settleMs)) {
    return { retried: false, attempts: 0 }
  }

  for (let attempt = 1; attempt <= tries; attempt++) {
    if (io.isBlocked?.()) {
      return { retried: attempt > 1, attempts: attempt - 1 }
    }
    await io.pressEnter()
    await sleep(pollMs)
    if (await goes(watchMs)) {
      return { retried: true, attempts: attempt }
    }
  }

  throw new HerdrPromptNotSubmittedError()
}

async function safeReadScreenText(
  client: HerdrPromptDeliveryClient,
  address: string,
): Promise<string | null> {
  if (!client.readScreen) return null
  try {
    const read = await client.readScreen(address)
    return read.text
  } catch {
    return null
  }
}

/** Builds non-observing, non-resizing `terminal.attach` options preserving live PTY dimensions. */
export function buildNonResizingAttachOptions(
  address: string,
  terminal?: Pick<HerdrTerminal, 'cols' | 'rows'>,
): HerdrAttachOptions {
  return {
    terminal: address,
    cols: Math.max(1, terminal?.cols || 80),
    rows: Math.max(1, terminal?.rows || 24),
    observe: false,
    resizeNotifications: false,
    history: 0,
    resumed: true,
  }
}

async function writeViaAttach(
  client: HerdrPromptDeliveryClient,
  address: string,
  terminal: HerdrTerminal | undefined,
  writeFn: (handle: HerdrAttachHandle) => Promise<void> | void,
): Promise<HerdrTerminal> {
  if (!client.attach) {
    throw new Error('Herdr client does not support terminal attach')
  }
  const known =
    terminal ??
    client.getSnapshot().terminals.find((item) => item.address === address)
  const handle = await client.attach(
    buildNonResizingAttachOptions(address, known),
    { onData: () => {} },
  )
  try {
    await writeFn(handle)
    return handle.terminal
  } finally {
    await handle.close()
  }
}

function assertAttachDeliveryAllowed(
  address: string,
  terminal: HerdrTerminal,
  sendOpts: HerdrSendOptions | undefined,
): void {
  if (terminal.state !== 'live') {
    throw new Error(`Terminal ${address} is not live`)
  }
  if (!sendOpts?.force && terminal.status?.state === 'blocked') {
    throw new Error(
      `${address} is blocked (${terminal.status.kind ?? 'waiting'})`,
    )
  }
  if (sendOpts?.if && terminal.status?.state !== sendOpts.if) {
    throw new Error(
      `Terminal ${address} is ${terminal.status?.state ?? 'unknown'}, expected ${sendOpts.if}`,
    )
  }
}

/**
 * Delivers a GUI chat prompt or slash command to a Herdr terminal with full B1 hardening:
 * pre-send stale CLI draft cleanup (`ClearDraftBytes`), engine-aware single-line slash split
 * (`claude` raw vs `pi` bracketed-paste), and post-send `EnsureSubmitted` Enter retry.
 */
export async function deliverHardenedPrompt(
  client: HerdrPromptDeliveryClient,
  address: string,
  text: string,
  options?: DeliverHardenedPromptOptions,
): Promise<HerdrSendResult> {
  const sendOpts = options?.sendOpts
  if (!text.trim()) {
    return client.send(address, text, sendOpts)
  }

  const sleep = options?.sleep ?? defaultSleep
  const terminal =
    options?.terminal ??
    client.getSnapshot().terminals.find((item) => item.address === address)
  const engine = resolveTerminalEngine(terminal)
  const guardEngine = toSubmitGuardEngine(engine)
  const deliveryMode = resolvePromptDeliveryMode(engine, text)

  const dismissLimitMenu = async (screen: string) => {
    if (
      guardEngine !== 'claude' ||
      !isClaudeLimitMenuOpen(screen) ||
      !client.readScreen ||
      (!client.keys && !client.attach)
    ) {
      return { screen, closed: false }
    }
    return closeClaudeLimitMenu(
      {
        readScreen: () => safeReadScreenText(client, address),
        sendEsc: async () => {
          if (client.keys) {
            await client.keys(address, ['esc'])
            return
          }
          await writeViaAttach(client, address, terminal, (handle) => {
            handle.write('\x1b', handle.automaticInput)
          })
        },
        sleep,
      },
      screen,
    )
  }

  // 1. Auto-dismiss Claude Code's usage-limit menu if open, then clean stale CLI drafts.
  let preScreen: string | null = null
  let effectiveSendOpts = sendOpts
  const canInspectClaudeLimit =
    !sendOpts?.force &&
    guardEngine === 'claude' &&
    terminal?.state !== 'finished' &&
    Boolean(client.readScreen && (client.keys || client.attach))
  const shouldInspectDraft =
    options?.clearDraft !== false &&
    !sendOpts?.force &&
    guardEngine !== null &&
    terminal?.state !== 'finished' &&
    terminal?.status?.state !== 'blocked' &&
    Boolean(client.readScreen && client.attach)

  if (canInspectClaudeLimit && terminal?.status?.state === 'blocked') {
    preScreen = await safeReadScreenText(client, address)
    if (preScreen !== null && isClaudeLimitMenuOpen(preScreen)) {
      const dismissed = await dismissLimitMenu(preScreen)
      preScreen = dismissed.screen
      if (dismissed.closed && !isScreenBlockedOrModal(preScreen)) {
        effectiveSendOpts = { ...sendOpts, force: true }
      }
    }
  }

  if (shouldInspectDraft || (canInspectClaudeLimit && preScreen === null)) {
    preScreen ??= await safeReadScreenText(client, address)
    if (preScreen !== null) {
      if (guardEngine === 'claude' && isClaudeLimitMenuOpen(preScreen)) {
        const dismissed = await dismissLimitMenu(preScreen)
        preScreen = dismissed.screen
        if (dismissed.closed && !isScreenBlockedOrModal(preScreen)) {
          effectiveSendOpts = { ...effectiveSendOpts, force: true }
        }
      }
      if (deliveryMode !== 'standard' && isScreenBlockedOrModal(preScreen)) {
        throw new Error(
          'The agent has an open dialog or picker: finish or close it on screen first.',
        )
      }
      if (shouldInspectDraft && client.attach) {
        const draft = composerDraft(guardEngine, preScreen)
        if (draft) {
          const piSlash = guardEngine === 'pi' && draft.startsWith('/')
          const bytes = clearDraftBytes(draft, piSlash)
          const settleMs = options?.clearDraftSettleMs ?? CLEAR_DRAFT_SETTLE_MS
          await writeViaAttach(client, address, terminal, async (handle) => {
            if (
              handle.terminal.state !== 'live' ||
              (!effectiveSendOpts?.force &&
                handle.terminal.status?.state === 'blocked')
            ) {
              return
            }
            // Send leading ESC separately from `\x15\x0b` so pi-tui's StdinBuffer flushes
            // standalone Escape instead of parsing `\x1b\x15` as Alt+Ctrl+U.
            if (bytes.startsWith('\x1b') && bytes.length > 1) {
              handle.write('\x1b', handle.automaticInput)
              const escGapMs = Math.min(settleMs, PI_ESC_SPLIT_MS)
              if (escGapMs > 0) await sleep(escGapMs)
              handle.write(bytes.slice(1), handle.automaticInput)
            } else {
              handle.write(bytes, handle.automaticInput)
            }
          })
          await sleep(settleMs)
        }
      }
    }
  }

  // 2. Engine-aware single-line slash delivery split (`claude` raw vs `pi` bracketed paste).
  if (
    deliveryMode !== 'standard' &&
    client.attach &&
    !effectiveSendOpts?.wait
  ) {
    if (
      preScreen === null &&
      !effectiveSendOpts?.force &&
      client.readScreen &&
      terminal?.status?.state !== 'blocked'
    ) {
      let checked = await safeReadScreenText(client, address)
      if (
        checked !== null &&
        guardEngine === 'claude' &&
        isClaudeLimitMenuOpen(checked)
      ) {
        const dismissed = await dismissLimitMenu(checked)
        checked = dismissed.screen
        if (dismissed.closed && !isScreenBlockedOrModal(checked)) {
          effectiveSendOpts = { ...effectiveSendOpts, force: true }
        }
      }
      if (checked !== null && isScreenBlockedOrModal(checked)) {
        throw new Error(
          'The agent has an open dialog or picker: finish or close it on screen first.',
        )
      }
    }

    const slashGapMs = options?.slashGapMs ?? TYPED_SLASH_GAP_MS
    const payload =
      deliveryMode === 'pi-pasted-slash'
        ? `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}`
        : text

    const liveTerminal = await writeViaAttach(
      client,
      address,
      terminal,
      async (handle) => {
        assertAttachDeliveryAllowed(address, handle.terminal, effectiveSendOpts)
        handle.write(payload, handle.automaticInput)
        if (slashGapMs > 0) await sleep(slashGapMs)
        handle.write('\r', handle.automaticInput)
      },
    )

    if (
      deliveryMode === 'pi-pasted-slash' &&
      hasSlashArg(text) &&
      client.readScreen
    ) {
      const retrySettleMs =
        options?.piSlashRetrySettleMs ?? PI_SLASH_RETRY_SETTLE_MS
      for (let attempt = 0; attempt < PI_SLASH_RETRY_TRIES; attempt++) {
        await sleep(retrySettleMs)
        const after = await safeReadScreenText(client, address)
        if (after === null || !composerHolds(after, text, 'pi')) break
        await writeViaAttach(client, address, liveTerminal, (handle) => {
          if (
            handle.terminal.state === 'live' &&
            handle.terminal.status?.state !== 'blocked'
          ) {
            handle.write('\r', handle.automaticInput)
          }
        })
      }
    }

    return {
      turn: liveTerminal.turn,
      started: null,
      status: liveTerminal.status?.state ?? null,
    }
  }

  // 3. Standard `terminal.send` + Claude limit-menu recovery + `EnsureSubmitted` Enter retry.
  let sendResult: HerdrSendResult
  try {
    sendResult = await client.send(address, text, effectiveSendOpts)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (
      guardEngine === 'claude' &&
      !effectiveSendOpts?.force &&
      /\bblocked\b/i.test(msg) &&
      client.readScreen &&
      (client.keys || client.attach)
    ) {
      const blockedScreen = await safeReadScreenText(client, address)
      if (blockedScreen !== null && isClaudeLimitMenuOpen(blockedScreen)) {
        const dismissed = await dismissLimitMenu(blockedScreen)
        if (dismissed.closed && !isScreenBlockedOrModal(dismissed.screen)) {
          sendResult = await client.send(address, text, {
            ...effectiveSendOpts,
            force: true,
          })
        } else {
          throw error
        }
      } else {
        throw error
      }
    } else {
      throw error
    }
  }

  const shouldEnsure =
    !options?.skipEnsureSubmitted &&
    !sendOpts?.force &&
    sendResult.started !== true &&
    guardEngine !== null &&
    !isSlashCommand(text) &&
    Boolean(client.readScreen) &&
    Boolean(client.attach || client.keys)

  if (!shouldEnsure) return sendResult

  const settleMs =
    options?.settleMs ?? (sendResult.started === false ? 0 : SUBMIT_SETTLE_MS)

  const outcome = await ensureSubmitted(
    {
      readScreen: () => safeReadScreenText(client, address),
      isBlocked: () => {
        const latest = client
          .getSnapshot()
          .terminals.find((item) => item.address === address)
        return Boolean(
          latest &&
            (latest.state !== 'live' || latest.status?.state === 'blocked'),
        )
      },
      pressEnter: async () => {
        if (client.attach) {
          await writeViaAttach(client, address, terminal, (handle) => {
            if (
              handle.terminal.state === 'live' &&
              handle.terminal.status?.state !== 'blocked'
            ) {
              handle.write('\r', handle.automaticInput)
            }
          })
          return
        }
        await client.keys!(address, ['enter'])
      },
      sleep,
    },
    text,
    {
      engine: guardEngine,
      settleMs,
      tries: options?.tries,
      watchMs: options?.watchMs,
      pollMs: options?.pollMs,
    },
  )

  return outcome.retried ? { ...sendResult, started: true } : sendResult
}
