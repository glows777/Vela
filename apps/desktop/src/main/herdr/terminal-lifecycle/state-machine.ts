/**
 * Pure Per-Terminal Lifecycle State Machine, mutually-exclusive transition
 * table, facet schema, and typed lifecycle event definitions shared across
 * `HerdrRuntime` and `ProjectRuntime`. Strictly Electron-free.
 */

import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrActiveSubagentsState,
  type HerdrConnectionState,
  type HerdrDisconnectedInfo,
  type HerdrOngoingState,
  type HerdrScheduledSend,
  type HerdrSleepState,
  type HerdrSnapshot,
  type HerdrSnoozeState,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
  type HerdrTransportRetryState,
} from '../../../shared/herdr.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../../shared/projects.ts'
import type { HerdrArbitratedStatusOverride } from '../client-snapshot.ts'
import type {
  BlockingDialogKind,
  ScreenEngine,
  TerminalScreenState,
} from '../screen-state/types.ts'

export type TerminalLifecyclePhase =
  | 'starting'
  | 'blocked_startup'
  | 'working'
  | 'awaiting_approval'
  | 'snoozed'
  | 'sleeping'
  | 'bare_shell'
  | 'exited'
  | 'idle'

export const TERMINAL_LIFECYCLE_PHASES: readonly TerminalLifecyclePhase[] = [
  'starting',
  'blocked_startup',
  'working',
  'awaiting_approval',
  'snoozed',
  'sleeping',
  'bare_shell',
  'exited',
  'idle',
] as const

function transitionsExcluding(
  self: TerminalLifecyclePhase,
  extraExcluded: readonly TerminalLifecyclePhase[] = [],
): ReadonlySet<TerminalLifecyclePhase> {
  const excluded = new Set<TerminalLifecyclePhase>([self, ...extraExcluded])
  return new Set(
    TERMINAL_LIFECYCLE_PHASES.filter((phase) => !excluded.has(phase)),
  )
}

/**
 * Mutually-exclusive per-terminal lifecycle transition table.
 *
 * Invariants:
 * - No self-transitions (`phase -> phase` is always rejected so redundant
 *   `phase_changed` events can never fire).
 * - `exited` is terminal for a given process incarnation (`created_ms`): it can
 *   only transition to `sleeping` (when `relaunch-tab` sleep commits right after
 *   killing a direct-spawned agent process) or be reset into `starting` when a
 *   new incarnation reuses an address.
 */
export const TERMINAL_LIFECYCLE_TRANSITIONS: Readonly<
  Record<TerminalLifecyclePhase, ReadonlySet<TerminalLifecyclePhase>>
> = {
  starting: transitionsExcluding('starting'),
  blocked_startup: transitionsExcluding('blocked_startup'),
  working: transitionsExcluding('working'),
  awaiting_approval: transitionsExcluding('awaiting_approval'),
  snoozed: transitionsExcluding('snoozed'),
  sleeping: transitionsExcluding('sleeping'),
  bare_shell: transitionsExcluding('bare_shell'),
  exited: new Set<TerminalLifecyclePhase>(['sleeping', 'starting']),
  idle: transitionsExcluding('idle'),
}

export function isAllowedPhaseTransition(
  from: TerminalLifecyclePhase,
  to: TerminalLifecyclePhase,
): boolean {
  return TERMINAL_LIFECYCLE_TRANSITIONS[from].has(to)
}

export type TerminalStartupBlockInfo = {
  readonly engine: ScreenEngine
  readonly dialogKind: BlockingDialogKind
  readonly reason: string
  readonly blockedAtMs: number
}

type TerminalStartupState = {
  readonly startedAtMs: number | null
  readonly consumedCreatedMs: number | null
  readonly blocked: TerminalStartupBlockInfo | null
}

export type TerminalScreenSnapshot = {
  readonly state: TerminalScreenState
  readonly inspectedAtMs: number
}

export type TerminalProjectOwnership = {
  readonly leaseId: string | null
  readonly projectSlug: string
  readonly projectId: string | null
  readonly role: 'main' | 'thread' | null
  readonly threadId: string | null
  readonly isReadonlyArchive: boolean
}

export type TerminalFacetValueMap = {
  sessionTitle: string
  queue: HerdrTerminalQueueState
  sleep: HerdrSleepState
  transportRetry: HerdrTransportRetryState
  scheduledSend: HerdrScheduledSend
  snooze: HerdrSnoozeState
  ongoing: HerdrOngoingState
  activeSubagents: HerdrActiveSubagentsState
  disconnected: HerdrDisconnectedInfo
  statusOverride: HerdrArbitratedStatusOverride
}

export type TerminalFacetKey = keyof TerminalFacetValueMap

export type TerminalLifecycleRecord = {
  readonly address: string
  readonly phase: TerminalLifecyclePhase
  readonly phaseEnteredAtMs: number
  readonly raw: HerdrTerminal | null
  readonly rawStatusState: string | null
  readonly effectiveStatusState: string | null
  readonly turn: number
  readonly statusMs: number | null
  readonly createdMs: number | null
  readonly lastActiveAtMs: number
  readonly isReplacing: boolean
  readonly startup: TerminalStartupState
  readonly screen: TerminalScreenSnapshot | null
  readonly ownership: TerminalProjectOwnership | null
  readonly sessionTitle: string | null
  readonly queue: HerdrTerminalQueueState | null
  readonly sleep: HerdrSleepState | null
  readonly transportRetry: HerdrTransportRetryState | null
  readonly scheduledSend: HerdrScheduledSend | null
  readonly snooze: HerdrSnoozeState | null
  readonly ongoing: HerdrOngoingState | null
  readonly activeSubagents: HerdrActiveSubagentsState | null
  readonly disconnected: HerdrDisconnectedInfo | null
  readonly statusOverride: HerdrArbitratedStatusOverride | null
}

export type TerminalLifecycleTransitionReason =
  | 'snapshot'
  | 'screen'
  | 'facet'
  | 'startup_marked'
  | 'startup_ready'
  | 'startup_blocked'
  | 'replace_started'
  | 'replace_finished'
  | 'migrated'
  | 'incarnation_reset'

export type TerminalLifecycleForgetReason =
  | 'removed'
  | 'killed'
  | 'archived'
  | 'replaced'
  | 'manual'

export type TerminalLifecycleMigrateReason =
  | 'sleep_wake'
  | 'disconnected'
  | 'resume'
  | 'permission'
  | 'restart'
  | 'rewind'
  | 'external'

export type TerminalLifecycleEvent =
  | {
      readonly type: 'connection_changed'
      readonly previousConnection: HerdrConnectionState
      readonly connection: HerdrConnectionState
      readonly reconnectedMachines: ReadonlySet<string>
      readonly snapshot: HerdrSnapshot
      readonly timestampMs: number
    }
  | {
      readonly type: 'terminal_appeared'
      readonly address: string
      readonly record: TerminalLifecycleRecord
      readonly isBaseline: boolean
      readonly snapshot: HerdrSnapshot
      readonly timestampMs: number
    }
  | {
      readonly type: 'phase_changed'
      readonly address: string
      readonly previousPhase: TerminalLifecyclePhase
      readonly phase: TerminalLifecyclePhase
      readonly previous: TerminalLifecycleRecord
      readonly current: TerminalLifecycleRecord
      readonly reason: TerminalLifecycleTransitionReason
      readonly isBaseline: boolean
      readonly snapshot: HerdrSnapshot | null
      readonly timestampMs: number
    }
  | {
      readonly type: 'status_changed'
      readonly address: string
      readonly previousRawStatus: string | null
      readonly rawStatus: string | null
      readonly previousEffectiveStatus: string | null
      readonly effectiveStatus: string | null
      readonly previousTurn: number
      readonly turn: number
      readonly previous: TerminalLifecycleRecord
      readonly current: TerminalLifecycleRecord
      readonly isBaseline: boolean
      readonly snapshot: HerdrSnapshot | null
      readonly timestampMs: number
    }
  | {
      readonly type: 'terminal_updated'
      readonly address: string
      readonly previous: TerminalLifecycleRecord
      readonly current: TerminalLifecycleRecord
      readonly snapshot: HerdrSnapshot
      readonly timestampMs: number
    }
  | {
      readonly type: 'terminal_migrated'
      readonly oldAddress: string
      readonly newAddress: string
      readonly previous: TerminalLifecycleRecord | null
      readonly current: TerminalLifecycleRecord
      readonly reason: TerminalLifecycleMigrateReason
      readonly timestampMs: number
    }
  | {
      readonly type: 'terminal_removed'
      readonly address: string
      readonly previous: TerminalLifecycleRecord | null
      readonly reason: TerminalLifecycleForgetReason
      readonly snapshot: HerdrSnapshot | null
      readonly timestampMs: number
    }
  | {
      readonly type: 'snapshot_reconciled'
      readonly snapshot: HerdrSnapshot
      readonly isBaseline: boolean
      readonly reconnectedMachines: ReadonlySet<string>
      readonly timestampMs: number
    }

const STARTUP_BLOCKING_DIALOG_KINDS = new Set<BlockingDialogKind>([
  'folder_trust',
  'sign_in',
  'credential',
])

const STARTUP_WINDOW_MS = 15_000

function isStartupBlockingDialogKind(
  kind: BlockingDialogKind | null | undefined,
): boolean {
  return (
    kind !== null &&
    kind !== undefined &&
    STARTUP_BLOCKING_DIALOG_KINDS.has(kind)
  )
}

function hasTerminalAgentProvenance(
  terminal: Pick<HerdrTerminal, 'labels' | 'reported'> | null,
): boolean {
  if (!terminal) return false
  if (terminal.reported === true) return true
  const labels = terminal.labels
  return Boolean(
    labels['vela.session']?.trim() ||
      labels['alma.session']?.trim() ||
      labels['pi.session_file']?.trim() ||
      labels[HERDR_GUI_LAUNCH_LABEL] === '1' ||
      labels[PROJECT_LABEL_KEY]?.trim(),
  )
}

export function extractTerminalProjectOwnership(
  terminal: Pick<HerdrTerminal, 'labels'> | null,
  leaseId: string | null = null,
): TerminalProjectOwnership | null {
  if (!terminal) return null
  const slug = terminal.labels[PROJECT_LABEL_KEY]?.trim()
  if (!slug) return null
  const rawRole = terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
  const role = rawRole === 'main' || rawRole === 'thread' ? rawRole : null
  const threadId = terminal.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || null
  const projectId = terminal.labels[PROJECT_ID_LABEL_KEY]?.trim() || null
  const isReadonlyArchive = terminal.labels[PROJECT_READONLY_LABEL_KEY] === '1'
  return {
    leaseId,
    projectSlug: slug,
    projectId,
    role,
    threadId,
    isReadonlyArchive,
  }
}

export type TerminalPhaseInputs = {
  readonly raw: HerdrTerminal | null
  readonly isReplacing: boolean
  readonly startup: TerminalStartupState
  readonly screen: TerminalScreenSnapshot | null
  readonly sleep: HerdrSleepState | null
  readonly disconnected: HerdrDisconnectedInfo | null
  readonly snooze: HerdrSnoozeState | null
  readonly activeSubagents: HerdrActiveSubagentsState | null
  readonly statusOverride: HerdrArbitratedStatusOverride | null
}

/**
 * Derives the canonical effective status string after unifying sleep, bare-shell
 * disconnect, `agy` false-blocked arbitration, and active-subagent keep-alive.
 */
export function deriveEffectiveStatusState(
  input: TerminalPhaseInputs,
): string | null {
  if (input.sleep !== null) return null
  const raw = input.raw
  if (!raw) return null
  if (raw.state !== 'live') return 'finished'
  if (input.disconnected !== null) return null

  const rawState = raw.status?.state ?? null
  const override = input.statusOverride
  if (
    override &&
    rawState === 'blocked' &&
    override.turn === raw.turn &&
    override.statusMs === raw.status_ms
  ) {
    return override.state
  }

  if (
    rawState !== 'blocked' &&
    rawState !== 'error' &&
    input.snooze === null &&
    (input.activeSubagents?.count ?? 0) > 0
  ) {
    return 'working'
  }

  return rawState
}

function isInStartupWindow(
  input: TerminalPhaseInputs,
  effectiveStatus: string | null,
  nowMs: number,
): boolean {
  if (input.isReplacing) return true
  if (input.screen?.state.kind === 'booting') return true
  const startedAt = input.startup.startedAtMs
  if (
    startedAt !== null &&
    nowMs - startedAt <= STARTUP_WINDOW_MS &&
    effectiveStatus === null &&
    input.screen?.state.kind !== 'ready_for_input'
  ) {
    return true
  }
  return false
}

/**
 * Pure, deterministic mutually-exclusive phase resolver.
 *
 * Precedence order (strictly total across all 9 canonical phases):
 * 1. `sleeping`          — intentionally asleep (even when PTY is resting/finished)
 * 2. `exited`            — `raw.state !== 'live'` (not sleeping)
 * 3. `bare_shell`        — agent exited back to bare shell (`disconnected` or shell screen with agent provenance)
 * 4. `blocked_startup`   — blocked on startup trust / sign-in / credential dialog
 * 5. `snoozed`           — rate-limit / manual snooze active (suppresses approval/error alerts)
 * 6. `awaiting_approval` — effective status is `blocked` (post-arbitration)
 * 7. `working`           — effective status is `working` (includes active-subagent keep-alive) or screen working
 * 8. `starting`          — replacement in progress, booting screen, or fresh startup window before ready
 * 9. `idle`              — live and settled (`idle`, `done`, `error`, or plain shell)
 */
export function deriveTerminalLifecyclePhase(
  input: TerminalPhaseInputs,
  nowMs: number,
): TerminalLifecyclePhase {
  if (input.sleep !== null) return 'sleeping'
  if (input.raw !== null && input.raw.state !== 'live') return 'exited'
  if (
    input.disconnected !== null ||
    (input.screen?.state.kind === 'shell_idle' &&
      hasTerminalAgentProvenance(input.raw))
  ) {
    return 'bare_shell'
  }
  if (
    input.startup.blocked !== null ||
    (input.screen?.state.kind === 'modal_blocking' &&
      isStartupBlockingDialogKind(input.screen.state.dialogKind))
  ) {
    return 'blocked_startup'
  }
  if (input.snooze !== null) return 'snoozed'

  const effectiveStatus = deriveEffectiveStatusState(input)
  if (effectiveStatus === 'blocked') return 'awaiting_approval'
  if (effectiveStatus === 'working' || input.screen?.state.kind === 'working') {
    return 'working'
  }
  if (isInStartupWindow(input, effectiveStatus, nowMs)) return 'starting'
  return 'idle'
}
