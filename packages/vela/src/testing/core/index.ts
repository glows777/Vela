/**
 * `vela/testing`: tools for testing Vela and extensions offline.
 * The faux model plays back scripted responses, createTestVela() assembles a real
 * LocalVelaRuntime in a temp directory, and recordModel / replayScenario record and replay sessions.
 */

export {
  createFauxModel,
  type FauxModel,
  type FauxModelOptions,
  type FauxPromptMessage,
  type FauxRequest,
  type FauxResponse,
  type FauxScenario,
  type FauxStep,
  type FauxToolCall,
  type FauxUsage,
  fauxError,
  fauxHang,
  fauxStreamError,
  fauxSummary,
  fauxText,
  fauxToolCall,
  loadFauxScenario,
  readFauxScenario,
} from './faux.ts'
export { type Recorder, type RecordOptions, recordModel } from './record.ts'
export { replayScenario } from './replay.ts'
export { createTestVela, tempDir } from './test-vela.ts'
