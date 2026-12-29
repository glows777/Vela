/**
 * Pure terminal-engine detection, H2 single-arbiter session-identity wiring
 * (`main/herdr/session-identity.ts` + unconditional `vela.session` write-through),
 * and `HerdrTerminal -> ProjectThreadStatus` mapping shared across `launcher.ts`,
 * `reconciler.ts`, `handoff.ts`, and `sleep-policy.ts`.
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
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import type { SessionBinding } from '../herdr/parsers/types.ts'
import {
  ensurePersistedSessionIdentity,
  formatVelaSessionLabel,
  type IdentityClaim,
  type ResolvedSessionIdentity,
  resolveTerminalSessionIdentity,
  type SessionIdentityTier,
} from '../herdr/session-identity.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { ManagedTrustPolicy } from '../herdr/worktree-trust.ts'
import { attachProjectSessionBundleToArgv } from './launcher-argv.ts'
import { isTerminalNotFoundError } from './send-retry.ts'
import type { MaterializedProjectSessionBundle } from './session-bundle.ts'
import type { ProjectStore } from './store.ts'

const VALID_PROJECT_ENGINES = new Set<ProjectEngineId>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])
const VELA_SESSION_LABEL_KEY = 'vela.session'

export type ReconcileWakeEventKind =
  | 'waiting_human'
  | 'completed'
  | 'error'
  | 'disappeared'

export type ProjectTerminalSessionIdentity = {
  engine: ProjectEngineId
  sessionId: string
  /** Canonical `vela.session` label value (e.g. `claude:id:<uuid>`). */
  sessionLabel?: string
  tier?: SessionIdentityTier
  source?: ResolvedSessionIdentity['source']
  path?: string
}

/**
 * Optional custom session-identity lookup hook. Results are fed into H2's
 * canonical `resolveTerminalSessionIdentity` arbiter so `P0 > P1 > P2 > P3 > P4`
 * precedence is always preserved.
 */
export type ProjectSessionIdentityResolver = (
  terminal: HerdrTerminal,
) =>
  | Promise<ProjectTerminalSessionIdentity | null>
  | ProjectTerminalSessionIdentity
  | null

/**
 * Adapter onto `HerdrTranscriptService.resolveActiveBinding` for live FD/lock/PID
 * session evidence (`P2`) and manual overrides (`P0`).
 */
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
    terminal: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  persistedSessionLabels?: Set<string>
}

function asProjectEngine(
  raw: string | null | undefined,
): ProjectEngineId | null {
  const norm = normalizeHerdrEngine(raw)
  return norm && VALID_PROJECT_ENGINES.has(norm as ProjectEngineId)
    ? (norm as ProjectEngineId)
    : null
}

export function parseSessionLabelIdentity(
  rawLabel: string | undefined,
): ProjectTerminalSessionIdentity | null {
  const trimmed = rawLabel?.trim()
  if (!trimmed) return null
  const target = toStaticResumeTarget(
    parseHerdrSessionLabel(trimmed, null, false),
  )
  if (!target) return null
  return {
    engine: target.engine,
    sessionId: target.sessionId,
    sessionLabel: trimmed,
    ...(target.path ? { path: target.path } : {}),
  }
}

function toProjectIdentity(
  resolved: ResolvedSessionIdentity,
): ProjectTerminalSessionIdentity {
  return {
    engine: resolved.engine,
    sessionId: resolved.sessionId,
    sessionLabel: formatVelaSessionLabel(resolved.engine, resolved.sessionId),
    tier: resolved.tier,
    source: resolved.source,
    ...(resolved.path ? { path: resolved.path } : {}),
  }
}

/**
 * Resolves a terminal's canonical session identity through landed H2
 * `resolveTerminalSessionIdentity` (`P0 > P1 > P2 > P3 > P4`), combining live
 * `HerdrTranscriptService.resolveActiveBinding` evidence, static terminal claims
 * (OSC 7577, `vela.session`, `pi.session_file`, launch argv), and any custom hook.
 */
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
  if (!resolved) {
    return { resolved: null, identity: null }
  }
  return { resolved, identity: toProjectIdentity(resolved) }
}

/**
 * Resolves a terminal's session identity via H2's single arbiter and unconditionally
 * writes through `vela.session=<engine>:id:<sessionId>` onto `hc` regardless of launch
 * origin (GUI, `--bg --keep`, `Herdr.app`, or external `hc run`) so exit, Auto-Sleep
 * 0-PTY reclamation, and host restart recover `O(1)`.
 */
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

async function gracefulQuitRemoteTerminal(
  client: {
    get(address: string): Promise<HerdrTerminal>
    keys?(address: string, keys: string[]): Promise<unknown>
  },
  address: string,
  graceMs = 1_500,
  pollMs = 100,
): Promise<HerdrTerminal | null> {
  if (!client.keys) return await client.get(address).catch(() => null)
  const sendKey = (key: string) => client.keys!(address, [key]).catch(() => {})
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
  await sendKey('esc')
  await delay(150)
  await sendKey('ctrl+c')
  await delay(150)
  await sendKey('ctrl+c')
  let last: HerdrTerminal | null = null
  for (let waited = 0; waited < graceMs; waited += pollMs) {
    await delay(pollMs)
    const cur = await client.get(address).catch(() => null)
    if (cur !== null) {
      last = cur
      if (cur.state !== 'live') return cur
    }
  }
  return last ?? (await client.get(address).catch(() => null))
}

/** Detects one of the 5 supported Vela Project engines from a `HerdrTerminal`, or `null`. */
export function detectProjectEngineFromTerminal(
  terminal: Pick<
    HerdrTerminal,
    'engine' | 'status' | 'foreground' | 'argv' | 'labels'
  >,
): ProjectEngineId | null {
  const sessionLabel = terminal.labels[VELA_SESSION_LABEL_KEY]?.trim()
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

export function isErroredFinishedTerminal(terminal: HerdrTerminal): boolean {
  if (terminal.status?.state === 'error') return true
  if (terminal.signal !== null) return true
  if (terminal.exit_code !== null && terminal.exit_code !== 0) return true
  const reason = terminal.reason?.trim().toLowerCase()
  if (reason && ABNORMAL_FINISH_REASONS.has(reason)) return true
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
  if (previousStatus === 'working' || previousStatus === 'waiting_human') {
    if (terminal.turn > 0) {
      return { status: 'ready_for_review', wakeKind: 'completed' }
    }
    return { status: 'working', wakeKind: null }
  }
  return terminal.turn > 0
    ? { status: 'ready_for_review', wakeKind: 'completed' }
    : { status: 'working', wakeKind: null }
}

/** Reclaims a terminal PTY by optionally killing a live process and calling `rm`. */
export async function reclaimProjectTerminalZeroPty(
  client: {
    kill?(address: string): Promise<unknown>
    rm?(address: string): Promise<unknown>
  },
  address: string,
  isLive: boolean,
): Promise<string | null> {
  if ((isLive && !client.kill) || !client.rm) {
    return 'reclaim_unavailable'
  }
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

/** Gracefully quits (when remote live) and reclaims a terminal's PTY. */
export async function reclaimProjectTerminalForSleep(
  client: {
    get(address: string): Promise<HerdrTerminal>
    keys?(address: string, keys: string[]): Promise<unknown>
    kill?(address: string): Promise<unknown>
    rm?(address: string): Promise<void>
  },
  address: string,
  terminal: HerdrTerminal | null,
  isRemote: boolean,
): Promise<string | null> {
  if (!terminal) return null
  if (terminal.state !== 'live') {
    return await reclaimProjectTerminalZeroPty(client, address, false)
  }
  const latest = isRemote
    ? await gracefulQuitRemoteTerminal(client, address)
    : terminal
  return await reclaimProjectTerminalZeroPty(
    client,
    address,
    latest === null || latest.state === 'live',
  )
}

/**
 * Resolves effective `bypassPermissions` when waking a thread: preserves any
 * explicit permission mode observed on the prior terminal (`ask` or `bypass` /
 * bypass argv flags) before falling back to `defaultBypass`.
 */
export function resolveWakeBypassPermissions(
  currentTerm: { labels?: Record<string, string> } | null | undefined,
  allowedFlags: readonly string[],
  defaultBypass: boolean | null | undefined,
): boolean | undefined {
  const priorMode = currentTerm?.labels?.['vela.permission_mode']
    ?.trim()
    .toLowerCase()
  if (priorMode === 'ask') return false
  if (priorMode === 'bypass') return true
  const hasObservedBypassFlag =
    allowedFlags.includes('--dangerously-skip-permissions') ||
    allowedFlags.includes('--dangerously-bypass-approvals-and-sandbox') ||
    allowedFlags.includes('--yolo') ||
    (allowedFlags.includes('--permission-mode') &&
      allowedFlags[allowedFlags.indexOf('--permission-mode') + 1] ===
        'bypassPermissions')
  if (hasObservedBypassFlag) return true
  return defaultBypass ?? undefined
}

/** Resolves managed trust policy for a waking Project thread (`worktree`, legacy `projectDir`, or isolated `workspaceDir`). */
export function resolveProjectThreadWakeTrustPolicy(input: {
  worktreePath?: string
  matchedRepoPath?: string | null
  wakeCwd: string
  projectDir: string
  workspaceDir?: string
  projectsRoot: string
}): ManagedTrustPolicy | undefined {
  if (input.worktreePath?.trim() && input.matchedRepoPath?.trim()) {
    return { kind: 'inherit', parentRepoPath: input.matchedRepoPath.trim() }
  }
  const effectiveWorkspaceDir =
    input.workspaceDir?.trim() || join(input.projectDir, 'workspace')
  const normalizedWakeCwd = resolve(input.wakeCwd)
  if (
    normalizedWakeCwd === resolve(input.projectDir) ||
    normalizedWakeCwd === resolve(effectiveWorkspaceDir)
  ) {
    return {
      kind: 'vela_owned_project_dir',
      projectsRoot: input.projectsRoot,
    }
  }
  return undefined
}

export type ThreadWakePatch = {
  terminalAddress?: string
  sessionLabel?: string
  branch?: string
  /** Set to `null` to clear `worktreeCleanedAt` after recreating a cleaned worktree. */
  worktreeCleanedAt?: number | null
}

/** Applies a wake/recreate patch onto `cur` or returns `null` when unchanged. */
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
  const nextThread: ProjectThreadRef = {
    ...cur,
    terminalAddress: nextAddr,
    ...(nextLabel ? { sessionLabel: nextLabel } : {}),
    ...(nextBranch ? { branch: nextBranch } : {}),
    updatedAt: Math.max(nowMs, cur.updatedAt + 1),
  }
  if (nextCleanedAt === undefined) {
    delete nextThread.worktreeCleanedAt
  } else {
    nextThread.worktreeCleanedAt = nextCleanedAt
  }
  return nextThread
}

/**
 * Transparently re-materializes a thread's cleaned or missing managed worktree
 * at its EXACT original `worktreePath` before resuming/waking the agent, and
 * persists updated `branch` / cleared `worktreeCleanedAt` when needed.
 */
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

/** Fetches a project and one of its threads, throwing an actionable error if missing. */
export async function requireProjectThread(
  store: ProjectStore,
  slug: string,
  threadId: string,
): Promise<{ project: ProjectRecord; thread: ProjectThreadRef }> {
  const project = await store.getProject(slug)
  if (!project) throw new Error(`Project "${slug}" does not exist.`)
  const thread = (await store.listThreads(project.slug)).find(
    (t) => t.id === threadId,
  )
  if (!thread) {
    throw new Error(
      `Thread "${threadId}" does not exist in project "${project.slug}".`,
    )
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

/** Returns true when a project terminal is busy or protected from auto-sleep. */
export function isTerminalActiveForProjectSleep(
  snapshot: Pick<HerdrSnapshot, 'ongoing' | 'activeSubagents'>,
  term: HerdrTerminal,
): boolean {
  return (
    term.status?.state === 'working' ||
    term.status?.state === 'blocked' ||
    term.status?.state === 'error' ||
    snapshot.ongoing?.[term.address]?.blocksAutoSleep === true ||
    (snapshot.activeSubagents?.[term.address]?.count ?? 0) > 0
  )
}

/** Resolves the actual engine for a sleeping project terminal before waking it. */
export function resolveSleepingProjectEngine(
  snapshot: Pick<HerdrSnapshot, 'sleeping'>,
  addr: string,
  terminal: HerdrTerminal | null,
  fallback: ProjectEngineId,
): ProjectEngineId {
  const fromSleep = asProjectEngine(snapshot.sleeping?.[addr]?.agent)
  if (fromSleep) return fromSleep
  const fromTerm = terminal ? detectProjectEngineFromTerminal(terminal) : null
  return fromTerm ?? fallback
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
  const resumeArgv = attachProjectSessionBundleToArgv(
    buildResumedEngineArgv(
      input.identity.engine,
      input.identity.sessionId,
      allowedFlags,
      input.identity.path,
    ),
    input.identity.engine,
    input.sessionBundle,
  )
  const wakeCwd =
    input.thread.worktreePath?.trim() ||
    input.thread.cwd?.trim() ||
    input.currentTerm?.foreground?.cwd?.trim() ||
    input.currentTerm?.cwd?.trim() ||
    input.matchedRepoPath?.trim() ||
    input.workspaceDir?.trim() ||
    input.projectDir
  const effectiveBypass = resolveWakeBypassPermissions(
    input.currentTerm,
    allowedFlags,
    input.defaultBypassPermissions,
  )
  const runInput: HerdrRunInput = {
    argv: resumeArgv,
    cwd: wakeCwd,
    ...(input.thread.machine ? { on: input.thread.machine } : {}),
    env: input.env,
    labels: buildProjectThreadLabels(input.project, input.thread, sessionLabel),
    background: true,
    keep: true,
    ...(effectiveBypass !== undefined
      ? { bypassPermissions: effectiveBypass }
      : {}),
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
