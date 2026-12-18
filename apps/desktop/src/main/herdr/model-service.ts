/**
 * Main-process Herdr model, reasoning-effort, and execution-mode control service.
 * Enforces per-terminal serialization, binding/PID/status/empty-composer write gates,
 * engine-specific slash/key switching, Claude switch-confirm auto-confirmation,
 * Pi unexpected-selector `Esc` bailout, and readback verification.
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
  matchesClaudeTarget,
  resolveAgyFromLabel,
  resolveClaudeModelId,
  resolvePiModelId,
  type TranscriptModelMeta,
  validateChangeTarget,
  validateGateTerminal,
} from './model-match.ts'
import {
  countClaudeSetEffortLines,
  countClaudeSetModelLines,
  detectOpenModal,
  detectPiModelSelector,
  hasComposerDraft,
  parseClaudeSwitchConfirmDialog,
  parseModelScreen,
} from './model-screen.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { createKeyedLock } from './side-chat-io.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_CONFIRM_TIMEOUT_MS = 8_000
const DEFAULT_MODE_STEP_DELAY_MS = 150
const DEFAULT_MODE_STEP_POLL_MS = 1_000
const MAX_MODE_CYCLE_STEPS = 5
const MAX_CODEX_MODE_STEPS = 3

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0 controls and whitespace in slash command arguments
const UNSAFE_TOKEN_RE = /[\s\x00-\x1f\x7f]/

export type HerdrModelClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'machineExec'
>

export type HerdrModelControlServiceOptions = {
  client: HerdrModelClient
  readTranscriptMeta?: (address: string) => Promise<TranscriptModelMeta | null>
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

export class HerdrModelControlService {
  private readonly client: HerdrModelClient
  private readonly readTranscriptMeta?: (
    address: string,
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
    return this.buildState(terminal, engine, { refresh })
  }

  async apply(input: HerdrModelChangeInput): Promise<HerdrModelChangeResult> {
    if (this.disposed) {
      return fail('failed', 'Model control service has been disposed.')
    }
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

  private async safeReadTranscriptMeta(
    address: string,
  ): Promise<TranscriptModelMeta | null> {
    if (!this.readTranscriptMeta) return null
    try {
      return await this.readTranscriptMeta(address)
    } catch {
      return null
    }
  }

  private async buildState(
    terminal: HerdrTerminal,
    via: HerdrModelVia,
    opts?: {
      refresh?: boolean
      screen?: string
      overrideCurrent?: Partial<HerdrModelState['current']>
    },
  ): Promise<HerdrModelState> {
    const [catalogRes, screen, meta] = await Promise.all([
      this.catalog.get(terminal.machine, via, opts?.refresh ?? false),
      opts?.screen !== undefined
        ? Promise.resolve(opts.screen)
        : this.safeReadScreen(terminal.address),
      this.safeReadTranscriptMeta(terminal.address),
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

  private async applyLocked(
    input: HerdrModelChangeInput,
  ): Promise<HerdrModelChangeResult> {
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

    const gate = validateGateTerminal(live, input.binding)
    if (!gate.ok) {
      const fresh = isLiveTerminal(live)
        ? await this.read(input.terminal)
        : null
      return fail(gate.code, gate.message, fresh ?? undefined)
    }
    const via = gate.via

    if (via === 'codex' && input.change.kind !== 'mode') {
      const state = await this.buildState(live, via)
      return fail('unsupported', CODEX_TERMINAL_HINT, state)
    }
    if (via === 'pi' && input.change.kind === 'mode') {
      const state = await this.buildState(live, via)
      return fail('unsupported', 'pi does not support permission modes.', state)
    }

    const initialScreen = await this.safeReadScreen(input.terminal)
    const initialState = await this.buildState(live, via, {
      screen: initialScreen,
    })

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

    const statusErr = checkIdleStatus(live)
    if (statusErr) return fail(statusErr.code, statusErr.message, initialState)

    if (detectOpenModal(via, initialScreen)) {
      return fail(
        'blocked',
        'Close the active prompt or dialog in Terminal before switching.',
        initialState,
      )
    }
    if (hasComposerDraft(via, initialScreen)) {
      return fail(
        'draft_present',
        'Clear the unsent draft in Terminal before switching.',
        initialState,
      )
    }

    // Re-check terminal live state and binding immediately before writing.
    let rechecked: HerdrTerminal
    try {
      rechecked = await this.client.get(input.terminal)
    } catch {
      return fail('stale', 'Terminal is no longer available.')
    }
    const recheckGate = validateGateTerminal(rechecked, input.binding)
    if (!recheckGate.ok) return fail(recheckGate.code, recheckGate.message)
    const recheckStatus = checkIdleStatus(rechecked)
    if (recheckStatus) {
      return fail(recheckStatus.code, recheckStatus.message, initialState)
    }

    if (input.change.kind === 'mode') {
      if (via === 'pi') {
        return fail(
          'unsupported',
          'pi does not support permission modes.',
          initialState,
        )
      }
      return this.applyModeChange(
        rechecked,
        via,
        input.binding,
        input.change.mode,
        initialState,
      )
    }
    if (via === 'codex') {
      return fail('unsupported', CODEX_TERMINAL_HINT, initialState)
    }
    if (input.change.kind === 'effort') {
      return this.applyEffortChange(
        rechecked,
        via,
        input.change.effort.toLowerCase(),
        initialScreen,
        initialState,
      )
    }
    return this.applyModelSwitch(
      rechecked,
      via,
      input.change.model,
      initialScreen,
      initialState,
    )
  }

  private async sendSlashCommand(
    address: string,
    command: string,
    fallbackState: HerdrModelState,
  ): Promise<HerdrModelChangeResult | null> {
    try {
      await this.client.send(address, command, { if: 'idle' })
      return null
    } catch (error) {
      const latest = await this.client.get(address).catch(() => null)
      const classified = classifySendError(error, latest)
      const freshState =
        latest && isLiveTerminal(latest)
          ? await this.buildState(latest, fallbackState.via)
          : fallbackState
      return fail(classified.code, classified.message, freshState)
    }
  }

  private async applyModelSwitch(
    terminal: HerdrTerminal,
    via: Exclude<HerdrModelVia, 'codex'>,
    targetModel: string,
    baselineScreen: string,
    initialState: HerdrModelState,
  ): Promise<HerdrModelChangeResult> {
    const targetChoice = initialState.models.find((m) => m.id === targetModel)
    const baselineCount =
      via === 'claude' ? countClaudeSetModelLines(baselineScreen) : 0
    const baselineText =
      via === 'claude'
        ? (parseModelScreen('claude', baselineScreen).setModelText ?? null)
        : null
    const baselineMeta =
      via === 'claude' || via === 'pi'
        ? await this.safeReadTranscriptMeta(terminal.address)
        : null
    const baselineMetaModel =
      via === 'claude'
        ? resolveClaudeModelId(baselineMeta?.model, initialState.models)
        : via === 'pi'
          ? resolvePiModelId(baselineMeta?.model, initialState.models)
          : null

    const sendErr = await this.sendSlashCommand(
      terminal.address,
      `/model ${targetModel}`,
      initialState,
    )
    if (sendErr) return sendErr

    let autoConfirmedClaude = false
    const deadline = this.now() + this.confirmTimeoutMs

    while (this.now() <= deadline && !this.disposed) {
      await this.sleepFn(this.pollIntervalMs)
      const screen = await this.safeReadScreen(terminal.address)

      if (via === 'claude') {
        const dialog = parseClaudeSwitchConfirmDialog(screen)
        if (dialog) {
          if (!autoConfirmedClaude) {
            if (
              !matchesClaudeTarget(
                dialog.confirmLabel,
                targetModel,
                targetChoice,
                initialState.models,
              )
            ) {
              await this.client.keys(terminal.address, ['esc']).catch(() => {})
              const fresh = await this.buildState(terminal, via)
              return fail(
                'failed',
                `Claude confirmation dialog targeted "${dialog.confirmLabel}" instead of "${targetChoice?.label ?? targetModel}".`,
                fresh,
              )
            }
            autoConfirmedClaude = true
            try {
              await this.client.keys(
                terminal.address,
                dialog.noSelected ? ['up', 'enter'] : ['enter'],
              )
            } catch (error) {
              const fresh = await this.buildState(terminal, via)
              return fail(
                'failed',
                error instanceof Error ? error.message : String(error),
                fresh,
              )
            }
          }
          continue
        }

        const parsed = parseModelScreen('claude', screen)
        const sawNew =
          Boolean(parsed.setModelText) &&
          (countClaudeSetModelLines(screen) > baselineCount ||
            parsed.setModelText !== baselineText) &&
          matchesClaudeTarget(
            parsed.setModelText,
            targetModel,
            targetChoice,
            initialState.models,
          )
        const meta = await this.safeReadTranscriptMeta(terminal.address)
        const metaMatched =
          baselineMetaModel !== targetModel &&
          resolveClaudeModelId(meta?.model, initialState.models) === targetModel
        if (sawNew || metaMatched) {
          const fresh = await this.buildState(terminal, via, {
            screen,
            overrideCurrent: { model: targetModel },
          })
          return { ok: true, applied: true, state: fresh }
        }
        continue
      }

      if (via === 'pi') {
        if (detectPiModelSelector(screen)) {
          await this.client.keys(terminal.address, ['esc']).catch(() => {})
          const fresh = await this.buildState(terminal, via)
          return fail(
            'failed',
            `pi opened its interactive model selector instead of switching directly to "${targetModel}".`,
            fresh,
          )
        }
        const parsed = parseModelScreen('pi', screen)
        const screenModel = resolvePiModelId(parsed.model, initialState.models)
        const meta = await this.safeReadTranscriptMeta(terminal.address)
        const metaModel = resolvePiModelId(meta?.model, initialState.models)
        const metaMatched =
          baselineMetaModel !== targetModel && metaModel === targetModel
        if (screenModel === targetModel || metaMatched) {
          const fresh = await this.buildState(terminal, via, {
            screen,
            overrideCurrent: { model: targetModel },
          })
          return { ok: true, applied: true, state: fresh }
        }
        continue
      }

      const parsed = parseModelScreen('agy', screen)
      const resolvedSlug = resolveAgyFromLabel(
        parsed.modelLabel,
        initialState.models,
      )
      if (
        resolvedSlug === targetModel ||
        (targetChoice &&
          parsed.modelLabel?.toLowerCase() === targetChoice.label.toLowerCase())
      ) {
        const fresh = await this.buildState(terminal, via, {
          screen,
          overrideCurrent: { model: targetModel },
        })
        return { ok: true, applied: true, state: fresh }
      }
    }

    const fresh = await this.buildState(terminal, via)
    return fail(
      'timeout',
      `Timed out waiting for ${via} to confirm switching to "${targetChoice?.label ?? targetModel}".`,
      fresh,
    )
  }

  private async applyEffortChange(
    terminal: HerdrTerminal,
    via: Exclude<HerdrModelVia, 'codex'>,
    targetEffort: string,
    baselineScreen: string,
    initialState: HerdrModelState,
  ): Promise<HerdrModelChangeResult> {
    const command =
      via === 'pi' ? `/thinking ${targetEffort}` : `/effort ${targetEffort}`
    const baselineCount =
      via === 'claude' ? countClaudeSetEffortLines(baselineScreen) : 0
    const baselineParsed = parseModelScreen(via, baselineScreen)
    const baselineText =
      via === 'claude' ? (baselineParsed.setEffortText ?? null) : null
    const baselineMeta =
      via === 'claude' || via === 'pi'
        ? await this.safeReadTranscriptMeta(terminal.address)
        : null
    const baselineMetaEffort = baselineMeta?.effort ?? null

    const sendErr = await this.sendSlashCommand(
      terminal.address,
      command,
      initialState,
    )
    if (sendErr) return sendErr

    const deadline = this.now() + this.confirmTimeoutMs
    while (this.now() <= deadline && !this.disposed) {
      await this.sleepFn(this.pollIntervalMs)
      const screen = await this.safeReadScreen(terminal.address)
      const parsed = parseModelScreen(via, screen)

      if (via === 'claude') {
        const sawNew =
          parsed.setEffortText === targetEffort &&
          (countClaudeSetEffortLines(screen) > baselineCount ||
            parsed.setEffortText !== baselineText)
        const meta = await this.safeReadTranscriptMeta(terminal.address)
        const metaChanged =
          baselineMetaEffort !== targetEffort && meta?.effort === targetEffort
        const footerChanged =
          baselineParsed.effort !== targetEffort &&
          parsed.effort === targetEffort
        if (sawNew || footerChanged || metaChanged) {
          const fresh = await this.buildState(terminal, via, {
            screen,
            overrideCurrent: { effort: targetEffort },
          })
          return { ok: true, applied: true, state: fresh }
        }
        continue
      }

      if (via === 'pi') {
        const meta = await this.safeReadTranscriptMeta(terminal.address)
        const metaChanged =
          baselineMetaEffort !== targetEffort && meta?.effort === targetEffort
        if (parsed.effort === targetEffort || metaChanged) {
          const fresh = await this.buildState(terminal, via, {
            screen,
            overrideCurrent: { effort: targetEffort },
          })
          return { ok: true, applied: true, state: fresh }
        }
        continue
      }

      if (parsed.effort === targetEffort) {
        const fresh = await this.buildState(terminal, via, {
          screen,
          overrideCurrent: { effort: targetEffort },
        })
        return { ok: true, applied: true, state: fresh }
      }
    }

    const fresh = await this.buildState(terminal, via)
    return fail(
      'timeout',
      `Timed out waiting for ${via} to confirm effort "${targetEffort}".`,
      fresh,
    )
  }

  private async applyModeChange(
    terminal: HerdrTerminal,
    via: Exclude<HerdrModelVia, 'pi'>,
    expectedBinding: string,
    targetMode: string,
    initialState: HerdrModelState,
  ): Promise<HerdrModelChangeResult> {
    if (via === 'codex' && targetMode === 'plan') {
      const sendErr = await this.sendSlashCommand(
        terminal.address,
        '/plan',
        initialState,
      )
      if (sendErr) return sendErr
      const deadline = this.now() + this.confirmTimeoutMs
      while (this.now() <= deadline && !this.disposed) {
        await this.sleepFn(this.pollIntervalMs)
        const screen = await this.safeReadScreen(terminal.address)
        if (detectOpenModal('codex', screen)) {
          const fresh = await this.buildState(terminal, via, { screen })
          return fail(
            'blocked',
            'Codex opened a prompt while switching to Plan mode.',
            fresh,
          )
        }
        if (parseModelScreen('codex', screen).mode === 'plan') {
          const fresh = await this.buildState(terminal, via, {
            screen,
            overrideCurrent: { mode: 'plan' },
          })
          return { ok: true, applied: true, state: fresh }
        }
      }
      const fresh = await this.buildState(terminal, via)
      return fail(
        'timeout',
        'Timed out waiting for Codex to enter Plan mode.',
        fresh,
      )
    }

    const maxSteps =
      via === 'codex' ? MAX_CODEX_MODE_STEPS : MAX_MODE_CYCLE_STEPS
    const seenModes = new Set<string>()
    let prevMode = initialState.current.mode
    if (prevMode) seenModes.add(prevMode)

    for (let step = 0; step < maxSteps && !this.disposed; step++) {
      const live = await this.client.get(terminal.address).catch(() => null)
      if (!live) return fail('stale', 'Terminal is no longer available.')
      const gate = validateGateTerminal(live, expectedBinding)
      if (!gate.ok) return fail(gate.code, gate.message)
      const statusErr = checkIdleStatus(live)
      if (statusErr) return fail(statusErr.code, statusErr.message)

      try {
        await this.client.keys(terminal.address, ['shift+tab'])
      } catch (error) {
        const fresh = await this.buildState(live, via)
        return fail(
          'failed',
          error instanceof Error ? error.message : String(error),
          fresh,
        )
      }

      if (this.modeStepDelayMs > 0) await this.sleepFn(this.modeStepDelayMs)
      const stepDeadline = this.now() + this.modeStepPollMs
      let screen = ''
      let nextMode: string | null = prevMode

      while (!this.disposed) {
        screen = await this.safeReadScreen(terminal.address)
        if (detectOpenModal(via, screen)) {
          const fresh = await this.buildState(live, via, { screen })
          return fail(
            'blocked',
            `Aborted mode cycle because ${via} opened an interactive prompt.`,
            fresh,
          )
        }
        nextMode = parseModelScreen(via, screen).mode
        if (nextMode !== null && nextMode !== prevMode) break
        if (this.now() >= stepDeadline) break
        await this.sleepFn(this.pollIntervalMs)
      }

      if (nextMode === targetMode) {
        const fresh = await this.buildState(live, via, {
          screen,
          overrideCurrent: { mode: targetMode },
        })
        return { ok: true, applied: true, state: fresh }
      }
      if (nextMode !== null && nextMode !== prevMode) {
        if (seenModes.has(nextMode)) {
          const fresh = await this.buildState(live, via, { screen })
          return fail(
            'unsupported',
            `Mode "${targetMode}" is not available in this ${via} session's mode cycle.`,
            fresh,
          )
        }
        seenModes.add(nextMode)
        prevMode = nextMode
      }
    }

    const fresh = await this.buildState(terminal, via)
    return fail(
      'timeout',
      `Could not reach mode "${targetMode}" for ${via} within ${maxSteps} cycle steps.`,
      fresh,
    )
  }
}
