/**
 * Startup and `hc` reconnect reconciliation for Vela Projects, plus snapshot
 * trigger hashing and reconcile wake deduplication.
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
  isErroredFinishedTerminal,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  parseProjectTerminalLabels,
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
  updatedThreads: Array<{ previous: ProjectThreadRef; next: ProjectThreadRef }>
  disappearedThreads: ProjectThreadRef[]
  skippedRemoteMachines: string[]
  wakeEvents: ReconcileWakeEvent[]
}

type ReconcileProjectError = { projectSlug: string; message: string }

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
  catchUpAttention?: boolean
  includeArchived?: boolean
  resolveActiveBinding?: ProjectSessionBindingLookup
  resolveSessionIdentity?: ProjectSessionIdentityResolver
  labelTerminal?: (
    t: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  persistedSessionLabels?: Set<string>
  isThreadTurnStalled?: (
    projectSlug: string,
    threadId: string,
    terminal: HerdrTerminal,
  ) => boolean
  now?: () => number
}

function buildReconcileWakeEvent(input: {
  projectSlug: string
  projectId: string
  thread: ProjectThreadRef
  kind: ReconcileWakeEventKind
  previousStatus: ProjectThreadStatus | null
  observedAt: number
  terminal?: HerdrTerminal
  reason?: string | null
  statusMessage?: string
}): ReconcileWakeEvent {
  const { thread, terminal } = input
  const reason = input.reason ?? terminal?.reason ?? undefined
  return {
    projectSlug: input.projectSlug,
    projectId: input.projectId,
    threadId: thread.id,
    threadTitle: thread.title,
    terminalAddress: thread.terminalAddress,
    machine: thread.machine,
    engine: thread.engine,
    kind: input.kind,
    previousStatus: input.previousStatus,
    nextStatus: thread.status,
    ...(terminal && terminal.exit_code !== null
      ? { exitCode: terminal.exit_code }
      : {}),
    ...(terminal && terminal.signal !== null
      ? { signal: terminal.signal }
      : {}),
    ...(reason ? { reason } : {}),
    ...(input.statusMessage ? { statusMessage: input.statusMessage } : {}),
    observedAt: input.observedAt,
  }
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
  for (let suffix = 2; usedIds.has(candidate); suffix++) {
    candidate = `thr_${sanitized}_${suffix}`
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
  const curAddr = project.mainTerminalAddress
  const curTerm = curAddr ? byAddress.get(curAddr) : undefined
  const mk = (
    mainStatus: ProjectReconcileDiff['mainStatus'],
    nextMainAddress: string | null,
    shouldPersistMain = false,
  ) => ({ mainStatus, nextMainAddress, shouldPersistMain })
  if (curTerm?.state === 'live') return mk('live', curTerm.address)
  const liveLabeled = labeledMains.find((t) => t.state === 'live')
  if (liveLabeled) {
    return mk(
      'reattached',
      liveLabeled.address,
      liveLabeled.address !== curAddr,
    )
  }
  if (curTerm) return mk('finished', curTerm.address)
  if (labeledMains[0] && !curAddr)
    return mk('reattached', labeledMains[0].address, true)
  return curAddr ? mk('missing', curAddr) : mk('none', null)
}

async function isConcurrentlyDeletedProject(
  store: ProjectStore,
  slug: string,
  error: unknown,
): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException)?.code
  const msg = error instanceof Error ? error.message : String(error)
  if (code === 'ENOENT' || msg.includes(`Project "${slug}" does not exist`)) {
    return (await store.getProject(slug).catch(() => null)) === null
  }
  return false
}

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
  const connectedRemote = new Set(
    snapshot.machines.filter((m) => m.state === 'connected').map((m) => m.name),
  )
  const labeledBySlug = new Map<string, HerdrTerminal[]>()
  const unmatchedTerminals: ReconcileResult['unmatchedTerminals'] = []

  for (const terminal of snapshot.terminals) {
    const { projectSlug, role } = parseProjectTerminalLabels(terminal)
    if (!projectSlug) continue
    if (!projectBySlug.has(projectSlug)) {
      unmatchedTerminals.push({
        address: terminal.address,
        projectSlug,
        role: role || null,
      })
      continue
    }
    const list = labeledBySlug.get(projectSlug) ?? []
    list.push(terminal)
    labeledBySlug.set(projectSlug, list)
  }

  const projectDiffs: ProjectReconcileDiff[] = []
  const allWakeEvents: ReconcileWakeEvent[] = []
  const errors: ReconcileProjectError[] = []

  for (const project of projects) {
    try {
      const diff = await reconcileSingleProject({
        store,
        project,
        snapshot,
        labeledTerminals: labeledBySlug.get(project.slug) ?? [],
        terminalByAddress,
        connectedRemote,
        now,
        options,
      })
      projectDiffs.push(diff)
      allWakeEvents.push(...diff.wakeEvents)
    } catch (error) {
      if (await isConcurrentlyDeletedProject(store, project.slug, error))
        continue
      errors.push({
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
    errors,
    unmatchedTerminals,
  }
}

async function reconcileSingleProject(ctx: {
  store: ProjectStore
  project: ProjectRecord
  snapshot: HerdrSnapshot
  labeledTerminals: readonly HerdrTerminal[]
  terminalByAddress: ReadonlyMap<string, HerdrTerminal>
  connectedRemote: ReadonlySet<string>
  now: number
  options: ReconcileProjectsOptions
}): Promise<ProjectReconcileDiff> {
  const {
    store,
    project,
    snapshot,
    labeledTerminals,
    terminalByAddress,
    connectedRemote,
    now,
    options,
  } = ctx
  const archivedMainAddrs = new Set(
    (project.previousMainSessions ?? []).map((e) => e.terminalAddress),
  )
  const labeledMains: HerdrTerminal[] = []
  const labeledArchivedMains: HerdrTerminal[] = []
  const labeledWorkers: HerdrTerminal[] = []
  for (const t of labeledTerminals) {
    const role = t.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
    if (
      role === PROJECT_MAIN_ARCHIVE_ROLE ||
      archivedMainAddrs.has(t.address)
    ) {
      labeledArchivedMains.push(t)
    } else if (role === 'main') {
      labeledMains.push(t)
    } else {
      labeledWorkers.push(t)
    }
  }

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
  const wakeEvents: ReconcileWakeEvent[] = []

  for (const stored of storedThreads) {
    matchedAddresses.add(stored.terminalAddress)
    const terminal = terminalByAddress.get(stored.terminalAddress)
    const isSleeping = Boolean(snapshot.sleeping?.[stored.terminalAddress])

    if (!terminal && !isSleeping) {
      if (stored.machine !== null && !connectedRemote.has(stored.machine)) {
        skippedMachines.add(stored.machine)
        continue
      }
      disappearedThreads.push(stored)
      if (stored.status === 'done' || stored.status === 'ready_for_review')
        continue
      const shouldWake =
        stored.status === 'working' ||
        (stored.status === 'waiting_human' && options.catchUpAttention === true)
      let latest = stored
      if (stored.status === 'working') {
        const persisted = await store.mutateThreads(project.slug, (current) => {
          const idx = current.findIndex((i) => i.id === stored.id)
          if (idx < 0) return { result: null }
          const cur = current[idx]!
          if (cur.status !== 'working') return { result: cur }
          const updated: ProjectThreadRef = {
            ...cur,
            status: 'waiting_human',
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
        wakeEvents.push(
          buildReconcileWakeEvent({
            projectSlug: project.slug,
            projectId: project.id,
            thread: latest,
            kind: 'disappeared',
            previousStatus: stored.status,
            reason: 'terminal_not_found',
            observedAt: now,
          }),
        )
      }
      continue
    }
    if (!terminal) continue

    const identity = await resolveAndWriteThroughIdentity(terminal, options)
    const detectedEngine =
      identity?.engine ??
      detectProjectEngineFromTerminal(terminal) ??
      stored.engine
    const branchFromLabel =
      terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]?.trim()
    const hasPinnedLabel = Object.hasOwn(terminal.labels, HERDR_PINNED_LABEL)

    const merged = await store.mutateThreads(project.slug, (current) => {
      const idx = current.findIndex((i) => i.id === stored.id)
      if (idx < 0) return { result: null }
      const cur = current[idx]!
      const derived =
        cur.status !== 'done' &&
        options.isThreadTurnStalled?.(project.slug, cur.id, terminal)
          ? { status: 'waiting_human' as const, wakeKind: null }
          : deriveProjectThreadStatus(terminal, cur.status, {
              isSleeping,
              catchUpAttention: options.catchUpAttention,
            })
      const nextSessionLabel = identity?.sessionLabel ?? cur.sessionLabel
      const candidate: ProjectThreadRef = {
        ...cur,
        machine: terminal.machine,
        engine: detectedEngine,
        ...(nextSessionLabel ? { sessionLabel: nextSessionLabel } : {}),
        ...(branchFromLabel ? { branch: branchFromLabel } : {}),
        status: derived.status,
        pinned: hasPinnedLabel ? isPinnedOf(terminal) : cur.pinned,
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
    if (merged.changed)
      updatedThreads.push({ previous: merged.prev, next: merged.next })
    if (merged.derived.wakeKind) {
      wakeEvents.push(
        buildReconcileWakeEvent({
          projectSlug: project.slug,
          projectId: project.id,
          thread: merged.next,
          kind: merged.derived.wakeKind,
          previousStatus: merged.prev.status,
          terminal,
          statusMessage: merged.derived.statusMessage,
          observedAt: now,
        }),
      )
    }
  }

  for (const terminal of labeledWorkers) {
    if (matchedAddresses.has(terminal.address)) continue
    const identity = await resolveAndWriteThroughIdentity(terminal, options)
    const derived = deriveProjectThreadStatus(terminal, undefined, {
      isSleeping: Boolean(snapshot.sleeping?.[terminal.address]),
      catchUpAttention: options.catchUpAttention,
    })
    const id = deriveDiscoveredThreadId(terminal, usedIds)
    usedIds.add(id)
    const branch = terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]?.trim()
    const discovered: ProjectThreadRef = {
      id,
      title: displayTitleOf(terminal, snapshot) || terminal.address,
      terminalAddress: terminal.address,
      machine: terminal.machine,
      engine:
        identity?.engine ??
        detectProjectEngineFromTerminal(terminal) ??
        project.engineDefaults.defaultThread.engine,
      ...(identity?.sessionLabel
        ? { sessionLabel: identity.sessionLabel }
        : {}),
      ...(branch ? { branch } : {}),
      status: derived.status,
      pinned: isPinnedOf(terminal),
      createdAt:
        terminal.created_ms > 0 ? Math.trunc(terminal.created_ms) : now,
      updatedAt: now,
    }
    const inserted = await store.mutateThreads(project.slug, (current) =>
      current.some(
        (i) =>
          i.terminalAddress === discovered.terminalAddress ||
          i.id === discovered.id,
      )
        ? { result: false }
        : { next: [...current, discovered], result: true },
    )
    if (!inserted) continue
    addedThreads.push(discovered)
    if (derived.wakeKind) {
      wakeEvents.push(
        buildReconcileWakeEvent({
          projectSlug: project.slug,
          projectId: project.id,
          thread: discovered,
          kind: derived.wakeKind,
          previousStatus: null,
          terminal,
          statusMessage: derived.statusMessage,
          observedAt: now,
        }),
      )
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
    wakeEvents,
  }
}

export function buildReconcileTriggerSignature(
  snapshot: HerdrSnapshot,
): string {
  const machines = snapshot.machines
    .filter((m) => m.state === 'connected')
    .map((m) => m.name)
    .sort()
  const terms = snapshot.terminals
    .filter((t) => Boolean(t.labels[PROJECT_LABEL_KEY]?.trim()))
    .map((t) =>
      [
        t.address,
        t.state,
        t.status?.state ?? '',
        t.status?.msg ?? '',
        t.exit_code ?? '',
        t.signal ?? '',
        t.turn,
        t.labels[PROJECT_LABEL_KEY] ?? '',
        t.labels[PROJECT_ROLE_LABEL_KEY] ?? '',
        t.labels[PROJECT_THREAD_LABEL_KEY] ?? '',
        t.labels[PROJECT_GIT_BRANCH_LABEL_KEY] ?? '',
        t.labels[HERDR_PINNED_LABEL] ?? '',
        t.labels['vela.session'] ?? '',
      ].join('\x1f'),
    )
    .sort()
  return [
    snapshot.connection,
    machines.join(','),
    terms.join('\x1e'),
    Object.keys(snapshot.sleeping ?? {})
      .sort()
      .join(','),
  ].join('|')
}

export async function collectWaitingHumanFailureWakes(ctx: {
  result: ReconcileResult
  snapshot: HerdrSnapshot
  store: ProjectStore
  activeWakeKeyByThread: ReadonlyMap<string, string>
  now: number
}): Promise<ReconcileWakeEvent[]> {
  if (ctx.result.projects.length === 0) return []
  const emitted = new Set(
    ctx.result.wakeEvents.map((e) => `${e.projectSlug}:${e.threadId}`),
  )
  const byAddr = new Map(ctx.snapshot.terminals.map((t) => [t.address, t]))
  const out: ReconcileWakeEvent[] = []
  for (const diff of ctx.result.projects) {
    const disappeared = new Set(diff.disappearedThreads.map((t) => t.id))
    for (const thread of await ctx.store
      .listThreads(diff.projectSlug)
      .catch(() => [])) {
      if (thread.status !== 'waiting_human') continue
      const key = `${diff.projectSlug}:${thread.id}`
      const prevKind = ctx.activeWakeKeyByThread.get(key)?.split('|')[3]
      if (
        emitted.has(key) ||
        prevKind === 'error' ||
        prevKind === 'disappeared'
      )
        continue
      const isGone = disappeared.has(thread.id)
      const term =
        isGone || ctx.snapshot.sleeping?.[thread.terminalAddress]
          ? undefined
          : byAddr.get(thread.terminalAddress)
      const isErr =
        term !== undefined &&
        ((term.state === 'finished' && isErroredFinishedTerminal(term)) ||
          (term.state === 'live' && term.status?.state === 'error'))
      if (!isGone && !isErr) continue
      out.push(
        buildReconcileWakeEvent({
          projectSlug: diff.projectSlug,
          projectId: diff.projectId,
          thread,
          kind: isGone ? 'disappeared' : 'error',
          previousStatus: 'waiting_human',
          ...(isGone
            ? { reason: 'terminal_not_found' }
            : {
                terminal: term,
                statusMessage: term?.status?.msg?.trim() || undefined,
              }),
          observedAt: ctx.now,
        }),
      )
    }
  }
  return out
}

export function filterFreshReconcileWakes(
  result: ReconcileResult,
  snapshot: HerdrSnapshot,
  activeWakeKeyByThread: Map<string, string>,
  extraWakes: readonly ReconcileWakeEvent[] = [],
): ReconcileWakeEvent[] {
  for (const diff of result.projects) {
    for (const c of diff.updatedThreads) {
      if (c.next.status === 'working' || c.next.status === 'done') {
        activeWakeKeyByThread.delete(`${diff.projectSlug}:${c.next.id}`)
      }
    }
  }
  for (const term of snapshot.terminals) {
    if (term.state === 'live' && term.status?.state === 'working') {
      const { projectSlug, threadId } = parseProjectTerminalLabels(term)
      if (projectSlug && threadId)
        activeWakeKeyByThread.delete(`${projectSlug}:${threadId}`)
    }
  }
  const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
  const fresh: ReconcileWakeEvent[] = []
  for (const ev of [...result.wakeEvents, ...extraWakes]) {
    const tk = `${ev.projectSlug}:${ev.threadId}`
    const term = byAddr.get(ev.terminalAddress)
    const sig = [
      ev.projectSlug,
      ev.threadId,
      ev.terminalAddress,
      ev.kind,
      ev.nextStatus,
      term?.state ?? 'missing',
      term?.turn ?? -1,
      term?.exit_code ?? '',
      term?.signal ?? '',
    ].join('|')
    if (activeWakeKeyByThread.get(tk) === sig) continue
    activeWakeKeyByThread.set(tk, sig)
    fresh.push(ev)
  }
  return fresh
}
