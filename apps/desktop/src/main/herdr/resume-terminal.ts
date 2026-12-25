/**
 * Main-process resume orchestration for finished Herdr agent sessions.
 *
 * Deduplicates against any live terminal on the same machine already bound to
 * `(engine, sessionId)` before launching via `launchHerdrTerminal` so resumed
 * tabs reuse existing `Herdr.app` spaces, permission/telemetry flags, and
 * `vela.session` / `vela.gui` labels.
 */

import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrResumeTerminalResult,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  extractCodexOsc7577RefFromTerminal,
  extractStaticSessionRef,
  type ResumableEngineId,
  toStaticResumeTarget,
} from '../../shared/herdr-resume.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isValidSessionId,
  isValidVelaSessionId,
  UUID_RE,
} from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import { toBindingTerminal } from './transcript-watch.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in space IDs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

const inFlightByClient = new WeakMap<
  ResumeTerminalClient,
  Map<string, Promise<HerdrResumeTerminalResult>>
>()

function normalizeSessionIdForMatch(
  engine: ResumableEngineId,
  sessionId: string,
): string {
  return engine !== 'vela' && UUID_RE.test(sessionId)
    ? sessionId.toLowerCase()
    : sessionId
}

function resumeDedupKey(
  machine: string | null,
  ref: ResolvedResumeRef,
): string {
  return `${machine ?? ''}:${ref.engine}:${normalizeSessionIdForMatch(ref.engine, ref.sessionId)}`
}

type ResolvedResumeRef = {
  engine: ResumableEngineId
  sessionId: string
  path?: string
}

export type ResumeTerminalClient = {
  getSnapshot(): HerdrSnapshot
  run: Parameters<typeof launchHerdrTerminal>[0]['run']
  get: Parameters<typeof launchHerdrTerminal>[0]['get']
  label: Parameters<typeof launchHerdrTerminal>[0]['label']
  machineExec?: Parameters<typeof launchHerdrTerminal>[0]['machineExec']
}

export type ResumeTerminalOptions = {
  transcriptService?: Pick<HerdrTranscriptService, 'resolveActiveBinding'> & {
    getCachedBinding?(address: string): SessionBinding | null
  }
  getSettings?: () => {
    bypassPermissionsByDefault: boolean
    injectHostContext?: boolean
  }
  launchOptions?: HerdrLaunchOptions
}

function isValidResumeSessionId(
  engine: ResumableEngineId,
  sessionId: string | undefined,
): sessionId is string {
  if (!sessionId || sessionId.startsWith('-')) return false
  return engine === 'vela'
    ? isValidVelaSessionId(sessionId)
    : isValidSessionId(sessionId)
}

function bindingToResumeRef(
  binding: SessionBinding | null | undefined,
): ResolvedResumeRef | null {
  if (!binding) return null
  if (binding.kind === 'vela-rpc') {
    return isValidResumeSessionId('vela', binding.sessionId)
      ? { engine: 'vela', sessionId: binding.sessionId }
      : null
  }
  if (binding.kind === 'file') {
    return isValidResumeSessionId(binding.engine, binding.sessionId)
      ? {
          engine: binding.engine,
          sessionId: binding.sessionId,
          path: binding.path,
        }
      : null
  }
  return null
}

function staticRefToResumeRef(
  terminal: HerdrTerminal,
): ResolvedResumeRef | null {
  const target = toStaticResumeTarget(extractStaticSessionRef(terminal))
  if (!target) return null
  return isValidResumeSessionId(target.engine, target.sessionId) ? target : null
}

export function validateSafeLocalPiPath(
  filePath: string | undefined,
  homeDir: string,
): string | undefined {
  if (!filePath || filePath.startsWith('-') || !isAbsolute(filePath)) {
    return undefined
  }
  try {
    const safe = assertUnderAllowedRoot('pi', filePath, homeDir, {
      verifyLocal: true,
    })
    const stat = lstatSync(safe, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      return undefined
    }
    return safe
  } catch {
    return undefined
  }
}

function cleanSpaceId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (
    !trimmed ||
    trimmed.startsWith('folder:') ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

export function resolveExplicitSpaceIdForTerminal(
  terminal: HerdrTerminal,
  snapshot: Pick<HerdrSnapshot, 'docs' | 'terminals'>,
): string | undefined {
  const fromOne = (target: HerdrTerminal): string | undefined => {
    const docId = cleanSpaceId(
      findHerdrDocEntry(target.address, target.machine, snapshot.docs)?.space
        .id,
    )
    if (docId) return docId
    return cleanSpaceId(target.labels[HERDR_SPACE_LABEL])
  }

  const direct = fromOne(terminal)
  if (direct) return direct

  const machineKey = terminal.machine ?? ''
  const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
  const visited = new Set<string>([terminal.address])
  let cursor = terminal.parent
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const parent = byAddr.get(cursor)
    if (!parent || (parent.machine ?? '') !== machineKey) break
    const parentSpace = fromOne(parent)
    if (parentSpace) return parentSpace
    cursor = parent.parent
  }
  return undefined
}

const LIVE_RUNTIME_DEDUP_ENGINES = new Set<ResumableEngineId>(['agy', 'codex'])

function candidateEngineOf(candidate: HerdrTerminal): string | null {
  const detected = detectTerminalEngine(toBindingTerminal(candidate))
  return detected !== 'unknown'
    ? detected
    : normalizeHerdrEngine(candidate.engine)
}

async function resolveLiveCandidateRef(
  candidate: HerdrTerminal,
  targetEngine: ResumableEngineId,
  transcriptService?: ResumeTerminalOptions['transcriptService'],
): Promise<ResolvedResumeRef | null> {
  // Live Codex OSC 7577 records override stale persisted labels and pre-/resume caches.
  const oscRef = extractCodexOsc7577RefFromTerminal(candidate)
  if (oscRef) return oscRef

  const cachedRef = bindingToResumeRef(
    transcriptService?.getCachedBinding?.(candidate.address),
  )
  if (cachedRef) return cachedRef

  // Unwatched live agy/codex terminals have no SessionStart hook to update vela.session
  // after an in-TUI /resume, so resolve their live runtime proof before checking labels.
  if (LIVE_RUNTIME_DEDUP_ENGINES.has(targetEngine) && transcriptService) {
    try {
      const resolved = await transcriptService.resolveActiveBinding(
        candidate.address,
      )
      if (resolved !== null) {
        return bindingToResumeRef(resolved.binding)
      }
    } catch {
      // Skip this candidate on runtime probe failure rather than crashing dedup
      // or falsely reusing a potentially stale persisted vela.session label.
      return null
    }
  }

  return staticRefToResumeRef(candidate)
}

async function findExistingLiveTerminal(
  snapshot: HerdrSnapshot,
  machine: string | null,
  ref: ResolvedResumeRef,
  transcriptService?: ResumeTerminalOptions['transcriptService'],
): Promise<HerdrTerminal | null> {
  const targetId = normalizeSessionIdForMatch(ref.engine, ref.sessionId)
  for (const candidate of snapshot.terminals) {
    if (candidate.state !== 'live' || candidate.machine !== machine) continue
    if (candidateEngineOf(candidate) !== ref.engine) continue
    const liveRef = await resolveLiveCandidateRef(
      candidate,
      ref.engine,
      transcriptService,
    )
    if (
      liveRef &&
      liveRef.engine === ref.engine &&
      normalizeSessionIdForMatch(liveRef.engine, liveRef.sessionId) === targetId
    ) {
      return candidate
    }
  }
  return null
}

/**
 * Resumes a finished Herdr terminal's bound CLI session in a new live tab,
 * coalesces concurrent resume requests for the same `(machine, engine, sessionId)`,
 * or reuses an already-live terminal bound to that session.
 */
export async function resumeHerdrTerminal(
  client: ResumeTerminalClient,
  terminalAddress: string,
  options: ResumeTerminalOptions = {},
): Promise<HerdrResumeTerminalResult> {
  const snapshot = client.getSnapshot()
  const terminal = snapshot.terminals.find(
    (item) => item.address === terminalAddress,
  )
  if (!terminal) return { resumed: false, reason: 'not_found' }
  if (terminal.state === 'live') {
    return { resumed: true, terminal, reused: true }
  }

  let activeBinding: SessionBinding | null | undefined = null
  if (options.transcriptService) {
    try {
      const resolved = await options.transcriptService.resolveActiveBinding(
        terminal.address,
      )
      activeBinding = resolved?.binding
    } catch {
      activeBinding = null
    }
  }
  const activeRef = bindingToResumeRef(activeBinding)
  const isManual =
    (activeBinding?.kind === 'file' || activeBinding?.kind === 'vela-rpc') &&
    activeBinding.source === 'manual'
  const oscRef = extractCodexOsc7577RefFromTerminal(terminal)
  const ref =
    isManual && activeRef
      ? activeRef
      : (oscRef ?? activeRef ?? staticRefToResumeRef(terminal))
  if (!ref) return { resumed: false, reason: 'no_session' }

  const adapter = getHerdrEngineAdapter(ref.engine)
  if (!adapter?.buildResumeArgv) {
    return { resumed: false, reason: 'unsupported_engine' }
  }

  const key = resumeDedupKey(terminal.machine, ref)
  let clientInFlight = inFlightByClient.get(client)
  const existingFlight = clientInFlight?.get(key)
  if (existingFlight) return existingFlight

  const task = (async (): Promise<HerdrResumeTerminalResult> => {
    // Re-read snapshot after awaiting resolveActiveBinding so dedup sees fresh state.
    const latestSnapshot = client.getSnapshot()
    const existingLive = await findExistingLiveTerminal(
      latestSnapshot,
      terminal.machine,
      ref,
      options.transcriptService,
    )
    if (existingLive) {
      return { resumed: true, terminal: existingLive, reused: true }
    }

    const homeDir = options.launchOptions?.home ?? homedir()
    const isLocal = terminal.machine === null
    const safePath =
      ref.engine === 'pi' && isLocal
        ? validateSafeLocalPiPath(ref.path, homeDir)
        : undefined
    const argv = adapter.buildResumeArgv!({
      sessionId: ref.sessionId,
      ...(safePath ? { path: safePath } : {}),
    })

    const cwd = (terminal.foreground?.cwd || terminal.cwd).trim() || undefined
    const spaceId = resolveExplicitSpaceIdForTerminal(terminal, latestSnapshot)
    const customTitle = terminal.labels[HERDR_TITLE_LABEL]?.trim()
    const labels: Record<string, string> = {
      'vela.session': `${ref.engine}:id:${ref.sessionId}`,
      ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
    }
    const settings = options.getSettings?.()
    const bypassPermissions =
      settings?.bypassPermissionsByDefault ??
      DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
    const injectHostContext =
      settings?.injectHostContext ?? DEFAULT_HERDR_SETTINGS.injectHostContext

    const spawned = await launchHerdrTerminal(
      client,
      {
        argv,
        keep: true,
        labels,
        ...(terminal.machine ? { on: terminal.machine } : {}),
        ...(cwd ? { cwd } : {}),
        ...(spaceId ? { spaceId } : {}),
        ...(adapter.capabilities.supportsBypassPermissions
          ? { bypassPermissions }
          : {}),
        injectHostContext,
      },
      options.launchOptions,
    )
    return { resumed: true, terminal: spawned, reused: false }
  })()

  if (!clientInFlight) {
    clientInFlight = new Map()
    inFlightByClient.set(client, clientInFlight)
  }
  clientInFlight.set(key, task)
  try {
    return await task
  } finally {
    if (clientInFlight.get(key) === task) {
      clientInFlight.delete(key)
    }
  }
}
