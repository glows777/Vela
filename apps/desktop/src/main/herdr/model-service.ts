/**
 * Main-process Herdr model, reasoning-effort, and execution-mode control service.
 * Enforces per-terminal serialization, fail-closed screen verification, binding/PID/status/
 * empty-composer write gates, and delegates engine-specific apply loops to `model-apply.ts`.
 */

import type {
  HerdrModelChangeErrorCode,
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
  HerdrModelVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrAdapterCapabilities } from './adapters/capabilities.ts'
import {
  detectAdapterOpenModal,
  extractAdapterComposerBodyText,
  extractAttachFirstPaint,
  hasAdapterComposerAnchor,
  hasAdapterComposerDraft,
  parseAdapterModelScreen,
} from './adapters/fallback-model-dispatch.ts'
import { readAttachSnapshot } from './attach-snapshot.ts'
import type { HerdrClient } from './client.ts'
import {
  dismissClaudeLimitMenuForKeysClient,
  isClaudeLimitMenuOpen,
} from './limit-menu.ts'
import {
  executeEffortChange,
  executeModeChange,
  executeModelSwitch,
  type ModelApplyContext,
} from './model-apply.ts'
import {
  HerdrModelCatalog,
  type HerdrModelCatalogOptions,
} from './model-catalog.ts'
import {
  assembleHerdrModelState,
  checkIdleStatus,
  classifySendError,
  isLiveTerminal,
  isSupportedVia,
  type TranscriptModelMeta,
  unsupportedChangeHint,
  validateChangeTarget,
  validateGateTerminal,
} from './model-match.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { createKeyedLock } from './side-chat-io.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_CONFIRM_TIMEOUT_MS = 8_000
const DEFAULT_MODE_STEP_DELAY_MS = 150
const DEFAULT_MODE_STEP_POLL_MS = 1_000
const DEFAULT_STYLED_IDLE_MS = 45
const DEFAULT_STYLED_TIMEOUT_MS = 500

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls and whitespace in slash command arguments
const UNSAFE_TOKEN_RE = /[\s\x00-\x1f\x7f-\x9f]/

export type HerdrModelClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'machineExec'
> & {
  attach?: HerdrClient['attach']
}

export type HerdrModelControlServiceOptions = {
  client: HerdrModelClient
  readTranscriptMeta?: (
    address: string,
    opts?: { fresh?: boolean },
  ) => Promise<TranscriptModelMeta | null>
  catalog?: HerdrModelCatalog
  catalogOptions?: Omit<HerdrModelCatalogOptions, 'client'>
  pollIntervalMs?: number
  confirmTimeoutMs?: number
  modeStepDelayMs?: number
  modeStepPollMs?: number
  styledScreenIdleMs?: number
  styledScreenTimeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

function isSafeToken(value: string): boolean {
  return value.length > 0 && !UNSAFE_TOKEN_RE.test(value)
}

function fail(
  code: HerdrModelChangeErrorCode,
  message: string,
  state?: HerdrModelState,
): HerdrModelChangeResult {
  return { ok: false, code, message, ...(state ? { state } : {}) }
}

const DISPOSED_RESULT: HerdrModelChangeResult = fail(
  'failed',
  'Model control service has been disposed.',
)

export class HerdrModelControlService {
  private readonly client: HerdrModelClient
  private readonly readTranscriptMeta?: (
    address: string,
    opts?: { fresh?: boolean },
  ) => Promise<TranscriptModelMeta | null>
  private readonly catalog: HerdrModelCatalog
  private readonly lock = createKeyedLock()
  private readonly pollIntervalMs: number
  private readonly confirmTimeoutMs: number
  private readonly modeStepDelayMs: number
  private readonly modeStepPollMs: number
  private readonly styledScreenIdleMs: number
  private readonly styledScreenTimeoutMs: number
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly abortStyled = new Set<() => void>()
  private disposed = false

  constructor(options: HerdrModelControlServiceOptions) {
    this.client = options.client
    this.readTranscriptMeta = options.readTranscriptMeta
    this.catalog =
      options.catalog ??
      new HerdrModelCatalog({
        client: options.client,
        ...options.catalogOptions,
      })
    this.pollIntervalMs = Math.max(
      1,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    )
    this.confirmTimeoutMs = Math.max(
      10,
      options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS,
    )
    this.modeStepDelayMs = Math.max(
      0,
      options.modeStepDelayMs ?? DEFAULT_MODE_STEP_DELAY_MS,
    )
    this.modeStepPollMs = Math.max(
      10,
      options.modeStepPollMs ?? DEFAULT_MODE_STEP_POLL_MS,
    )
    this.styledScreenIdleMs = Math.max(
      5,
      options.styledScreenIdleMs ?? DEFAULT_STYLED_IDLE_MS,
    )
    this.styledScreenTimeoutMs = Math.max(
      20,
      options.styledScreenTimeoutMs ?? DEFAULT_STYLED_TIMEOUT_MS,
    )
    this.sleepFn =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.now = options.now ?? (() => Date.now())
  }

  async read(
    address: string,
    refresh = false,
  ): Promise<HerdrModelState | null> {
    if (this.disposed) return null
    const terminal = await this.resolveTerminal(address)
    if (!terminal || !isLiveTerminal(terminal)) return null
    const engine = detectTerminalEngine(toBindingTerminal(terminal))
    if (!isSupportedVia(engine)) return null
    return this.buildState(terminal, engine, {
      refresh,
      freshTranscript: refresh,
    })
  }

  async apply(input: HerdrModelChangeInput): Promise<HerdrModelChangeResult> {
    if (this.disposed) return DISPOSED_RESULT
    return this.lock(input.terminal, () => this.applyLocked(input))
  }

  dispose(): void {
    this.disposed = true
    for (const abort of this.abortStyled) abort()
    this.abortStyled.clear()
    this.catalog.clear()
  }

  private async resolveTerminal(
    address: string,
  ): Promise<HerdrTerminal | null> {
    const snap = this.client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
    if (snap) return snap
    try {
      return await this.client.get(address)
    } catch {
      return null
    }
  }

  private async safeReadScreen(address: string): Promise<string> {
    try {
      const res = await this.client.readScreen(address)
      return res.text
    } catch {
      return ''
    }
  }

  private async readScreenOrFail(
    address: string,
  ): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
    try {
      const res = await this.client.readScreen(address)
      if (!res.text.trim()) {
        return {
          ok: false,
          message: getMainTranslator()('main.herdr.model.screenEmpty'),
        }
      }
      return { ok: true, text: res.text }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        message: detail
          ? `Failed to read terminal screen: ${detail}`
          : 'Failed to read terminal screen before switching.',
      }
    }
  }

  private async safeReadTranscriptMeta(
    address: string,
    fresh = false,
  ): Promise<TranscriptModelMeta | null> {
    if (!this.readTranscriptMeta) return null
    try {
      return await this.readTranscriptMeta(address, { fresh })
    } catch {
      return null
    }
  }

  private async buildState(
    terminal: HerdrTerminal,
    via: HerdrModelVia,
    opts?: {
      refresh?: boolean
      freshTranscript?: boolean
      screen?: string
      overrideCurrent?: Partial<HerdrModelState['current']>
    },
  ): Promise<HerdrModelState> {
    const [catalogRes, screen, meta] = await Promise.all([
      this.catalog.get(terminal.machine, via, opts?.refresh ?? false),
      opts?.screen !== undefined
        ? Promise.resolve(opts.screen)
        : this.safeReadScreen(terminal.address),
      this.safeReadTranscriptMeta(
        terminal.address,
        opts?.freshTranscript ?? false,
      ),
    ])
    return assembleHerdrModelState({
      terminal,
      via,
      models: catalogRes.models,
      parsed: parseAdapterModelScreen(via, screen),
      meta,
      catalogError: catalogRes.error,
      overrideCurrent: opts?.overrideCurrent,
    })
  }

  /**
   * Capture a one-shot ANSI-styled screen snapshot via observe-only `terminal.attach`
   * so dim ghost suggestions (stripped by plain-text `terminal.read`) can be verified
   * without mistaking them for user-typed drafts. Fails closed (`null`) on any error.
   */
  private async readStyledScreen(
    terminal: HerdrTerminal,
  ): Promise<string | null> {
    if (this.disposed || typeof this.client.attach !== 'function') return null
    try {
      const snapshot = await readAttachSnapshot({
        attach: (request, handlers) => this.client.attach!(request, handlers),
        terminal,
        idleMs: this.styledScreenIdleMs,
        timeoutMs: this.styledScreenTimeoutMs,
        activeAborts: this.abortStyled,
        isStopped: () => this.disposed,
      })
      if (!snapshot) return null
      const paint = extractAttachFirstPaint(snapshot.text)
      // Fail closed if the byte cap truncated the first paint before a sync frame boundary.
      if (snapshot.reason === 'cap' && paint.length === snapshot.text.length) {
        return null
      }
      return paint.trim() ? paint : null
    } catch {
      return null
    }
  }

  private dismissClaudeLimitMenu(
    address: string,
    via: HerdrModelVia,
    screen: string,
  ) {
    return dismissClaudeLimitMenuForKeysClient({
      engine: via,
      address,
      initialScreen: screen,
      readScreen: async () => (await this.safeReadScreen(address)) || null,
      sendEsc: async () => {
        await this.client.keys(address, ['esc'])
      },
      sleep: (ms) => this.sleepFn(ms),
    })
  }

  private async fetchIdleGateTerminal(
    address: string,
    expectedBinding: string,
    fallbackState?: HerdrModelState,
    allowStaleBlocked = false,
  ): Promise<
    | { ok: true; live: HerdrTerminal; via: HerdrModelVia }
    | { ok: false; result: HerdrModelChangeResult }
  > {
    if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
    let live: HerdrTerminal
    try {
      live = await this.client.get(address)
    } catch {
      return {
        ok: false,
        result: fail('stale', 'Terminal is no longer available.'),
      }
    }
    if (this.disposed) return { ok: false, result: DISPOSED_RESULT }

    const gate = validateGateTerminal(live, expectedBinding)
    if (!gate.ok) {
      return { ok: false, result: fail(gate.code, gate.message, fallbackState) }
    }
    const statusErr = checkIdleStatus(live)
    if (
      statusErr &&
      !(
        allowStaleBlocked &&
        gate.via === 'claude' &&
        statusErr.code === 'blocked'
      )
    ) {
      return {
        ok: false,
        result: fail(statusErr.code, statusErr.message, fallbackState),
      }
    }
    return { ok: true, live, via: gate.via }
  }

  private async verifyLiveAndSafeScreen(
    address: string,
    expectedBinding: string,
    fallbackState?: HerdrModelState,
    allowStaleBlocked = false,
  ): Promise<
    | {
        ok: true
        live: HerdrTerminal
        via: HerdrModelVia
        screen: string
        forceSend?: boolean
      }
    | { ok: false; result: HerdrModelChangeResult }
  > {
    // Allow inspecting a blocked Claude screen first so usage-limit menus can be auto-dismissed via Esc.
    const initial = await this.fetchIdleGateTerminal(
      address,
      expectedBinding,
      fallbackState,
      true,
    )
    if (!initial.ok) return initial

    const readRes = await this.readScreenOrFail(address)
    if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
    if (!readRes.ok) {
      return {
        ok: false,
        result: fail('failed', readRes.message, fallbackState),
      }
    }

    let screenText = readRes.text
    let forceSend =
      allowStaleBlocked && initial.live.status?.state === 'blocked'
    let dismissedLimit = false
    if (initial.via === 'claude' && isClaudeLimitMenuOpen(screenText)) {
      const dismissed = await this.dismissClaudeLimitMenu(
        address,
        initial.via,
        screenText,
      )
      if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
      screenText = dismissed.screen
      if (dismissed.closed) {
        dismissedLimit = true
        forceSend = true
      }
    }

    if (
      !allowStaleBlocked &&
      !dismissedLimit &&
      initial.live.status?.state === 'blocked'
    ) {
      const blockedErr = checkIdleStatus(initial.live)
      return {
        ok: false,
        result: fail(
          blockedErr?.code ?? 'blocked',
          blockedErr?.message ??
            'Close the active prompt or dialog in Terminal before switching.',
          fallbackState,
        ),
      }
    }

    if (detectAdapterOpenModal(initial.via, screenText)) {
      return {
        ok: false,
        result: fail(
          'blocked',
          'Close the active prompt or dialog in Terminal before switching.',
          fallbackState,
        ),
      }
    }
    if (hasAdapterComposerDraft(initial.via, screenText)) {
      let styledBody: string | null = null
      if (!screenText.includes('\x1b')) {
        const styled = await this.readStyledScreen(initial.live)
        if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
        if (
          styled !== null &&
          !detectAdapterOpenModal(initial.via, styled) &&
          hasAdapterComposerAnchor(initial.via, styled) &&
          !hasAdapterComposerDraft(initial.via, styled)
        ) {
          styledBody = extractAdapterComposerBodyText(initial.via, styled)
        }
      }
      if (styledBody === null) {
        return {
          ok: false,
          result: fail(
            'draft_present',
            'Clear the unsent draft in Terminal before switching.',
            fallbackState,
          ),
        }
      }

      // Re-verify terminal state and screen after the async styled attach to prevent TOCTOU.
      const fresh = await this.fetchIdleGateTerminal(
        address,
        expectedBinding,
        fallbackState,
        forceSend,
      )
      if (!fresh.ok) return fresh
      const postRead = await this.readScreenOrFail(address)
      if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
      if (!postRead.ok) {
        return {
          ok: false,
          result: fail('failed', postRead.message, fallbackState),
        }
      }
      if (detectAdapterOpenModal(fresh.via, postRead.text)) {
        return {
          ok: false,
          result: fail(
            'blocked',
            'Close the active prompt or dialog in Terminal before switching.',
            fallbackState,
          ),
        }
      }
      if (!hasAdapterComposerAnchor(fresh.via, postRead.text)) {
        return {
          ok: false,
          result: fail(
            'blocked',
            'Could not verify an empty prompt box in Terminal; switch in Terminal instead.',
            fallbackState,
          ),
        }
      }
      if (
        hasAdapterComposerDraft(fresh.via, postRead.text) &&
        (fresh.via !== initial.via ||
          extractAdapterComposerBodyText(fresh.via, postRead.text) !==
            styledBody)
      ) {
        return {
          ok: false,
          result: fail(
            'draft_present',
            'Clear the unsent draft in Terminal before switching.',
            fallbackState,
          ),
        }
      }
      return {
        ok: true,
        live: fresh.live,
        via: fresh.via,
        screen: postRead.text,
        ...(forceSend ? { forceSend: true } : {}),
      }
    }
    if (!hasAdapterComposerAnchor(initial.via, screenText)) {
      return {
        ok: false,
        result: fail(
          'blocked',
          'Could not verify an empty prompt box in Terminal; switch in Terminal instead.',
          fallbackState,
        ),
      }
    }

    return {
      ok: true,
      live: initial.live,
      via: initial.via,
      screen: screenText,
      ...(forceSend ? { forceSend: true } : {}),
    }
  }

  private async sendSlashCommand(
    address: string,
    command: string,
    fallbackState: HerdrModelState,
    expectedBinding: string,
    liveStatus?: string | null,
    forceAfterLimitDismiss = false,
  ): Promise<HerdrModelChangeResult | null> {
    if (this.disposed) return DISPOSED_RESULT
    // herdr-core's `terminal.send` `if` guard only accepts `"idle" | "working"` and
    // rejects OSC 7501 `state=done` (agy, claude-code, vela after a finished turn).
    // When the terminal is `done`, re-verify the live idle gate immediately before
    // sending without `{ if: 'idle' }` (preserving herdr-core's blocked-dialog guard).
    let useIdleGuard = liveStatus !== 'done' && !forceAfterLimitDismiss
    if (liveStatus === 'done' && !forceAfterLimitDismiss) {
      const freshGate = await this.fetchIdleGateTerminal(
        address,
        expectedBinding,
        fallbackState,
      )
      if (!freshGate.ok) return freshGate.result
      useIdleGuard = freshGate.live.status?.state === 'idle'
    }
    try {
      await (forceAfterLimitDismiss
        ? this.client.send(address, command, { force: true })
        : useIdleGuard
          ? this.client.send(address, command, { if: 'idle' })
          : this.client.send(address, command))
      return null
    } catch (error) {
      if (this.disposed) return DISPOSED_RESULT
      const latest = await this.client.get(address).catch(() => null)
      const classified = classifySendError(error, latest)
      const freshState =
        !this.disposed && latest && isLiveTerminal(latest)
          ? await this.buildState(latest, fallbackState.via)
          : fallbackState
      return fail(classified.code, classified.message, freshState)
    }
  }

  private applyContext(forceAfterLimitDismiss = false): ModelApplyContext {
    return {
      client: this.client,
      isDisposed: () => this.disposed,
      disposedResult: DISPOSED_RESULT,
      pollIntervalMs: this.pollIntervalMs,
      confirmTimeoutMs: this.confirmTimeoutMs,
      modeStepDelayMs: this.modeStepDelayMs,
      modeStepPollMs: this.modeStepPollMs,
      sleep: (ms) => this.sleepFn(ms),
      now: () => this.now(),
      safeReadScreen: (address) => this.safeReadScreen(address),
      safeReadTranscriptMeta: (address, fresh) =>
        this.safeReadTranscriptMeta(address, fresh),
      buildState: (terminal, via, opts) => this.buildState(terminal, via, opts),
      sendSlashCommand: (
        address,
        command,
        fallbackState,
        expectedBinding,
        liveStatus,
      ) =>
        this.sendSlashCommand(
          address,
          command,
          fallbackState,
          expectedBinding,
          liveStatus,
          forceAfterLimitDismiss,
        ),
      verifyLiveAndSafeScreen: (address, expectedBinding, fallbackState) =>
        this.verifyLiveAndSafeScreen(
          address,
          expectedBinding,
          fallbackState,
          forceAfterLimitDismiss,
        ),
    }
  }

  private async applyLocked(
    input: HerdrModelChangeInput,
  ): Promise<HerdrModelChangeResult> {
    if (this.disposed) return DISPOSED_RESULT
    const targetVal =
      input.change.kind === 'model'
        ? input.change.model
        : input.change.kind === 'effort'
          ? input.change.effort
          : input.change.mode
    if (!isSafeToken(targetVal)) {
      return fail(
        'failed',
        'Invalid target value: whitespace and control characters are not allowed.',
      )
    }

    let live: HerdrTerminal
    try {
      live = await this.client.get(input.terminal)
    } catch {
      return fail('stale', 'Terminal is no longer available.')
    }
    if (this.disposed) return DISPOSED_RESULT

    const gate = validateGateTerminal(live, input.binding)
    if (!gate.ok) {
      const fresh = isLiveTerminal(live)
        ? await this.read(input.terminal)
        : null
      return fail(gate.code, gate.message, fresh ?? undefined)
    }
    const via = gate.via
    const viaCaps = getHerdrAdapterCapabilities(via)

    const earlyUnsupported = unsupportedChangeHint(
      viaCaps,
      via,
      input.change.kind,
    )
    if (earlyUnsupported) {
      const state = await this.buildState(live, via, { freshTranscript: true })
      return fail('unsupported', earlyUnsupported, state)
    }

    let dismissedClaudeLimit = false
    let preReadScreen: string | null = null
    const earlyStatusErr = checkIdleStatus(live)
    if (earlyStatusErr) {
      if (earlyStatusErr.code === 'blocked' && via === 'claude') {
        const blockedRead = await this.readScreenOrFail(input.terminal)
        if (this.disposed) return DISPOSED_RESULT
        if (blockedRead.ok && isClaudeLimitMenuOpen(blockedRead.text)) {
          const dismissed = await this.dismissClaudeLimitMenu(
            input.terminal,
            via,
            blockedRead.text,
          )
          if (this.disposed) return DISPOSED_RESULT
          if (dismissed.closed) {
            dismissedClaudeLimit = true
            preReadScreen = dismissed.screen
          }
        }
      }
      if (!dismissedClaudeLimit) {
        const state = await this.buildState(live, via)
        return fail(earlyStatusErr.code, earlyStatusErr.message, state)
      }
    }

    const initialRead =
      preReadScreen !== null
        ? { ok: true as const, text: preReadScreen }
        : await this.readScreenOrFail(input.terminal)
    if (this.disposed) return DISPOSED_RESULT
    if (!initialRead.ok) return fail('failed', initialRead.message)

    const initialState = await this.buildState(live, via, {
      screen: initialRead.text,
      freshTranscript: true,
    })
    if (this.disposed) return DISPOSED_RESULT

    if (
      (input.change.kind === 'model' &&
        initialState.current.model === input.change.model) ||
      (input.change.kind === 'effort' &&
        initialState.current.effort === input.change.effort.toLowerCase()) ||
      (input.change.kind === 'mode' &&
        initialState.current.mode === input.change.mode)
    ) {
      return { ok: true, applied: false, state: initialState }
    }

    if (
      via === 'claude' &&
      input.change.kind === 'mode' &&
      input.change.mode === 'bypassPermissions'
    ) {
      return fail(
        'unsupported',
        'Bypass permissions mode can only be enabled directly in Terminal.',
        initialState,
      )
    }

    const validationErr = validateChangeTarget(via, input.change, initialState)
    if (validationErr) {
      return fail(validationErr.code, validationErr.message, initialState)
    }

    // Re-verify live terminal AND re-read screen AFTER catalog/transcript awaits to close TOCTOU.
    const verified = await this.verifyLiveAndSafeScreen(
      input.terminal,
      input.binding,
      initialState,
      dismissedClaudeLimit,
    )
    if (!verified.ok) return verified.result

    const verifiedUnsupported = unsupportedChangeHint(
      getHerdrAdapterCapabilities(verified.via),
      verified.via,
      input.change.kind,
    )
    if (verifiedUnsupported) {
      return fail('unsupported', verifiedUnsupported, initialState)
    }

    const ctx = this.applyContext(
      dismissedClaudeLimit || verified.forceSend === true,
    )
    if (input.change.kind === 'mode') {
      return executeModeChange(
        ctx,
        verified.live,
        verified.via as Exclude<HerdrModelVia, 'pi' | 'vela'>,
        input.binding,
        input.change.mode,
        initialState,
      )
    }
    if (input.change.kind === 'effort') {
      return executeEffortChange(
        ctx,
        verified.live,
        verified.via as Exclude<HerdrModelVia, 'codex'>,
        input.binding,
        input.change.effort.toLowerCase(),
        verified.screen,
        initialState,
      )
    }
    return executeModelSwitch(
      ctx,
      verified.live,
      verified.via as Exclude<HerdrModelVia, 'codex'>,
      input.binding,
      input.change.model,
      verified.screen,
      initialState,
    )
  }
}
