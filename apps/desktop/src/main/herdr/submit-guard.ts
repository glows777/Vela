/**
 * Herdr CLI prompt delivery hardening (`submit-guard`):
 * 1. `ensureSubmitted`: post-send lost-Enter detection & bounded retry (`claude`, `codex`, `pi`, `grok`).
 * 2. `clearDraftBytes`: pre-send stale CLI draft cleanup without disturbing dialogs/placeholders.
 * 3. Engine-aware single-line slash command split: raw-typed for `claude`, bracketed-paste for `pi`/`omp`.
 * 4. Unified `screen-state/` delivery gate (`evaluateDeliveryGate`): false/stale-`blocked` recovery,
 *    Codex `0.180+` `"open in another app"` `'r'` takeover & `"Resume paused goal?"` `Esc` dismissal,
 *    `pi` open-picker auto-close, 5-engine startup/wake readiness, `pi` retry/drop guard,
 *    engine-aware sign-in/folder-trust protection, and `plainPrompt` (`!` / `$`) shell-hijack protection.
 *
 * Kept leaf-level (zero `electron`, `client.ts`, or `commands.ts` imports) to avoid circular dependencies.
 */

import type {
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrKeysResult,
  HerdrReadResult,
  HerdrSendOptions,
  HerdrSendResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { plainPrompt } from '../../shared/herdr-plain-prompt.ts'
import {
  closeCodexGoalPrompt,
  takeOverCodexIfHeldElsewhere,
} from './codex-takeover.ts'
import { closeClaudeLimitMenu } from './limit-menu.ts'
import {
  ENGINE_SCREEN_RULES,
  evaluateDeliveryGate,
  HerdrAgentStartupBlockedError,
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  screenComposerHolds,
} from './screen-state/index.ts'
import {
  checkPiPromptLanded,
  closePiPickerIfOpen,
  ensureTerminalStartupReady,
  isPiRetryingScreen,
  PI_DROPPED_MESSAGE,
  type PiSendTracker,
  preparePiSendTracker,
  waitOutPiRetrying,
} from './startup-readiness.ts'
import type { SubmitGuardEngine } from './submit-composer-extract.ts'

function toSubmitGuardEngine(
  raw: string | null | undefined,
): SubmitGuardEngine | null {
  const norm = normalizeScreenEngine(raw)
  return norm === 'claude' ||
    norm === 'codex' ||
    norm === 'pi' ||
    norm === 'grok'
    ? norm
    : null
}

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

export type EnsureSubmittedResult = { retried: boolean; attempts: number }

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
  freshStart?: boolean
  settleMs?: number
  tries?: number
  watchMs?: number
  pollMs?: number
  slashGapMs?: number
  clearDraftSettleMs?: number
  piSlashRetrySettleMs?: number
  piPickerSettleMs?: number
  startupWaitMs?: number
  piReadyMs?: number
  piStillMs?: number
  piDropWindowMs?: number
  piDropPollMs?: number
  codexTakeoverTimeoutMs?: number
  codexTakeoverPollMs?: number
  codexGoalPollMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Builds terminal control bytes (`\x15\x0b`, capped at 12 lines, leading `\x1b` only for `pi` slash popup). */
export function clearDraftBytes(draft: string, piSlash: boolean): string {
  const lines = Math.min(
    MAX_CLEAR_DRAFT_LINES,
    Math.max(1, draft.split('\n').length),
  )
  const prefix = piSlash ? '\x1b' : ''
  return lines <= 1
    ? `${prefix}\x15\x0b`
    : `${prefix}${'\x15\x0b\x7f\x0b'.repeat(lines - 1)}\x15\x0b`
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
 * if stuck (and not blocked/modal), re-presses Enter up to `tries` times.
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
    return screen !== null && screenComposerHolds(screen, text, options?.engine)
  }
  const goes = async (windowMs: number): Promise<boolean> => {
    for (let waited = 0; ; waited += pollMs) {
      if (!(await holds())) return true
      if (waited >= windowMs) return false
      await sleep(pollMs)
    }
  }

  if (await goes(settleMs)) return { retried: false, attempts: 0 }
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (io.isBlocked?.()) return { retried: attempt > 1, attempts: attempt - 1 }
    await io.pressEnter()
    await sleep(pollMs)
    if (await goes(watchMs)) return { retried: true, attempts: attempt }
  }
  throw new HerdrPromptNotSubmittedError()
}

async function safeReadScreenText(
  client: HerdrPromptDeliveryClient,
  address: string,
): Promise<string | null> {
  if (!client.readScreen) return null
  try {
    return (await client.readScreen(address)).text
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

async function sendControlKey(
  client: HerdrPromptDeliveryClient,
  address: string,
  terminal: HerdrTerminal | undefined,
  rawBytes: string,
  keyNames: string[],
): Promise<void> {
  if (client.attach) {
    await writeViaAttach(client, address, terminal, (handle) => {
      if (handle.terminal.state !== 'live') {
        throw new Error(`Terminal ${address} is not live`)
      }
      handle.write(rawBytes, handle.automaticInput)
    })
    return
  }
  if (client.keys) {
    await client.keys(address, keyNames)
    return
  }
  throw new Error('Herdr client supports neither terminal attach nor keys')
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

function isBlockedSendError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
  if (code === 'blocked') return true
  return /\bblocked\b/i.test(
    error instanceof Error ? error.message : String(error),
  )
}

/**
 * Delivers a GUI chat prompt or slash command to a Herdr terminal with unified
 * `screen-state/` delivery gating and multi-engine hardening (`G4`–`G8`, `G11`).
 */
export async function deliverHardenedPrompt(
  client: HerdrPromptDeliveryClient,
  address: string,
  text: string,
  options?: DeliverHardenedPromptOptions,
): Promise<HerdrSendResult> {
  const sendOpts = options?.sendOpts
  if (!text.trim()) return client.send(address, text, sendOpts)

  const wireText = plainPrompt(text)
  const sleep = options?.sleep ?? defaultSleep
  const now = options?.now ?? Date.now
  const terminal =
    options?.terminal ??
    client.getSnapshot().terminals.find((item) => item.address === address)
  const screenEngine = resolveTerminalScreenEngine(terminal)
  const engine = screenEngine === 'unknown' ? null : screenEngine
  const guardEngine = toSubmitGuardEngine(engine)
  const deliveryMode = resolvePromptDeliveryMode(engine, wireText)

  let preScreen: string | null = null
  let screenInspected = false
  const readCurrentScreen = async (): Promise<string | null> => {
    screenInspected = true
    preScreen = await safeReadScreenText(client, address)
    return preScreen
  }

  const gateFor = (screen: string, phase: 'pre_send' | 'blocked_recovery') =>
    evaluateDeliveryGate({
      screen,
      engine,
      terminal,
      address,
      deliveryMode,
      force: false,
      phase,
    })

  const dismissLimitMenu = async (screen: string) =>
    guardEngine === 'claude' &&
    client.readScreen &&
    (client.keys || client.attach)
      ? closeClaudeLimitMenu(
          {
            readScreen: readCurrentScreen,
            sendEsc: async () => {
              if (client.keys) {
                await client.keys(address, ['esc'])
                return
              }
              await writeViaAttach(client, address, terminal, (h) =>
                h.write('\x1b', h.automaticInput),
              )
            },
            sleep,
          },
          screen,
        )
      : { screen, closed: false }

  // 1. Freshly started / woken / restarted 5-engine startup input-box settle guard.
  await ensureTerminalStartupReady({
    address,
    engine,
    guardEngine,
    terminal,
    force: Boolean(sendOpts?.force),
    hasReadScreen: Boolean(client.readScreen),
    explicitFreshStart: options?.freshStart,
    io: { readScreen: readCurrentScreen, sleep, now },
    startupWaitMs: options?.startupWaitMs,
    piReadyMs: options?.piReadyMs,
    piStillMs: options?.piStillMs,
    pollMs: options?.pollMs,
  })

  // 2. Auto-close left-open `/model` or `/thinking` picker before normal prompts on `pi`.
  if (
    !sendOpts?.force &&
    guardEngine === 'pi' &&
    deliveryMode === 'standard' &&
    terminal?.state !== 'finished' &&
    terminal?.status?.state !== 'blocked' &&
    client.readScreen &&
    (client.attach || client.keys)
  ) {
    preScreen = await closePiPickerIfOpen({
      initialScreen: preScreen,
      hasInitialScreen: screenInspected,
      readScreen: readCurrentScreen,
      sendEsc: () => sendControlKey(client, address, terminal, '\x1b', ['esc']),
      sleep,
      settleMs: options?.piPickerSettleMs,
    })
  }

  const runCodexTakeover = (screen: string) =>
    takeOverCodexIfHeldElsewhere(
      {
        readScreen: readCurrentScreen,
        pressR: () => sendControlKey(client, address, terminal, 'r', ['r']),
        sleep,
        timeoutMs: options?.codexTakeoverTimeoutMs,
        pollMs: options?.codexTakeoverPollMs,
      },
      screen,
    )

  const runCodexGoalClose = (screen: string) =>
    closeCodexGoalPrompt(
      {
        readScreen: readCurrentScreen,
        sendEsc: () =>
          sendControlKey(client, address, terminal, '\x1b', ['esc']),
        sleep,
        pollMs: options?.codexGoalPollMs,
      },
      screen,
    )

  // 3. Codex `0.180+` read-only `"open in another app"` takeover + `"Resume paused goal?"` dismiss.
  if (
    !sendOpts?.force &&
    guardEngine === 'codex' &&
    terminal?.state !== 'finished' &&
    client.readScreen &&
    (client.attach || client.keys)
  ) {
    if (!screenInspected) await readCurrentScreen()
    if (preScreen !== null) {
      const taken = await runCodexTakeover(preScreen)
      preScreen = (await runCodexGoalClose(taken.screen)).screen
    }
  }

  // 4. Unified pre-send delivery gate: Claude limit dismiss, sign-in/folder-trust
  //    refusal (0 bytes written), stale-blocked slash recovery, and stale draft cleanup.
  let effectiveSendOpts = sendOpts
  let forcedStaleBlocked = false
  const needsPreInspect =
    !sendOpts?.force &&
    terminal?.state !== 'finished' &&
    Boolean(client.readScreen) &&
    (ENGINE_SCREEN_RULES[screenEngine].startupGuarded ||
      deliveryMode !== 'standard' ||
      (options?.clearDraft !== false &&
        guardEngine !== null &&
        terminal?.status?.state !== 'blocked' &&
        Boolean(client.attach)))

  if (needsPreInspect && !screenInspected) {
    await readCurrentScreen()
  }

  if (preScreen !== null && !effectiveSendOpts?.force) {
    let gate = gateFor(preScreen, 'pre_send')
    if (
      gate.action === 'dismiss_overlay' &&
      gate.overlayKind === 'claude_limit_menu'
    ) {
      const dismissed = await dismissLimitMenu(preScreen)
      preScreen = dismissed.screen
      gate = gateFor(preScreen, 'pre_send')
      if (dismissed.closed && gate.action === 'allow') {
        effectiveSendOpts = { ...effectiveSendOpts, force: true }
        forcedStaleBlocked = true
      }
    }
    if (gate.action === 'block') {
      if (
        gate.dialogKind === 'sign_in' ||
        (terminal?.status?.state !== 'blocked' &&
          (gate.dialogKind === 'folder_trust' ||
            gate.dialogKind === 'credential'))
      ) {
        throw new HerdrAgentStartupBlockedError({
          engine: gate.engine,
          dialogKind: gate.dialogKind,
          reason: gate.reason,
          message: gate.message,
        })
      }
      if (deliveryMode !== 'standard') {
        throw new Error(
          'The agent has an open dialog or picker: finish or close it on screen first.',
        )
      }
    }
    if (
      gate.action === 'allow' &&
      gate.forceStaleBlocked &&
      deliveryMode !== 'standard'
    ) {
      effectiveSendOpts = { ...effectiveSendOpts, force: true }
      forcedStaleBlocked = true
    }

    if (
      options?.clearDraft !== false &&
      guardEngine !== null &&
      client.attach &&
      gate.action === 'allow' &&
      (terminal?.status?.state !== 'blocked' || forcedStaleBlocked) &&
      gate.clearDraft
    ) {
      const draft = gate.clearDraft
      const bytes = clearDraftBytes(
        draft,
        guardEngine === 'pi' && draft.startsWith('/'),
      )
      const settleMs = options?.clearDraftSettleMs ?? CLEAR_DRAFT_SETTLE_MS
      let clearedDraft = false
      await writeViaAttach(client, address, terminal, async (handle) => {
        if (
          handle.terminal.state !== 'live' ||
          (!effectiveSendOpts?.force &&
            handle.terminal.status?.state === 'blocked')
        ) {
          return
        }
        clearedDraft = true
        if (bytes.startsWith('\x1b') && bytes.length > 1) {
          handle.write('\x1b', handle.automaticInput)
          const escGapMs = Math.min(settleMs, PI_ESC_SPLIT_MS)
          if (escGapMs > 0) await sleep(escGapMs)
          handle.write(bytes.slice(1), handle.automaticInput)
        } else {
          handle.write(bytes, handle.automaticInput)
        }
      })
      if (clearedDraft) {
        await sleep(settleMs)
        preScreen = null
        screenInspected = false
      }
    }
  }

  // 5. Engine-aware single-line slash delivery split (`claude` raw vs `pi` bracketed paste).
  if (
    deliveryMode !== 'standard' &&
    client.attach &&
    !effectiveSendOpts?.wait
  ) {
    const slashGapMs = options?.slashGapMs ?? TYPED_SLASH_GAP_MS
    const payload =
      deliveryMode === 'pi-pasted-slash'
        ? `${BRACKETED_PASTE_START}${wireText}${BRACKETED_PASTE_END}`
        : wireText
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
      hasSlashArg(wireText) &&
      client.readScreen
    ) {
      const retrySettleMs =
        options?.piSlashRetrySettleMs ?? PI_SLASH_RETRY_SETTLE_MS
      for (let attempt = 0; attempt < PI_SLASH_RETRY_TRIES; attempt++) {
        await sleep(retrySettleMs)
        const after = await safeReadScreenText(client, address)
        if (after === null || !screenComposerHolds(after, wireText, 'pi')) break
        await writeViaAttach(client, address, liveTerminal, (handle) => {
          if (
            handle.terminal.state === 'live' &&
            (effectiveSendOpts?.force ||
              handle.terminal.status?.state !== 'blocked')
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

  // 6. `pi` retry-backoff guard + drop tracker preparation before `terminal.send`.
  let piTracker: PiSendTracker | null = null
  if (
    !options?.skipEnsureSubmitted &&
    !effectiveSendOpts?.force &&
    guardEngine === 'pi' &&
    !isSlashCommand(wireText) &&
    client.readScreen
  ) {
    if (!screenInspected) await readCurrentScreen()
    if (preScreen !== null && isPiRetryingScreen(preScreen)) {
      preScreen = await waitOutPiRetrying(
        { readScreen: readCurrentScreen, sleep, now },
        preScreen,
        { maxWaitMs: options?.piReadyMs, pollMs: options?.pollMs },
      )
    }
    piTracker = preparePiSendTracker({
      address,
      text: wireText,
      beforeScreen: preScreen,
      fgPid: terminal?.foreground?.pid,
    })
  }

  // 7. Standard `terminal.send` + universal stale/false-`blocked` recovery (`G4`).
  let sendResult: HerdrSendResult
  try {
    sendResult = await client.send(address, wireText, effectiveSendOpts)
  } catch (error) {
    if (
      !effectiveSendOpts?.force &&
      isBlockedSendError(error) &&
      client.readScreen
    ) {
      let blockedScreen = await safeReadScreenText(client, address)
      if (blockedScreen === null) throw error
      let recovery = gateFor(blockedScreen, 'blocked_recovery')
      if (
        recovery.action === 'dismiss_overlay' &&
        recovery.overlayKind === 'claude_limit_menu'
      ) {
        blockedScreen = (await dismissLimitMenu(blockedScreen)).screen
        recovery = gateFor(blockedScreen, 'blocked_recovery')
      } else if (
        recovery.action === 'dismiss_overlay' &&
        recovery.overlayKind === 'codex_open_elsewhere' &&
        (client.attach || client.keys)
      ) {
        blockedScreen = (await runCodexTakeover(blockedScreen)).screen
        recovery = gateFor(blockedScreen, 'blocked_recovery')
      } else if (
        recovery.action === 'dismiss_overlay' &&
        recovery.overlayKind === 'codex_goal_prompt' &&
        (client.attach || client.keys)
      ) {
        blockedScreen = (await runCodexGoalClose(blockedScreen)).screen
        recovery = gateFor(blockedScreen, 'blocked_recovery')
      }
      if (recovery.action === 'allow' && recovery.forceStaleBlocked) {
        forcedStaleBlocked = true
        effectiveSendOpts = { ...effectiveSendOpts, force: true }
        sendResult = await client.send(address, wireText, effectiveSendOpts)
      } else {
        throw error
      }
    } else {
      throw error
    }
  }

  // 8. Post-send `EnsureSubmitted` Enter retry + `pi` dropped-message verification.
  const runEnsure = async (
    currentResult: HerdrSendResult,
  ): Promise<HerdrSendResult> => {
    const shouldEnsure =
      !options?.skipEnsureSubmitted &&
      !sendOpts?.force &&
      currentResult.started !== true &&
      guardEngine !== null &&
      !isSlashCommand(wireText) &&
      Boolean(client.readScreen && (client.attach || client.keys))
    if (!shouldEnsure) return currentResult
    const settleMs =
      options?.settleMs ??
      (currentResult.started === false ? 0 : SUBMIT_SETTLE_MS)
    const outcome = await ensureSubmitted(
      {
        readScreen: () => safeReadScreenText(client, address),
        isBlocked: () => {
          const latest = client
            .getSnapshot()
            .terminals.find((item) => item.address === address)
          return Boolean(
            latest &&
              (latest.state !== 'live' ||
                (!forcedStaleBlocked && latest.status?.state === 'blocked')),
          )
        },
        pressEnter: async () => {
          if (client.attach) {
            await writeViaAttach(client, address, terminal, (handle) => {
              if (
                handle.terminal.state === 'live' &&
                (forcedStaleBlocked ||
                  handle.terminal.status?.state !== 'blocked')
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
      wireText,
      {
        engine: guardEngine,
        settleMs,
        tries: options?.tries,
        watchMs: options?.watchMs,
        pollMs: options?.pollMs,
      },
    )
    return outcome.retried ? { ...currentResult, started: true } : currentResult
  }

  sendResult = await runEnsure(sendResult)

  if (piTracker && client.readScreen) {
    const piOutcome = await checkPiPromptLanded({
      tracker: piTracker,
      started: sendResult.started,
      io: {
        readScreen: () => safeReadScreenText(client, address),
        sleep,
        now,
      },
      resend: async () => {
        const resent = await client.send(address, wireText, effectiveSendOpts)
        sendResult = await runEnsure(resent)
        return sendResult
      },
      dropWindowMs: options?.piDropWindowMs,
      dropPollMs: options?.piDropPollMs,
    })
    if (piOutcome.dropped) {
      throw new HerdrPromptNotSubmittedError(PI_DROPPED_MESSAGE)
    }
    if (piOutcome.resent) sendResult = { ...sendResult, started: true }
  }

  return sendResult
}
