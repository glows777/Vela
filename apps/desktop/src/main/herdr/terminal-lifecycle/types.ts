/**
 * Shared Electron-free contracts for the single-owner `ManagedTerminalLifecycle`
 * hub, declarative `TerminalOwnerLease` ownership hooks, unified terminal text
 * delivery, and shared sleep/wake execution backend.
 */

import type {
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrKeysResult,
  HerdrReadResult,
  HerdrRunInput,
  HerdrSendOptions,
  HerdrSendResult,
  HerdrSleepTerminalResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../../shared/herdr.ts'
import type { ResumableEngineId } from '../../../shared/herdr-resume.ts'
import type { HerdrOverlayPatch } from '../client-snapshot.ts'
import type { TerminalScreenState } from '../screen-state/types.ts'
import type { DeliverHardenedPromptOptions } from '../submit-guard.ts'
import type { ManagedTrustPolicy } from '../worktree-trust.ts'
import type {
  LifecycleEventStage,
  TerminalLifecycleListener,
} from './event-bus.ts'
import type {
  TerminalFacetKey,
  TerminalFacetValueMap,
  TerminalLifecycleMigrateReason,
  TerminalLifecyclePhase,
  TerminalLifecycleRecord,
  TerminalStartupBlockInfo,
} from './state-machine.ts'
import type {
  TerminalForgetOptions,
  TerminalMigrationHandler,
  TerminalTeardownHandler,
} from './store.ts'

type ManagedTerminalReplaceReason =
  | 'rewind'
  | 'disconnected'
  | 'resume'
  | 'permission'
  | 'restart'
  | 'sleep_wake'
  | 'external'

export type ManagedTerminalSpawnFn = (
  input: HerdrRunInput,
  extra?: { managedTrustPolicy?: ManagedTrustPolicy },
) => Promise<HerdrTerminal>

export type ManagedTerminalReplaceRequest = {
  readonly sourceTerminal: HerdrTerminal
  readonly engine: ResumableEngineId
  /** Session ID to resume/fork, or `null` when launching a fresh turn-0 replacement. */
  readonly sessionId: string | null
  /** Validated `pi` session JSONL path when `engine === 'pi'`. */
  readonly piPath?: string
  /** Base run specification prepared by the Herdr service. */
  readonly baseRunInput: HerdrRunInput
  /** Optional replacement trigger for diagnostics and lease routing. */
  readonly reason?: ManagedTerminalReplaceReason
  /**
   * Optional pre-spawn hook executed inside the owner lease's serialized queue
   * AFTER archive/read-only validation succeeds and immediately BEFORE minting
   * and spawning (e.g. stopping a live process before resuming its session lock).
   */
  readonly beforeSpawn?: () => Promise<void>
  /** Caller-provided spawn delegate preserving PTY headroom reclamation. */
  readonly spawn: ManagedTerminalSpawnFn
}

export type ManagedTerminalReplaceInput = Omit<
  ManagedTerminalReplaceRequest,
  'spawn'
> & {
  /** Optional spawn override; defaults to `lifecycle.launch`. */
  readonly spawn?: ManagedTerminalSpawnFn
}

export type ManagedTerminalWakeOptions = {
  env?: Record<string, string>
  /** Additional labels merged atomically onto relaunched terminals at spawn time. */
  labels?: Record<string, string>
  /** Explicit managed directory trust policy applied when waking or relaunching. */
  managedTrustPolicy?: ManagedTrustPolicy
  transformResumeArgv?: (
    argv: readonly string[],
    agent: ResumableEngineId,
  ) => string[]
}

/**
 * Declarative lease registered by a subsystem (such as `ProjectRuntime`) that
 * owns a subset of managed terminals. All Herdr replacement and wake paths
 * query registered leases before falling back to generic Herdr behavior.
 */
export type TerminalOwnerLease = {
  readonly id: string
  readonly ownsTerminal?: (
    terminal: Pick<HerdrTerminal, 'address' | 'labels'>,
  ) => boolean
  readonly replaceTerminal?: (
    input: ManagedTerminalReplaceRequest,
  ) => Promise<HerdrTerminal | null>
  readonly wakeTerminal?: (
    address: string,
  ) => Promise<HerdrWakeTerminalResult | null>
  readonly onTerminalRelaunched?: (
    oldAddress: string,
    newAddress: string,
  ) => void
  readonly onTerminalForgotten?: (address: string) => void
}

export type HerdrSendFailureKind =
  | 'unavailable'
  | 'blocked'
  | 'not_found'
  | 'disconnected'
  | 'failed'

export type SendPrecheckFn = (
  attempt: number,
) =>
  | Promise<
      { ok: true; address?: string } | { ok: false; kind: HerdrSendFailureKind }
    >
  | { ok: true; address?: string }
  | { ok: false; kind: HerdrSendFailureKind }

export type DeliverableHerdrClient = {
  getSnapshot(): Pick<HerdrSnapshot, 'terminals'>
  setOverlays?(patch: HerdrOverlayPatch): void
  get?(terminal: string): Promise<HerdrTerminal>
  send?(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult>
  readScreen?(
    terminal: string,
    opts?: { styled?: boolean },
  ): Promise<HerdrReadResult>
  keys?(terminal: string, keys: string[]): Promise<HerdrKeysResult>
  attach?(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
}

export type ManagedTerminalDeliverTextInput = {
  client: DeliverableHerdrClient
  send?: (
    address: string,
    text: string,
    opts?: HerdrSendOptions,
  ) => Promise<HerdrSendResult>
  onBeforeSend?: (address: string) => void
  onSendFailed?: (error: unknown) => void
  address: string
  text: string
  opts?: HerdrSendOptions
  retryDelaysMs?: readonly number[]
  isAborted?: () => boolean
  beforeAttempt?: SendPrecheckFn
  wait?: (ms: number) => Promise<boolean>
  freshStart?: boolean
  hardenedOptions?: Omit<
    DeliverHardenedPromptOptions,
    'sendOpts' | 'freshStart'
  >
}

export type HubDeliverTextInput = Omit<
  ManagedTerminalDeliverTextInput,
  'client'
> & {
  client?: DeliverableHerdrClient
  /** Auto-wake sleeping terminals via `ensureAwakeForSend` before delivering. */
  ensureAwake?: boolean
  /** Record terminal activity after a successful delivery (default `true`). */
  touchActivity?: boolean
}

export type ManagedTerminalDeliverTextResult =
  | { ok: true; attempts: number; result: HerdrSendResult }
  | {
      ok: false
      attempts: number
      kind: HerdrSendFailureKind
      retryable: boolean
      error: Error
      aborted?: boolean
    }

export type ManagedSleepBackend = {
  isSleeping(address: string): boolean
  isSleepingOrBusy(address: string): boolean
  sleepTerminal(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult>
  wakeTerminal(
    address: string,
    options?: ManagedTerminalWakeOptions,
  ): Promise<HerdrWakeTerminalResult>
  ensureAwakeForSend(address: string): Promise<string>
  touchActivity(address: string): void
  forgetTerminal(address: string): void
  setWakeDelegate(
    delegate:
      | ((address: string) => Promise<HerdrWakeTerminalResult | null>)
      | null,
  ): void
}

export type ManagedTerminalLifecycleReplacer = ((
  input: ManagedTerminalReplaceRequest,
) => Promise<HerdrTerminal | null>) & {
  readonly terminalLifecycle?: ManagedTerminalLifecycle
}

/**
 * Single-owner terminal lifecycle hub coordinating launch, replacement,
 * sleep/wake, owner leases, and hardened text delivery.
 */
export type ManagedTerminalLifecycle = {
  launch(
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ): Promise<HerdrTerminal>
  replace(input: ManagedTerminalReplaceInput): Promise<HerdrTerminal>
  sleep(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult>
  wake(
    address: string,
    options?: ManagedTerminalWakeOptions,
  ): Promise<HerdrWakeTerminalResult>
  ensureAwakeForSend(address: string): Promise<string>
  deliverText(
    input: HubDeliverTextInput,
  ): Promise<ManagedTerminalDeliverTextResult>
  isSleeping(address: string): boolean
  isSleepingOrBusy(address: string): boolean
  touchActivity(address: string, atMs?: number): void
  getLastActiveAtMs(address: string): number
  observeSnapshot(snapshot: HerdrSnapshot): void
  subscribe(
    listener: TerminalLifecycleListener,
    stage?: LifecycleEventStage,
  ): () => void
  getTerminal(address: string): TerminalLifecycleRecord | null
  getPhase(address: string): TerminalLifecyclePhase | null
  listTerminals(): TerminalLifecycleRecord[]
  listByPhase(phase: TerminalLifecyclePhase): TerminalLifecycleRecord[]
  getSlotCount(): number
  setFacet<K extends TerminalFacetKey>(
    key: K,
    address: string,
    value: TerminalFacetValueMap[K] | null,
  ): void
  replaceFacetMap<K extends TerminalFacetKey>(
    key: K,
    next: Readonly<Record<string, TerminalFacetValueMap[K]>>,
  ): void
  batch<T>(fn: () => T): T
  markStarted(address: string, nowMs?: number): void
  markStartupBlocked(address: string, info: TerminalStartupBlockInfo): void
  clearStartupBlocked(address: string): void
  recordScreenState(
    address: string,
    state: TerminalScreenState,
    inspectedAtMs?: number,
  ): void
  resolveLiveAlias(address: string): string
  migrateTerminal(
    oldAddress: string,
    newAddress: string,
    reason?: TerminalLifecycleMigrateReason,
  ): TerminalLifecycleRecord | null
  forgetTerminal(address: string, options?: TerminalForgetOptions): void
  registerTeardownHandler(handler: TerminalTeardownHandler): () => void
  registerMigrationHandler(handler: TerminalMigrationHandler): () => void
  attachSleepBackend(backend: ManagedSleepBackend): void
  registerOwnerLease(lease: TerminalOwnerLease): () => void
  /** Returns a `HerdrProjectTerminalReplacer`-compatible bridge for external callers. */
  asProjectTerminalReplacer(): ManagedTerminalLifecycleReplacer
  /** Compatibility bridge for legacy single-replacer registration. */
  setLegacyProjectReplacer(
    replacer:
      | ((
          input: ManagedTerminalReplaceRequest,
        ) => Promise<HerdrTerminal | null>)
      | null,
  ): void
  dispose(): void
}
