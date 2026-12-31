/**
 * Pure terminal-engine detection, H2 session-identity wiring, declarative
 * `HerdrTerminal -> ProjectThreadStatus` transitions, and shared Project/Thread
 * lookup & terminal cleanup primitives.
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  HERDR_PINNED_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import {
  buildResumedEngineArgv,
  extractAllowedLaunchFlags,
} from '../../shared/herdr-ops.ts'
import {
  parseHerdrSessionLabel,
  toStaticResumeTarget,
} from '../../shared/herdr-resume.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_MAIN_ARCHIVE_ROLE,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import type { SessionBinding } from '../herdr/parsers/types.ts'
import {
  ensurePersistedSessionIdentity,
  formatVelaSessionLabel,
  type IdentityClaim,
  type ResolvedSessionIdentity,
  resolveTerminalSessionIdentity,
  type SessionIdentityTier,
} from '../herdr/session-identity.ts'
import { isTerminalNotFoundError } from '../herdr/terminal-lifecycle/index.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { ManagedTrustPolicy } from '../herdr/worktree-trust.ts'
import { attachProjectSessionBundleToArgv } from './launcher-argv.ts'
import type { MaterializedProjectSessionBundle } from './session-bundle.ts'
import type { ProjectStore } from './store.ts'

const VALID_ENGINES = new Set<ProjectEngineId>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])
const VELA_SESSION_LABEL_KEY = 'vela.session'
const ABNORMAL_FINISH_REASONS = new Set([
  'killed',
  'lost',
  'error',
  'failed',
  'crashed',
  'timeout',
  'timed_out',
  'aborted',
])

export type ReconcileWakeEventKind =
  | 'waiting_human'
  | 'completed'
  | 'error'
  | 'disappeared'

export type ProjectTerminalSessionIdentity = {
  engine: ProjectEngineId
  sessionId: string
  sessionLabel?: string
  tier?: SessionIdentityTier
  source?: ResolvedSessionIdentity['source']
  path?: string
}

export type ProjectSessionIdentityResolver = (
  terminal: HerdrTerminal,
) =>
  | Promise<ProjectTerminalSessionIdentity | null>
  | ProjectTerminalSessionIdentity
  | null

export type ProjectSessionBindingLookup = (
  address: string,
) =>
  | Promise<{ binding: SessionBinding } | null>
  | { binding: SessionBinding }
  | null

export type ResolveProjectIdentityOptions = {
  resolveActiveBinding?: ProjectSessionBindingLookup
  resolveSessionIdentity?: ProjectSessionIdentityResolver
  labelTerminal?: (
    t: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  persistedSessionLabels?: Set<string>
}

export type ParsedProjectTerminalLabels = {
  projectSlug: string
  role: string
  threadId: string
  sessionLabel: string
  isReadonlyArchive: boolean
}

export function parseProjectTerminalLabels(
  term: Pick<HerdrTerminal, 'labels'>,
): ParsedProjectTerminalLabels {
  const projectSlug = term.labels[PROJECT_LABEL_KEY]?.trim() ?? ''
  const role = term.labels[PROJECT_ROLE_LABEL_KEY]?.trim() ?? ''
  const threadId = term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ?? ''
  const sessionLabel = term.labels[VELA_SESSION_LABEL_KEY]?.trim() ?? ''
  const isReadonlyArchive =
    role === PROJECT_MAIN_ARCHIVE_ROLE ||
    (Boolean(projectSlug) &&
      term.labels[PROJECT_READONLY_LABEL_KEY]?.trim() === '1')
  return { projectSlug, role, threadId, sessionLabel, isReadonlyArchive }
}

export function asProjectEngine(
  raw: string | null | undefined,
): ProjectEngineId | null {
  const norm = normalizeHerdrEngine(raw)
  return norm && VALID_ENGINES.has(norm as ProjectEngineId)
    ? (norm as ProjectEngineId)
    : null
}

export function parseSessionLabelIdentity(
  rawLabel: string | undefined,
): ProjectTerminalSessionIdentity | null {
  const trimmed = rawLabel?.trim()
  if (!trimmed) return null
  const t = toStaticResumeTarget(parseHerdrSessionLabel(trimmed, null, false))
  return t
    ? {
        engine: t.engine,
        sessionId: t.sessionId,
        sessionLabel: trimmed,
        ...(t.path ? { path: t.path } : {}),
      }
    : null
}

export async function resolveProjectTerminalIdentity(
  terminal: HerdrTerminal,
  options: Pick<
    ResolveProjectIdentityOptions,
    'resolveActiveBinding' | 'resolveSessionIdentity'
  > = {},
): Promise<{
  resolved: ResolvedSessionIdentity | null
  identity: ProjectTerminalSessionIdentity | null
}> {
  let activeBinding: SessionBinding | null = null
  if (options.resolveActiveBinding) {
    try {
      activeBinding =
        (await options.resolveActiveBinding(terminal.address))?.binding ?? null
    } catch {
      activeBinding = null
    }
  }
  const extraClaims: IdentityClaim[] = []
  if (options.resolveSessionIdentity) {
    const custom = await options.resolveSessionIdentity(terminal)
    if (custom?.sessionId?.trim()) {
      extraClaims.push({
        engine: custom.engine,
        sessionId: custom.sessionId.trim(),
        tier: custom.tier ?? 'P2',
        source: custom.source ?? 'engine_hook',
        ...(custom.path ? { path: custom.path } : {}),
      })
    }
  }
  const resolved = resolveTerminalSessionIdentity({
    terminal,
    activeBinding,
    ...(extraClaims.length > 0 ? { extraClaims } : {}),
  })
  if (!resolved) return { resolved: null, identity: null }
  return {
    resolved,
    identity: {
      engine: resolved.engine,
      sessionId: resolved.sessionId,
      sessionLabel: formatVelaSessionLabel(resolved.engine, resolved.sessionId),
      tier: resolved.tier,
      source: resolved.source,
      ...(resolved.path ? { path: resolved.path } : {}),
    },
  }
}

export async function resolveAndWriteThroughIdentity(
  terminal: HerdrTerminal,
  options: ResolveProjectIdentityOptions,
): Promise<ProjectTerminalSessionIdentity | null> {
  const { resolved, identity } = await resolveProjectTerminalIdentity(
    terminal,
    options,
  )
  if (!resolved || !identity) return null
  if (options.labelTerminal) {
    await ensurePersistedSessionIdentity({
      terminal,
      identity: resolved,
      labelFn: options.labelTerminal,
      persisted: options.persistedSessionLabels,
    })
  }
  return identity
}

export function buildProjectThreadLabels(
  project: ProjectRecord,
  thread: ProjectThreadRef,
  sessionLabel?: string,
): Record<string, string> {
  return {
    [PROJECT_LABEL_KEY]: project.slug,
    [PROJECT_ROLE_LABEL_KEY]: 'thread',
    [PROJECT_THREAD_LABEL_KEY]: thread.id,
    [PROJECT_ID_LABEL_KEY]: project.id,
    [HERDR_TITLE_LABEL]: thread.title,
    ...(thread.branch ? { [PROJECT_GIT_BRANCH_LABEL_KEY]: thread.branch } : {}),
    ...(thread.pinned ? { [HERDR_PINNED_LABEL]: '1' } : {}),
    ...(sessionLabel ? { [VELA_SESSION_LABEL_KEY]: sessionLabel } : {}),
  }
}

export function detectProjectEngineFromTerminal(
  t: Pick<
    HerdrTerminal,
    'engine' | 'status' | 'foreground' | 'argv' | 'labels'
  >,
): ProjectEngineId | null {
  const sl = t.labels[VELA_SESSION_LABEL_KEY]?.trim()
  const colon = sl ? sl.indexOf(':') : -1
  if (sl && colon > 0) {
    const eng = asProjectEngine(sl.slice(0, colon))
    if (eng) return eng
  }
  const fg = t.foreground?.argv.length
    ? unwrapHerdrShellArgv(t.foreground.argv)
    : []
  const raw = t.argv.length ? unwrapHerdrShellArgv(t.argv) : []
  for (const c of [
    t.status?.app,
    t.engine,
    t.foreground?.name,
    fg[0],
    raw[0],
  ]) {
    const eng = asProjectEngine(c)
    if (eng) return eng
  }
  return null
}

export function isErroredFinishedTerminal(t: HerdrTerminal): boolean {
  if (
    t.status?.state === 'error' ||
    t.signal !== null ||
    (t.exit_code !== null && t.exit_code !== 0)
  ) {
    return true
  }
  const reason = t.reason?.trim().toLowerCase()
  return Boolean(reason && ABNORMAL_FINISH_REASONS.has(reason))
}

/** Declarative terminal signal -> thread status & wake transition evaluator. */
export function deriveProjectThreadStatus(
  terminal: HerdrTerminal,
  prev?: ProjectThreadStatus,
  options?: { isSleeping?: boolean; catchUpAttention?: boolean },
): {
  status: ProjectThreadStatus
  wakeKind: ReconcileWakeEventKind | null
  statusMessage?: string
} {
  if (options?.isSleeping) {
    return {
      status: prev === 'done' ? 'done' : 'ready_for_review',
      wakeKind: null,
    }
  }
  const msg = terminal.status?.msg?.trim() || undefined
  const out = (
    status: ProjectThreadStatus,
    wakeKind: ReconcileWakeEventKind | null,
  ) => ({ status, wakeKind, ...(msg ? { statusMessage: msg } : {}) })
  const completedWake =
    prev === undefined || prev === 'working' || prev === 'waiting_human'
      ? ('completed' as const)
      : null
  const attnWake = (kind: 'error' | 'waiting_human') =>
    prev !== 'waiting_human' || options?.catchUpAttention ? kind : null

  if (terminal.state === 'finished') {
    if (prev === 'done') return { status: 'done', wakeKind: null }
    return isErroredFinishedTerminal(terminal)
      ? out('waiting_human', attnWake('error'))
      : out('ready_for_review', completedWake)
  }
  switch (terminal.status?.state) {
    case 'blocked':
      return out('waiting_human', attnWake('waiting_human'))
    case 'error':
      return prev === 'done'
        ? { status: 'done', wakeKind: null }
        : out('waiting_human', attnWake('error'))
    case 'working':
      return out('working', null)
    case 'done':
      return prev === 'done'
        ? { status: 'done', wakeKind: null }
        : out('ready_for_review', completedWake)
    default:
      if (prev === 'done' || prev === 'ready_for_review') {
        return { status: prev, wakeKind: null }
      }
      return terminal.turn > 0
        ? { status: 'ready_for_review', wakeKind: 'completed' }
        : { status: 'working', wakeKind: null }
  }
}

export async function reclaimProjectTerminalZeroPty(
  client: {
    kill?(address: string): Promise<unknown>
    rm?(address: string): Promise<unknown>
  },
  address: string,
  isLive: boolean,
): Promise<string | null> {
  if ((isLive && !client.kill) || !client.rm) return 'reclaim_unavailable'
  if (isLive) {
    try {
      await client.kill!(address)
    } catch (cause) {
      if (!isTerminalNotFoundError(cause)) return 'kill_failed'
    }
  }
  try {
    await client.rm(address)
  } catch (cause) {
    if (!isTerminalNotFoundError(cause)) return 'rm_failed'
  }
  return null
}

/** Shared terminal stop/reclaim loop for project archive, delete, and worktree GC. */
export async function stopOwnedProjectTerminals(input: {
  slug?: string
  mode: 'archive' | 'delete'
  client: {
    getSnapshot(): HerdrSnapshot
    kill?(address: string): Promise<unknown>
    rm?(address: string): Promise<unknown>
  }
  sleepPolicy?: {
    isTerminalSleeping(address: string): boolean
    sleepTerminalIfPossible(address: string): Promise<boolean>
    forgetSleepingTerminal(address: string): void
  } | null
  capturedProject?: ProjectRecord | null
  capturedThreads?: readonly ProjectThreadRef[]
  preStoppedAddresses?: ReadonlySet<string>
  includeLabeledFromSnapshot?: boolean
  onError?: (cause: unknown) => void
}): Promise<Set<string>> {
  const { client, sleepPolicy, mode } = input
  const addrs = new Set<string>()
  if (input.capturedProject?.mainTerminalAddress) {
    addrs.add(input.capturedProject.mainTerminalAddress)
  }
  for (const t of input.capturedThreads ?? []) {
    if (t.terminalAddress) addrs.add(t.terminalAddress)
  }
  if (input.includeLabeledFromSnapshot && input.slug) {
    for (const term of client.getSnapshot().terminals) {
      if (term.labels[PROJECT_LABEL_KEY]?.trim() === input.slug) {
        addrs.add(term.address)
      }
    }
  }
  const stopped = new Set<string>(input.preStoppedAddresses ?? [])
  for (const addr of addrs) {
    if (stopped.has(addr)) continue
    const snap = client.getSnapshot()
    if (
      mode === 'archive' &&
      (sleepPolicy?.isTerminalSleeping(addr) || snap.sleeping?.[addr])
    ) {
      stopped.add(addr)
      continue
    }
    const term = snap.terminals.find((t) => t.address === addr)
    let ok = term?.state !== 'live'
    if (term?.state === 'live') {
      if (client.kill) {
        try {
          await client.kill(addr)
          ok = true
        } catch (cause) {
          if (isTerminalNotFoundError(cause)) ok = true
          else input.onError?.(cause)
        }
      } else if (mode === 'archive' && term.machine === null && sleepPolicy) {
        ok = await sleepPolicy.sleepTerminalIfPossible(addr)
      }
    }
    if (ok) {
      stopped.add(addr)
      if (mode === 'delete') {
        if (term && client.rm) await client.rm(addr).catch(() => {})
        sleepPolicy?.forgetSleepingTerminal(addr)
      }
    }
  }
  return stopped
}

/** Clears Project labels, kills, and removes a failed/rolled-back terminal launch. */
export async function cleanupRolledBackProjectTerminal(
  client: {
    label(address: string, labels: Record<string, string>): Promise<unknown>
    kill?(address: string): Promise<unknown>
    rm?(address: string): Promise<unknown>
  },
  address: string,
): Promise<void> {
  await client
    .label(address, {
      [PROJECT_LABEL_KEY]: '',
      [PROJECT_ROLE_LABEL_KEY]: '',
      [PROJECT_THREAD_LABEL_KEY]: '',
      [PROJECT_ID_LABEL_KEY]: '',
    })
    .catch(() => {})
  await client.kill?.(address).catch(() => {})
  await client.rm?.(address).catch(() => {})
}

export function resolveWakeBypassPermissions(
  currentTerm: { labels?: Record<string, string> } | null | undefined,
  allowedFlags: readonly string[],
  defaultBypass: boolean | null | undefined,
): boolean | undefined {
  const prior = currentTerm?.labels?.['vela.permission_mode']
    ?.trim()
    .toLowerCase()
  if (prior === 'ask') return false
  if (prior === 'bypass') return true
  const hasBypass =
    allowedFlags.includes('--dangerously-skip-permissions') ||
    allowedFlags.includes('--dangerously-bypass-approvals-and-sandbox') ||
    allowedFlags.includes('--yolo') ||
    (allowedFlags.includes('--permission-mode') &&
      allowedFlags[allowedFlags.indexOf('--permission-mode') + 1] ===
        'bypassPermissions')
  return hasBypass ? true : (defaultBypass ?? undefined)
}

export function resolveProjectThreadWakeTrustPolicy(input: {
  worktreePath?: string
  matchedRepoPath?: string | null
  wakeCwd: string
  projectDir: string
  workspaceDir?: string
  projectsRoot: string
}): ManagedTrustPolicy | undefined {
  if (input.worktreePath?.trim() && input.matchedRepoPath?.trim()) {
    return { kind: 'vela_project_worktree' }
  }
  const ws = input.workspaceDir?.trim() || join(input.projectDir, 'workspace')
  return resolve(input.wakeCwd) === resolve(ws)
    ? { kind: 'vela_owned_project_dir', projectsRoot: input.projectsRoot }
    : undefined
}

export type ThreadWakePatch = {
  terminalAddress?: string
  sessionLabel?: string
  branch?: string
  worktreeCleanedAt?: number | null
}

export function applyThreadWakePatch(
  cur: ProjectThreadRef,
  patch: ThreadWakePatch,
  nowMs: number,
): ProjectThreadRef | null {
  const nextAddr = patch.terminalAddress ?? cur.terminalAddress
  const nextLabel = patch.sessionLabel ?? cur.sessionLabel
  const nextBranch = patch.branch ?? cur.branch
  const nextCleanedAt =
    patch.worktreeCleanedAt === null
      ? undefined
      : (patch.worktreeCleanedAt ?? cur.worktreeCleanedAt)
  if (
    nextAddr === cur.terminalAddress &&
    nextLabel === cur.sessionLabel &&
    nextBranch === cur.branch &&
    nextCleanedAt === cur.worktreeCleanedAt
  ) {
    return null
  }
  const next: ProjectThreadRef = {
    ...cur,
    terminalAddress: nextAddr,
    ...(nextLabel ? { sessionLabel: nextLabel } : {}),
    ...(nextBranch ? { branch: nextBranch } : {}),
    updatedAt: Math.max(nowMs, cur.updatedAt + 1),
  }
  if (nextCleanedAt === undefined) delete next.worktreeCleanedAt
  else next.worktreeCleanedAt = nextCleanedAt
  return next
}

export async function ensureWakeWorktreeReady(input: {
  project: ProjectRecord
  thread: ProjectThreadRef
  matchedRepoPath?: string
  worktreeService?: GitWorktreeService
  patchThread: (patch: ThreadWakePatch) => Promise<ProjectThreadRef | null>
}): Promise<{ thread: ProjectThreadRef; recreated: boolean }> {
  const wtPath = input.thread.worktreePath?.trim()
  if (!wtPath || !input.worktreeService?.recreateWorktreeAtPath) {
    return { thread: input.thread, recreated: false }
  }
  const needsRecreate =
    input.thread.worktreeCleanedAt !== undefined ||
    (input.thread.machine === null && !existsSync(wtPath))
  if (!needsRecreate) return { thread: input.thread, recreated: false }
  const singleRepo =
    input.project.repos.length === 1 &&
    input.project.repos[0]?.machine === input.thread.machine
      ? input.project.repos[0]?.path?.trim()
      : undefined
  const repoPath = input.matchedRepoPath?.trim() || singleRepo
  if (!repoPath) {
    throw new Error(
      `Cannot recreate cleaned worktree "${wtPath}" for thread "${input.thread.id}": matching repository is no longer configured on project "${input.project.slug}".`,
    )
  }
  const res = await input.worktreeService.recreateWorktreeAtPath({
    machine: input.thread.machine,
    repoPath,
    worktreePath: wtPath,
    ...(input.thread.branch && input.thread.branch !== 'HEAD'
      ? { branchName: input.thread.branch }
      : {}),
    ...(input.thread.baseRef ? { baseRef: input.thread.baseRef } : {}),
    runSetupScript: Boolean(input.project.worktreeSetupScript.trim()),
  })
  if (res.recreated || input.thread.worktreeCleanedAt !== undefined) {
    const validBranch =
      res.branchName && res.branchName !== 'HEAD' ? res.branchName : undefined
    const patched =
      (await input.patchThread({
        ...(validBranch ? { branch: validBranch } : {}),
        worktreeCleanedAt: null,
      })) ?? input.thread
    return { thread: patched, recreated: res.recreated }
  }
  return { thread: input.thread, recreated: false }
}

/** Fetches a project with consistent missing/archived guards across controllers. */
export async function requireProject(
  store: ProjectStore,
  slug: string,
  opts?: { allowArchived?: boolean; rpcError?: boolean; action?: string },
): Promise<ProjectRecord> {
  const mkErr = (msg: string) =>
    opts?.rpcError ? new BridgeRpcError('invalid_request', msg) : new Error(msg)
  const project = await store.getProject(slug)
  if (!project) throw mkErr(`Project "${slug}" does not exist.`)
  if (!opts?.allowArchived && project.archived) {
    const tail = opts?.action
      ? `Unarchive it before ${opts.action}.`
      : 'Unarchive it first.'
    throw mkErr(`Project "${project.slug}" is archived. ${tail}`)
  }
  return project
}

/** Fetches a project and one of its threads, throwing an actionable error if missing. */
export async function requireProjectThread(
  store: ProjectStore,
  slug: string,
  threadId: string,
  opts?: { allowArchived?: boolean; rpcError?: boolean; action?: string },
): Promise<{ project: ProjectRecord; thread: ProjectThreadRef }> {
  const project = await requireProject(store, slug, {
    allowArchived: opts?.allowArchived ?? true,
    rpcError: opts?.rpcError,
    action: opts?.action,
  })
  const thread = (await store.listThreads(project.slug)).find(
    (t) => t.id === threadId,
  )
  if (!thread) {
    const msg = `Thread "${threadId}" does not exist in project "${project.slug}".`
    throw opts?.rpcError
      ? new BridgeRpcError('invalid_request', msg)
      : new Error(msg)
  }
  return { project, thread }
}

/** Atomically transforms one thread entry in `threads.json`, throwing if absent. */
export async function mutateProjectThreadById(
  store: ProjectStore,
  slug: string,
  threadId: string,
  transform: (cur: ProjectThreadRef) => ProjectThreadRef,
): Promise<ProjectThreadRef> {
  return await store.mutateThreads(slug, (existing) => {
    const idx = existing.findIndex((t) => t.id === threadId)
    if (idx < 0) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${slug}".`,
      )
    }
    const nextThread = transform(existing[idx]!)
    const next = [...existing]
    next[idx] = nextThread
    return { next, result: nextThread }
  })
}

/** Builds the `HerdrRunInput` and managed trust policy for 0-PTY thread resume. */
export function buildZeroPtyWakeLaunchSpec(input: {
  project: ProjectRecord
  thread: ProjectThreadRef
  identity: ProjectTerminalSessionIdentity
  currentTerm: HerdrTerminal | null
  matchedRepoPath: string | null | undefined
  projectDir: string
  workspaceDir?: string
  projectsRoot: string
  env: Record<string, string>
  sessionBundle?: MaterializedProjectSessionBundle | null
  defaultBypassPermissions: boolean | null | undefined
}): {
  sessionLabel: string
  runInput: HerdrRunInput
  managedTrustPolicy: ManagedTrustPolicy | undefined
} {
  const sessionLabel =
    input.identity.sessionLabel ??
    `${input.identity.engine}:id:${input.identity.sessionId}`
  const sourceArgv = input.currentTerm?.foreground?.argv.length
    ? input.currentTerm.foreground.argv
    : (input.currentTerm?.argv ?? [])
  const allowedFlags = extractAllowedLaunchFlags(
    input.identity.engine,
    sourceArgv,
  )
  const wakeCwd =
    input.thread.worktreePath?.trim() ||
    input.thread.cwd?.trim() ||
    input.currentTerm?.foreground?.cwd?.trim() ||
    input.currentTerm?.cwd?.trim() ||
    input.matchedRepoPath?.trim() ||
    input.workspaceDir?.trim() ||
    join(input.projectDir, 'workspace')
  const bypass = resolveWakeBypassPermissions(
    input.currentTerm,
    allowedFlags,
    input.defaultBypassPermissions,
  )
  const runInput: HerdrRunInput = {
    argv: attachProjectSessionBundleToArgv(
      buildResumedEngineArgv(
        input.identity.engine,
        input.identity.sessionId,
        allowedFlags,
        input.identity.path,
      ),
      input.identity.engine,
      input.sessionBundle,
    ),
    cwd: wakeCwd,
    ...(input.thread.machine ? { on: input.thread.machine } : {}),
    env: input.env,
    labels: buildProjectThreadLabels(input.project, input.thread, sessionLabel),
    background: true,
    keep: true,
    ...(bypass !== undefined ? { bypassPermissions: bypass } : {}),
  }
  const managedTrustPolicy = resolveProjectThreadWakeTrustPolicy({
    worktreePath: input.thread.worktreePath,
    matchedRepoPath: input.matchedRepoPath,
    wakeCwd,
    projectDir: input.projectDir,
    workspaceDir: input.workspaceDir,
    projectsRoot: input.projectsRoot,
  })
  return { sessionLabel, runInput, managedTrustPolicy }
}
