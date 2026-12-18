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
  extractAttachFirstPaint,
  extractComposerBodyText,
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
const DEFAULT_STYLED_IDLE_MS = 45
const DEFAULT_STYLED_TIMEOUT_MS = 500
const STYLED_SCREEN_MAX_BYTES = 256 * 1024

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

  /**
   * Capture a one-shot ANSI-styled screen snapshot via observe-only `terminal.attach`
   * so dim ghost suggestions (stripped by plain-text `terminal.read`) can be verified
   * without mistaking them for user-typed drafts. Fails closed (`null`) on any error.
   */
  private async readStyledScreen(
    terminal: HerdrTerminal,
  ): Promise<string | null> {
    if (this.disposed || typeof this.client.attach !== 'function') return null
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    let unackedBytes = 0
    let hitByteCap = false
    let settleResolve: (() => void) | null = null
    let abortResolve: (() => void) | null = null
    let settled = false
    let aborted = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let hardTimer: ReturnType<typeof setTimeout> | undefined

    const finish = () => {
      if (settled) return
      settled = true
      this.abortStyled.delete(abort)
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
      if (hardTimer !== undefined) {
        clearTimeout(hardTimer)
        hardTimer = undefined
      }
      settleResolve?.()
    }
    const abort = () => {
      aborted = true
      abortResolve?.()
      finish()
    }
    this.abortStyled.add(abort)

    let handle: Awaited<ReturnType<HerdrClient['attach']>> | null = null
    try {
      const done = new Promise<void>((resolve) => {
        settleResolve = resolve
      })
      const abortedSignal = new Promise<void>((resolve) => {
        abortResolve = resolve
      })
      hardTimer = setTimeout(abort, this.styledScreenTimeoutMs)
      const attachPromise = this.client.attach(
        {
          terminal: terminal.address,
          cols: terminal.cols > 0 ? terminal.cols : 120,
          rows: terminal.rows > 0 ? terminal.rows : 40,
          observe: true,
          history: 0,
        },
        {
          onData: (data) => {
            if (settled || this.disposed) return
            const remaining = STYLED_SCREEN_MAX_BYTES - totalBytes
            if (remaining > 0) {
              const truncated = data.byteLength > remaining
              const slice = truncated ? data.subarray(0, remaining) : data
              chunks.push(slice)
              totalBytes += slice.byteLength
              if (truncated) hitByteCap = true
              if (handle) {
                handle.ack(data.byteLength)
              } else {
                unackedBytes += data.byteLength
              }
            }
            if (totalBytes >= STYLED_SCREEN_MAX_BYTES) {
              hitByteCap = true
              finish()
              return
            }
            if (idleTimer !== undefined) clearTimeout(idleTimer)
            idleTimer = setTimeout(finish, this.styledScreenIdleMs)
          },
          onClose: finish,
        },
      )
      const raced = await Promise.race([
        attachPromise.then(
          (attached) => ({ kind: 'attached' as const, handle: attached }),
          () => ({ kind: 'error' as const }),
        ),
        abortedSignal.then(() => ({ kind: 'aborted' as const })),
      ])
      if (raced.kind !== 'attached') {
        if (raced.kind === 'aborted') {
          void attachPromise.then(
            (late) => late.close().catch(() => {}),
            () => {},
          )
        }
        return null
      }
      handle = raced.handle
      if (this.disposed || aborted) {
        finish()
        return null
      }
      if (unackedBytes > 0) {
        handle.ack(unackedBytes)
        unackedBytes = 0
      }
      await done
      if (this.disposed || totalBytes === 0) return null
      const raw = Buffer.concat(chunks).toString('utf8')
      const paint = extractAttachFirstPaint(raw)
      // Fail closed if the byte cap truncated the first paint before a sync frame boundary.
      if (hitByteCap && paint.length === raw.length) return null
      return paint.trim() ? paint : null
    } catch {
      return null
    } finally {
      finish()
      await handle?.close().catch(() => {})
    }
  }
  private async fetchIdleGateTerminal(
    address: string,
    expectedBinding: string,
    fallbackState?: HerdrModelState,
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
    if (statusErr) {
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
  ): Promise<
    | { ok: true; live: HerdrTerminal; via: HerdrModelVia; screen: string }
    | { ok: false; result: HerdrModelChangeResult }
  > {
    const initial = await this.fetchIdleGateTerminal(
      address,
      expectedBinding,
      fallbackState,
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

    if (detectOpenModal(initial.via, readRes.text)) {
      return {
        ok: false,
        result: fail(
          'blocked',
          'Close the active prompt or dialog in Terminal before switching.',
          fallbackState,
        ),
      }
    }
    if (hasComposerDraft(initial.via, readRes.text)) {
      let styledBody: string | null = null
      if (!readRes.text.includes('\x1b')) {
        const styled = await this.readStyledScreen(initial.live)
        if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
        if (
          styled !== null &&
          !detectOpenModal(initial.via, styled) &&
          hasComposerAnchor(initial.via, styled) &&
          !hasComposerDraft(initial.via, styled)
        ) {
          styledBody = extractComposerBodyText(initial.via, styled)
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
      if (detectOpenModal(fresh.via, postRead.text)) {
        return {
          ok: false,
          result: fail(
            'blocked',
            'Close the active prompt or dialog in Terminal before switching.',
            fallbackState,
          ),
        }
      }
      if (!hasComposerAnchor(fresh.via, postRead.text)) {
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
        hasComposerDraft(fresh.via, postRead.text) &&
        (fresh.via !== initial.via ||
          extractComposerBodyText(fresh.via, postRead.text) !== styledBody)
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
      }
    }
    if (!hasComposerAnchor(initial.via, readRes.text)) {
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
      screen: readRes.text,
    }
  }

  private async sendSlashCommand(
    address: string,
    command: string,
    fallbackState: HerdrModelState,
    expectedBinding: string,
    liveStatus?: string | null,
  ): Promise<HerdrModelChangeResult | null> {
    if (this.disposed) return DISPOSED_RESULT
    // herdr-core's `terminal.send` `if` guard only accepts `"idle" | "working"` and
    // rejects OSC 7501 `state=done` (agy, claude-code, vela after a finished turn).
    // When the terminal is `done`, re-verify the live idle gate immediately before
    // sending without `{ if: 'idle' }` (preserving herdr-core's blocked-dialog guard).
    let useIdleGuard = liveStatus !== 'done'
    if (liveStatus === 'done') {
      const freshGate = await this.fetchIdleGateTerminal(
        address,
        expectedBinding,
        fallbackState,
      )
      if (!freshGate.ok) return freshGate.result
      useIdleGuard = freshGate.live.status?.state === 'idle'
    }
    try {
      await (useIdleGuard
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
        ),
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
    if ((via === 'pi' || via === 'vela') && input.change.kind === 'mode') {
      const state = await this.buildState(live, via, { freshTranscript: true })
      return fail(
        'unsupported',
        `${via} does not support permission modes.`,
        state,
      )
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
      if (verified.via === 'pi' || verified.via === 'vela') {
        return fail(
          'unsupported',
          `${verified.via} does not support permission modes.`,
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
        input.binding,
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
