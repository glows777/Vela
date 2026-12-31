import {
  HERDR_GUI_LAUNCH_LABEL,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import { isUnsavedSessionArgv } from '../../shared/herdr-helpers.ts'
import { parseHerdrSessionLabel } from '../../shared/herdr-resume.ts'
import { buildAgyFileBinding } from './adapters/agy/index.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  makeFileBinding,
  makePendingBinding,
  validateTranscriptPath,
} from './adapters/shared.ts'
import type { LocalVelaCandidatesLister } from './adapters/types.ts'
import { isExcludedCodexLeftSession } from './codex-left-session.ts'
import {
  detectTerminalEngine,
  isValidSessionId,
  isValidVelaSessionId,
} from './parsers/normalize.ts'
import type {
  BindingTerminal,
  NormalizedEngine,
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
import {
  collectStaticIdentityClaims,
  extractOsc7577Claim,
  type IdentityClaim,
  identityClaimFromBinding,
  identityToSessionBinding,
  type ResolvedSessionIdentity,
  resolveSessionIdentity,
} from './session-identity.ts'
import { withTerminalTranscriptIO } from './transcript-store/io.ts'

export type { LocalVelaCandidatesLister }

const DEFAULT_LIMIT = 15

type LabelRef = {
  engine: TranscriptEngine | 'vela'
  sessionId?: string
  path?: string
}

type PersistedLabelKey = 'vela.session' | 'pi.session_file' | 'alma.session'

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
      ? (ref.sessionId ?? adapter?.transcript.idFromPath?.(abs) ?? null)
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

function hasConfirmedClaim(claims: readonly IdentityClaim[]): boolean {
  return claims.some((claim) => !claim.pending)
}

/**
 * Resolves a terminal's canonical `ResolvedSessionIdentity` and wire `SessionBinding`
 * through the single monotonic `resolveSessionIdentity` arbiter (`P0 > P1 > P2 > P3 > P4`),
 * without guessing by `cwd + mtime`.
 */
export async function resolveSessionIdentityWithBinding(input: {
  terminal: BindingTerminal
  io: TranscriptIO
  manual?: {
    engine: TranscriptEngine | 'vela'
    sessionId: string
    path?: string
  } | null
}): Promise<{
  identity: ResolvedSessionIdentity | null
  binding: SessionBinding
}> {
  const { terminal, manual } = input
  const io = withTerminalTranscriptIO(terminal, input.io)
  const on = terminal.machine
  const cwd = terminal.foreground?.cwd || terminal.cwd
  const detectedEngine = detectTerminalEngine(terminal)
  const isLive = (terminal.state ?? 'live') === 'live'
  const isGuiLaunch = terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1'
  const currentVelaSessionLabel = terminal.labels['vela.session']

  // P0: Manual override always wins, and invalid manual bindings fail closed.
  if (manual) {
    const manualBound = await resolveRef(manual, cwd, 'manual', on, io, false)
    if (!manualBound) {
      return {
        identity: null,
        binding: {
          kind: 'unbound',
          engine: manual.engine,
          reason: 'invalid_manual_binding',
        },
      }
    }
    const manualClaim = identityClaimFromBinding(terminal, manualBound)
    const identity = manualClaim
      ? resolveSessionIdentity([manualClaim], { currentVelaSessionLabel })
      : null
    return { identity, binding: manualBound }
  }

  // On a finished shell-wrapped terminal (`sh -lc "codex resume ..."` or `/bin/zsh -l`
  // with persisted `vela.session` / OSC 7577), a live `shell-in-place` sleeping agent,
  // or a disconnected agent dropped back to a bare shell, infer the engine from claims.
  const isSleeping = Boolean(io.isSleepingTerminal?.(terminal.address))
  const disconnectedInfo = io.getDisconnectedInfo?.(terminal.address)
  let engine: NormalizedEngine = detectedEngine
  if (engine === 'shell') {
    const extraDisconnectedClaims: IdentityClaim[] = []
    if (
      disconnectedInfo?.sessionId &&
      (disconnectedInfo.agent === 'claude' ||
        disconnectedInfo.agent === 'codex' ||
        disconnectedInfo.agent === 'agy' ||
        disconnectedInfo.agent === 'pi' ||
        disconnectedInfo.agent === 'vela')
    ) {
      extraDisconnectedClaims.push({
        engine: disconnectedInfo.agent,
        sessionId: disconnectedInfo.sessionId,
        tier: 'P4',
        source: 'exit_screen_banner',
      })
    }
    const staticFallback =
      !isLive || isSleeping || disconnectedInfo
        ? resolveSessionIdentity(
            [
              ...collectStaticIdentityClaims(terminal),
              ...extraDisconnectedClaims,
            ],
            {
              currentVelaSessionLabel,
            },
          )
        : null
    if (!staticFallback) {
      if (
        disconnectedInfo &&
        (disconnectedInfo.agent === 'claude' ||
          disconnectedInfo.agent === 'codex' ||
          disconnectedInfo.agent === 'agy' ||
          disconnectedInfo.agent === 'pi' ||
          disconnectedInfo.agent === 'vela')
      ) {
        engine = disconnectedInfo.agent
      } else {
        return {
          identity: null,
          binding: {
            kind: 'unbound',
            engine: 'shell',
            reason: 'shell_terminal',
          },
        }
      }
    } else {
      engine = staticFallback.engine
    }
  }

  const adapter = getHerdrEngineAdapter(engine)
  const rawArgv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  const argv = unwrapHerdrShellArgv(rawArgv)
  if (
    (engine === 'pi' && terminal.labels['vela.session_saved'] === '0') ||
    isUnsavedSessionArgv(engine, rawArgv) ||
    isUnsavedSessionArgv(engine, terminal.argv)
  ) {
    return {
      identity: null,
      binding: {
        kind: 'unbound',
        engine,
        reason: 'session_not_saved',
      },
    }
  }
  const probePid =
    terminal.foreground?.pid ?? (isLive ? terminal.pid : null) ?? null

  const labelChecks: Array<
    [PersistedLabelKey, string | undefined, NormalizedEngine, boolean]
  > = [
    ['vela.session', terminal.labels['vela.session'], engine, false],
    ...(engine === 'pi' || terminal.labels['pi.session_file']
      ? ([
          ['pi.session_file', terminal.labels['pi.session_file'], 'pi', true],
          ['alma.session', terminal.labels['alma.session'], 'pi', false],
        ] as Array<
          [PersistedLabelKey, string | undefined, NormalizedEngine, boolean]
        >)
      : []),
  ]

  const liveAgent = isLive && !isSleeping && !disconnectedInfo
  const hasLiveRuntimeProbe =
    liveAgent && (engine === 'claude' || engine === 'codex' || engine === 'agy')
  const hasDirectOsc7577 = Boolean(extractOsc7577Claim(terminal))
  const hasDirectStaticLabel = labelChecks.some(
    ([, raw, fallback, fileOnly]) => {
      const ref = raw ? parseLabelValue(raw, fallback, fileOnly) : null
      return Boolean(ref && (ref.engine === 'vela' || ref.path))
    },
  )
  const needsRemoteLook =
    on !== null &&
    !io.isLocal(on) &&
    engine !== 'vela' &&
    engine !== 'unknown' &&
    !(hasDirectOsc7577 || (!hasLiveRuntimeProbe && hasDirectStaticLabel))
  const remoteLook = needsRemoteLook
    ? ((await getRemoteMachineLook(
        on,
        io,
        collectRemoteLookRequestForTerminal(terminal),
      )) ?? undefined)
    : undefined

  const adapterCtx = {
    terminal,
    cwd,
    on,
    io,
    isLive: liveAgent,
    isGuiLaunch,
    argv,
    probePid,
    remoteLook,
  }

  const claims: IdentityClaim[] = []

  // P1 & P2: Real-time OSC 7577 / telemetry hooks & verified live process proofs.
  if (adapter) {
    if (!isSleeping && !disconnectedInfo) {
      const liveClaims = await adapter.collectIdentityClaims({
        ...adapterCtx,
        claimPhase: 'live',
      })
      claims.push(...liveClaims)
    }
  } else {
    const oscClaim = extractOsc7577Claim(terminal)
    if (oscClaim) {
      const oscAdapter = getHerdrEngineAdapter(oscClaim.engine)
      const bound = await oscAdapter?.resolveById?.(
        oscClaim.sessionId,
        cwd,
        'argv',
        on,
        io,
        remoteLook,
      )
      if (bound) {
        claims.push({
          ...oscClaim,
          path: bound.path,
          binding: bound,
        })
      }
    }
  }

  // P3: Persisted `hc` labels (`vela.session`, `pi.session_file`, `alma.session`).
  // Skip disk/remote lookup only when a strictly higher-tier confirmed P1/P2 claim already won.
  const codexLeft =
    engine === 'codex' ? io.getCodexLeftSession?.(terminal.address) : undefined
  if (!hasConfirmedClaim(claims)) {
    for (const [labelKey, raw, fallback, fileOnly] of labelChecks) {
      const ref = raw ? parseLabelValue(raw, fallback, fileOnly) : null
      if (!ref) continue
      if (
        codexLeft &&
        ref.engine === 'codex' &&
        isExcludedCodexLeftSession(codexLeft, ref.sessionId)
      ) {
        continue
      }
      const bound = await resolveRef(
        ref,
        cwd,
        'label',
        on,
        io,
        liveAgent,
        remoteLook,
      )
      if (!bound) continue
      const boundSessionId = 'sessionId' in bound ? bound.sessionId : undefined
      if (
        codexLeft &&
        bound.engine === 'codex' &&
        isExcludedCodexLeftSession(codexLeft, boundSessionId)
      ) {
        continue
      }
      if (bound.kind === 'pending') {
        if (bound.sessionId) {
          claims.push({
            engine: ref.engine,
            sessionId: bound.sessionId,
            tier: 'P3',
            source: 'persisted_hc_label',
            labelKey,
            pending: true,
            binding: bound,
          })
        }
        continue
      }
      if (bound.kind === 'file' || bound.kind === 'vela-rpc') {
        claims.push({
          engine: bound.engine,
          sessionId: bound.sessionId,
          tier: 'P3',
          source: 'persisted_hc_label',
          labelKey,
          ...(bound.kind === 'file'
            ? {
                path: bound.path,
                ...(bound.fullPath ? { fullPath: bound.fullPath } : {}),
              }
            : {}),
          binding: bound,
        })
        break
      }
    }
  }

  // P4: Launch argv resume/session hints & finished-terminal exit screen banners.
  if (adapter && !hasConfirmedClaim(claims)) {
    const fallbackClaims = await adapter.collectIdentityClaims({
      ...adapterCtx,
      claimPhase: 'fallback',
    })
    claims.push(...fallbackClaims)
  }

  // P4: Validated bare-shell disconnected screen banner session ID fallback.
  if (
    !hasConfirmedClaim(claims) &&
    disconnectedInfo?.sessionId &&
    (disconnectedInfo.agent === 'claude' ||
      disconnectedInfo.agent === 'codex' ||
      disconnectedInfo.agent === 'agy' ||
      disconnectedInfo.agent === 'pi' ||
      disconnectedInfo.agent === 'vela')
  ) {
    const bound = await resolveRef(
      {
        engine: disconnectedInfo.agent,
        sessionId: disconnectedInfo.sessionId,
      },
      cwd,
      'label',
      on,
      io,
      false,
      remoteLook,
    )
    if (bound && (bound.kind === 'file' || bound.kind === 'vela-rpc')) {
      claims.push({
        engine: bound.engine,
        sessionId: bound.sessionId,
        tier: 'P4',
        source: 'exit_screen_banner',
        ...(bound.kind === 'file'
          ? {
              path: bound.path,
              ...(bound.fullPath ? { fullPath: bound.fullPath } : {}),
            }
          : {}),
        binding: bound,
      })
    }
  }

  const identity = resolveSessionIdentity(claims, {
    currentVelaSessionLabel:
      codexLeft && currentVelaSessionLabel ? '' : currentVelaSessionLabel,
  })
  if (!identity && codexLeft && liveAgent) {
    return {
      identity: null,
      binding: makePendingBinding('codex'),
    }
  }
  const unboundReason = !adapter
    ? 'unknown_engine'
    : engine === 'vela'
      ? 'missing_vela_session_label'
      : 'no_session_proof'
  const binding = identityToSessionBinding(identity, {
    engine,
    isLive,
    isGuiLaunch,
    unboundReason,
  })
  return { identity, binding }
}

/**
 * Strictly resolve a terminal's bound transcript without guessing by `cwd + mtime`,
 * delegating 100% of priority decisions to `session-identity.ts` (`P0 > P1 > P2 > P3 > P4`).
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
  const { binding } = await resolveSessionIdentityWithBinding(input)
  return binding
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
    io: withTerminalTranscriptIO(terminal, io),
    limit,
    listLocalVelaCandidates: options?.listLocalVelaCandidates,
  })
}
