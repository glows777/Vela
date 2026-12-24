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
} from '../../shared/herdr.ts'
import {
  extractStaticSessionRef,
  type ResumableEngineId,
} from '../../shared/herdr-resume.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import {
  assertUnderAllowedRoot,
  isValidSessionId,
  isValidVelaSessionId,
} from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in space IDs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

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
  const staticRef = extractStaticSessionRef(terminal)
  if (!staticRef) return null
  let sessionId = staticRef.sessionId
  if (!sessionId && staticRef.path && staticRef.engine !== 'vela') {
    const adapter = getHerdrEngineAdapter(staticRef.engine)
    sessionId = adapter?.idFromPath?.(staticRef.path) ?? undefined
  }
  if (!isValidResumeSessionId(staticRef.engine, sessionId)) return null
  return {
    engine: staticRef.engine,
    sessionId,
    ...(staticRef.path ? { path: staticRef.path } : {}),
  }
}

function validateSafeLocalPiPath(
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

function resolveExplicitSpaceIdForTerminal(
  terminal: HerdrTerminal,
  snapshot: HerdrSnapshot,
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

function findExistingLiveTerminal(
  snapshot: HerdrSnapshot,
  machine: string | null,
  ref: ResolvedResumeRef,
  getCachedBinding?: (address: string) => SessionBinding | null,
): HerdrTerminal | null {
  for (const candidate of snapshot.terminals) {
    if (candidate.state !== 'live' || candidate.machine !== machine) continue
    const cachedRef = bindingToResumeRef(getCachedBinding?.(candidate.address))
    const liveRef = cachedRef ?? staticRefToResumeRef(candidate)
    if (
      liveRef &&
      liveRef.engine === ref.engine &&
      liveRef.sessionId === ref.sessionId
    ) {
      return candidate
    }
  }
  return null
}

/**
 * Resumes a finished Herdr terminal's bound CLI session in a new live tab,
 * or reuses an already-live terminal bound to the same `(machine, engine, sessionId)`.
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

  let activeRef: ResolvedResumeRef | null = null
  if (options.transcriptService) {
    try {
      const resolved = await options.transcriptService.resolveActiveBinding(
        terminal.address,
      )
      activeRef = bindingToResumeRef(resolved?.binding)
    } catch {
      activeRef = null
    }
  }
  const ref = activeRef ?? staticRefToResumeRef(terminal)
  if (!ref) return { resumed: false, reason: 'no_session' }

  const adapter = getHerdrEngineAdapter(ref.engine)
  if (!adapter?.buildResumeArgv) {
    return { resumed: false, reason: 'unsupported_engine' }
  }

  // Re-read snapshot after awaiting resolveActiveBinding so dedup sees fresh state.
  const latestSnapshot = client.getSnapshot()
  const existingLive = findExistingLiveTerminal(
    latestSnapshot,
    terminal.machine,
    ref,
    options.transcriptService?.getCachedBinding?.bind(
      options.transcriptService,
    ),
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
  const argv = adapter.buildResumeArgv({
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
}
