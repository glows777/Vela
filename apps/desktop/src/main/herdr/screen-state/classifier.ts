/**
 * Unified, per-(address, rawScreen) memoized terminal screen-state classifier.
 *
 * Computes a typed discriminated union `TerminalScreenState` plus underlying
 * frame facts in a single ANSI-stripped pass so startup readiness, submit
 * delivery, approval polling, false-blocked arbitration, snooze detection,
 * native queue withdrawal, and shell resting never duplicate or diverge on
 * screen heuristics.
 */

import type { HerdrTerminal } from '../../../shared/herdr.ts'
import { inputBoxShowsLines } from '../live-input-box.ts'
import { parseScreenRateLimitPrepared } from '../snooze-parse.ts'
import {
  isPlaceholderForEngine,
  matchesComposerHeldText,
} from '../submit-composer-extract.ts'
import {
  detectBlockingDialogOn,
  detectDismissibleOverlayOn,
  ENGINE_SCREEN_RULES,
  extractComposerForPrepared,
  isAgyInputBoxOn,
  isAgyModelGoBackOn,
  isClaudeLimitMenuOn,
  isClaudeSigningInOn,
  isCodexGoalPromptOn,
  isCodexHeldElsewhereOn,
  isCodexSigningInOn,
  isPiRetryingOn,
  waitsOnPersonOn,
} from './engine-rules.ts'
import { clearPreparedScreenCache, prepareScreen } from './prepared.ts'
import {
  isPickerOpenOn,
  isPiDismissiblePickerOn,
  isScreenDialogOn,
} from './rules.ts'
import {
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  type ScreenEngine,
  type TerminalScreenClassification,
  type TerminalScreenFacts,
  type TerminalScreenRateLimit,
  type TerminalScreenState,
} from './types.ts'

export type ClassifyTerminalScreenInput = {
  screen: string
  engine?: string | null
  terminal?: Pick<
    HerdrTerminal,
    'address' | 'engine' | 'status' | 'foreground' | 'argv'
  > | null
  address?: string
  nowMs?: number
}

const MAX_CLASSIFICATION_CACHE_ENTRIES = 128
const classificationCache = new Map<string, TerminalScreenClassification>()

const TEST_RESET_HOOKS_KEY = Symbol.for('vela.test.afterEachResetHooks')
const testResetHooks = (
  globalThis as Record<symbol, Set<() => void> | undefined>
)[TEST_RESET_HOOKS_KEY]
testResetHooks?.add(() => {
  classificationCache.clear()
})

export function clearScreenClassifierCache(): void {
  classificationCache.clear()
  clearPreparedScreenCache()
}

function resolveEngineFromInput(
  input: ClassifyTerminalScreenInput,
): ScreenEngine {
  if (input.engine !== undefined && input.engine !== null) {
    const explicit = normalizeScreenEngine(input.engine)
    if (explicit !== 'unknown') return explicit
  }
  return resolveTerminalScreenEngine(input.terminal)
}

function computeDraft(
  engine: ScreenEngine,
  composer: TerminalScreenFacts['composer'],
  blockedOrModal: boolean,
): string {
  if (blockedOrModal || !composer?.text || composer.dimmed) return ''
  const targetEngine =
    engine === 'claude' ||
    engine === 'codex' ||
    engine === 'pi' ||
    engine === 'grok'
      ? engine
      : composer.engine
  if (isPlaceholderForEngine(composer.text, targetEngine)) return ''
  return composer.text
}

function classifyUncached(
  input: ClassifyTerminalScreenInput,
  engine: ScreenEngine,
  address: string | undefined,
): TerminalScreenClassification {
  const prepared = prepareScreen(input.screen)
  const rule = ENGINE_SCREEN_RULES[engine]
  const statusState = input.terminal?.status?.state ?? ''

  if (prepared.nonEmptyOwn.length === 0) {
    const emptyState: TerminalScreenState =
      engine === 'shell'
        ? { kind: 'shell_idle', engine: 'shell', hasComposer: false }
        : { kind: 'booting', engine, hasComposer: false }
    return {
      state: emptyState,
      engine,
      ...(address ? { address } : {}),
      facts: {
        inputBoxVisible: false,
        agyInputBoxVisible: false,
        composer: null,
        draft: '',
        waitsOnPerson: false,
        pickerOpen: false,
        blockedOrModal: false,
        piDismissiblePickerOpen: false,
        screenDialog: false,
        agyModelGoBack: false,
        claudeLimitMenuOpen: false,
        claudeSigningIn: false,
        codexSigningIn: false,
        codexHeldElsewhere: false,
        codexGoalPromptOpen: false,
        piRetrying: false,
        rateLimit: null,
        blockingDialogKind: null,
        blockingReason: null,
      },
    }
  }

  const agyInputBoxVisible = isAgyInputBoxOn(prepared)
  const inputBoxVisible = rule.allowBorderlessCodexBox
    ? inputBoxShowsLines(prepared.ownRows, { allowBorderlessCodex: true })
    : agyInputBoxVisible

  const claudeSigningIn =
    (engine === 'claude' || engine === 'unknown') &&
    isClaudeSigningInOn(prepared)
  const codexSigningIn =
    (engine === 'codex' || engine === 'unknown') && isCodexSigningInOn(prepared)
  const codexHeldElsewhere = isCodexHeldElsewhereOn(prepared)
  const codexGoalPromptOpen = isCodexGoalPromptOn(prepared)
  const agyModelGoBack = isAgyModelGoBackOn(prepared)
  const screenDialog = isScreenDialogOn(prepared)
  const waitsOnPerson = waitsOnPersonOn(prepared, engine)
  const pickerOpen = isPickerOpenOn(prepared)
  const piDismissiblePickerOpen = isPiDismissiblePickerOn(
    prepared,
    pickerOpen,
    waitsOnPerson,
  )
  const claudeLimitMenuOpen = isClaudeLimitMenuOn(prepared)
  const piRetrying = isPiRetryingOn(prepared)

  const blockedOrModal = waitsOnPerson || pickerOpen || codexGoalPromptOpen

  const composer = extractComposerForPrepared(prepared, engine, blockedOrModal)
  const draft = computeDraft(engine, composer, blockedOrModal)

  const rateLimit: TerminalScreenRateLimit | null =
    parseScreenRateLimitPrepared(
      prepared,
      input.nowMs ?? Date.now(),
      claudeLimitMenuOpen,
    )

  const overlay = detectDismissibleOverlayOn(prepared, engine, {
    claudeLimitMenuOpen,
    codexHeldElsewhere,
    codexGoalPromptOpen,
    agyModelGoBack,
    piDismissiblePickerOpen,
  })

  const blocking = overlay
    ? null
    : detectBlockingDialogOn(prepared, engine, {
        claudeSigningIn,
        codexSigningIn,
        pickerOpen,
        screenDialog,
      })

  const hasComposer =
    engine === 'agy'
      ? agyInputBoxVisible
      : engine === 'pi' || engine === 'vela'
        ? composer !== null
        : inputBoxVisible || composer !== null

  let state: TerminalScreenState
  if (overlay) {
    state = {
      kind: 'dismissible_overlay',
      engine: overlay.effectiveEngine,
      overlayKind: overlay.overlayKind,
      dismissKey: overlay.dismissKey,
      reason: overlay.reason,
      hasComposer,
      ...(overlay.overlayKind === 'claude_limit_menu' && rateLimit
        ? { rateLimit }
        : {}),
    }
  } else if (blocking) {
    state = {
      kind: 'modal_blocking',
      engine: blocking.effectiveEngine,
      dialogKind: blocking.dialogKind,
      reason: blocking.reason,
      hasComposer: false,
    }
  } else if (rateLimit) {
    state = {
      kind: 'rate_limited',
      engine,
      rateLimit,
      hasComposer,
      inputBoxVisible,
      composer,
      draft,
    }
  } else if (engine === 'shell') {
    state = { kind: 'shell_idle', engine: 'shell', hasComposer: false }
  } else {
    const workSignal =
      rule.detectWorkingSignal(prepared) ??
      (statusState === 'working' ? 'status_working' : null)
    if (
      workSignal &&
      (hasComposer ||
        statusState === 'working' ||
        workSignal === 'interrupt_hint' ||
        workSignal === 'retrying')
    ) {
      state = {
        kind: 'working',
        engine,
        hasComposer,
        composer,
        draft,
        inputBoxVisible,
        piRetrying,
        workSignal,
      }
    } else if (hasComposer) {
      state = {
        kind: 'ready_for_input',
        engine,
        hasComposer: true,
        composer,
        draft,
        inputBoxVisible,
        piRetrying: false,
      }
    } else {
      state = { kind: 'booting', engine, hasComposer: false }
    }
  }

  return {
    state,
    engine,
    ...(address ? { address } : {}),
    facts: {
      inputBoxVisible,
      agyInputBoxVisible,
      composer,
      draft,
      waitsOnPerson,
      pickerOpen,
      blockedOrModal,
      piDismissiblePickerOpen,
      screenDialog,
      agyModelGoBack,
      claudeLimitMenuOpen,
      claudeSigningIn,
      codexSigningIn,
      codexHeldElsewhere,
      codexGoalPromptOpen,
      piRetrying,
      rateLimit,
      blockingDialogKind: blocking?.dialogKind ?? null,
      blockingReason: blocking?.reason ?? null,
    },
  }
}

/**
 * Inspects a terminal screen frame and returns both the typed discriminated
 * union `TerminalScreenState` and its underlying single-pass facts, memoized
 * per `(address, engine, statusState, rawScreen)`.
 */
export function inspectTerminalScreen(
  input: ClassifyTerminalScreenInput,
): TerminalScreenClassification {
  const engine = resolveEngineFromInput(input)
  const address = input.address ?? input.terminal?.address
  const statusState = input.terminal?.status?.state ?? ''
  // Skip cache only when caller supplies an explicit timestamp for rate-limit math.
  const canMemoize = input.nowMs === undefined
  const cacheKey = canMemoize
    ? `${address ?? ''}\u0000${engine}\u0000${statusState}\u0000${input.screen}`
    : ''

  if (canMemoize) {
    const cached = classificationCache.get(cacheKey)
    if (cached) {
      classificationCache.delete(cacheKey)
      classificationCache.set(cacheKey, cached)
      return cached
    }
  }

  const result = classifyUncached(input, engine, address)
  if (canMemoize && result.facts.rateLimit === null) {
    if (classificationCache.size >= MAX_CLASSIFICATION_CACHE_ENTRIES) {
      const oldest = classificationCache.keys().next().value
      if (oldest !== undefined) classificationCache.delete(oldest)
    }
    classificationCache.set(cacheKey, result)
  }
  return result
}

/** Classifies a terminal screen into its canonical `TerminalScreenState`. */
export function classifyTerminalScreen(
  input: ClassifyTerminalScreenInput,
): TerminalScreenState {
  return inspectTerminalScreen(input).state
}

/**
 * Reports whether the CLI composer box still holds `text` (or a paste/image
 * placeholder), returning `false` when empty, dimmed, or behind a modal/dialog.
 */
export function screenComposerHolds(
  screen: string,
  text: string,
  engine?: string | null,
): boolean {
  if (!screen || !text.trim()) return false
  const { facts } = inspectTerminalScreen({ screen, engine })
  if (facts.blockedOrModal) return false
  const box = facts.composer
  if (!box?.text || box.dimmed) return false
  if (isPlaceholderForEngine(box.text, box.engine)) return false
  return matchesComposerHeldText(box, text)
}
