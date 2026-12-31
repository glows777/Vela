/**
 * Public entry point for the unified Herdr terminal screen-state classifier
 * and delivery gate (shared across Slice 1 and sibling Wave 3 slices).
 */

export {
  classifyTerminalScreen,
  clearScreenClassifierCache,
  inspectTerminalScreen,
  screenComposerHolds,
} from './classifier.ts'
export {
  type DeliveryGateDecision,
  evaluateDeliveryGate,
  formatStartupBlockedMessage,
  HerdrAgentStartupBlockedError,
  normalizeBlockingDialogKind,
} from './delivery-gate.ts'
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
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  type ScreenEngine,
  screenEngineDisplayName,
  type TerminalScreenState,
} from './types.ts'
