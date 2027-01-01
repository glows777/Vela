/**
 * Reconnect execution helpers for `HerdrDisconnectedService`: target resolution,
 * POSIX in-place safety checks, non-resizing PTY command delivery, and clean
 * relaunch tab fallback routed through `ManagedTerminalLifecycle.replace(...)`.
 */

import {
  HERDR_PINNED_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrDisconnectedInfo,
  type HerdrReadResult,
  type HerdrReconnectDisconnectedResult,
  type HerdrRunInput,
  type HerdrSettings,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import { extractAllowedLaunchFlags } from '../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  canQuoteResumeArgvForShell,
  isResumableDisconnectedEngine,
  isShellForegroundTerminal,
  isValidDisconnectedSessionId,
  parseScreenDisconnected,
} from './pane-disconnected.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  PERMISSION_MODE_LABEL,
  resolvePreservedPermissionMode,
} from './permission-inspect.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import {
  formatVelaSessionLabel,
  resolveTerminalSessionIdentity,
} from './session-identity.ts'
import {
  findActiveShellChildren,
  hasBlockingShellPrompt,
  listProcessTable,
  posixShellQuote,
  resolveRestorableShellArgv,
} from './shell-rest.ts'
import { buildNonResizingAttachOptions } from './submit-guard.ts'
import {
  type ManagedTerminalLifecycle,
  resolveExplicitSpaceIdForTerminal,
} from './terminal-lifecycle/index.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

export type RememberedDisconnectedAgent = {
  agent: string
  argv: string[]
  sessionId?: string
  path?: string
  lastStatusState?: string
  seenAtMs: number
}

export type DisconnectedReconnectClient = {
  getSnapshot(): HerdrSnapshot
  get(address: string): Promise<HerdrTerminal>
  readScreen(address: string): Promise<HerdrReadResult>
  label?(address: string, labels: Record<string, string>): Promise<unknown>
  attach(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
}

export type ResolvedDisconnectedTarget =
  | {
      ok: true
      engine: ResumableEngineId
      sessionId: string
      piPath?: string
      allowedFlags: string[]
      sourceArgv: string[]
    }
  | { ok: false; reason: string }

export async function resolveDisconnectedReconnectTarget(opts: {
  address: string
  terminal: HerdrTerminal
  remembered: RememberedDisconnectedAgent | undefined
  detected: HerdrDisconnectedInfo | undefined
  client: Pick<DisconnectedReconnectClient, 'readScreen'>
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedBinding?: (address: string) => SessionBinding | null
  now: () => number
}): Promise<ResolvedDisconnectedTarget> {
  const {
    address,
    terminal,
    remembered,
    client,
    resolveActiveBinding,
    getCachedBinding,
    now,
  } = opts
  let info = opts.detected

  if (!info) {
    try {
      const screen = await client.readScreen(address)
      const parsed = parseScreenDisconnected(screen.text, {
        priorAgent: remembered?.agent ?? terminal.engine,
        priorSessionId: remembered?.sessionId,
      })
      if (parsed) {
        info = { ...parsed, detectedAtMs: now() }
      }
    } catch {
      // Continue with identity fallback.
    }
  }

  let activeBinding: SessionBinding | null = null
  if (resolveActiveBinding) {
    try {
      activeBinding = (await resolveActiveBinding(address))?.binding ?? null
    } catch {
      activeBinding = null
    }
  }
  const cachedBinding = getCachedBinding?.(address)
  const identity = resolveTerminalSessionIdentity({
    terminal,
    activeBinding,
    cachedBinding,
  })

  const rawAgent = info?.agent ?? identity?.engine ?? remembered?.agent
  if (!isResumableDisconnectedEngine(rawAgent)) {
    return { ok: false, reason: 'unsupported_engine' }
  }
  const engine: ResumableEngineId = rawAgent

  const sessionCandidates = [
    info?.agent === engine ? info.sessionId : undefined,
    identity?.engine === engine ? identity.sessionId : undefined,
    remembered?.agent === engine ? remembered.sessionId : undefined,
  ]
  const sessionId = sessionCandidates.find((id) =>
    isValidDisconnectedSessionId(engine, id),
  )
  if (!sessionId) {
    return { ok: false, reason: 'no_session' }
  }

  const piPath =
    engine === 'pi'
      ? ((identity?.engine === 'pi' ? identity.path : undefined) ??
        (remembered?.agent === 'pi' ? remembered.path : undefined) ??
        terminal.labels['pi.session_file']?.trim())
      : undefined
  const sourceArgv =
    remembered?.agent === engine && remembered.argv.length > 0
      ? remembered.argv
      : terminal.argv
  const allowedFlags = extractAllowedLaunchFlags(engine, sourceArgv)

  return { ok: true, engine, sessionId, piPath, allowedFlags, sourceArgv }
}

export async function canResumeDisconnectedInPlace(opts: {
  address: string
  terminal: HerdrTerminal
  resumeArgv: readonly string[]
  platform: NodeJS.Platform
  client: Pick<DisconnectedReconnectClient, 'readScreen'>
  psRunner?: () => Promise<string>
}): Promise<boolean> {
  const { address, terminal, resumeArgv, platform, client, psRunner } = opts
  const shellArgv = resolveRestorableShellArgv(terminal)
  if (!shellArgv) return false
  if (!canQuoteResumeArgvForShell(shellArgv, resumeArgv)) return false

  try {
    const screen = await client.readScreen(address)
    if (hasBlockingShellPrompt(screen.text) !== null) return false
  } catch {
    // Allow proceeding if foreground already confirmed bare shell.
  }

  if (terminal.machine === null && platform !== 'win32') {
    const shellPid = terminal.pid ?? terminal.foreground?.pid ?? null
    if (shellPid !== null) {
      const procs = await listProcessTable(psRunner)
      if (procs && findActiveShellChildren(procs, shellPid).length > 0) {
        return false
      }
    }
  }
  return true
}

export async function executeDisconnectedInPlaceResume(opts: {
  address: string
  current: HerdrTerminal
  resumeArgv: readonly string[]
  reconnectTimeoutMs: number
  pollMs: number
  isDisposed: () => boolean
  sleepFn: (ms: number) => Promise<void>
  client: Pick<DisconnectedReconnectClient, 'attach' | 'get'>
}): Promise<HerdrReconnectDisconnectedResult> {
  const {
    address,
    current,
    resumeArgv,
    reconnectTimeoutMs,
    pollMs,
    isDisposed,
    sleepFn,
    client,
  } = opts
  const quotedCmd = `\x15 ${resumeArgv.map(posixShellQuote).join(' ')}\r`
  const handle = await client.attach(
    buildNonResizingAttachOptions(address, current),
    { onData: () => {} },
  )
  try {
    handle.write(quotedCmd, handle.automaticInput)
  } finally {
    await handle.close()
  }

  let latest = current
  for (let waited = 0; waited < reconnectTimeoutMs; waited += pollMs) {
    await sleepFn(pollMs)
    if (isDisposed()) return { reconnected: false, reason: 'disposed' }
    try {
      latest = await client.get(address)
    } catch {
      continue
    }
    if (latest.state !== 'live') {
      return { reconnected: false, reason: 'terminal_exited' }
    }
    if (!isShellForegroundTerminal(latest)) {
      return { reconnected: true, terminal: latest, mode: 'in-place' }
    }
  }

  return { reconnected: false, reason: 'reconnect_timeout' }
}

export async function executeDisconnectedRelaunch(opts: {
  address: string
  terminal: HerdrTerminal
  snapshot: Pick<HerdrSnapshot, 'docs' | 'terminals' | 'sessionTitles'>
  engine: ResumableEngineId
  sessionId: string
  resumeArgv: readonly string[]
  sourceArgv?: readonly string[]
  safePiPath?: string
  settings?: Pick<
    HerdrSettings,
    'bypassPermissionsByDefault' | 'injectHostContext'
  >
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replace'>
  launchTerminal?: (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ) => Promise<HerdrTerminal>
}): Promise<HerdrTerminal> {
  const {
    address,
    terminal,
    snapshot,
    engine,
    sessionId,
    resumeArgv,
    safePiPath,
    settings,
  } = opts
  const adapter = getHerdrEngineAdapter(engine)
  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim() || undefined
  const spaceId = resolveExplicitSpaceIdForTerminal(terminal, snapshot)
  const customTitle =
    terminal.labels[HERDR_TITLE_LABEL]?.trim() ||
    snapshot.sessionTitles[address]?.trim() ||
    undefined
  const pinned = terminal.labels[HERDR_PINNED_LABEL] === '1'
  const defaultBypassPermissions =
    settings?.bypassPermissionsByDefault ??
    DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
  const preservedPerm = resolvePreservedPermissionMode({
    engine,
    terminal,
    sourceArgv: opts.sourceArgv,
    defaultBypassPermissions,
  })
  const labels: Record<string, string> = {
    'vela.session': formatVelaSessionLabel(engine, sessionId),
    ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
    ...(pinned ? { [HERDR_PINNED_LABEL]: '1' } : {}),
    ...(preservedPerm.permissionLabel
      ? { [PERMISSION_MODE_LABEL]: preservedPerm.permissionLabel }
      : {}),
    ...(engine === 'pi' && safePiPath ? { 'pi.session_file': safePiPath } : {}),
  }
  const bypassPermissions = preservedPerm.bypassPermissions
  const injectHostContext =
    settings?.injectHostContext ?? DEFAULT_HERDR_SETTINGS.injectHostContext

  const baseRunInput: HerdrRunInput = {
    argv: [...resumeArgv],
    keep: true,
    labels,
    ...(terminal.machine ? { on: terminal.machine } : {}),
    ...(cwd ? { cwd } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(adapter?.capabilities.supportsBypassPermissions
      ? { bypassPermissions }
      : {}),
    injectHostContext,
  }
  if (opts.lifecycle) {
    return opts.lifecycle.replace({
      sourceTerminal: terminal,
      engine,
      sessionId,
      ...(safePiPath ? { piPath: safePiPath } : {}),
      baseRunInput,
      reason: 'disconnected',
      ...(opts.launchTerminal ? { spawn: opts.launchTerminal } : {}),
    })
  }
  if (!opts.launchTerminal) {
    throw new Error(
      'Cannot relaunch disconnected terminal without lifecycle or launchTerminal.',
    )
  }
  return opts.launchTerminal(baseRunInput)
}

export function buildRememberedDisconnectedAgent(params: {
  terminal: HerdrTerminal
  runningAgent: string
  staticIdentity: {
    engine: string
    sessionId: string
    path?: string
  } | null
  prev: RememberedDisconnectedAgent | undefined
  nowMs: number
}): RememberedDisconnectedAgent {
  const { terminal, runningAgent, staticIdentity, prev, nowMs } = params
  const sameStatic = staticIdentity?.engine === runningAgent
  const samePrev = prev?.agent === runningAgent
  return {
    agent: runningAgent,
    argv: terminal.foreground?.argv.length
      ? [...terminal.foreground.argv]
      : [...terminal.argv],
    sessionId: sameStatic
      ? staticIdentity.sessionId
      : samePrev
        ? prev.sessionId
        : undefined,
    path: sameStatic ? staticIdentity.path : samePrev ? prev.path : undefined,
    lastStatusState: terminal.status?.state,
    seenAtMs: nowMs,
  }
}
