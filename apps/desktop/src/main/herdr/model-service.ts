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
import type { HerdrClient } from './client.ts'
import {
  executeEffortChange,
  executeModeChange,
  executeModelSwitch,
  type ModelApplyContext,
} from './model-apply.ts'
import {
  CODEX_TERMINAL_HINT,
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
  validateChangeTarget,
  validateGateTerminal,
} from './model-match.ts'
import { parseModelScreen } from './model-screen.ts'
import {
  detectOpenModal,
  hasComposerAnchor,
  hasComposerDraft,
} from './model-screen-safety.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { createKeyedLock } from './side-chat-io.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_CONFIRM_TIMEOUT_MS = 8_000
const DEFAULT_MODE_STEP_DELAY_MS = 150
const DEFAULT_MODE_STEP_POLL_MS = 1_000

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls and whitespace in slash command arguments
const UNSAFE_TOKEN_RE = /[\s\x00-\x1f\x7f-\x9f]/

export type HerdrModelClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'machineExec'
>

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
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly now: () => number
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
          message:
            'Terminal screen is empty; cannot verify prompt safety before switching.',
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
      parsed: parseModelScreen(via, screen),
      meta,
      catalogError: catalogRes.error,
      overrideCurrent: opts?.overrideCurrent,
    })
  }

  private async verifyLiveAndSafeScreen(
    address: string,
    expectedBinding: string,
    fallbackState?: HerdrModelState,
  ): Promise<
    | { ok: true; live: HerdrTerminal; via: HerdrModelVia; screen: string }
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
    if (statusErr) {
      return {
        ok: false,
        result: fail(statusErr.code, statusErr.message, fallbackState),
      }
    }

    const readRes = await this.readScreenOrFail(address)
    if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
    if (!readRes.ok) {
      return {
        ok: false,
        result: fail('failed', readRes.message, fallbackState),
      }
    }

    if (detectOpenModal(gate.via, readRes.text)) {
      return {
        ok: false,
        result: fail(
          'blocked',
          'Close the active prompt or dialog in Terminal before switching.',
          fallbackState,
        ),
      }
    }
    if (hasComposerDraft(gate.via, readRes.text)) {
      return {
        ok: false,
        result: fail(
          'draft_present',
          'Clear the unsent draft in Terminal before switching.',
          fallbackState,
        ),
      }
    }
    if (!hasComposerAnchor(gate.via, readRes.text)) {
      return {
        ok: false,
        result: fail(
          'blocked',
          'Could not verify an empty prompt box in Terminal; switch in Terminal instead.',
          fallbackState,
        ),
      }
    }

    return { ok: true, live, via: gate.via, screen: readRes.text }
  }

  private async sendSlashCommand(
    address: string,
    command: string,
    fallbackState: HerdrModelState,
  ): Promise<HerdrModelChangeResult | null> {
    if (this.disposed) return DISPOSED_RESULT
    try {
      await this.client.send(address, command, { if: 'idle' })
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

  private applyContext(): ModelApplyContext {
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
      sendSlashCommand: (address, command, fallbackState) =>
        this.sendSlashCommand(address, command, fallbackState),
      verifyLiveAndSafeScreen: (address, expectedBinding, fallbackState) =>
        this.verifyLiveAndSafeScreen(address, expectedBinding, fallbackState),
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

    if (via === 'codex' && input.change.kind !== 'mode') {
      const state = await this.buildState(live, via, { freshTranscript: true })
      return fail('unsupported', CODEX_TERMINAL_HINT, state)
    }
    if (via === 'pi' && input.change.kind === 'mode') {
      const state = await this.buildState(live, via, { freshTranscript: true })
      return fail('unsupported', 'pi does not support permission modes.', state)
    }

    const earlyStatusErr = checkIdleStatus(live)
    if (earlyStatusErr) {
      const state = await this.buildState(live, via)
      return fail(earlyStatusErr.code, earlyStatusErr.message, state)
    }

    const initialRead = await this.readScreenOrFail(input.terminal)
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
    )
    if (!verified.ok) return verified.result

    const ctx = this.applyContext()
    if (input.change.kind === 'mode') {
      if (verified.via === 'pi') {
        return fail(
          'unsupported',
          'pi does not support permission modes.',
          initialState,
        )
      }
      return executeModeChange(
        ctx,
        verified.live,
        verified.via,
        input.binding,
        input.change.mode,
        initialState,
      )
    }
    if (verified.via === 'codex') {
      return fail('unsupported', CODEX_TERMINAL_HINT, initialState)
    }
    if (input.change.kind === 'effort') {
      return executeEffortChange(
        ctx,
        verified.live,
        verified.via,
        input.change.effort.toLowerCase(),
        verified.screen,
        initialState,
      )
    }
    return executeModelSwitch(
      ctx,
      verified.live,
      verified.via,
      input.binding,
      input.change.model,
      verified.screen,
      initialState,
    )
  }
}
