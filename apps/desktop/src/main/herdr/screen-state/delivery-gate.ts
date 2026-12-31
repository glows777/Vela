/**
 * Single authoritative prompt delivery gate and engine-aware startup-blocked
 * error formatting across all 5 Vela engines (`agy`, `claude`, `codex`, `pi`,
 * `vela`). Guarantees 0 bytes are written to a terminal when blocked and ensures
 * error copy always names the actual engine and dialog kind.
 */

import type { SupportedLocale } from '../../../shared/i18n/index.ts'
import { getMainTranslator } from '../../i18n.ts'
import {
  type ClassifyTerminalScreenInput,
  inspectTerminalScreen,
} from './classifier.ts'
import {
  type BlockingDialogKind,
  type DismissibleOverlayKind,
  normalizeScreenEngine,
  type ScreenEngine,
  screenEngineDisplayName,
  type TerminalScreenClassification,
  type TerminalScreenState,
} from './types.ts'

const BLOCKING_DIALOG_KINDS: ReadonlySet<BlockingDialogKind> = new Set([
  'sign_in',
  'folder_trust',
  'approval',
  'question',
  'confirmation',
  'credential',
  'continuation',
  'picker',
  'generic_dialog',
])

export function normalizeBlockingDialogKind(raw: unknown): BlockingDialogKind {
  return typeof raw === 'string' &&
    BLOCKING_DIALOG_KINDS.has(raw as BlockingDialogKind)
    ? (raw as BlockingDialogKind)
    : 'generic_dialog'
}

export type StartupBlockedErrorDetails = {
  engine?: ScreenEngine | string | null
  dialogKind?: BlockingDialogKind
  reason?: string
  message?: string
  locale?: SupportedLocale
  autoRecovering?: boolean
  turnErrorReason?: string
}

/**
 * Formats an accurate, localized user-facing error naming the actual `engine`
 * and `dialogKind` (e.g. Codex sign-in vs Antigravity folder trust vs generic
 * confirmation) so one engine's dialog copy never leaks onto another engine.
 */
export function formatStartupBlockedMessage(
  engine: ScreenEngine,
  dialogKind: BlockingDialogKind,
  locale?: SupportedLocale,
  opts?: { autoRecover?: boolean },
): string {
  const t = getMainTranslator(locale)
  const agent = screenEngineDisplayName(engine, locale)
  const auto = opts?.autoRecover === true
  switch (dialogKind) {
    case 'sign_in':
      return t(
        auto
          ? 'main.herdr.submit.startupBlockedSignInAutoRecover'
          : 'main.herdr.submit.startupBlockedSignIn',
        { agent },
      )
    case 'folder_trust':
      return t(
        auto
          ? 'main.herdr.submit.startupBlockedFolderTrustAutoRecover'
          : 'main.herdr.submit.startupBlockedFolderTrust',
        { agent },
      )
    case 'credential':
      return t(
        auto
          ? 'main.herdr.submit.startupBlockedCredentialAutoRecover'
          : 'main.herdr.submit.startupBlockedCredential',
        { agent },
      )
    case 'picker':
      return t(
        auto
          ? 'main.herdr.submit.startupBlockedPickerAutoRecover'
          : 'main.herdr.submit.startupBlockedPicker',
        { agent },
      )
    default:
      return t(
        auto
          ? 'main.herdr.submit.startupBlockedGenericAutoRecover'
          : 'main.herdr.submit.startupBlockedGeneric',
        { agent },
      )
  }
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
    const details: StartupBlockedErrorDetails =
      typeof input === 'string'
        ? { message: input, locale }
        : (input ?? { locale })
    const engine = normalizeScreenEngine(details.engine)
    const dialogKind = details.dialogKind ?? 'generic_dialog'
    const resolvedLocale = details.locale ?? locale
    const message =
      details.message ??
      formatStartupBlockedMessage(engine, dialogKind, resolvedLocale, {
        autoRecover: details.autoRecovering,
      })
    super(message)
    this.name = 'HerdrAgentStartupBlockedError'
    this.engine = engine
    this.dialogKind = dialogKind
    this.reason = details.reason ?? dialogKind
    if (details.autoRecovering !== undefined) {
      this.autoRecovering = details.autoRecovering
    }
    if (details.turnErrorReason !== undefined) {
      this.turnErrorReason = details.turnErrorReason
    }
  }
}

type DeliveryGatePhase = 'startup' | 'pre_send' | 'blocked_recovery'

export type EvaluateDeliveryGateInput = ClassifyTerminalScreenInput & {
  deliveryMode?: 'claude-raw-slash' | 'pi-pasted-slash' | 'standard'
  force?: boolean
  phase?: DeliveryGatePhase
  locale?: SupportedLocale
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

function isEngineDismissibleOverlay(
  engine: ScreenEngine,
  overlayKind: DismissibleOverlayKind,
  deliveryMode: 'claude-raw-slash' | 'pi-pasted-slash' | 'standard',
): boolean {
  if (overlayKind === 'claude_limit_menu') return engine === 'claude'
  if (overlayKind === 'codex_open_elsewhere') return engine === 'codex'
  if (overlayKind === 'codex_goal_prompt') return engine === 'codex'
  if (overlayKind === 'pi_picker') {
    return (engine === 'pi' || engine === 'vela') && deliveryMode === 'standard'
  }
  return false
}

/**
 * Evaluates whether a prompt may be delivered to a terminal right now, whether
 * a dismissible overlay should be dismissed first, whether startup/retry must
 * wait, or whether delivery must fail closed with 0 bytes written.
 */
export function evaluateDeliveryGate(
  input: EvaluateDeliveryGateInput,
): DeliveryGateDecision {
  const classification = inspectTerminalScreen(input)
  const { state, facts, engine } = classification
  const deliveryMode = input.deliveryMode ?? 'standard'
  const phase = input.phase ?? 'pre_send'

  if (input.force) {
    return {
      action: 'allow',
      state,
      classification,
      clearDraft: '',
      forceStaleBlocked: false,
    }
  }

  if (state.kind === 'dismissible_overlay') {
    if (isEngineDismissibleOverlay(engine, state.overlayKind, deliveryMode)) {
      return {
        action: 'dismiss_overlay',
        state,
        classification,
        overlayKind: state.overlayKind,
        dismissKey: state.dismissKey,
      }
    }
    const dialogKind: BlockingDialogKind = 'picker'
    return {
      action: 'block',
      state,
      classification,
      engine: state.engine,
      dialogKind,
      reason: state.reason,
      message: formatStartupBlockedMessage(
        state.engine,
        dialogKind,
        input.locale,
      ),
      code: phase === 'startup' ? 'agent_blocked' : 'modal_open',
    }
  }

  if (state.kind === 'modal_blocking') {
    return {
      action: 'block',
      state,
      classification,
      engine: state.engine,
      dialogKind: state.dialogKind,
      reason: state.reason,
      message: formatStartupBlockedMessage(
        state.engine,
        state.dialogKind,
        input.locale,
      ),
      code:
        phase === 'startup' ||
        state.dialogKind === 'sign_in' ||
        state.dialogKind === 'folder_trust' ||
        state.dialogKind === 'credential'
          ? 'agent_blocked'
          : 'modal_open',
    }
  }

  if (phase === 'startup' && !state.hasComposer) {
    return {
      action: 'wait',
      state,
      classification,
      reason: 'booting',
    }
  }

  if (
    state.kind === 'working' &&
    state.piRetrying &&
    (engine === 'pi' || engine === 'vela') &&
    phase === 'pre_send'
  ) {
    return {
      action: 'wait',
      state,
      classification,
      reason: 'pi_retrying',
    }
  }

  const isRawBlocked = input.terminal?.status?.state === 'blocked'
  const modalOnScreen =
    facts.waitsOnPerson || facts.pickerOpen || facts.codexGoalPromptOpen
  const forceStaleBlocked =
    (phase === 'blocked_recovery' || isRawBlocked) && !modalOnScreen

  return {
    action: 'allow',
    state,
    classification,
    clearDraft: facts.draft,
    forceStaleBlocked,
  }
}
