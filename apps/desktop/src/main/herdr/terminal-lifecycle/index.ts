/**
 * Barrel exports for the Electron-free `terminal-lifecycle` Per-Terminal FSM,
 * staged event bus, authoritative state store, owner lease contracts, unified
 * text delivery, and shared sleep/wake runner.
 */

export {
  deliverManagedTerminalText,
  isTerminalNotFoundError,
} from './deliver-text.ts'
export { createManagedTerminalLifecycle } from './hub.ts'
export {
  checkSleepScreenAndBackgroundWork,
  executeBackendOrZeroPtySleep,
  executeLocalAgentQuitAndCommit,
  launchViaLifecycleOrFallback,
  normalizeSleepBackend,
  reclaimSleepingTabsWithHeadroom,
  reconcileSleepingRecordsWithSnapshot,
  resolveNonSleepingWakeTarget,
  runBoundedSleepSweep,
  runDelegatedOrLocalWake,
  runPtyHeadroomReclaimSweep,
  runWithRollback,
  selectOldestIdleCandidates,
  type UniformSleepBackend,
  wakeSleepingTerminalWithEnv,
} from './sleep-execution.ts'
export {
  buildSleepDraftRecord,
  detectResumableEngine,
  type HerdrSleepClient,
  loadPersistedSleepRecords,
  PendingWakeOverlayTracker,
  resolveExplicitSpaceIdForTerminal,
  resolveRelaunchAliasTarget,
  resolveSleepSessionRef,
  resolveTerminalSnapshotOrGet,
  type StoredSleepRecord,
  savePersistedSleepRecords,
  toPublicSleepState,
  validateSafeLocalPiPath,
} from './sleep-records.ts'
export {
  CoalescedOpTracker,
  defaultSleep,
  evaluateSleepPreconditions,
  executeSleepingRecordWake,
  isTerminalAutoSleepBlocked,
  PeriodicSweepController,
  restEligibleSleepingShells,
  SleepActivityLedger,
} from './sleep-runner.ts'
export { publishTerminalFacet, updateConnectedMachines } from './slot-ops.ts'
export type {
  TerminalLifecycleEvent,
  TerminalLifecycleRecord,
} from './state-machine.ts'
export type {
  HubDeliverTextInput,
  ManagedTerminalDeliverTextResult,
  ManagedTerminalLifecycle,
  ManagedTerminalSpawnFn,
  ManagedTerminalWakeOptions,
  TerminalOwnerLease,
} from './types.ts'
