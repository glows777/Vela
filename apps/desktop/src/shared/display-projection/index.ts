/**
 * Public entry point for the Electron-free, DOM-free host display-segment
 * projector (`apps/desktop/src/shared/display-projection/`).
 */

export { MAX_ARTIFACT_INLINE_SOURCE_BYTES } from './artifact-classify.ts'
export { protectProseMathAndCurrency } from './math-currency.ts'
export { normalizeUserTurnDisplay } from './plain-preview.ts'
export {
  collectTurnTools,
  type ProjectMessageDisplayOptions,
  projectLivePreviewDisplay,
  projectMarkdownDisplaySegments,
  projectMessageDisplayTurn,
} from './projector.ts'
