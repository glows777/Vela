/**
 * Snapshot projection, sleeping-agent terminal overlay, structural reconciliation,
 * and leading/trailing delta coalescing helpers for `HerdrClient`.
 */

import {
  HERDR_TITLE_LABEL,
  type HerdrActiveSubagentsState,
  type HerdrAppDoc,
  type HerdrArchivedChat,
  type HerdrConnectionState,
  type HerdrDisconnectedInfo,
  type HerdrMachine,
  type HerdrOngoingState,
  type HerdrPtyHeadroom,
  type HerdrScheduledSend,
  type HerdrSleepState,
  type HerdrSnapshot,
  type HerdrSnoozeState,
  type HerdrTemplate,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
  type HerdrTransportRetryState,
} from '../../shared/herdr.ts'
import { buildHerdrSidebarTree } from '../../shared/herdr-projectors/sidebar-tree.ts'
import {
  diffHerdrSnapshot,
  type HerdrSnapshotDelta,
  reconcileHerdrSnapshot,
} from '../../shared/herdr-snapshot-delta.ts'
import {
  dropLeftStatus,
  normalizeMachine,
  normalizeTemplate,
  parseHerdrAppDoc,
} from './model.ts'
import {
  isResumableDisconnectedEngine,
  isValidDisconnectedSessionId,
} from './pane-disconnected.ts'

export type HerdrArbitratedStatusOverride = {
  state: 'working' | 'done'
  turn: number
  statusMs: number | null
}

export async function fetchAndApplyHerdrDoc(params: {
  call: <T>(method: string, args: Record<string, unknown>) => Promise<T>
  docName: string
  machine: string | null
  gen: number
  isCurrent: () => boolean
  appliedDocGen: Map<string, number>
  getDocs: () => Record<string, HerdrAppDoc>
  setDocs: (next: Record<string, HerdrAppDoc>) => void
  onApplied: () => void
}): Promise<void> {
  const key = params.machine ?? ''
  const rpcArgs: Record<string, unknown> = { name: params.docName }
  if (params.machine !== null) rpcArgs.on = params.machine
  try {
    const result = await params.call<{ value?: unknown; version?: number }>(
      'doc.get',
      rpcArgs,
    )
    if (!params.isCurrent()) return
    if (params.gen < (params.appliedDocGen.get(key) ?? 0)) return
    params.appliedDocGen.set(key, params.gen)
    const version = typeof result?.version === 'number' ? result.version : 0
    params.setDocs({
      ...params.getDocs(),
      [key]: parseHerdrAppDoc(params.machine, result?.value, version),
    })
    params.onApplied()
  } catch {
    // Reconnect refreshes everything; otherwise keep prior doc.
  }
}

export function normalizeFetchedMachines(
  raw: unknown[] | undefined,
): HerdrMachine[] | null {
  if (!Array.isArray(raw)) return null
  return raw
    .map((entry) => normalizeMachine(entry))
    .filter((m): m is HerdrMachine => m !== null)
}

export function normalizeFetchedTemplates(
  raw: unknown[] | undefined,
): HerdrTemplate[] | null {
  if (!Array.isArray(raw)) return null
  return raw
    .map((entry) => normalizeTemplate(entry))
    .filter((t): t is HerdrTemplate => t !== null)
}

const DEFAULT_HERDR_CLIENT_CONFIG = {
  rpcTimeoutMs: 15_000,
  helloTimeoutMs: 10_000,
  /** Core emits heartbeats every 15s when idle; 45s tolerates scheduling jitter. */
  heartbeatTimeoutMs: 45_000,
  reconnectBaseMs: 500,
  reconnectMaxMs: 15_000,
  eventCreditThresholdBytes: 32 * 1024,
  attachFlushMs: 16,
  attachMaxBytes: 64 * 1024,
  snapshotCoalesceMs: 16,
} as const

export type HerdrClientConfig = {
  -readonly [K in keyof typeof DEFAULT_HERDR_CLIENT_CONFIG]: number
}

export function resolveHerdrClientConfig(
  overrides: Partial<HerdrClientConfig>,
): HerdrClientConfig {
  const cfg: HerdrClientConfig = { ...DEFAULT_HERDR_CLIENT_CONFIG }
  for (const key of Object.keys(
    DEFAULT_HERDR_CLIENT_CONFIG,
  ) as (keyof HerdrClientConfig)[]) {
    const value = overrides[key]
    if (value !== undefined) cfg[key] = value
  }
  return cfg
}

const COALESCED_EVENT_TYPES = new Set([
  'status',
  'title',
  'turn',
  'size',
  'foreground',
  'labels',
])

export function isCoalescedHerdrEventType(type: string): boolean {
  return COALESCED_EVENT_TYPES.has(type)
}

export function collectConnectedDocTargets(
  machines: readonly HerdrMachine[],
  docs: Record<string, HerdrAppDoc>,
  appliedDocGen: Map<string, number>,
): Array<string | null> {
  const activeKeys = new Set<string>([''])
  const targets: Array<string | null> = [null]
  for (const machine of machines) {
    if (machine.state === 'connected') {
      activeKeys.add(machine.name)
      targets.push(machine.name)
    }
  }
  for (const key of Object.keys(docs)) {
    if (!activeKeys.has(key)) {
      delete docs[key]
      appliedDocGen.delete(key)
    }
  }
  return targets
}

export type HerdrSnapshotDeltaUpdate = {
  seq: number
  snapshot: HerdrSnapshot
  delta: HerdrSnapshotDelta | null
}

export type HerdrClientOverlays = {
  sessionTitles: Record<string, string>
  queues: Record<string, HerdrTerminalQueueState>
  sleeping: Record<string, HerdrSleepState>
  transportRetries: Record<string, HerdrTransportRetryState>
  ptyHeadroom?: HerdrPtyHeadroom
  scheduledSends: Record<string, HerdrScheduledSend>
  snoozed: Record<string, HerdrSnoozeState>
  ongoing: Record<string, HerdrOngoingState>
  activeSubagents: Record<string, HerdrActiveSubagentsState>
  disconnected: Record<string, HerdrDisconnectedInfo>
  statusOverrides: Record<string, HerdrArbitratedStatusOverride>
  archivedChats: HerdrArchivedChat[]
  pastChatsCount?: number
}

export function createEmptyHerdrOverlays(): HerdrClientOverlays {
  return {
    sessionTitles: {},
    queues: {},
    sleeping: {},
    transportRetries: {},
    scheduledSends: {},
    snoozed: {},
    ongoing: {},
    activeSubagents: {},
    disconnected: {},
    statusOverrides: {},
    archivedChats: [],
  }
}

export function resetVolatileHerdrOverlays(
  overlays: HerdrClientOverlays,
): void {
  overlays.sessionTitles = {}
  overlays.queues = {}
  overlays.transportRetries = {}
  overlays.ongoing = {}
  overlays.activeSubagents = {}
  overlays.disconnected = {}
  overlays.statusOverrides = {}
}

export type HerdrMapOverlayKey =
  | 'sessionTitles'
  | 'queues'
  | 'sleeping'
  | 'transportRetries'
  | 'scheduledSends'
  | 'snoozed'
  | 'ongoing'
  | 'activeSubagents'
  | 'disconnected'
  | 'statusOverrides'

export type HerdrOverlayPatch = Partial<HerdrClientOverlays>

const MAP_OVERLAY_KEYS: ReadonlyArray<readonly [HerdrMapOverlayKey, boolean]> =
  [
    ['sessionTitles', false],
    ['queues', true],
    ['sleeping', false],
    ['transportRetries', false],
    ['scheduledSends', true],
    ['snoozed', true],
    ['ongoing', true],
    ['activeSubagents', true],
    ['disconnected', true],
    ['statusOverrides', true],
  ]

function applyHerdrMapOverlay<K extends HerdrMapOverlayKey>(
  overlays: HerdrClientOverlays,
  key: K,
  next: Readonly<HerdrClientOverlays[K]>,
  skipEmpty = false,
): boolean {
  if (
    skipEmpty &&
    Object.keys(overlays[key]).length === 0 &&
    Object.keys(next).length === 0
  ) {
    return false
  }
  overlays[key] = { ...next } as HerdrClientOverlays[K]
  return true
}

function applyHerdrArchivedChats(
  overlays: HerdrClientOverlays,
  next: readonly HerdrArchivedChat[],
): boolean {
  if (overlays.archivedChats.length === 0 && next.length === 0) return false
  overlays.archivedChats = [...next]
  return true
}

function applyHerdrPastChatsCount(
  overlays: HerdrClientOverlays,
  count: number | undefined,
): boolean {
  const normalized =
    count !== undefined && Number.isFinite(count) && count > 0
      ? Math.trunc(count)
      : undefined
  if (overlays.pastChatsCount === normalized) return false
  overlays.pastChatsCount = normalized
  return true
}

/**
 * Applies an atomic multi-facet overlay patch to `HerdrClientOverlays`,
 * returning `true` only when at least one field changed and requires a
 * reconciled snapshot rebuild.
 */
export function applyHerdrOverlayPatch(
  overlays: HerdrClientOverlays,
  patch: HerdrOverlayPatch,
): boolean {
  let changed = false
  for (const [key, skipEmpty] of MAP_OVERLAY_KEYS) {
    const next = patch[key]
    if (
      next !== undefined &&
      applyHerdrMapOverlay(overlays, key, next, skipEmpty)
    ) {
      changed = true
    }
  }
  if ('ptyHeadroom' in patch) {
    overlays.ptyHeadroom = patch.ptyHeadroom
    changed = true
  }
  if (
    patch.archivedChats !== undefined &&
    applyHerdrArchivedChats(overlays, patch.archivedChats)
  ) {
    changed = true
  }
  if (
    'pastChatsCount' in patch &&
    applyHerdrPastChatsCount(overlays, patch.pastChatsCount)
  ) {
    changed = true
  }
  return changed
}

export type HerdrSnapshotBuildState = {
  connection: HerdrConnectionState
  socketPath: string | null
  version: string | null
  coreName: string | null
  features: readonly string[]
  terminals: Iterable<HerdrTerminal>
  machines: readonly HerdrMachine[]
  docs: Readonly<Record<string, HerdrAppDoc>>
  templates: readonly HerdrTemplate[]
  herdrAppAvailable: boolean
  sessionTitles: Readonly<Record<string, string>>
  queues: Readonly<Record<string, HerdrTerminalQueueState>>
  sleeping: Readonly<Record<string, HerdrSleepState>>
  transportRetries: Readonly<Record<string, HerdrTransportRetryState>>
  ptyHeadroom?: HerdrPtyHeadroom
  scheduledSends?: Readonly<Record<string, HerdrScheduledSend>>
  snoozed?: Readonly<Record<string, HerdrSnoozeState>>
  ongoing?: Readonly<Record<string, HerdrOngoingState>>
  activeSubagents?: Readonly<Record<string, HerdrActiveSubagentsState>>
  disconnected?: Readonly<Record<string, HerdrDisconnectedInfo>>
  statusOverrides?: Readonly<Record<string, HerdrArbitratedStatusOverride>>
  archivedChats?: readonly HerdrArchivedChat[]
  pastChatsCount?: number
  lastError?: string
}

/**
 * Overlays sleeping agent metadata onto a terminal whose agent process was put to sleep
 * (leaving an interactive shell, resting `/bin/sh`, or finished stub) so sidebar trees,
 * Desktop chat, and Mobile Bridge continue treating it as its sleeping agent session.
 */
function overlaySleepingTerminal(
  terminal: HerdrTerminal,
  sleep: HerdrSleepState | undefined,
): HerdrTerminal {
  if (!sleep) return terminal
  const sessionLabel = `${sleep.agent}:id:${sleep.sessionId}`
  const hasSessionLabel = terminal.labels['vela.session'] === sessionLabel
  const desiredTitle = sleep.title?.trim() || undefined
  const hasTitleLabel =
    !desiredTitle || Boolean(terminal.labels[HERDR_TITLE_LABEL]?.trim())
  const nextLabels =
    hasSessionLabel && hasTitleLabel
      ? terminal.labels
      : {
          ...terminal.labels,
          ...(hasSessionLabel ? {} : { 'vela.session': sessionLabel }),
          ...(hasTitleLabel || !desiredTitle
            ? {}
            : { [HERDR_TITLE_LABEL]: desiredTitle }),
        }
  return {
    ...terminal,
    engine: sleep.agent,
    status: null,
    labels: nextLabels,
  }
}

/**
 * Overlays disconnected agent metadata onto a live bare-shell terminal whose
 * agent exited/disconnected unexpectedly so sidebar trees, Desktop chat, and
 * Mobile Bridge keep rendering it as a disconnected agent instead of a shell.
 */
function overlayDisconnectedTerminal(
  terminal: HerdrTerminal,
  disconnected: HerdrDisconnectedInfo | undefined,
): HerdrTerminal {
  if (!disconnected) return terminal
  const canLabelSession =
    Boolean(disconnected.sessionId) &&
    isResumableDisconnectedEngine(disconnected.agent) &&
    isValidDisconnectedSessionId(disconnected.agent, disconnected.sessionId) &&
    !terminal.labels['vela.session']?.trim()
  const nextLabels = canLabelSession
    ? {
        ...terminal.labels,
        'vela.session': `${disconnected.agent}:id:${disconnected.sessionId}`,
      }
    : terminal.labels
  return {
    ...terminal,
    engine: disconnected.agent,
    status: null,
    labels: nextLabels,
  }
}

function overlayArbitratedStatusTerminal(
  terminal: HerdrTerminal,
  override: HerdrArbitratedStatusOverride | undefined,
): HerdrTerminal {
  if (
    !override ||
    terminal.state !== 'live' ||
    terminal.status?.state !== 'blocked' ||
    override.turn !== terminal.turn ||
    override.statusMs !== terminal.status_ms
  ) {
    return terminal
  }
  return {
    ...terminal,
    status: {
      ...terminal.status,
      state: override.state,
    },
  }
}

/**
 * Builds and structurally reconciles the next `HerdrSnapshot` against `prev`,
 * preserving object references for all unchanged terminals, records, and
 * `sidebarTree` subtrees. Returns `prev` itself when nothing changed.
 */
export function buildReconciledHerdrSnapshot(
  prev: HerdrSnapshot | null,
  state: HerdrSnapshotBuildState,
): HerdrSnapshot {
  const terminals: HerdrTerminal[] = []
  for (const raw of state.terminals) {
    const cleaned = dropLeftStatus(raw)
    const sleep = state.sleeping[cleaned.address]
    const projected = sleep
      ? overlaySleepingTerminal(cleaned, sleep)
      : state.disconnected?.[cleaned.address]
        ? overlayDisconnectedTerminal(
            cleaned,
            state.disconnected[cleaned.address],
          )
        : overlayArbitratedStatusTerminal(
            cleaned,
            state.statusOverrides?.[cleaned.address],
          )
    terminals.push(projected)
  }
  const hasQueues = Object.keys(state.queues).length > 0
  const hasSleeping = Object.keys(state.sleeping).length > 0
  const hasRetries = Object.keys(state.transportRetries).length > 0
  const hasScheduledSends =
    state.scheduledSends !== undefined &&
    Object.keys(state.scheduledSends).length > 0
  const hasSnoozed =
    state.snoozed !== undefined && Object.keys(state.snoozed).length > 0
  const hasOngoing =
    state.ongoing !== undefined && Object.keys(state.ongoing).length > 0
  const hasActiveSubagents =
    state.activeSubagents !== undefined &&
    Object.keys(state.activeSubagents).length > 0
  const hasDisconnected =
    state.disconnected !== undefined &&
    Object.keys(state.disconnected).length > 0
  const hasArchivedChats =
    state.archivedChats !== undefined && state.archivedChats.length > 0
  const base: Omit<HerdrSnapshot, 'sidebarTree'> = {
    connection: state.connection,
    socketPath: state.socketPath,
    version: state.version,
    coreName: state.coreName,
    features: [...state.features],
    terminals,
    machines: [...state.machines],
    docs: { ...state.docs },
    templates: [...state.templates],
    herdrAppAvailable: state.herdrAppAvailable,
    sessionTitles: { ...state.sessionTitles },
    ...(hasQueues ? { queues: { ...state.queues } } : {}),
    ...(hasSleeping ? { sleeping: { ...state.sleeping } } : {}),
    ...(hasRetries ? { transportRetries: { ...state.transportRetries } } : {}),
    ...(state.ptyHeadroom ? { ptyHeadroom: state.ptyHeadroom } : {}),
    ...(hasScheduledSends
      ? { scheduledSends: { ...state.scheduledSends } }
      : {}),
    ...(hasSnoozed ? { snoozed: { ...state.snoozed } } : {}),
    ...(hasOngoing ? { ongoing: { ...state.ongoing } } : {}),
    ...(hasActiveSubagents
      ? { activeSubagents: { ...state.activeSubagents } }
      : {}),
    ...(hasDisconnected ? { disconnected: { ...state.disconnected } } : {}),
    ...(hasArchivedChats ? { archivedChats: [...state.archivedChats!] } : {}),
    ...(state.pastChatsCount !== undefined && state.pastChatsCount > 0
      ? { pastChatsCount: state.pastChatsCount }
      : {}),
    ...(state.lastError ? { error: state.lastError } : {}),
  }
  const candidate: HerdrSnapshot = {
    ...base,
    sidebarTree: buildHerdrSidebarTree(base),
  }
  return reconcileHerdrSnapshot(prev, candidate)
}

/**
 * Leading/trailing snapshot coalescer for `HerdrClient`:
 * - Lifecycle/urgent updates flush synchronously (`0ms` latency).
 * - High-frequency ticks (`status`, `title`, `turn`, `size`, `foreground`, `labels`)
 *   flush on the leading edge when idle and coalesce rapid bursts over `coalesceMs`
 *   into a single reconciled diff.
 */
export class HerdrSnapshotCoalescer {
  private readonly coalesceMs: number
  private readonly onFlush: (update: HerdrSnapshotDeltaUpdate) => void
  private timer: ReturnType<typeof setTimeout> | undefined
  private dirty = false
  private lastFlushMs = 0
  private seq = 0

  constructor(
    coalesceMs: number,
    onFlush: (update: HerdrSnapshotDeltaUpdate) => void,
  ) {
    this.coalesceMs = Math.max(0, coalesceMs)
    this.onFlush = onFlush
  }

  /**
   * Computes a reconciled snapshot from `prev` and `buildState`, returning the
   * latest snapshot and emitting (immediately or coalesced) only when changed.
   */
  publish(
    getPrev: () => HerdrSnapshot,
    buildState: () => HerdrSnapshotBuildState,
    mode: 'immediate' | 'coalesced',
  ): HerdrSnapshot {
    if (mode === 'coalesced' && this.coalesceMs > 0) {
      const elapsed = Date.now() - this.lastFlushMs
      if (this.timer !== undefined || elapsed < this.coalesceMs) {
        this.dirty = true
        if (this.timer === undefined) {
          this.timer = setTimeout(
            () => {
              this.timer = undefined
              if (this.dirty) {
                this.dirty = false
                this.flushNow(getPrev(), buildState)
              }
            },
            Math.max(1, this.coalesceMs - elapsed),
          )
          this.timer.unref?.()
        }
        return getPrev()
      }
    }
    this.clearTimer()
    return this.flushNow(getPrev(), buildState)
  }

  /** Flushes any pending coalesced tick synchronously (called before `getSnapshot()` if needed). */
  flushPending(
    getPrev: () => HerdrSnapshot,
    buildState: () => HerdrSnapshotBuildState,
  ): HerdrSnapshot {
    if (!this.dirty && this.timer === undefined) return getPrev()
    this.clearTimer()
    return this.flushNow(getPrev(), buildState)
  }

  clearTimer(): void {
    this.dirty = false
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private flushNow(
    prev: HerdrSnapshot,
    buildState: () => HerdrSnapshotBuildState,
  ): HerdrSnapshot {
    const next = buildReconciledHerdrSnapshot(prev, buildState())
    if (next === prev) return prev
    const delta =
      prev.connection === 'connected' && next.connection === 'connected'
        ? diffHerdrSnapshot(prev, next)
        : null
    if (
      prev.connection === 'connected' &&
      next.connection === 'connected' &&
      delta === null
    ) {
      return prev
    }
    this.lastFlushMs = Date.now()
    this.seq += 1
    this.onFlush({
      seq: this.seq,
      snapshot: next,
      delta: delta ? { ...delta, seq: this.seq } : null,
    })
    return next
  }
}
