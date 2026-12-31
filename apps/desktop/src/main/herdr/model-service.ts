/**
 * Main-process Herdr model, reasoning-effort, and execution-mode control service.
 * Enforces per-terminal serialization, fail-closed screen verification, binding/PID/status/
 * empty-composer write gates, and delegates engine policies to `HerdrEngineAdapter.model`.
 */

import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
  HerdrModelVia,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import {
  detectAdapterOpenModal,
  extractAdapterComposerBodyText,
  extractAttachFirstPaint,
  hasAdapterComposerAnchor,
  hasAdapterComposerDraft,
  parseAdapterModelScreen,
} from './adapters/fallback-model-dispatch.ts'
import { requireHerdrEngineAdapter } from './adapters/registry.ts'
import { readAttachSnapshot } from './attach-snapshot.ts'
import type { HerdrClient } from './client.ts'
import {
  dismissClaudeLimitMenuForKeysClient,
  isClaudeLimitMenuOpen,
} from './limit-menu.ts'
import {
  MODEL_DISPOSED_RESULT as DISPOSED_RESULT,
  executeModeChange,
  executeSlashChange,
  modelChangeFail as fail,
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls and whitespace in slash command arguments
const UNSAFE_TOKEN_RE = /[\s\x00-\x1f\x7f-\x9f]/
const MODAL_OPEN_MSG =
  'Close the active prompt or dialog in Terminal before switching.'
const DRAFT_PRESENT_MSG = 'Clear the unsent draft in Terminal before switching.'

export type HerdrModelClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'readScreen' | 'send' | 'keys' | 'machineExec'
> & { attach?: HerdrClient['attach'] }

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

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.()
  })

function checkModalOrMissingAnchor(
  via: HerdrModelVia,
  screenText: string,
  fallbackState?: HerdrModelState,
): HerdrModelChangeResult | null {
  if (detectAdapterOpenModal(via, screenText)) {
    return fail('blocked', MODAL_OPEN_MSG, fallbackState)
  }
  return hasAdapterComposerAnchor(via, screenText)
    ? null
    : fail(
        'blocked',
        'Could not verify an empty prompt box in Terminal; switch in Terminal instead.',
        fallbackState,
      )
}

export class HerdrModelControlService {
  private readonly opts: HerdrModelControlServiceOptions
  private readonly catalog: HerdrModelCatalog
  private readonly lock = createKeyedLock()
  private readonly abortStyled = new Set<() => void>()
  private disposed = false

  constructor(options: HerdrModelControlServiceOptions) {
    this.opts = options
    this.catalog =
      options.catalog ??
      new HerdrModelCatalog({
        client: options.client,
        ...options.catalogOptions,
      })
  }

  private sleep(ms: number): Promise<void> {
    return (this.opts.sleep ?? defaultSleep)(ms)
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  async read(
    address: string,
    refresh = false,
  ): Promise<HerdrModelState | null> {
    if (this.disposed) return null
    const terminal =
      this.opts.client
        .getSnapshot()
        .terminals.find((t) => t.address === address) ??
      (await this.opts.client.get(address).catch(() => null))
    if (!terminal || !isLiveTerminal(terminal)) return null
    const engine = detectTerminalEngine(toBindingTerminal(terminal))
    return isSupportedVia(engine)
      ? this.buildState(terminal, engine, { refresh, freshTranscript: refresh })
      : null
  }

  async apply(input: HerdrModelChangeInput): Promise<HerdrModelChangeResult> {
    return this.disposed
      ? DISPOSED_RESULT
      : this.lock(input.terminal, () => this.applyLocked(input))
  }

  dispose(): void {
    this.disposed = true
    for (const abort of this.abortStyled) abort()
    this.abortStyled.clear()
    this.catalog.clear()
  }

  private safeReadScreen(address: string): Promise<string> {
    return this.opts.client
      .readScreen(address)
      .then((r) => r.text)
      .catch(() => '')
  }

  private async readLiveScreen(
    address: string,
    fallbackState?: HerdrModelState,
  ): Promise<
    { ok: true; text: string } | { ok: false; result: HerdrModelChangeResult }
  > {
    try {
      const res = await this.opts.client.readScreen(address)
      if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
      return res.text.trim()
        ? { ok: true, text: res.text }
        : {
            ok: false,
            result: fail(
              'failed',
              getMainTranslator()('main.herdr.model.screenEmpty'),
              fallbackState,
            ),
          }
    } catch (error) {
      if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        result: fail(
          'failed',
          detail
            ? `Failed to read terminal screen: ${detail}`
            : 'Failed to read terminal screen before switching.',
          fallbackState,
        ),
      }
    }
  }

  private safeReadTranscriptMeta(
    address: string,
    fresh = false,
  ): Promise<TranscriptModelMeta | null> {
    return this.opts.readTranscriptMeta
      ? this.opts.readTranscriptMeta(address, { fresh }).catch(() => null)
      : Promise.resolve(null)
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
      activeConfigModel: catalogRes.activeConfigModel,
      catalogError: catalogRes.error,
      overrideCurrent: opts?.overrideCurrent,
    })
  }

  private async readStyledScreen(
    terminal: HerdrTerminal,
  ): Promise<string | null> {
    if (this.disposed || typeof this.opts.client.attach !== 'function') {
      return null
    }
    try {
      const snapshot = await readAttachSnapshot({
        attach: (req, handlers) => this.opts.client.attach!(req, handlers),
        terminal,
        idleMs: Math.max(5, this.opts.styledScreenIdleMs ?? 45),
        timeoutMs: Math.max(20, this.opts.styledScreenTimeoutMs ?? 500),
        activeAborts: this.abortStyled,
        isStopped: () => this.disposed,
      })
      if (!snapshot) return null
      const paint = extractAttachFirstPaint(snapshot.text)
      return snapshot.reason === 'cap' && paint.length === snapshot.text.length
        ? null
        : paint.trim() || null
    } catch {
      return null
    }
  }

  private async tryDismissLimitMenu(
    address: string,
    via: HerdrModelVia,
    screen: string,
  ): Promise<{ screen: string; closed: boolean }> {
    if (
      !requireHerdrEngineAdapter(via).model.autoDismissLimitMenu ||
      !isClaudeLimitMenuOpen(screen)
    ) {
      return { screen, closed: false }
    }
    const dismissed = await dismissClaudeLimitMenuForKeysClient({
      engine: via,
      address,
      initialScreen: screen,
      readScreen: async () => (await this.safeReadScreen(address)) || null,
      sendEsc: async () => {
        await this.opts.client.keys(address, ['esc'])
      },
      sleep: (ms) => this.sleep(ms),
    })
    return { screen: dismissed.screen, closed: dismissed.closed }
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
    const live = await this.opts.client.get(address).catch(() => null)
    if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
    if (!live) {
      return {
        ok: false,
        result: fail('stale', 'Terminal is no longer available.'),
      }
    }
    const gate = validateGateTerminal(live, expectedBinding)
    if (!gate.ok) {
      return { ok: false, result: fail(gate.code, gate.message, fallbackState) }
    }
    const statusErr = checkIdleStatus(live)
    const canInspectBlocked =
      allowStaleBlocked &&
      statusErr?.code === 'blocked' &&
      requireHerdrEngineAdapter(gate.via).model.autoDismissLimitMenu
    return statusErr && !canInspectBlocked
      ? {
          ok: false,
          result: fail(statusErr.code, statusErr.message, fallbackState),
        }
      : { ok: true, live, via: gate.via }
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
    const initial = await this.fetchIdleGateTerminal(
      address,
      expectedBinding,
      fallbackState,
      true,
    )
    if (!initial.ok) return initial

    const readRes = await this.readLiveScreen(address, fallbackState)
    if (!readRes.ok) return readRes

    const limitDismissed = await this.tryDismissLimitMenu(
      address,
      initial.via,
      readRes.text,
    )
    if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
    const screenText = limitDismissed.screen
    const forceSend =
      limitDismissed.closed ||
      (allowStaleBlocked && initial.live.status?.state === 'blocked')

    if (
      !allowStaleBlocked &&
      !limitDismissed.closed &&
      initial.live.status?.state === 'blocked'
    ) {
      const blockedErr = checkIdleStatus(initial.live)
      return {
        ok: false,
        result: fail(
          blockedErr?.code ?? 'blocked',
          blockedErr?.message ?? MODAL_OPEN_MSG,
          fallbackState,
        ),
      }
    }

    if (hasAdapterComposerDraft(initial.via, screenText)) {
      if (detectAdapterOpenModal(initial.via, screenText)) {
        return {
          ok: false,
          result: fail('blocked', MODAL_OPEN_MSG, fallbackState),
        }
      }
      const styled = !screenText.includes('\x1b')
        ? await this.readStyledScreen(initial.live)
        : null
      if (this.disposed) return { ok: false, result: DISPOSED_RESULT }
      const styledBody =
        styled !== null &&
        !detectAdapterOpenModal(initial.via, styled) &&
        hasAdapterComposerAnchor(initial.via, styled) &&
        !hasAdapterComposerDraft(initial.via, styled)
          ? extractAdapterComposerBodyText(initial.via, styled)
          : null
      if (styledBody === null) {
        return {
          ok: false,
          result: fail('draft_present', DRAFT_PRESENT_MSG, fallbackState),
        }
      }
      const fresh = await this.fetchIdleGateTerminal(
        address,
        expectedBinding,
        fallbackState,
        forceSend,
      )
      if (!fresh.ok) return fresh
      const postRead = await this.readLiveScreen(address, fallbackState)
      if (!postRead.ok) return postRead
      const postErr = checkModalOrMissingAnchor(
        fresh.via,
        postRead.text,
        fallbackState,
      )
      if (postErr) return { ok: false, result: postErr }
      if (
        hasAdapterComposerDraft(fresh.via, postRead.text) &&
        (fresh.via !== initial.via ||
          extractAdapterComposerBodyText(fresh.via, postRead.text) !==
            styledBody)
      ) {
        return {
          ok: false,
          result: fail('draft_present', DRAFT_PRESENT_MSG, fallbackState),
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

    const screenErr = checkModalOrMissingAnchor(
      initial.via,
      screenText,
      fallbackState,
    )
    return screenErr
      ? { ok: false, result: screenErr }
      : {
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
      await this.opts.client.send(
        address,
        command,
        forceAfterLimitDismiss
          ? { force: true }
          : useIdleGuard
            ? { if: 'idle' }
            : undefined,
      )
      return null
    } catch (error) {
      if (this.disposed) return DISPOSED_RESULT
      const latest = await this.opts.client.get(address).catch(() => null)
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
      client: this.opts.client,
      isDisposed: () => this.disposed,
      pollIntervalMs: Math.max(1, this.opts.pollIntervalMs ?? 250),
      confirmTimeoutMs: Math.max(10, this.opts.confirmTimeoutMs ?? 8_000),
      modeStepDelayMs: Math.max(0, this.opts.modeStepDelayMs ?? 150),
      modeStepPollMs: Math.max(10, this.opts.modeStepPollMs ?? 1_000),
      sleep: (ms) => this.sleep(ms),
      now: () => this.now(),
      safeReadTranscriptMeta: (a, f) => this.safeReadTranscriptMeta(a, f),
      buildState: (t, v, o) => this.buildState(t, v, o),
      sendSlashCommand: (a, c, f, b, s) =>
        this.sendSlashCommand(a, c, f, b, s, forceAfterLimitDismiss),
      verifyLiveAndSafeScreen: (a, b, f) =>
        this.verifyLiveAndSafeScreen(a, b, f, forceAfterLimitDismiss),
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
    if (!targetVal || UNSAFE_TOKEN_RE.test(targetVal)) {
      return fail(
        'failed',
        'Invalid target value: whitespace and control characters are not allowed.',
      )
    }

    const live = await this.opts.client.get(input.terminal).catch(() => null)
    if (this.disposed) return DISPOSED_RESULT
    if (!live) return fail('stale', 'Terminal is no longer available.')

    const gate = validateGateTerminal(live, input.binding)
    if (!gate.ok) {
      const fresh = isLiveTerminal(live)
        ? await this.read(input.terminal)
        : null
      return fail(gate.code, gate.message, fresh ?? undefined)
    }
    const via = gate.via
    const adapter = requireHerdrEngineAdapter(via)

    const earlyUnsupported = unsupportedChangeHint(
      adapter.capabilities,
      via,
      input.change.kind,
    )
    if (earlyUnsupported) {
      return fail(
        'unsupported',
        earlyUnsupported,
        await this.buildState(live, via, { freshTranscript: true }),
      )
    }

    let dismissedLimit = false
    let preReadScreen: string | null = null
    const earlyStatusErr = checkIdleStatus(live)
    if (earlyStatusErr) {
      if (
        earlyStatusErr.code === 'blocked' &&
        adapter.model.autoDismissLimitMenu
      ) {
        const blockedRead = await this.readLiveScreen(input.terminal)
        if (this.disposed) return DISPOSED_RESULT
        if (blockedRead.ok) {
          const dismissed = await this.tryDismissLimitMenu(
            input.terminal,
            via,
            blockedRead.text,
          )
          if (this.disposed) return DISPOSED_RESULT
          if (dismissed.closed) {
            dismissedLimit = true
            preReadScreen = dismissed.screen
          }
        }
      }
      if (!dismissedLimit) {
        return fail(
          earlyStatusErr.code,
          earlyStatusErr.message,
          await this.buildState(live, via),
        )
      }
    }

    let initialScreen = preReadScreen
    if (initialScreen === null) {
      const screenRes = await this.readLiveScreen(input.terminal)
      if (!screenRes.ok) return screenRes.result
      initialScreen = screenRes.text
    }

    const initialState = await this.buildState(live, via, {
      screen: initialScreen,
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

    if (input.change.kind === 'mode') {
      const targetMode = input.change.mode
      const terminalOnly = adapter.model.modes.find(
        (m) => m.id === targetMode,
      )?.terminalOnlyReason
      if (terminalOnly) return fail('unsupported', terminalOnly, initialState)
    }

    const validationErr = validateChangeTarget(via, input.change, initialState)
    if (validationErr) {
      return fail(validationErr.code, validationErr.message, initialState)
    }

    const verified = await this.verifyLiveAndSafeScreen(
      input.terminal,
      input.binding,
      initialState,
      dismissedLimit,
    )
    if (!verified.ok) return verified.result

    const verifiedUnsupported = unsupportedChangeHint(
      requireHerdrEngineAdapter(verified.via).capabilities,
      verified.via,
      input.change.kind,
    )
    if (verifiedUnsupported) {
      return fail('unsupported', verifiedUnsupported, initialState)
    }

    const ctx = this.applyContext(dismissedLimit || verified.forceSend === true)
    if (input.change.kind === 'mode') {
      return executeModeChange(
        ctx,
        verified.live,
        verified.via,
        input.binding,
        input.change.mode,
        initialState,
      )
    }
    return executeSlashChange(
      ctx,
      verified.live,
      verified.via,
      input.binding,
      input.change.kind,
      input.change.kind === 'effort'
        ? input.change.effort.toLowerCase()
        : input.change.model,
      verified.screen,
      initialState,
    )
  }
}
