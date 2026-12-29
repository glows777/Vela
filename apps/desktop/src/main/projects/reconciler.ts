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
} from '../../shared/herdr.ts'
import {
  displayTitleOf,
  isPinnedOf,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_MAIN_ARCHIVE_ROLE,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import type { ProjectStore } from './store.ts'
import {
  deriveProjectThreadStatus,
  detectProjectEngineFromTerminal,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  parseSessionLabelIdentity,
  type ReconcileWakeEventKind,
  resolveAndWriteThroughIdentity,
} from './thread-status.ts'

export {
  deriveProjectThreadStatus,
  detectProjectEngineFromTerminal,
  type ProjectSessionIdentityResolver,
  parseSessionLabelIdentity,
}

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

type ReconcileProjectError = {
  projectSlug: string
  message: string
}

export type ReconcileResult = {
  reconciledAt: number
  connection: HerdrConnectionState
  projects: ProjectReconcileDiff[]
  wakeEvents: ReconcileWakeEvent[]
  errors: ReconcileProjectError[]
  unmatchedTerminals: Array<{
    address: string
    projectSlug: string
    role: string | null
  }>
}

export type ReconcileProjectsOptions = {
  /** Emit catch-up wake events for terminals still actively in `blocked`/`error` state on startup/reconnect. */
  catchUpAttention?: boolean
  /** Include archived projects during reconciliation (default `false`). */
  includeArchived?: boolean
  /** Optional `HerdrTranscriptService.resolveActiveBinding` adapter for live H2 `P0`/`P2` claims. */
  resolveActiveBinding?: ProjectSessionBindingLookup
  /** Optional authoritative session identity resolver (H2 integration hook). */
  resolveSessionIdentity?: ProjectSessionIdentityResolver
  /** Optional label writer for idempotent `vela.session` write-through when resolved. */
  labelTerminal?: (
    terminal: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  /** Shared write-through dedup set for H2 `ensurePersistedSessionIdentity`. */
  persistedSessionLabels?: Set<string>
  /** Optional predicate preserving `waiting_human` for idle threads stalled by Unclosed Turn Guard. */
  isThreadTurnStalled?: (
    projectSlug: string,
    threadId: string,
    terminal: HerdrTerminal,
  ) => boolean
  /** Clock override for deterministic tests. */
  now?: () => number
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
    a.sessionLabel !== b.sessionLabel ||
    a.repoId !== b.repoId ||
    a.worktreePath !== b.worktreePath ||
    a.cwd !== b.cwd ||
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

async function isConcurrentlyDeletedProject(
  store: ProjectStore,
  slug: string,
  error: unknown,
): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException)?.code
  const message = error instanceof Error ? error.message : String(error)
  if (
    code === 'ENOENT' ||
    message.includes(`Project "${slug}" does not exist`)
  ) {
    const existing = await store.getProject(slug).catch(() => null)
    return existing === null
  }
  return false
}

/**
 * Reconciles `herdr-core` snapshot terminals bearing `vela.project` labels against
 * every project's `threads.json` and `project.mainTerminalAddress`.
 *
 * No-ops safely when `snapshot.connection !== 'connected'` so transient disconnects
 * never falsely mark live threads as disappeared. Skips projects deleted concurrently
 * and finishes remaining healthy projects before surfacing unexpected errors.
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
      errors: [],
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
  const projectErrors: ReconcileProjectError[] = []

  for (const project of projects) {
    try {
      const diff = await reconcileSingleProject({
        store,
        project,
        snapshot,
        labeledTerminals: labeledBySlug.get(project.slug) ?? [],
        terminalByAddress,
        connectedRemoteMachines,
        now,
        options,
      })
      projectDiffs.push(diff)
      allWakeEvents.push(...diff.wakeEvents)
    } catch (error) {
      if (await isConcurrentlyDeletedProject(store, project.slug, error)) {
        continue
      }
      projectErrors.push({
        projectSlug: project.slug,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    reconciledAt: now,
    connection: snapshot.connection,
    projects: projectDiffs,
    wakeEvents: allWakeEvents,
    errors: projectErrors,
    unmatchedTerminals,
  }
}

async function reconcileSingleProject(ctx: {
  store: ProjectStore
  project: ProjectRecord
  snapshot: HerdrSnapshot
  labeledTerminals: readonly HerdrTerminal[]
  terminalByAddress: ReadonlyMap<string, HerdrTerminal>
  connectedRemoteMachines: ReadonlySet<string>
  now: number
  options: ReconcileProjectsOptions
}): Promise<ProjectReconcileDiff> {
  const {
    store,
    project,
    snapshot,
    labeledTerminals,
    terminalByAddress,
    connectedRemoteMachines,
    now,
    options,
  } = ctx

  const archivedMainAddrs = new Set(
    (project.previousMainSessions ?? []).map((entry) => entry.terminalAddress),
  )
  const labeledMains = labeledTerminals.filter(
    (t) =>
      t.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main' &&
      !archivedMainAddrs.has(t.address),
  )
  const labeledArchivedMains = labeledTerminals.filter(
    (t) =>
      t.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === PROJECT_MAIN_ARCHIVE_ROLE ||
      archivedMainAddrs.has(t.address),
  )
  const labeledWorkers = labeledTerminals.filter((t) => {
    const role = t.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
    return (
      role !== 'main' &&
      role !== PROJECT_MAIN_ARCHIVE_ROLE &&
      !archivedMainAddrs.has(t.address)
    )
  })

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
  for (const mainTerm of [...labeledMains, ...labeledArchivedMains]) {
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
      if (
        stored.machine !== null &&
        !connectedRemoteMachines.has(stored.machine)
      ) {
        skippedMachines.add(stored.machine)
        continue
      }
      disappearedThreads.push(stored)
      if (stored.status === 'done' || stored.status === 'ready_for_review') {
        continue
      }
      const shouldWake =
        stored.status === 'working' ||
        (stored.status === 'waiting_human' && options.catchUpAttention === true)
      const transitioned = stored.status === 'working'
      const nextStatus: ProjectThreadStatus = 'waiting_human'
      let latest = stored
      if (transitioned) {
        const persisted = await store.mutateThreads(project.slug, (current) => {
          const idx = current.findIndex((item) => item.id === stored.id)
          if (idx < 0) return { result: null }
          const cur = current[idx]!
          if (cur.status !== 'working') return { result: cur }
          const updated: ProjectThreadRef = {
            ...cur,
            status: nextStatus,
            updatedAt: Math.max(now, cur.updatedAt + 1),
          }
          const next = [...current]
          next[idx] = updated
          return { next, result: updated }
        })
        if (persisted && persisted.status !== stored.status) {
          latest = persisted
          updatedThreads.push({ previous: stored, next: persisted })
        }
      }
      if (shouldWake) {
        projectWakeEvents.push({
          projectSlug: project.slug,
          projectId: project.id,
          threadId: latest.id,
          threadTitle: latest.title,
          terminalAddress: latest.terminalAddress,
          machine: latest.machine,
          engine: latest.engine,
          kind: 'disappeared',
          previousStatus: stored.status,
          nextStatus: latest.status,
          reason: 'terminal_not_found',
          observedAt: now,
        })
      }
      continue
    }

    if (!terminal && isSleeping) continue

    const activeTerminal = terminal!
    const resolvedIdentity = await resolveAndWriteThroughIdentity(
      activeTerminal,
      options,
    )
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

    const merged = await store.mutateThreads(project.slug, (current) => {
      const idx = current.findIndex((item) => item.id === stored.id)
      if (idx < 0) return { result: null }
      const cur = current[idx]!
      const derived =
        cur.status === 'waiting_human' &&
        options.isThreadTurnStalled?.(project.slug, cur.id, activeTerminal)
          ? { status: 'waiting_human' as const, wakeKind: null }
          : deriveProjectThreadStatus(activeTerminal, cur.status, {
              isSleeping,
              catchUpAttention: options.catchUpAttention,
            })
      const nextPinned = hasPinnedLabel
        ? isPinnedOf(activeTerminal)
        : cur.pinned
      const nextSessionLabel =
        resolvedIdentity?.sessionLabel ?? cur.sessionLabel
      const candidate: ProjectThreadRef = {
        ...cur,
        machine: activeTerminal.machine,
        engine: detectedEngine,
        ...(nextSessionLabel ? { sessionLabel: nextSessionLabel } : {}),
        ...(branchFromLabel ? { branch: branchFromLabel } : {}),
        status: derived.status,
        pinned: nextPinned,
        updatedAt: Math.max(now, cur.updatedAt + 1),
      }
      if (!terminalHasChanges(cur, candidate)) {
        return { result: { changed: false, prev: cur, next: cur, derived } }
      }
      const next = [...current]
      next[idx] = candidate
      return {
        next,
        result: { changed: true, prev: cur, next: candidate, derived },
      }
    })

    if (!merged) continue
    const effectiveThread = merged.next
    if (merged.changed) {
      updatedThreads.push({ previous: merged.prev, next: merged.next })
    }

    if (merged.derived.wakeKind) {
      projectWakeEvents.push({
        projectSlug: project.slug,
        projectId: project.id,
        threadId: effectiveThread.id,
        threadTitle: effectiveThread.title,
        terminalAddress: effectiveThread.terminalAddress,
        machine: effectiveThread.machine,
        engine: effectiveThread.engine,
        kind: merged.derived.wakeKind,
        previousStatus: merged.prev.status,
        nextStatus: effectiveThread.status,
        ...(activeTerminal.exit_code !== null
          ? { exitCode: activeTerminal.exit_code }
          : {}),
        ...(activeTerminal.signal !== null
          ? { signal: activeTerminal.signal }
          : {}),
        ...(activeTerminal.reason ? { reason: activeTerminal.reason } : {}),
        ...(merged.derived.statusMessage
          ? { statusMessage: merged.derived.statusMessage }
          : {}),
        observedAt: now,
      })
    }
  }

  // Re-attach any `vela.project` labeled worker terminals missing from `threads.json`
  // atomically inside `.project-<slug>.lock` so a concurrent launch/adopt write can NEVER be overwritten.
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
      ...(resolvedIdentity?.sessionLabel
        ? { sessionLabel: resolvedIdentity.sessionLabel }
        : {}),
      ...(branch ? { branch } : {}),
      status: derived.status,
      pinned: isPinnedOf(terminal),
      createdAt,
      updatedAt: now,
    }

    const inserted = await store.mutateThreads(project.slug, (current) => {
      const existing = current.find(
        (item) =>
          item.terminalAddress === discovered.terminalAddress ||
          item.id === discovered.id,
      )
      if (existing) {
        return { result: false }
      }
      return { next: [...current, discovered], result: true }
    })
    if (!inserted) continue

    addedThreads.push(discovered)
    if (derived.wakeKind) {
      projectWakeEvents.push({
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
      })
    }
  }

  return {
    projectSlug: project.slug,
    projectId: project.id,
    mainStatus,
    mainTerminalAddress: nextMainAddress,
    addedThreads,
    updatedThreads,
    disappearedThreads,
    skippedRemoteMachines: [...skippedMachines].sort(),
    wakeEvents: projectWakeEvents,
  }
}
