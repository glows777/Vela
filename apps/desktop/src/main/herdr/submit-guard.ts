/**
 * Herdr CLI prompt delivery hardening (`submit-guard`):
 * 1. `ensureSubmitted`: post-send lost-Enter detection & bounded retry via `pollScreenUntil`.
 * 2. `clearDraftBytes` + slash command classification & engine-aware delivery split.
 * 3. Unified `screen-state/` delivery gate (`evaluateDeliveryGate`), overlay dismissal,
 *    5-engine startup readiness, `pi` retry/drop guard, and `plainPrompt` protection.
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
import type { SubmitGuardEngine } from './live-input-box.ts'
import {
  classifyTerminalScreen,
  type DismissibleOverlayKind,
  defaultScreenSleep,
  ENGINE_SCREEN_RULES,
  evaluateDeliveryGate,
  HerdrAgentStartupBlockedError,
  normalizeScreenEngine,
  pollScreenUntil,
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
  type StartupTimingOpts,
  waitOutPiRetrying,
} from './startup-readiness.ts'

const SLASH_HEAD_RE = /^\/[\w:-]+/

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

export function clearDraftBytes(draft: string, piSlash: boolean): string {
  const lines = Math.min(12, Math.max(1, draft.split('\n').length))
  const pref = piSlash ? '\x1b' : ''
  return lines <= 1
    ? `${pref}\x15\x0b`
    : `${pref}${'\x15\x0b\x7f\x0b'.repeat(lines - 1)}\x15\x0b`
}

export function isSlashCommand(text: string): boolean {
  const t = text.trimStart()
  const m = SLASH_HEAD_RE.exec(t)
  if (!m) return false
  const rest = t.slice(m[0].length)
  return rest === '' || /^\s/.test(rest)
}

export const isSingleLineSlashCommand = (text: string): boolean =>
  text.length <= 500 && !/[\r\n]/.test(text) && isSlashCommand(text)

export function hasSlashArg(text: string): boolean {
  if (!isSingleLineSlashCommand(text)) return false
  const t = text.trim()
  const m = SLASH_HEAD_RE.exec(t)
  return Boolean(m && t.slice(m[0].length).trim())
}

const toGuardEngine = (
  raw: string | null | undefined,
): SubmitGuardEngine | null => {
  const n = normalizeScreenEngine(raw)
  return n === 'claude' || n === 'codex' || n === 'pi' || n === 'grok'
    ? n
    : null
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
export type DeliverHardenedPromptOptions = StartupTimingOpts & {
  sendOpts?: HerdrSendOptions
  terminal?: HerdrTerminal
  clearDraft?: boolean
  skipEnsureSubmitted?: boolean
  settleMs?: number
  tries?: number
  watchMs?: number
  slashGapMs?: number
  clearDraftSettleMs?: number
  piSlashRetrySettleMs?: number
  codexTakeoverTimeoutMs?: number
  codexTakeoverPollMs?: number
  codexGoalPollMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export function resolvePromptDeliveryMode(
  engine: string | null | undefined,
  text: string,
): PromptDeliveryMode {
  if (!isSingleLineSlashCommand(text)) return 'standard'
  const n = toGuardEngine(engine)
  return n === 'claude'
    ? 'claude-raw-slash'
    : n === 'pi'
      ? 'pi-pasted-slash'
      : 'standard'
}

const isPiWorking = (screen: string, engine: string | null | undefined) => {
  const n = normalizeScreenEngine(engine)
  return (
    (n === 'pi' || n === 'vela') &&
    classifyTerminalScreen({ screen, engine: n }).kind === 'working'
  )
}

export async function ensureSubmitted(
  io: SubmitGuardIO,
  text: string,
  opts?: EnsureSubmittedOptions,
): Promise<EnsureSubmittedResult> {
  if (!text.trim() || isSlashCommand(text))
    return { retried: false, attempts: 0 }
  const [settleMs, tries, watchMs, pollMs] = [
    Math.max(0, opts?.settleMs ?? 1_500),
    Math.max(0, opts?.tries ?? 3),
    Math.max(0, opts?.watchMs ?? 1_200),
    Math.max(1, opts?.pollMs ?? 150),
  ]
  const sleep = io.sleep ?? defaultScreenSleep
  const clearedWithin = (timeoutMs: number) =>
    pollScreenUntil<boolean>({
      read: () => io.readScreen(),
      timeoutMs,
      intervalMs: pollMs,
      clockMode: 'steps',
      isCancelled: () => Boolean(io.isBlocked?.()),
      sleep,
      check: ({ screen }) =>
        isPiWorking(screen, opts?.engine) ||
        !screenComposerHolds(screen, text, opts?.engine)
          ? { done: true, value: true }
          : { done: false },
      fallback: ({ reason }) => reason !== 'timeout',
    })

  if (await clearedWithin(settleMs)) return { retried: false, attempts: 0 }
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (io.isBlocked?.()) return { retried: attempt > 1, attempts: attempt - 1 }
    await io.pressEnter()
    await sleep(pollMs)
    if (await clearedWithin(watchMs))
      return { retried: true, attempts: attempt }
  }
  throw new HerdrPromptNotSubmittedError()
}

export const buildNonResizingAttachOptions = (
  address: string,
  terminal?: Pick<HerdrTerminal, 'cols' | 'rows'>,
): HerdrAttachOptions => ({
  terminal: address,
  cols: Math.max(1, terminal?.cols || 80),
  rows: Math.max(1, terminal?.rows || 24),
  observe: false,
  resizeNotifications: false,
  history: 0,
  resumed: true,
})

const isBlockedSendError = (err: unknown): boolean =>
  (err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    String((err as { code?: unknown }).code) === 'blocked') ||
  /\bblocked\b/i.test(err instanceof Error ? err.message : String(err))

export async function deliverHardenedPrompt(
  client: HerdrPromptDeliveryClient,
  address: string,
  text: string,
  opts?: DeliverHardenedPromptOptions,
): Promise<HerdrSendResult> {
  const sendOpts = opts?.sendOpts
  if (!text.trim()) return client.send(address, text, sendOpts)

  const wireText = plainPrompt(text)
  const sleep = opts?.sleep ?? defaultScreenSleep
  const now = opts?.now ?? Date.now
  const findTerm = () =>
    client.getSnapshot().terminals.find((t) => t.address === address)
  const terminal = opts?.terminal ?? findTerm()
  const screenEngine = resolveTerminalScreenEngine(terminal)
  const engine = screenEngine === 'unknown' ? null : screenEngine
  const guardEngine = toGuardEngine(engine)
  const deliveryMode = resolvePromptDeliveryMode(engine, wireText)
  const canSendKeys = Boolean(client.attach || client.keys)
  const readScreen = (): Promise<string | null> =>
    client.readScreen
      ? client.readScreen(address).then(
          (r) => r.text,
          () => null,
        )
      : Promise.resolve(null)

  const withAttach = async (
    fn: (h: HerdrAttachHandle) => Promise<void> | void,
    known = terminal,
  ) => {
    if (!client.attach)
      throw new Error('Herdr client does not support terminal attach')
    const h = await client.attach(
      buildNonResizingAttachOptions(address, known ?? findTerm()),
      { onData: () => {} },
    )
    try {
      await fn(h)
      return h.terminal
    } finally {
      await h.close()
    }
  }
  const writeUnblocked = async (
    force: boolean,
    fn: (h: HerdrAttachHandle) => Promise<void> | void,
    known = terminal,
  ) => {
    let wrote = false
    await withAttach(async (h) => {
      if (
        h.terminal.state !== 'live' ||
        (!force && h.terminal.status?.state === 'blocked')
      )
        return
      wrote = true
      await fn(h)
    }, known)
    return wrote
  }
  const sendKey = async (raw: string, keys: string[]) => {
    if (client.attach) {
      await withAttach((h) => {
        if (h.terminal.state !== 'live')
          throw new Error(`Terminal ${address} is not live`)
        h.write(raw, h.automaticInput)
      })
    } else if (client.keys) await client.keys(address, keys)
    else
      throw new Error('Herdr client supports neither terminal attach nor keys')
  }

  let preScreen: string | null = null
  let inspected = false
  const readCurrent = async () => {
    inspected = true
    preScreen = await readScreen()
    return preScreen
  }
  const ensurePre = () =>
    inspected ? Promise.resolve(preScreen) : readCurrent()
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
  const sendEsc = () => sendKey('\x1b', ['esc'])
  const dismissOverlay = async (
    kind: DismissibleOverlayKind,
    screen: string,
  ): Promise<{ screen: string; closed: boolean }> => {
    if (!client.readScreen || !canSendKeys) return { screen, closed: false }
    if (kind === 'claude_limit_menu' && guardEngine === 'claude') {
      return closeClaudeLimitMenu(
        {
          readScreen: readCurrent,
          sendEsc: async () =>
            client.keys
              ? void (await client.keys(address, ['esc']))
              : void (await withAttach((h) =>
                  h.write('\x1b', h.automaticInput),
                )),
          sleep,
        },
        screen,
      )
    }
    if (kind === 'codex_open_elsewhere') {
      const t = await takeOverCodexIfHeldElsewhere(
        {
          readScreen: readCurrent,
          pressR: () => sendKey('r', ['r']),
          sleep,
          timeoutMs: opts?.codexTakeoverTimeoutMs,
          pollMs: opts?.codexTakeoverPollMs,
        },
        screen,
      )
      return { screen: t.screen, closed: t.tookOver }
    }
    if (kind === 'codex_goal_prompt') {
      return closeCodexGoalPrompt(
        {
          readScreen: readCurrent,
          sendEsc,
          sleep,
          pollMs: opts?.codexGoalPollMs,
        },
        screen,
      )
    }
    return { screen, closed: false }
  }

  const canInspect =
    !sendOpts?.force &&
    terminal?.state !== 'finished' &&
    Boolean(client.readScreen)
  if (canInspect) {
    await ensureTerminalStartupReady(
      address,
      engine ?? guardEngine,
      terminal,
      { readScreen: readCurrent, sleep, now },
      opts,
    )
    if (
      canSendKeys &&
      guardEngine === 'pi' &&
      deliveryMode === 'standard' &&
      terminal?.status?.state !== 'blocked'
    ) {
      preScreen = await closePiPickerIfOpen(
        preScreen,
        inspected,
        readCurrent,
        sendEsc,
        sleep,
        opts?.piPickerSettleMs,
      )
    } else if (canSendKeys && guardEngine === 'codex') {
      await ensurePre()
      if (preScreen !== null) {
        const taken = await dismissOverlay('codex_open_elsewhere', preScreen)
        preScreen = (await dismissOverlay('codex_goal_prompt', taken.screen))
          .screen
      }
    }
  }

  let effectiveSendOpts = sendOpts
  let forcedStaleBlocked = false
  if (
    canInspect &&
    (ENGINE_SCREEN_RULES[screenEngine].startupGuarded ||
      deliveryMode !== 'standard' ||
      (opts?.clearDraft !== false &&
        guardEngine !== null &&
        terminal?.status?.state !== 'blocked' &&
        Boolean(client.attach)))
  )
    await ensurePre()

  if (preScreen !== null && !effectiveSendOpts?.force) {
    let gate = gateFor(preScreen, 'pre_send')
    if (
      gate.action === 'dismiss_overlay' &&
      gate.overlayKind === 'claude_limit_menu'
    ) {
      const dismissed = await dismissOverlay('claude_limit_menu', preScreen)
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
      )
        throw new HerdrAgentStartupBlockedError(gate)
      if (deliveryMode !== 'standard')
        throw new Error(
          'The agent has an open dialog or picker: finish or close it on screen first.',
        )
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
      opts?.clearDraft !== false &&
      guardEngine !== null &&
      client.attach &&
      gate.action === 'allow' &&
      (terminal?.status?.state !== 'blocked' || forcedStaleBlocked) &&
      gate.clearDraft
    ) {
      const bytes = clearDraftBytes(
        gate.clearDraft,
        guardEngine === 'pi' && gate.clearDraft.startsWith('/'),
      )
      const settleMs = opts?.clearDraftSettleMs ?? 80
      const cleared = await writeUnblocked(
        Boolean(effectiveSendOpts?.force),
        async (h) => {
          if (bytes.startsWith('\x1b') && bytes.length > 1) {
            h.write('\x1b', h.automaticInput)
            const gap = Math.min(settleMs, 60)
            if (gap > 0) await sleep(gap)
            h.write(bytes.slice(1), h.automaticInput)
          } else h.write(bytes, h.automaticInput)
        },
      )
      if (cleared) {
        await sleep(settleMs)
        preScreen = null
        inspected = false
      }
    }
  }

  // Single-line slash delivery (`claude` raw vs `pi` bracketed paste).
  if (
    deliveryMode !== 'standard' &&
    client.attach &&
    !effectiveSendOpts?.wait
  ) {
    const slashGapMs = opts?.slashGapMs ?? 200
    const payload =
      deliveryMode === 'pi-pasted-slash'
        ? `${BRACKETED_PASTE_START}${wireText}${BRACKETED_PASTE_END}`
        : wireText
    const live = await withAttach(async (h) => {
      if (h.terminal.state !== 'live')
        throw new Error(`Terminal ${address} is not live`)
      if (!effectiveSendOpts?.force && h.terminal.status?.state === 'blocked')
        throw new Error(
          `${address} is blocked (${h.terminal.status.kind ?? 'waiting'})`,
        )
      if (
        effectiveSendOpts?.if &&
        h.terminal.status?.state !== effectiveSendOpts.if
      )
        throw new Error(
          `Terminal ${address} is ${h.terminal.status?.state ?? 'unknown'}, expected ${effectiveSendOpts.if}`,
        )
      h.write(payload, h.automaticInput)
      if (slashGapMs > 0) await sleep(slashGapMs)
      h.write('\r', h.automaticInput)
    })
    if (
      deliveryMode === 'pi-pasted-slash' &&
      hasSlashArg(wireText) &&
      client.readScreen
    ) {
      await pollScreenUntil<void>({
        read: readScreen,
        maxAttempts: 2,
        intervalMs: opts?.piSlashRetrySettleMs ?? 250,
        delayFirst: true,
        sleep,
        check: async ({ screen }) => {
          if (
            isPiWorking(screen, 'pi') ||
            !screenComposerHolds(screen, wireText, 'pi')
          )
            return { done: true, value: undefined }
          await writeUnblocked(
            Boolean(effectiveSendOpts?.force),
            (h) => h.write('\r', h.automaticInput),
            live,
          )
          return { done: false }
        },
        fallback: () => undefined,
      })
    }
    return {
      turn: live.turn,
      started: null,
      status: live.status?.state ?? null,
    }
  }

  let piTracker: PiSendTracker | null = null
  if (
    !opts?.skipEnsureSubmitted &&
    !effectiveSendOpts?.force &&
    guardEngine === 'pi' &&
    !isSlashCommand(wireText) &&
    client.readScreen
  ) {
    await ensurePre()
    if (preScreen !== null && isPiRetryingScreen(preScreen))
      preScreen = await waitOutPiRetrying(
        { readScreen: readCurrent, sleep, now },
        preScreen,
        opts?.piReadyMs,
        opts?.pollMs,
      )
    piTracker = preparePiSendTracker(
      address,
      wireText,
      preScreen,
      terminal?.foreground?.pid,
    )
  }

  let sendResult: HerdrSendResult
  try {
    sendResult = await client.send(address, wireText, effectiveSendOpts)
  } catch (error) {
    if (
      effectiveSendOpts?.force ||
      !isBlockedSendError(error) ||
      !client.readScreen
    )
      throw error
    let blockedScreen = await readScreen()
    if (blockedScreen === null) throw error
    let rec = gateFor(blockedScreen, 'blocked_recovery')
    if (rec.action === 'dismiss_overlay') {
      blockedScreen = (await dismissOverlay(rec.overlayKind, blockedScreen))
        .screen
      rec = gateFor(blockedScreen, 'blocked_recovery')
    }
    if (rec.action !== 'allow' || !rec.forceStaleBlocked) throw error
    forcedStaleBlocked = true
    effectiveSendOpts = { ...effectiveSendOpts, force: true }
    sendResult = await client.send(address, wireText, effectiveSendOpts)
  }

  const runEnsure = async (cur: HerdrSendResult): Promise<HerdrSendResult> => {
    if (
      opts?.skipEnsureSubmitted ||
      sendOpts?.force ||
      cur.started === true ||
      guardEngine === null ||
      isSlashCommand(wireText) ||
      !client.readScreen ||
      !canSendKeys
    )
      return cur
    const outcome = await ensureSubmitted(
      {
        readScreen,
        isBlocked: () => {
          const latest = findTerm()
          return Boolean(
            latest &&
              (latest.state !== 'live' ||
                (!forcedStaleBlocked && latest.status?.state === 'blocked')),
          )
        },
        pressEnter: async () =>
          client.attach
            ? void (await writeUnblocked(forcedStaleBlocked, (h) =>
                h.write('\r', h.automaticInput),
              ))
            : void (await client.keys!(address, ['enter'])),
        sleep,
      },
      wireText,
      {
        engine: guardEngine,
        settleMs: opts?.settleMs ?? (cur.started === false ? 0 : 1_500),
        tries: opts?.tries,
        watchMs: opts?.watchMs,
        pollMs: opts?.pollMs,
      },
    )
    return outcome.retried ? { ...cur, started: true } : cur
  }

  sendResult = await runEnsure(sendResult)
  if (piTracker && client.readScreen) {
    const pi = await checkPiPromptLanded(
      piTracker,
      sendResult.started,
      { readScreen, sleep, now },
      async () => {
        sendResult = await runEnsure(
          await client.send(address, wireText, effectiveSendOpts),
        )
        return sendResult
      },
      opts,
    )
    if (pi.dropped) throw new HerdrPromptNotSubmittedError(PI_DROPPED_MESSAGE)
    if (pi.resent) sendResult = { ...sendResult, started: true }
  }
  return sendResult
}
