import { lstatSync } from 'node:fs'
import {
  HERDR_GUI_LAUNCH_LABEL,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import { parseHerdrSessionLabel } from '../../shared/herdr-resume.ts'
import { buildAgyFileBinding } from './adapters/agy/index.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  makeFileBinding,
  makePendingBinding,
  validateTranscriptPath,
} from './adapters/shared.ts'
import type { LocalVelaCandidatesLister } from './adapters/types.ts'
import {
  detectTerminalEngine,
  isValidSessionId,
  isValidVelaSessionId,
} from './parsers/normalize.ts'
import type {
  BindingTerminal,
  NormalizedEngine,
  PendingSessionBinding,
  SessionBinding,
  SessionCandidate,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  collectRemoteLookRequestForTerminal,
  getRemoteMachineLook,
  type RemoteMachineLook,
} from './remote-look.ts'

export type { LocalVelaCandidatesLister }

const DEFAULT_LIMIT = 15

type LabelRef = {
  engine: TranscriptEngine | 'vela'
  sessionId?: string
  path?: string
}

function parseLabelValue(
  raw: string,
  fallback: NormalizedEngine,
  fileOnly = false,
): LabelRef | null {
  return parseHerdrSessionLabel(raw, fallback, fileOnly)
}

async function resolveRef(
  ref: LabelRef,
  cwd: string,
  source: 'manual' | 'label',
  on: string | null,
  io: TranscriptIO,
  allowPending = false,
  remoteLook?: RemoteMachineLook,
): Promise<SessionBinding | null> {
  if (ref.engine === 'vela') {
    if (!ref.sessionId || !isValidVelaSessionId(ref.sessionId)) return null
    return {
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: ref.sessionId,
      source,
    }
  }
  const adapter = getHerdrEngineAdapter(ref.engine)
  if (ref.path) {
    const abs = validateTranscriptPath(ref.engine, ref.path, on, io)
    const id = abs
      ? (ref.sessionId ?? adapter?.idFromPath?.(abs) ?? null)
      : null
    if (!abs || !id || !isValidSessionId(id)) return null
    return ref.engine === 'agy'
      ? buildAgyFileBinding(id, source, on, io, abs)
      : makeFileBinding(ref.engine, id, abs, source, on, io)
  }
  if (!ref.sessionId) return null
  const found = await adapter?.resolveById?.(
    ref.sessionId,
    cwd,
    source,
    on,
    io,
    remoteLook,
  )
  if (found) return found
  if (
    allowPending &&
    (ref.engine === 'pi' || ref.engine === 'codex') &&
    isValidSessionId(ref.sessionId)
  ) {
    return makePendingBinding(ref.engine, ref.sessionId)
  }
  return null
}

const LIVE_RUNTIME_FIRST_ENGINES = new Set<NormalizedEngine>(['codex', 'agy'])

function isVerifiedLiveRuntimeProof(binding: SessionBinding): boolean {
  return (
    binding.kind === 'file' &&
    (binding.source === 'pid' || binding.source === 'lock')
  )
}

function localFileExists(filePath: string): boolean {
  return lstatSync(filePath, { throwIfNoEntry: false })?.isFile() === true
}

/**
 * Strictly resolve a terminal's bound transcript without guessing by `cwd + mtime`.
 * Priority:
 * - Manual override always wins.
 * - Live `codex` / `agy` terminals (which have no SessionStart hook to update `vela.session`
 *   on in-TUI `/resume`) check live runtime proof (OSC 7577 / FD / presence lock) before
 *   falling back to persisted `vela.session` labels.
 * - Other engines (and finished terminals) check explicit labels -> live runtime proof ->
 *   argv hint -> pending (GUI launch) -> unbound; for live `claude`, if a label points to a
 *   not-yet-created file while `.claude/sessions/<pid>.json` resolves an existing transcript
 *   for a different session (e.g. in-TUI `/resume` without hook), the live PID file wins.
 */
export async function resolveSessionBinding(input: {
  terminal: BindingTerminal
  io: TranscriptIO
  manual?: {
    engine: TranscriptEngine | 'vela'
    sessionId: string
    path?: string
  } | null
}): Promise<SessionBinding> {
  const { terminal, io, manual } = input
  const on = terminal.machine
  const cwd = terminal.foreground?.cwd || terminal.cwd
  const engine = detectTerminalEngine(terminal)
  const isLive = (terminal.state ?? 'live') === 'live'
  const isGuiLaunch = terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1'

  if (manual) {
    return (
      (await resolveRef(manual, cwd, 'manual', on, io, false)) ?? {
        kind: 'unbound',
        engine: manual.engine,
        reason: 'invalid_manual_binding',
      }
    )
  }

  if (engine === 'shell') {
    return { kind: 'unbound', engine: 'shell', reason: 'shell_terminal' }
  }

  const adapter = getHerdrEngineAdapter(engine)
  const argv = unwrapHerdrShellArgv(
    terminal.foreground?.argv.length ? terminal.foreground.argv : terminal.argv,
  )
  const probePid =
    terminal.foreground?.pid ?? (isLive ? terminal.pid : null) ?? null

  const labelChecks: [string | undefined, NormalizedEngine, boolean][] = [
    [terminal.labels['vela.session'], engine, false],
    ...(engine === 'pi' || terminal.labels['pi.session_file']
      ? ([
          [terminal.labels['pi.session_file'], 'pi', true],
          [terminal.labels['alma.session'], 'pi', false],
        ] as [string | undefined, NormalizedEngine, boolean][])
      : []),
  ]

  // Check if a direct file-path or vela label resolves synchronously without needing remote LookScript.
  const canTryDirectLabelFirst = !(
    isLive && LIVE_RUNTIME_FIRST_ENGINES.has(engine)
  )
  const needsRemoteLook =
    on !== null &&
    !io.isLocal(on) &&
    engine !== 'vela' &&
    engine !== 'unknown' &&
    !(
      canTryDirectLabelFirst &&
      labelChecks.some(([raw, fallback, fileOnly]) => {
        const ref = raw ? parseLabelValue(raw, fallback, fileOnly) : null
        return Boolean(ref && (ref.engine === 'vela' || ref.path))
      })
    )
  const remoteLook = needsRemoteLook
    ? ((await getRemoteMachineLook(
        on,
        io,
        collectRemoteLookRequestForTerminal(terminal),
      )) ?? undefined)
    : undefined

  const resolveRuntimeBinding = async (): Promise<SessionBinding> => {
    if (!adapter) {
      return { kind: 'unbound', engine, reason: 'unknown_engine' }
    }
    return (
      (await adapter.resolveBinding({
        terminal,
        cwd,
        on,
        io,
        isLive,
        isGuiLaunch,
        argv,
        probePid,
        remoteLook,
      })) ?? { kind: 'unbound', engine, reason: 'no_session_proof' }
    )
  }

  let runtimeBinding: SessionBinding | null = null
  if (isLive && LIVE_RUNTIME_FIRST_ENGINES.has(engine) && adapter) {
    runtimeBinding = await resolveRuntimeBinding()
    if (isVerifiedLiveRuntimeProof(runtimeBinding)) {
      return runtimeBinding
    }
  }

  let labelBound: SessionBinding | null = null
  let pendingFromLabel: PendingSessionBinding | null = null
  for (const [raw, fallback, fileOnly] of labelChecks) {
    const ref = raw ? parseLabelValue(raw, fallback, fileOnly) : null
    const bound = ref
      ? await resolveRef(ref, cwd, 'label', on, io, isLive, remoteLook)
      : null
    if (bound?.kind === 'pending') {
      pendingFromLabel ??= bound
      continue
    }
    if (bound) {
      labelBound = bound
      break
    }
  }

  if (
    isLive &&
    engine === 'claude' &&
    labelBound?.kind === 'file' &&
    io.isLocal(on) &&
    !localFileExists(labelBound.path) &&
    adapter
  ) {
    runtimeBinding = await resolveRuntimeBinding()
    if (
      runtimeBinding.kind === 'file' &&
      runtimeBinding.source === 'pid' &&
      runtimeBinding.sessionId !== labelBound.sessionId &&
      localFileExists(runtimeBinding.path)
    ) {
      return runtimeBinding
    }
  }

  if (labelBound) return labelBound
  if (pendingFromLabel) return pendingFromLabel

  return runtimeBinding ?? resolveRuntimeBinding()
}

/** List up to `limit` recent candidate transcript sessions for the `Bind transcript` picker. */
export async function listCandidates(
  terminal: BindingTerminal,
  io: TranscriptIO,
  limit = DEFAULT_LIMIT,
  options?: { listLocalVelaCandidates?: LocalVelaCandidatesLister },
): Promise<SessionCandidate[]> {
  if (limit <= 0) return []
  const engine = detectTerminalEngine(terminal)
  const adapter = getHerdrEngineAdapter(engine)
  if (!adapter?.listCandidates) return []
  return adapter.listCandidates({
    terminal,
    on: terminal.machine,
    io,
    limit,
    listLocalVelaCandidates: options?.listLocalVelaCandidates,
  })
}
