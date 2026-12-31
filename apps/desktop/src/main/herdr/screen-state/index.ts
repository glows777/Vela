/**
 * Unified terminal screen-state & delivery-gate public surface.
 */

export {
  classifyTerminalScreen,
  clearScreenClassifierCache,
  type DeliveryGateDecision,
  evaluateDeliveryGate,
  formatStartupBlockedMessage,
  HerdrAgentStartupBlockedError,
  inspectTerminalScreen,
  normalizeBlockingDialogKind,
  screenComposerHolds,
} from './classifier.ts'
export {
  ENGINE_SCREEN_RULES,
  hasCodexFootPromptRowOn,
  isPiRetryingOn,
  isPiSpinnerOn,
  PI_SPINNER_ROW_RE,
} from './engine-rules.ts'
export { prepareScreen } from './prepared.ts'
export {
  type BlockingDialogKind,
  type DismissibleOverlayKind,
  defaultScreenSleep,
  normalizeScreenEngine,
  pollScreenUntil,
  pollUntil,
  resolveTerminalScreenEngine,
  retryScreenAction,
  type ScreenEngine,
  type TerminalScreenState,
} from './types.ts'
