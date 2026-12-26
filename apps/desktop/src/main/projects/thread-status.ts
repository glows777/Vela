/**
 * Pure terminal-engine detection, thin H2 session-identity hooks, and
 * `HerdrTerminal -> ProjectThreadStatus` mapping shared by `launcher.ts`
 * and `reconciler.ts`.
 */

import {
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import type {
  ProjectEngineId,
  ProjectThreadStatus,
} from '../../shared/projects.ts'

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

export async function resolveAndWriteThroughIdentity(
  terminal: HerdrTerminal,
  options: {
    resolveSessionIdentity?: ProjectSessionIdentityResolver
    labelTerminal?: (
      terminal: string,
      labels: Record<string, string>,
    ) => Promise<unknown>
  },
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

function isErroredFinishedTerminal(terminal: HerdrTerminal): boolean {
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
