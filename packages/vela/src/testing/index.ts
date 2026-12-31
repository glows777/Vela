/**
 * `vela/testing`: tools for testing Vela and extensions offline.
 * The faux model plays back scripted responses, `createTestVela()` assembles a real
 * `createRuntime()` instance in a temp directory, and `recordModel` / `replayScenario`
 * record and replay real sessions.
 */

export {
  createFauxModel,
  type FauxModel,
  type FauxModelOptions,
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
  type Recorder,
  type RecordOptions,
  readFauxScenario,
  recordModel,
} from './core/index.ts'
export { type ReplayResult, replayScenario } from './core/replay.ts'
export {
  cleanupTestVelas,
  createTestVela,
  type FixtureSkill,
  type TestRunOptions,
  type TestSessionSeedOptions,
  type TestVela,
  type TestVelaOptions,
  tempDir,
} from './test-vela.ts'
