/**
 * Pure terminal-engine detection, H2 single-arbiter session-identity wiring
 * (`main/herdr/session-identity.ts` + unconditional `vela.session` write-through),
 * and `HerdrTerminal -> ProjectThreadStatus` mapping shared across `launcher.ts`,
 * `reconciler.ts`, `handoff.ts`, and `sleep-policy.ts`.
 */

import {
  HERDR_PINNED_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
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
import type { ManagedTrustPolicy } from '../herdr/worktree-trust.ts'
import { isTerminalNotFoundError } from './send-retry.ts'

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

export async function gracefulQuitRemoteTerminal(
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

/**
 * Resolves effective `bypassPermissions` when waking a thread: preserves any
 * explicit permission mode observed on the prior terminal (`ask` or `bypass` /
 * bypass argv flags) before falling back to `defaultBypass`.
 */
export function resolveWakeBypassPermissions(
  currentTerm: { labels?: Record<string, string> } | null | undefined,
  allowedFlags: readonly string[],
  defaultBypass: boolean | undefined,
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
  return defaultBypass
}

/** Resolves managed trust policy for a waking Project thread (`worktree` vs `projectDir`). */
export function resolveProjectThreadWakeTrustPolicy(input: {
  worktreePath?: string
  matchedRepoPath?: string
  wakeCwd: string
  projectDir: string
  projectsRoot: string
}): ManagedTrustPolicy | undefined {
  if (input.worktreePath?.trim() && input.matchedRepoPath?.trim()) {
    return { kind: 'inherit', parentRepoPath: input.matchedRepoPath.trim() }
  }
  if (input.wakeCwd === input.projectDir) {
    return {
      kind: 'vela_owned_project_dir',
      projectsRoot: input.projectsRoot,
    }
  }
  return undefined
}
