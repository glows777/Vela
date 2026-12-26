/**
 * Startup and `hc` reconnect reconciliation for Vela Projects v2.
 *
 * Scans all live and exited (`--keep`) `herdr-core` terminals bearing `vela.project`
 * labels, reconciles them against every project's `threads.json` and `mainTerminalAddress`,
 * updates `threads.json` atomically via `ProjectStore`, and emits structured catch-up
 * wake events per project so C2 can batch-wake Main without losing offline completions,
 * approvals, errors, or vanished workers.
 */

import {
  HERDR_PINNED_LABEL,
  type HerdrConnectionState,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import {
  displayTitleOf,
  isPinnedOf,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import type { ProjectStore } from './store.ts'

const VALID_PROJECT_ENGINES = new Set<ProjectEngineId>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])

export type ReconcileWakeEventKind =
  | 'waiting_human'
  | 'completed'
  | 'error'
  | 'disappeared'

export type ReconcileWakeEvent = {
  projectSlug: string
  projectId: string
  threadId: string
  threadTitle: string
  terminalAddress: string
  machine: string | null
  engine: ProjectEngineId
  kind: ReconcileWakeEventKind
  previousStatus: ProjectThreadStatus | null
  nextStatus: ProjectThreadStatus
  exitCode?: number | null
  signal?: number | null
  reason?: string | null
  statusMessage?: string
  observedAt: number
}

type ProjectReconcileDiff = {
  projectSlug: string
  projectId: string
  mainStatus: 'live' | 'finished' | 'missing' | 'none' | 'reattached'
  mainTerminalAddress: string | null
  addedThreads: ProjectThreadRef[]
  updatedThreads: Array<{
    previous: ProjectThreadRef
    next: ProjectThreadRef
  }>
  disappearedThreads: ProjectThreadRef[]
  skippedRemoteMachines: string[]
  wakeEvents: ReconcileWakeEvent[]
}

export type ReconcileResult = {
  reconciledAt: number
  connection: HerdrConnectionState
  projects: ProjectReconcileDiff[]
  wakeEvents: ReconcileWakeEvent[]
  unmatchedTerminals: Array<{
    address: string
    projectSlug: string
    role: string | null
  }>
}

export type ProjectTerminalSessionIdentity = {
  engine: ProjectEngineId
  sessionId: string
  /** Canonical `vela.session` label value (e.g. `claude:id:<uuid>`). */
  sessionLabel?: string
}

/**
 * Thin session-identity lookup hook so C2/H2 can plug `main/herdr/session-identity.ts`
 * (single evidence arbiter + unconditional `vela.session` write-through) directly into
 * C1's adoption and reconciliation paths without duplicating identity trees.
 */
export type ProjectSessionIdentityResolver = (
  terminal: HerdrTerminal,
) =>
  | Promise<ProjectTerminalSessionIdentity | null>
  | ProjectTerminalSessionIdentity
  | null

export type ReconcileProjectsOptions = {
  /** Emit catch-up wake events for terminals still actively in `blocked`/`error` state on startup/reconnect. */
  catchUpAttention?: boolean
  /** Include archived projects during reconciliation (default `false`). */
  includeArchived?: boolean
  /** Optional authoritative session identity resolver (H2 integration hook). */
  resolveSessionIdentity?: ProjectSessionIdentityResolver
  /** Optional label writer for idempotent `vela.session` write-through when resolved. */
  labelTerminal?: (
    terminal: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  /** Clock override for deterministic tests. */
  now?: () => number
}

const VELA_SESSION_LABEL_KEY = 'vela.session'

export function parseSessionLabelIdentity(
  rawLabel: string | undefined,
): ProjectTerminalSessionIdentity | null {
  const trimmed = rawLabel?.trim()
  if (!trimmed) return null
  const colon = trimmed.indexOf(':')
  if (colon <= 0) return null
  const engine = asProjectEngine(trimmed.slice(0, colon))
  if (!engine) return null
  const rest = trimmed.slice(colon + 1)
  const sessionId = rest.startsWith('id:') ? rest.slice(3).trim() : rest.trim()
  if (!sessionId) return null
  return { engine, sessionId, sessionLabel: trimmed }
}

function formatSessionLabel(identity: ProjectTerminalSessionIdentity): string {
  return (
    identity.sessionLabel?.trim() ||
    `${identity.engine}:id:${identity.sessionId}`
  )
}

async function resolveAndWriteThroughIdentity(
  terminal: HerdrTerminal,
  options: Pick<
    ReconcileProjectsOptions,
    'resolveSessionIdentity' | 'labelTerminal'
  >,
): Promise<ProjectTerminalSessionIdentity | null> {
  const resolved = options.resolveSessionIdentity
    ? await options.resolveSessionIdentity(terminal)
    : parseSessionLabelIdentity(terminal.labels[VELA_SESSION_LABEL_KEY])
  if (!resolved) return null
  const nextLabel = formatSessionLabel(resolved)
  if (
    options.labelTerminal &&
    terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() !== nextLabel
  ) {
    await options
      .labelTerminal(terminal.address, { [VELA_SESSION_LABEL_KEY]: nextLabel })
      .catch(() => {})
  }
  return { ...resolved, sessionLabel: nextLabel }
}

function asProjectEngine(
  raw: string | null | undefined,
): ProjectEngineId | null {
  const norm = normalizeHerdrEngine(raw)
  return norm && VALID_PROJECT_ENGINES.has(norm as ProjectEngineId)
    ? (norm as ProjectEngineId)
    : null
}

/** Detects one of the 5 supported Vela Project engines from a `HerdrTerminal`, or `null`. */
export function detectProjectEngineFromTerminal(
  terminal: Pick<
    HerdrTerminal,
    'engine' | 'status' | 'foreground' | 'argv' | 'labels'
  >,
): ProjectEngineId | null {
  const sessionLabel = terminal.labels['vela.session']?.trim()
  if (sessionLabel) {
    const colon = sessionLabel.indexOf(':')
    if (colon > 0) {
      const fromSession = asProjectEngine(sessionLabel.slice(0, colon))
      if (fromSession) return fromSession
    }
  }
  const fgArgv = terminal.foreground?.argv.length
    ? unwrapHerdrShellArgv(terminal.foreground.argv)
    : []
  const rawArgv = terminal.argv.length
    ? unwrapHerdrShellArgv(terminal.argv)
    : []
  const candidates = [
    terminal.status?.app,
    terminal.engine,
    terminal.foreground?.name,
    fgArgv[0],
    rawArgv[0],
  ]
  for (const candidate of candidates) {
    const engine = asProjectEngine(candidate)
    if (engine) return engine
  }
  return null
}

function isErroredFinishedTerminal(terminal: HerdrTerminal): boolean {
  if (terminal.status?.state === 'error') return true
  if (terminal.signal !== null) return true
  if (terminal.exit_code !== null && terminal.exit_code !== 0) return true
  return false
}

/**
 * Maps a `HerdrTerminal`'s runtime state onto `ProjectThreadStatus` plus an optional
 * catch-up wake reason when an offline/live transition needs Main's attention.
 */
export function deriveProjectThreadStatus(
  terminal: HerdrTerminal,
  previousStatus?: ProjectThreadStatus,
  options?: { isSleeping?: boolean; catchUpAttention?: boolean },
): {
  status: ProjectThreadStatus
  wakeKind: ReconcileWakeEventKind | null
  statusMessage?: string
} {
  const statusMsg = terminal.status?.msg?.trim() || undefined

  if (options?.isSleeping) {
    const status: ProjectThreadStatus =
      previousStatus === 'done' ? 'done' : 'ready_for_review'
    return { status, wakeKind: null }
  }

  if (terminal.state === 'finished') {
    if (previousStatus === 'done') {
      return { status: 'done', wakeKind: null }
    }
    if (isErroredFinishedTerminal(terminal)) {
      const transitioned = previousStatus !== 'waiting_human'
      const wakeKind =
        transitioned || options?.catchUpAttention ? 'error' : null
      return {
        status: 'waiting_human',
        wakeKind,
        ...(statusMsg ? { statusMessage: statusMsg } : {}),
      }
    }
    const transitioned =
      previousStatus === undefined ||
      previousStatus === 'working' ||
      previousStatus === 'waiting_human'
    return {
      status: 'ready_for_review',
      wakeKind: transitioned ? 'completed' : null,
      ...(statusMsg ? { statusMessage: statusMsg } : {}),
    }
  }

  // Live terminal
  const statusState = terminal.status?.state
  if (statusState === 'blocked') {
    const transitioned = previousStatus !== 'waiting_human'
    return {
      status: 'waiting_human',
      wakeKind:
        transitioned || options?.catchUpAttention ? 'waiting_human' : null,
      ...(statusMsg ? { statusMessage: statusMsg } : {}),
    }
  }
  if (statusState === 'error') {
    if (previousStatus === 'done') {
      return { status: 'done', wakeKind: null }
    }
    const transitioned = previousStatus !== 'waiting_human'
    return {
      status: 'waiting_human',
      wakeKind: transitioned || options?.catchUpAttention ? 'error' : null,
      ...(statusMsg ? { statusMessage: statusMsg } : {}),
    }
  }
  if (statusState === 'working') {
    return {
      status: 'working',
      wakeKind: null,
      ...(statusMsg ? { statusMessage: statusMsg } : {}),
    }
  }
  if (statusState === 'done') {
    if (previousStatus === 'done') {
      return { status: 'done', wakeKind: null }
    }
    const transitioned =
      previousStatus === undefined ||
      previousStatus === 'working' ||
      previousStatus === 'waiting_human'
    return {
      status: 'ready_for_review',
      wakeKind: transitioned ? 'completed' : null,
      ...(statusMsg ? { statusMessage: statusMsg } : {}),
    }
  }

  // Idle / unreported live terminal
  if (previousStatus === 'done') {
    return { status: 'done', wakeKind: null }
  }
  if (previousStatus === 'ready_for_review') {
    return { status: 'ready_for_review', wakeKind: null }
  }
  if (previousStatus === 'working') {
    if (terminal.turn > 0) {
      return { status: 'ready_for_review', wakeKind: 'completed' }
    }
    return { status: 'working', wakeKind: null }
  }
  if (previousStatus === 'waiting_human') {
    return {
      status: 'ready_for_review',
      wakeKind: terminal.turn > 0 ? 'completed' : null,
    }
  }
  return terminal.turn > 0
    ? { status: 'ready_for_review', wakeKind: 'completed' }
    : { status: 'working', wakeKind: null }
}

function buildConnectedRemoteMachines(snapshot: HerdrSnapshot): Set<string> {
  const connected = new Set<string>()
  for (const machine of snapshot.machines) {
    if (machine.state === 'connected') connected.add(machine.name)
  }
  return connected
}

function terminalHasChanges(a: ProjectThreadRef, b: ProjectThreadRef): boolean {
  return (
    a.title !== b.title ||
    a.terminalAddress !== b.terminalAddress ||
    a.machine !== b.machine ||
    a.engine !== b.engine ||
    a.repoId !== b.repoId ||
    a.worktreePath !== b.worktreePath ||
    a.branch !== b.branch ||
    a.baseRef !== b.baseRef ||
    a.status !== b.status ||
    a.pinned !== b.pinned ||
    a.archivedAt !== b.archivedAt
  )
}

function deriveDiscoveredThreadId(
  terminal: HerdrTerminal,
  usedIds: ReadonlySet<string>,
): string {
  const explicit = terminal.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
  if (explicit && !usedIds.has(explicit)) return explicit
  const sanitized = terminal.address.replace(/[^a-zA-Z0-9_-]+/g, '_')
  let candidate = `thr_${sanitized}`
  let suffix = 2
  while (usedIds.has(candidate)) {
    candidate = `thr_${sanitized}_${suffix++}`
  }
  return candidate
}

function resolveMainState(
  project: ProjectRecord,
  labeledMains: readonly HerdrTerminal[],
  byAddress: ReadonlyMap<string, HerdrTerminal>,
): {
  mainStatus: ProjectReconcileDiff['mainStatus']
  nextMainAddress: string | null
  shouldPersistMain: boolean
} {
  const currentAddr = project.mainTerminalAddress
  const currentTerm = currentAddr ? byAddress.get(currentAddr) : undefined
  if (currentTerm?.state === 'live') {
    return {
      mainStatus: 'live',
      nextMainAddress: currentTerm.address,
      shouldPersistMain: false,
    }
  }
  const liveLabeledMain = labeledMains.find((t) => t.state === 'live')
  if (liveLabeledMain) {
    return {
      mainStatus: 'reattached',
      nextMainAddress: liveLabeledMain.address,
      shouldPersistMain: liveLabeledMain.address !== currentAddr,
    }
  }
  if (currentTerm) {
    return {
      mainStatus: 'finished',
      nextMainAddress: currentTerm.address,
      shouldPersistMain: false,
    }
  }
  const finishedLabeledMain = labeledMains[0]
  if (finishedLabeledMain && !currentAddr) {
    return {
      mainStatus: 'reattached',
      nextMainAddress: finishedLabeledMain.address,
      shouldPersistMain: true,
    }
  }
  if (currentAddr) {
    return {
      mainStatus: 'missing',
      nextMainAddress: currentAddr,
      shouldPersistMain: false,
    }
  }
  return {
    mainStatus: 'none',
    nextMainAddress: null,
    shouldPersistMain: false,
  }
}

/**
 * Reconciles `herdr-core` snapshot terminals bearing `vela.project` labels against
 * every project's `threads.json` and `project.mainTerminalAddress`.
 *
 * No-ops safely when `snapshot.connection !== 'connected'` so transient disconnects
 * never falsely mark live threads as disappeared.
 */
export async function reconcileProjects(
  store: ProjectStore,
  snapshot: HerdrSnapshot,
  options: ReconcileProjectsOptions = {},
): Promise<ReconcileResult> {
  const now = (options.now ?? Date.now)()
  if (snapshot.connection !== 'connected') {
    return {
      reconciledAt: now,
      connection: snapshot.connection,
      projects: [],
      wakeEvents: [],
      unmatchedTerminals: [],
    }
  }

  const projects = await store.listProjects({
    includeArchived: options.includeArchived ?? false,
  })
  const projectBySlug = new Map(projects.map((p) => [p.slug, p]))
  const terminalByAddress = new Map(
    snapshot.terminals.map((t) => [t.address, t]),
  )
  const connectedRemoteMachines = buildConnectedRemoteMachines(snapshot)

  const labeledBySlug = new Map<string, HerdrTerminal[]>()
  const unmatchedTerminals: ReconcileResult['unmatchedTerminals'] = []

  for (const terminal of snapshot.terminals) {
    const slug = terminal.labels[PROJECT_LABEL_KEY]?.trim()
    if (!slug) continue
    if (!projectBySlug.has(slug)) {
      unmatchedTerminals.push({
        address: terminal.address,
        projectSlug: slug,
        role: terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() || null,
      })
      continue
    }
    const list = labeledBySlug.get(slug) ?? []
    list.push(terminal)
    labeledBySlug.set(slug, list)
  }

  const projectDiffs: ProjectReconcileDiff[] = []
  const allWakeEvents: ReconcileWakeEvent[] = []

  for (const project of projects) {
    const labeledTerminals = labeledBySlug.get(project.slug) ?? []
    const labeledMains = labeledTerminals.filter(
      (t) => t.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main',
    )
    const labeledWorkers = labeledTerminals.filter(
      (t) => t.labels[PROJECT_ROLE_LABEL_KEY]?.trim() !== 'main',
    )

    const { mainStatus, nextMainAddress, shouldPersistMain } = resolveMainState(
      project,
      labeledMains,
      terminalByAddress,
    )
    if (shouldPersistMain) {
      await store.updateProject(project.slug, {
        mainTerminalAddress: nextMainAddress,
      })
    }
    for (const mainTerm of labeledMains) {
      await resolveAndWriteThroughIdentity(mainTerm, options)
    }

    const storedThreads = await store.listThreads(project.slug)
    const usedIds = new Set(storedThreads.map((t) => t.id))
    const matchedAddresses = new Set<string>()
    const skippedMachines = new Set<string>()
    const addedThreads: ProjectThreadRef[] = []
    const updatedThreads: ProjectReconcileDiff['updatedThreads'] = []
    const disappearedThreads: ProjectThreadRef[] = []
    const projectWakeEvents: ReconcileWakeEvent[] = []

    for (const stored of storedThreads) {
      matchedAddresses.add(stored.terminalAddress)
      const terminal = terminalByAddress.get(stored.terminalAddress)
      const isSleeping = Boolean(snapshot.sleeping?.[stored.terminalAddress])

      if (!terminal && !isSleeping) {
        // Never falsely mark threads on a temporarily disconnected remote machine as disappeared.
        if (
          stored.machine !== null &&
          !connectedRemoteMachines.has(stored.machine)
        ) {
          skippedMachines.add(stored.machine)
          continue
        }
        disappearedThreads.push(stored)
        if (stored.status !== 'done') {
          const nextStatus: ProjectThreadStatus =
            stored.status === 'ready_for_review'
              ? 'ready_for_review'
              : 'waiting_human'
          const next: ProjectThreadRef =
            nextStatus !== stored.status
              ? {
                  ...stored,
                  status: nextStatus,
                  updatedAt: Math.max(now, stored.updatedAt + 1),
                }
              : stored
          if (next !== stored) {
            await store.upsertThread(project.slug, next)
            updatedThreads.push({ previous: stored, next })
          }
          const wakeEvent: ReconcileWakeEvent = {
            projectSlug: project.slug,
            projectId: project.id,
            threadId: next.id,
            threadTitle: next.title,
            terminalAddress: next.terminalAddress,
            machine: next.machine,
            engine: next.engine,
            kind: 'disappeared',
            previousStatus: stored.status,
            nextStatus: next.status,
            reason: 'terminal_not_found',
            observedAt: now,
          }
          projectWakeEvents.push(wakeEvent)
          allWakeEvents.push(wakeEvent)
        }
        continue
      }

      if (!terminal && isSleeping) {
        // Sleeping terminal stub not present in live terminals array: preserve cleanly.
        continue
      }

      const activeTerminal = terminal!
      const resolvedIdentity = await resolveAndWriteThroughIdentity(
        activeTerminal,
        options,
      )
      const derived = deriveProjectThreadStatus(activeTerminal, stored.status, {
        isSleeping,
        catchUpAttention: options.catchUpAttention,
      })
      const detectedEngine =
        resolvedIdentity?.engine ??
        detectProjectEngineFromTerminal(activeTerminal) ??
        stored.engine
      const branchFromLabel =
        activeTerminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]?.trim()
      const hasPinnedLabel = Object.hasOwn(
        activeTerminal.labels,
        HERDR_PINNED_LABEL,
      )
      const nextPinned = hasPinnedLabel
        ? isPinnedOf(activeTerminal)
        : stored.pinned

      const candidate: ProjectThreadRef = {
        ...stored,
        machine: activeTerminal.machine,
        engine: detectedEngine,
        ...(branchFromLabel ? { branch: branchFromLabel } : {}),
        status: derived.status,
        pinned: nextPinned,
        updatedAt: Math.max(now, stored.updatedAt + 1),
      }

      if (terminalHasChanges(stored, candidate)) {
        await store.upsertThread(project.slug, candidate)
        updatedThreads.push({ previous: stored, next: candidate })
      }

      if (derived.wakeKind) {
        const wakeEvent: ReconcileWakeEvent = {
          projectSlug: project.slug,
          projectId: project.id,
          threadId: candidate.id,
          threadTitle: candidate.title,
          terminalAddress: candidate.terminalAddress,
          machine: candidate.machine,
          engine: candidate.engine,
          kind: derived.wakeKind,
          previousStatus: stored.status,
          nextStatus: candidate.status,
          ...(activeTerminal.exit_code !== null
            ? { exitCode: activeTerminal.exit_code }
            : {}),
          ...(activeTerminal.signal !== null
            ? { signal: activeTerminal.signal }
            : {}),
          ...(activeTerminal.reason ? { reason: activeTerminal.reason } : {}),
          ...(derived.statusMessage
            ? { statusMessage: derived.statusMessage }
            : {}),
          observedAt: now,
        }
        projectWakeEvents.push(wakeEvent)
        allWakeEvents.push(wakeEvent)
      }
    }

    // Re-attach any `vela.project` labeled worker terminals missing from `threads.json`.
    for (const terminal of labeledWorkers) {
      if (matchedAddresses.has(terminal.address)) continue
      const resolvedIdentity = await resolveAndWriteThroughIdentity(
        terminal,
        options,
      )
      const isSleeping = Boolean(snapshot.sleeping?.[terminal.address])
      const derived = deriveProjectThreadStatus(terminal, undefined, {
        isSleeping,
        catchUpAttention: options.catchUpAttention,
      })
      const id = deriveDiscoveredThreadId(terminal, usedIds)
      usedIds.add(id)
      const engine =
        resolvedIdentity?.engine ??
        detectProjectEngineFromTerminal(terminal) ??
        project.engineDefaults.defaultThread.engine
      const branch = terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]?.trim()
      const title = displayTitleOf(terminal, snapshot) || terminal.address
      const createdAt =
        terminal.created_ms > 0 ? Math.trunc(terminal.created_ms) : now
      const discovered: ProjectThreadRef = {
        id,
        title,
        terminalAddress: terminal.address,
        machine: terminal.machine,
        engine,
        ...(branch ? { branch } : {}),
        status: derived.status,
        pinned: isPinnedOf(terminal),
        createdAt,
        updatedAt: now,
      }
      await store.upsertThread(project.slug, discovered)
      addedThreads.push(discovered)

      if (derived.wakeKind) {
        const wakeEvent: ReconcileWakeEvent = {
          projectSlug: project.slug,
          projectId: project.id,
          threadId: discovered.id,
          threadTitle: discovered.title,
          terminalAddress: discovered.terminalAddress,
          machine: discovered.machine,
          engine: discovered.engine,
          kind: derived.wakeKind,
          previousStatus: null,
          nextStatus: discovered.status,
          ...(terminal.exit_code !== null
            ? { exitCode: terminal.exit_code }
            : {}),
          ...(terminal.signal !== null ? { signal: terminal.signal } : {}),
          ...(terminal.reason ? { reason: terminal.reason } : {}),
          ...(derived.statusMessage
            ? { statusMessage: derived.statusMessage }
            : {}),
          observedAt: now,
        }
        projectWakeEvents.push(wakeEvent)
        allWakeEvents.push(wakeEvent)
      }
    }

    projectDiffs.push({
      projectSlug: project.slug,
      projectId: project.id,
      mainStatus,
      mainTerminalAddress: nextMainAddress,
      addedThreads,
      updatedThreads,
      disappearedThreads,
      skippedRemoteMachines: [...skippedMachines].sort(),
      wakeEvents: projectWakeEvents,
    })
  }

  return {
    reconciledAt: now,
    connection: snapshot.connection,
    projects: projectDiffs,
    wakeEvents: allWakeEvents,
    unmatchedTerminals,
  }
}
