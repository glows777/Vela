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
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
} from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import {
  ensurePersistedSessionIdentity,
  extractOsc7577Claim,
  formatVelaSessionLabel,
  normalizeIdentitySessionId,
  type ResolvedSessionIdentity,
  resolveTerminalSessionIdentity,
} from './session-identity.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import { toBindingTerminal } from './transcript-watch.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in space IDs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

const inFlightByClient = new WeakMap<
  ResumeTerminalClient,
  Map<string, Promise<HerdrResumeTerminalResult>>
>()

function resumeDedupKey(
  machine: string | null,
  ref: ResolvedResumeRef,
): string {
  return `${machine ?? ''}:${ref.engine}:${normalizeIdentitySessionId(ref.engine, ref.sessionId)}`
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
  replaceProjectTerminal?: HerdrProjectTerminalReplacer
  onRelaunched?: (oldAddress: string, newAddress: string) => void
}

function identityToResumeRef(
  identity: ResolvedSessionIdentity | null,
): ResolvedResumeRef | null {
  if (!identity || identity.pending) return null
  return {
    engine: identity.engine,
    sessionId: identity.sessionId,
    ...(identity.path ? { path: identity.path } : {}),
  }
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

const LIVE_RUNTIME_PROBE_ENGINES = new Set<ResumableEngineId>([
  'agy',
  'claude',
  'codex',
])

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
  // Fast path: P1 OSC 7577 telemetry beats cached/live probes and stale labels.
  const oscClaim = extractOsc7577Claim(candidate)
  if (oscClaim) {
    return identityToResumeRef(
      resolveTerminalSessionIdentity({ terminal: candidate }),
    )
  }

  const cachedBinding = transcriptService?.getCachedBinding?.(candidate.address)
  if (
    cachedBinding &&
    (cachedBinding.kind === 'file' || cachedBinding.kind === 'vela-rpc')
  ) {
    const fromCache = identityToResumeRef(
      resolveTerminalSessionIdentity({ terminal: candidate, cachedBinding }),
    )
    if (fromCache) return fromCache
  }

  // Unwatched live processes with runtime proof probes (FD/lock/PID) resolve via the
  // canonical arbiter before falling back to static labels so in-TUI `/resume` stays exact.
  if (LIVE_RUNTIME_PROBE_ENGINES.has(targetEngine) && transcriptService) {
    try {
      const resolved = await transcriptService.resolveActiveBinding(
        candidate.address,
      )
      if (resolved !== null) {
        if (
          resolved.binding.kind !== 'file' &&
          resolved.binding.kind !== 'vela-rpc'
        ) {
          return null
        }
        return identityToResumeRef(
          resolveTerminalSessionIdentity({
            terminal: candidate,
            activeBinding: resolved.binding,
          }),
        )
      }
    } catch {
      // Fail closed on runtime probe error instead of reusing a potentially stale label.
      return null
    }
  }

  return identityToResumeRef(
    resolveTerminalSessionIdentity({ terminal: candidate }),
  )
}

async function findExistingLiveTerminal(
  snapshot: HerdrSnapshot,
  machine: string | null,
  ref: ResolvedResumeRef,
  transcriptService?: ResumeTerminalOptions['transcriptService'],
): Promise<HerdrTerminal | null> {
  const targetId = normalizeIdentitySessionId(ref.engine, ref.sessionId)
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
      normalizeIdentitySessionId(liveRef.engine, liveRef.sessionId) === targetId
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
  const identity = resolveTerminalSessionIdentity({
    terminal,
    activeBinding,
  })
  const ref = identityToResumeRef(identity)
  if (!ref) return { resumed: false, reason: 'no_session' }

  if (identity?.shouldPersistLabel) {
    await ensurePersistedSessionIdentity({
      terminal,
      identity,
      labelFn: client.label.bind(client),
    })
  }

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
      'vela.session': formatVelaSessionLabel(ref.engine, ref.sessionId),
      ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
    }
    const settings = options.getSettings?.()
    const bypassPermissions =
      settings?.bypassPermissionsByDefault ??
      DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
    const injectHostContext =
      settings?.injectHostContext ?? DEFAULT_HERDR_SETTINGS.injectHostContext

    const baseRunInput = {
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
    }

    const projectReplaced = options.replaceProjectTerminal
      ? await options.replaceProjectTerminal({
          sourceTerminal: terminal,
          engine: ref.engine,
          sessionId: ref.sessionId,
          ...(safePath ? { piPath: safePath } : {}),
          baseRunInput,
          spawn: (runInput, extra) =>
            launchHerdrTerminal(client, runInput, {
              ...options.launchOptions,
              ...(extra?.managedTrustPolicy
                ? { managedTrustPolicy: extra.managedTrustPolicy }
                : {}),
            }),
        })
      : null

    const spawned =
      projectReplaced ??
      (await launchHerdrTerminal(client, baseRunInput, options.launchOptions))
    if (spawned.address !== terminal.address) {
      options.onRelaunched?.(terminal.address, spawned.address)
    }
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
