/**
 * Unified, per-(address, rawScreen) memoized terminal screen-state classifier
 * and prompt delivery gate across all 5 Vela engines (`agy`, `claude`, `codex`,
 * `pi`, `vela`).
 */

import type { HerdrTerminal } from '../../../shared/herdr.ts'
import type { SupportedLocale } from '../../../shared/i18n/index.ts'
import { getMainTranslator } from '../../i18n.ts'
import {
  inputBoxShowsLines,
  isPlaceholderForEngine,
  matchesComposerHeldText,
} from '../live-input-box.ts'
import { parseScreenRateLimitPrepared } from '../snooze-parse.ts'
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
  isPickerOpenOn,
  isPiDismissiblePickerOn,
  isPiRetryingOn,
  isScreenDialogOn,
  waitsOnPersonOn,
} from './engine-rules.ts'
import { clearPreparedScreenCache, prepareScreen } from './prepared.ts'
import {
  type BlockingDialogKind,
  type DismissibleOverlayKind,
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  type ScreenEngine,
  screenEngineDisplayName,
  type TerminalScreenClassification,
  type TerminalScreenFacts,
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

const classificationCache = new Map<string, TerminalScreenClassification>()
const EMPTY_FACTS: TerminalScreenFacts = {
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
}

;(globalThis as Record<symbol, Set<() => void> | undefined>)[
  Symbol.for('vela.test.afterEachResetHooks')
]?.add(() => classificationCache.clear())

export function clearScreenClassifierCache(): void {
  classificationCache.clear()
  clearPreparedScreenCache()
}

function classifyUncached(
  input: ClassifyTerminalScreenInput,
  engine: ScreenEngine,
  address: string | undefined,
): TerminalScreenClassification {
  const p = prepareScreen(input.screen)
  if (p.nonEmptyOwn.length === 0) {
    return {
      state:
        engine === 'shell'
          ? { kind: 'shell_idle', engine: 'shell', hasComposer: false }
          : { kind: 'booting', engine, hasComposer: false },
      engine,
      ...(address ? { address } : {}),
      facts: EMPTY_FACTS,
    }
  }

  const rule = ENGINE_SCREEN_RULES[engine]
  const statusState = input.terminal?.status?.state ?? ''
  const agyInputBoxVisible = isAgyInputBoxOn(p)
  const inputBoxVisible = rule.allowBorderlessCodexBox
    ? inputBoxShowsLines(p, { allowBorderlessCodex: true })
    : agyInputBoxVisible
  const waitsOnPerson = waitsOnPersonOn(p, engine)
  const pickerOpen = isPickerOpenOn(p)
  const codexGoalPromptOpen = isCodexGoalPromptOn(p)
  const blockedOrModal = waitsOnPerson || pickerOpen || codexGoalPromptOpen
  const claudeLimitMenuOpen = isClaudeLimitMenuOn(p)
  const composer = extractComposerForPrepared(p, engine, blockedOrModal)
  const draftTarget =
    engine === 'claude' ||
    engine === 'codex' ||
    engine === 'pi' ||
    engine === 'grok'
      ? engine
      : composer?.engine
  const draft =
    !blockedOrModal &&
    composer?.text &&
    !composer.dimmed &&
    draftTarget &&
    !isPlaceholderForEngine(composer.text, draftTarget)
      ? composer.text
      : ''
  const rateLimit = parseScreenRateLimitPrepared(
    p,
    input.nowMs ?? Date.now(),
    claudeLimitMenuOpen,
  )

  const baseFacts = {
    inputBoxVisible,
    agyInputBoxVisible,
    composer,
    draft,
    waitsOnPerson,
    pickerOpen,
    blockedOrModal,
    piDismissiblePickerOpen: isPiDismissiblePickerOn(
      p,
      pickerOpen,
      waitsOnPerson,
    ),
    screenDialog: isScreenDialogOn(p),
    agyModelGoBack: isAgyModelGoBackOn(p),
    claudeLimitMenuOpen,
    claudeSigningIn:
      (engine === 'claude' || engine === 'unknown') && isClaudeSigningInOn(p),
    codexSigningIn:
      (engine === 'codex' || engine === 'unknown') && isCodexSigningInOn(p),
    codexHeldElsewhere: isCodexHeldElsewhereOn(p),
    codexGoalPromptOpen,
    piRetrying: isPiRetryingOn(p),
    rateLimit,
  }
  const overlay = detectDismissibleOverlayOn(p, engine, baseFacts)
  const blocking = overlay ? null : detectBlockingDialogOn(p, engine, baseFacts)
  const hasComposer =
    engine === 'agy'
      ? agyInputBoxVisible
      : engine === 'pi' || engine === 'vela'
        ? composer !== null
        : inputBoxVisible || composer !== null
  const cf = { engine, composer, draft, inputBoxVisible }
  const workSignal =
    rule.detectWorkingSignal(p) ??
    (statusState === 'working' ? 'status_working' : null)

  const state: TerminalScreenState = overlay
    ? {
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
    : blocking
      ? {
          kind: 'modal_blocking',
          engine: blocking.effectiveEngine,
          dialogKind: blocking.dialogKind,
          reason: blocking.reason,
          hasComposer: false,
        }
      : rateLimit
        ? { kind: 'rate_limited', rateLimit, hasComposer, ...cf }
        : engine === 'shell'
          ? { kind: 'shell_idle', engine: 'shell', hasComposer: false }
          : workSignal &&
              (hasComposer ||
                statusState === 'working' ||
                workSignal === 'interrupt_hint' ||
                workSignal === 'retrying')
            ? {
                kind: 'working',
                hasComposer,
                piRetrying: baseFacts.piRetrying,
                workSignal,
                ...cf,
              }
            : hasComposer
              ? {
                  kind: 'ready_for_input',
                  hasComposer: true,
                  piRetrying: false,
                  ...cf,
                }
              : { kind: 'booting', engine, hasComposer: false }

  return {
    state,
    engine,
    ...(address ? { address } : {}),
    facts: {
      ...baseFacts,
      blockingDialogKind: blocking?.dialogKind ?? null,
      blockingReason: blocking?.reason ?? null,
    },
  }
}

export function inspectTerminalScreen(
  input: ClassifyTerminalScreenInput,
): TerminalScreenClassification {
  const explicit =
    input.engine != null ? normalizeScreenEngine(input.engine) : 'unknown'
  const engine =
    explicit !== 'unknown'
      ? explicit
      : resolveTerminalScreenEngine(input.terminal)
  const address = input.address ?? input.terminal?.address
  const canMemoize = input.nowMs === undefined
  const key = canMemoize
    ? `${address ?? ''}\0${engine}\0${input.terminal?.status?.state ?? ''}\0${input.screen}`
    : ''
  if (canMemoize) {
    const cached = classificationCache.get(key)
    if (cached) {
      classificationCache.delete(key)
      classificationCache.set(key, cached)
      return cached
    }
  }
  const result = classifyUncached(input, engine, address)
  if (canMemoize && result.facts.rateLimit === null) {
    if (classificationCache.size >= 128) {
      const oldest = classificationCache.keys().next().value
      if (oldest !== undefined) classificationCache.delete(oldest)
    }
    classificationCache.set(key, result)
  }
  return result
}

export const classifyTerminalScreen = (
  input: ClassifyTerminalScreenInput,
): TerminalScreenState => inspectTerminalScreen(input).state

export function screenComposerHolds(
  screen: string,
  text: string,
  engine?: string | null,
): boolean {
  if (!screen || !text.trim()) return false
  const { facts } = inspectTerminalScreen({ screen, engine })
  return Boolean(
    !facts.blockedOrModal &&
      facts.composer?.text &&
      !facts.composer.dimmed &&
      !isPlaceholderForEngine(facts.composer.text, facts.composer.engine) &&
      matchesComposerHeldText(facts.composer, text),
  )
}

const BLOCKING_DIALOG_KINDS = new Set<BlockingDialogKind>(
  'sign_in folder_trust approval question confirmation credential continuation picker generic_dialog'.split(
    ' ',
  ) as BlockingDialogKind[],
)

const BLOCKED_MSG_KEYS = {
  sign_in: [
    'main.herdr.submit.startupBlockedSignIn',
    'main.herdr.submit.startupBlockedSignInAutoRecover',
  ],
  folder_trust: [
    'main.herdr.submit.startupBlockedFolderTrust',
    'main.herdr.submit.startupBlockedFolderTrustAutoRecover',
  ],
  credential: [
    'main.herdr.submit.startupBlockedCredential',
    'main.herdr.submit.startupBlockedCredentialAutoRecover',
  ],
  picker: [
    'main.herdr.submit.startupBlockedPicker',
    'main.herdr.submit.startupBlockedPickerAutoRecover',
  ],
  default: [
    'main.herdr.submit.startupBlockedGeneric',
    'main.herdr.submit.startupBlockedGenericAutoRecover',
  ],
} as const

export const normalizeBlockingDialogKind = (
  raw: unknown,
): BlockingDialogKind =>
  typeof raw === 'string' &&
  BLOCKING_DIALOG_KINDS.has(raw as BlockingDialogKind)
    ? (raw as BlockingDialogKind)
    : 'generic_dialog'

export function formatStartupBlockedMessage(
  engine: ScreenEngine,
  dialogKind: BlockingDialogKind,
  locale?: SupportedLocale,
  opts?: { autoRecover?: boolean },
): string {
  const pair =
    dialogKind in BLOCKED_MSG_KEYS
      ? BLOCKED_MSG_KEYS[dialogKind as keyof typeof BLOCKED_MSG_KEYS]
      : BLOCKED_MSG_KEYS.default
  return getMainTranslator(locale)(pair[opts?.autoRecover === true ? 1 : 0], {
    agent: screenEngineDisplayName(engine, locale),
  })
}

type StartupBlockedErrorDetails = {
  engine?: ScreenEngine | string | null
  dialogKind?: BlockingDialogKind
  reason?: string
  message?: string
  locale?: SupportedLocale
  autoRecovering?: boolean
  turnErrorReason?: string
}

export class HerdrAgentStartupBlockedError extends Error {
  readonly code = 'agent_blocked' as const
  readonly engine: ScreenEngine
  readonly dialogKind: BlockingDialogKind
  readonly reason: string
  readonly autoRecovering?: boolean
  readonly turnErrorReason?: string

  constructor(
    input?: string | StartupBlockedErrorDetails,
    locale?: SupportedLocale,
  ) {
    const d: StartupBlockedErrorDetails =
      typeof input === 'string'
        ? { message: input, locale }
        : (input ?? { locale })
    const engine = normalizeScreenEngine(d.engine)
    const dialogKind = d.dialogKind ?? 'generic_dialog'
    super(
      d.message ??
        formatStartupBlockedMessage(engine, dialogKind, d.locale ?? locale, {
          autoRecover: d.autoRecovering,
        }),
    )
    this.name = 'HerdrAgentStartupBlockedError'
    this.engine = engine
    this.dialogKind = dialogKind
    this.reason = d.reason ?? dialogKind
    if (d.autoRecovering !== undefined) this.autoRecovering = d.autoRecovering
    if (d.turnErrorReason !== undefined)
      this.turnErrorReason = d.turnErrorReason
  }
}

export type DeliveryGateDecision =
  | {
      readonly action: 'allow'
      readonly state: TerminalScreenState
      readonly classification: TerminalScreenClassification
      readonly clearDraft: string
      readonly forceStaleBlocked: boolean
    }
  | {
      readonly action: 'dismiss_overlay'
      readonly state: Extract<
        TerminalScreenState,
        { kind: 'dismissible_overlay' }
      >
      readonly classification: TerminalScreenClassification
      readonly overlayKind: DismissibleOverlayKind
      readonly dismissKey: 'esc' | 'r'
    }
  | {
      readonly action: 'wait'
      readonly state: TerminalScreenState
      readonly classification: TerminalScreenClassification
      readonly reason: 'booting' | 'pi_retrying'
    }
  | {
      readonly action: 'block'
      readonly state: TerminalScreenState
      readonly classification: TerminalScreenClassification
      readonly engine: ScreenEngine
      readonly dialogKind: BlockingDialogKind
      readonly reason: string
      readonly message: string
      readonly code: 'agent_blocked' | 'modal_open'
    }

export function evaluateDeliveryGate(
  input: ClassifyTerminalScreenInput & {
    deliveryMode?: 'claude-raw-slash' | 'pi-pasted-slash' | 'standard'
    force?: boolean
    phase?: 'startup' | 'pre_send' | 'blocked_recovery'
    locale?: SupportedLocale
  },
): DeliveryGateDecision {
  const classification = inspectTerminalScreen(input)
  const { state, facts, engine } = classification
  const deliveryMode = input.deliveryMode ?? 'standard'
  const phase = input.phase ?? 'pre_send'
  if (input.force)
    return {
      action: 'allow',
      state,
      classification,
      clearDraft: '',
      forceStaleBlocked: false,
    }

  const block = (
    blkEngine: ScreenEngine,
    dialogKind: BlockingDialogKind,
    reason: string,
    agentBlocked: boolean,
  ): DeliveryGateDecision => ({
    action: 'block',
    state,
    classification,
    engine: blkEngine,
    dialogKind,
    reason,
    message: formatStartupBlockedMessage(blkEngine, dialogKind, input.locale),
    code: agentBlocked ? 'agent_blocked' : 'modal_open',
  })

  if (state.kind === 'dismissible_overlay') {
    const dismissible =
      (state.overlayKind === 'claude_limit_menu' && engine === 'claude') ||
      ((state.overlayKind === 'codex_open_elsewhere' ||
        state.overlayKind === 'codex_goal_prompt') &&
        engine === 'codex') ||
      (state.overlayKind === 'pi_picker' &&
        (engine === 'pi' || engine === 'vela') &&
        deliveryMode === 'standard')
    return dismissible
      ? {
          action: 'dismiss_overlay',
          state,
          classification,
          overlayKind: state.overlayKind,
          dismissKey: state.dismissKey,
        }
      : block(state.engine, 'picker', state.reason, phase === 'startup')
  }
  if (state.kind === 'modal_blocking')
    return block(
      state.engine,
      state.dialogKind,
      state.reason,
      phase === 'startup' ||
        state.dialogKind === 'sign_in' ||
        state.dialogKind === 'folder_trust' ||
        state.dialogKind === 'credential',
    )
  if (phase === 'startup' && !state.hasComposer)
    return { action: 'wait', state, classification, reason: 'booting' }
  if (
    state.kind === 'working' &&
    state.piRetrying &&
    (engine === 'pi' || engine === 'vela') &&
    phase === 'pre_send'
  )
    return { action: 'wait', state, classification, reason: 'pi_retrying' }
  return {
    action: 'allow',
    state,
    classification,
    clearDraft: facts.draft,
    forceStaleBlocked:
      (phase === 'blocked_recovery' ||
        input.terminal?.status?.state === 'blocked') &&
      !facts.blockedOrModal,
  }
}
