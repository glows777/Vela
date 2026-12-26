/**
 * Single canonical, Electron-free Herdr session identity arbiter and
 * unconditional `vela.session` write-through ledger.
 *
 * Strict monotonic priority tiers:
 *   P0: manual_override                   (user explicit transcript bind)
 *   P1: live_osc_7577_or_hook             (real-time OSC 7577 / engine telemetry hook)
 *   P2: live_writable_fd_or_lock          (verified live process FD / writer lock / PID session)
 *   P3: persisted_hc_label                (`vela.session` / `pi.session_file` / `alma.session`)
 *   P4: launch_argv_or_exit_screen_banner (explicit launch argv flag or clean exit banner)
 */

import {
  extractArgvSessionRef,
  extractCodexOsc7577RefFromTerminal,
  parseHerdrSessionLabel,
  type ResumableEngineId,
  toStaticResumeTarget,
} from '../../shared/herdr-resume.ts'
import {
  detectTerminalEngine,
  isValidSessionId,
  isValidVelaSessionId,
  UUID_RE,
} from './parsers/normalize.ts'
import type {
  BindingTerminal,
  ManualBinding,
  SessionBinding,
} from './parsers/types.ts'

export type SessionIdentityEngine = ResumableEngineId

export type SessionIdentityTier = 'P0' | 'P1' | 'P2' | 'P3' | 'P4'

export const SESSION_IDENTITY_TIER_RANK: Readonly<
  Record<SessionIdentityTier, number>
> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
}

type SessionIdentityClaimSource =
  | 'manual_override'
  | 'live_osc_7577'
  | 'engine_hook'
  | 'live_writable_fd'
  | 'live_lock'
  | 'live_pid_session'
  | 'persisted_hc_label'
  | 'launch_argv'
  | 'exit_screen_banner'

export type IdentityClaim = {
  readonly engine: SessionIdentityEngine
  readonly sessionId: string
  readonly tier: SessionIdentityTier
  readonly source: SessionIdentityClaimSource
  readonly path?: string
  readonly fullPath?: string
  readonly pending?: boolean
  readonly binding?: SessionBinding
  readonly labelKey?: 'vela.session' | 'pi.session_file' | 'alma.session'
}

export type ResolvedSessionIdentity = {
  readonly engine: SessionIdentityEngine
  readonly sessionId: string
  readonly tier: SessionIdentityTier
  readonly source: SessionIdentityClaimSource
  readonly path?: string
  readonly fullPath?: string
  readonly pending: boolean
  readonly binding?: SessionBinding
  readonly shouldPersistLabel: boolean
}

export type EnsurePersistedIdentityResult = {
  readonly written: boolean
  readonly label: string | null
  readonly reason:
    | 'persisted'
    | 'already_persisted'
    | 'deduplicated'
    | 'manual_override'
    | 'not_persistable'
    | 'no_label_fn'
    | 'write_failed'
}

export type SessionIdentityTerminal = {
  readonly address?: string
  readonly engine?: string | null
  readonly state?: string
  readonly argv: readonly string[]
  readonly labels: Readonly<Record<string, string>>
  readonly foreground?: {
    readonly pid?: number
    readonly name: string
    readonly argv: readonly string[]
    readonly cwd?: string
  } | null
  readonly status?: { readonly app?: string; readonly state?: string } | null
  readonly records?: Readonly<Record<string, { readonly msg?: string }>>
  readonly resumeCommand?: string
  readonly resume_command?: string
}

const IDENTITY_ENGINES = new Set<string>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])

function isSessionIdentityEngine(
  raw: string | null | undefined,
): raw is SessionIdentityEngine {
  return typeof raw === 'string' && IDENTITY_ENGINES.has(raw)
}

function isValidIdentitySessionId(
  engine: SessionIdentityEngine,
  sessionId: string | undefined,
): sessionId is string {
  if (!sessionId || sessionId.startsWith('-')) return false
  return engine === 'vela'
    ? isValidVelaSessionId(sessionId)
    : isValidSessionId(sessionId)
}

export function normalizeIdentitySessionId(
  engine: SessionIdentityEngine,
  sessionId: string,
): string {
  return engine !== 'vela' && UUID_RE.test(sessionId)
    ? sessionId.toLowerCase()
    : sessionId
}

function isSameSessionIdentity(
  a: Pick<IdentityClaim, 'engine' | 'sessionId'>,
  b: Pick<IdentityClaim, 'engine' | 'sessionId'>,
): boolean {
  return (
    a.engine === b.engine &&
    normalizeIdentitySessionId(a.engine, a.sessionId) ===
      normalizeIdentitySessionId(b.engine, b.sessionId)
  )
}

export function formatVelaSessionLabel(
  engine: SessionIdentityEngine,
  sessionId: string,
): string {
  return `${engine}:id:${sessionId}`
}

function detectIdentityEngine(
  terminal: SessionIdentityTerminal,
): SessionIdentityEngine | null {
  const detected = detectTerminalEngine({
    address: terminal.address ?? '',
    machine: null,
    cwd: '',
    argv: [...terminal.argv],
    state: terminal.state,
    labels: { ...terminal.labels },
    foreground: terminal.foreground
      ? {
          pid: terminal.foreground.pid ?? 0,
          name: terminal.foreground.name,
          argv: [...terminal.foreground.argv],
          cwd: terminal.foreground.cwd ?? '',
        }
      : null,
    status: terminal.status
      ? { app: terminal.status.app, state: terminal.status.state ?? '' }
      : null,
    turn: 0,
  } satisfies BindingTerminal)
  if (isSessionIdentityEngine(detected)) return detected
  return isSessionIdentityEngine(terminal.engine) ? terminal.engine : null
}

function parsePersistedVelaLabel(
  raw: string | undefined,
  fallbackEngine: string | null | undefined,
): { engine: SessionIdentityEngine; sessionId: string; path?: string } | null {
  if (!raw) return null
  const target = toStaticResumeTarget(
    parseHerdrSessionLabel(raw, fallbackEngine, false),
  )
  return target && isValidIdentitySessionId(target.engine, target.sessionId)
    ? target
    : null
}

/** Extracts a `P1` live OSC 7577 / keep-resume claim from a terminal when present. */
export function extractOsc7577Claim(
  terminal: SessionIdentityTerminal,
): IdentityClaim | null {
  const oscRef = extractCodexOsc7577RefFromTerminal(terminal)
  if (!oscRef || !isValidIdentitySessionId(oscRef.engine, oscRef.sessionId)) {
    return null
  }
  return {
    engine: oscRef.engine,
    sessionId: oscRef.sessionId,
    tier: 'P1',
    source: 'live_osc_7577',
  }
}

/** Extracts `P3` persisted `hc` label claims (`vela.session`, `pi.session_file`, `alma.session`). */
function extractPersistedLabelClaims(
  terminal: SessionIdentityTerminal,
): IdentityClaim[] {
  const engine = detectIdentityEngine(terminal)
  const piFilePath = terminal.labels['pi.session_file']?.trim() || undefined
  const labelSpecs: Array<
    readonly [
      'vela.session' | 'pi.session_file' | 'alma.session',
      string | undefined,
      string | null,
      boolean,
    ]
  > = [
    ['vela.session', terminal.labels['vela.session'], engine, false],
    ...(engine === 'pi' || piFilePath
      ? ([
          ['pi.session_file', piFilePath, 'pi', true],
          ['alma.session', terminal.labels['alma.session'], 'pi', false],
        ] as const)
      : []),
  ]

  const claims: IdentityClaim[] = []
  for (const [labelKey, raw, fallback, fileOnly] of labelSpecs) {
    if (!raw) continue
    const target = toStaticResumeTarget(
      parseHerdrSessionLabel(raw, fallback, fileOnly),
    )
    if (!target || !isValidIdentitySessionId(target.engine, target.sessionId)) {
      continue
    }
    const resolvedPath =
      target.path ?? (target.engine === 'pi' ? piFilePath : undefined)
    claims.push({
      engine: target.engine,
      sessionId: target.sessionId,
      tier: 'P3',
      source: 'persisted_hc_label',
      labelKey,
      ...(resolvedPath ? { path: resolvedPath } : {}),
    })
  }
  return claims
}

/** Extracts a `P4` explicit launch-argv session claim from `foreground.argv` or `terminal.argv`. */
function extractArgvClaim(
  terminal: SessionIdentityTerminal,
): IdentityClaim | null {
  const engine = detectIdentityEngine(terminal)
  const fgRef = terminal.foreground?.argv.length
    ? extractArgvSessionRef(terminal.foreground.argv, engine)
    : null
  const target = toStaticResumeTarget(
    fgRef ?? extractArgvSessionRef(terminal.argv, engine),
  )
  if (!target || !isValidIdentitySessionId(target.engine, target.sessionId)) {
    return null
  }
  return {
    engine: target.engine,
    sessionId: target.sessionId,
    tier: 'P4',
    source: 'launch_argv',
    ...(target.path ? { path: target.path } : {}),
  }
}

/** Collects all synchronous static identity claims (`P1`, `P3`, `P4`) from a terminal. */
export function collectStaticIdentityClaims(
  terminal: SessionIdentityTerminal,
): IdentityClaim[] {
  const claims: IdentityClaim[] = []
  const oscClaim = extractOsc7577Claim(terminal)
  if (oscClaim) claims.push(oscClaim)
  claims.push(...extractPersistedLabelClaims(terminal))
  const argvClaim = extractArgvClaim(terminal)
  if (argvClaim) claims.push(argvClaim)
  return claims
}

/** Maps a resolved `SessionBinding` back into its canonical `IdentityClaim`. */
export function identityClaimFromBinding(
  terminal: SessionIdentityTerminal,
  binding: SessionBinding | null | undefined,
): IdentityClaim | null {
  if (!binding || binding.kind === 'unbound') return null
  if (binding.kind === 'pending') {
    if (
      !binding.sessionId ||
      !isSessionIdentityEngine(binding.engine) ||
      !isValidIdentitySessionId(binding.engine, binding.sessionId)
    ) {
      return null
    }
    const ref = { engine: binding.engine, sessionId: binding.sessionId }
    const matchedStatic = collectStaticIdentityClaims(terminal).find((claim) =>
      isSameSessionIdentity(claim, ref),
    )
    if (matchedStatic) return { ...matchedStatic, pending: true, binding }
    return {
      engine: binding.engine,
      sessionId: binding.sessionId,
      tier: 'P2',
      source: 'live_lock',
      pending: true,
      binding,
    }
  }

  if (!isValidIdentitySessionId(binding.engine, binding.sessionId)) return null
  const base = {
    engine: binding.engine,
    sessionId: binding.sessionId,
    ...(binding.kind === 'file'
      ? {
          path: binding.path,
          ...(binding.fullPath ? { fullPath: binding.fullPath } : {}),
        }
      : {}),
    binding,
  }

  switch (binding.source) {
    case 'manual':
      return { ...base, tier: 'P0', source: 'manual_override' }
    case 'pid':
      return {
        ...base,
        tier: 'P2',
        source:
          binding.engine === 'claude' ? 'live_pid_session' : 'live_writable_fd',
      }
    case 'lock':
      return { ...base, tier: 'P2', source: 'live_lock' }
    case 'argv': {
      const osc = extractOsc7577Claim(terminal)
      if (osc && isSameSessionIdentity(osc, binding)) {
        return { ...base, tier: 'P1', source: 'live_osc_7577' }
      }
      const argv = extractArgvClaim(terminal)
      const isExitBanner =
        terminal.state !== 'live' &&
        binding.engine === 'codex' &&
        !(argv && isSameSessionIdentity(argv, binding))
      return {
        ...base,
        tier: 'P4',
        source: isExitBanner ? 'exit_screen_banner' : 'launch_argv',
      }
    }
    default: {
      const persistedVela = parsePersistedVelaLabel(
        terminal.labels['vela.session'],
        binding.engine,
      )
      const isVelaLabel = Boolean(
        persistedVela && isSameSessionIdentity(persistedVela, binding),
      )
      return {
        ...base,
        tier: 'P3',
        source: 'persisted_hc_label',
        ...(isVelaLabel ? { labelKey: 'vela.session' as const } : {}),
      }
    }
  }
}

/**
 * Pure canonical identity arbiter across all collected `IdentityClaim`s.
 * Strictly enforces `P0 > P1 > P2 > P3 > P4` (confirmed before pending within
 * the same tier, stable first-seen tie-break), enriches the winner with any
 * confirmed path/binding from same-session claims, and computes `shouldPersistLabel`.
 */
export function resolveSessionIdentity(
  claims: readonly IdentityClaim[],
  options?: { readonly currentVelaSessionLabel?: string },
): ResolvedSessionIdentity | null {
  const valid = claims.filter((claim) =>
    isValidIdentitySessionId(claim.engine, claim.sessionId),
  )
  if (valid.length === 0) return null

  let winner = valid[0]!
  for (let i = 1; i < valid.length; i++) {
    const candidate = valid[i]!
    const winnerRank = SESSION_IDENTITY_TIER_RANK[winner.tier]
    const candRank = SESSION_IDENTITY_TIER_RANK[candidate.tier]
    if (
      candRank < winnerRank ||
      (candRank === winnerRank && winner.pending && !candidate.pending)
    ) {
      winner = candidate
    }
  }

  let resolvedPath = winner.path
  let resolvedFullPath = winner.fullPath
  let resolvedPending = winner.pending === true
  let resolvedBinding = winner.binding
  for (const claim of valid) {
    if (!isSameSessionIdentity(claim, winner)) continue
    if (!resolvedPath && claim.path) resolvedPath = claim.path
    if (!resolvedFullPath && claim.fullPath) resolvedFullPath = claim.fullPath
    const isConcreteBinding =
      claim.binding &&
      claim.binding.kind !== 'pending' &&
      claim.binding.kind !== 'unbound'
    if (resolvedPending && !claim.pending) {
      resolvedPending = false
      if (isConcreteBinding) resolvedBinding = claim.binding
    } else if (!resolvedBinding && isConcreteBinding) {
      resolvedBinding = claim.binding
    }
  }

  const desiredLabel = formatVelaSessionLabel(winner.engine, winner.sessionId)
  const rawCurrentLabel = options?.currentVelaSessionLabel?.trim()
  const hasExplicitCurrentLabel = rawCurrentLabel !== undefined
  const parsedCurrentLabel = hasExplicitCurrentLabel
    ? parsePersistedVelaLabel(rawCurrentLabel, winner.engine)
    : null
  const velaP3Claims = valid.filter(
    (claim) =>
      claim.tier === 'P3' &&
      (claim.labelKey === 'vela.session' || claim.labelKey === undefined),
  )
  const exactPersistedLabelMatches = hasExplicitCurrentLabel
    ? rawCurrentLabel === desiredLabel
    : velaP3Claims.some(
        (claim) =>
          claim.engine === winner.engine &&
          claim.sessionId === winner.sessionId,
      )
  const hasAnyPersistedVelaLabel = hasExplicitCurrentLabel
    ? parsedCurrentLabel !== null
    : velaP3Claims.length > 0

  let shouldPersistLabel = false
  if (!resolvedPending) {
    if (winner.tier === 'P1' || winner.tier === 'P2') {
      shouldPersistLabel = !exactPersistedLabelMatches
    } else if (winner.tier === 'P4') {
      shouldPersistLabel = !hasAnyPersistedVelaLabel
    }
  }

  return {
    engine: winner.engine,
    sessionId: winner.sessionId,
    tier: winner.tier,
    source: winner.source,
    ...(resolvedPath ? { path: resolvedPath } : {}),
    ...(resolvedFullPath ? { fullPath: resolvedFullPath } : {}),
    pending: resolvedPending,
    ...(resolvedBinding ? { binding: resolvedBinding } : {}),
    shouldPersistLabel,
  }
}

/**
 * Pure monotonic upgrade check: prevents downgrading a confirmed identity to a
 * lower tier, pending state, or null/unbound, while permitting strict tier
 * upgrades, pending->confirmed promotion, and live dynamic-tier `/resume` switches.
 */
export function shouldUpgradeSessionIdentity(
  current: Pick<
    ResolvedSessionIdentity,
    'engine' | 'sessionId' | 'tier' | 'pending'
  > | null,
  candidate: Pick<
    ResolvedSessionIdentity,
    'engine' | 'sessionId' | 'tier' | 'pending'
  > | null,
  options?: {
    readonly bindingSignatureChanged?: boolean
    readonly isLive?: boolean
  },
): boolean {
  if (!candidate) return false
  if (!isValidIdentitySessionId(candidate.engine, candidate.sessionId)) {
    return false
  }
  if (!current) return true
  if (current.tier === 'P0' && candidate.tier !== 'P0') return false
  if (!current.pending && candidate.pending && candidate.tier !== 'P0') {
    return false
  }

  const curRank = SESSION_IDENTITY_TIER_RANK[current.tier]
  const candRank = SESSION_IDENTITY_TIER_RANK[candidate.tier]
  if (candRank > curRank) return false
  if (candRank < curRank) return true
  if (current.pending && !candidate.pending) return true
  if (isSameSessionIdentity(current, candidate)) return false

  if (
    candidate.tier === 'P0' ||
    candidate.tier === 'P1' ||
    candidate.tier === 'P2'
  ) {
    return candidate.tier === 'P0' || options?.isLive !== false
  }
  return options?.bindingSignatureChanged !== false
}

/**
 * Canonical single-call identity resolver combining optional manual override,
 * resolved/cached `SessionBinding`, static terminal claims (`P1`/`P3`/`P4`),
 * and any extra factual claims through `resolveSessionIdentity`.
 */
export function resolveTerminalSessionIdentity(input: {
  readonly terminal: SessionIdentityTerminal
  readonly activeBinding?: SessionBinding | null
  readonly cachedBinding?: SessionBinding | null
  readonly manual?: ManualBinding | null
  readonly extraClaims?: readonly IdentityClaim[]
}): ResolvedSessionIdentity | null {
  const claims: IdentityClaim[] = []
  if (
    input.manual &&
    isValidIdentitySessionId(input.manual.engine, input.manual.sessionId)
  ) {
    claims.push({
      engine: input.manual.engine,
      sessionId: input.manual.sessionId,
      tier: 'P0',
      source: 'manual_override',
      ...(input.manual.path ? { path: input.manual.path } : {}),
    })
  }
  const activeClaim = identityClaimFromBinding(
    input.terminal,
    input.activeBinding,
  )
  if (activeClaim) claims.push(activeClaim)
  const cachedClaim = identityClaimFromBinding(
    input.terminal,
    input.cachedBinding,
  )
  if (cachedClaim) claims.push(cachedClaim)
  claims.push(...collectStaticIdentityClaims(input.terminal))
  if (input.extraClaims?.length) claims.push(...input.extraClaims)

  return resolveSessionIdentity(claims, {
    currentVelaSessionLabel: input.terminal.labels['vela.session'],
  })
}

/** Converts a `ResolvedSessionIdentity` into the wire-compatible `SessionBinding`. */
export function identityToSessionBinding(
  identity: ResolvedSessionIdentity | null,
  fallback: {
    readonly engine: string
    readonly isLive: boolean
    readonly isGuiLaunch: boolean
    readonly unboundReason?: string
  },
): SessionBinding {
  if (!identity) {
    return fallback.isGuiLaunch && fallback.isLive
      ? {
          kind: 'pending',
          engine: fallback.engine,
          reason: 'awaiting_transcript',
        }
      : {
          kind: 'unbound',
          engine: fallback.engine,
          reason: fallback.unboundReason ?? 'no_session_proof',
        }
  }
  if (identity.binding) return identity.binding
  if (identity.pending) {
    return {
      kind: 'pending',
      engine: identity.engine,
      sessionId: identity.sessionId,
      reason: 'awaiting_transcript',
    }
  }
  if (identity.engine === 'vela') {
    const source: 'manual' | 'label' | 'argv' =
      identity.tier === 'P0'
        ? 'manual'
        : identity.tier === 'P3'
          ? 'label'
          : 'argv'
    return {
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: identity.sessionId,
      source,
    }
  }
  if (identity.path) {
    const source: 'manual' | 'label' | 'pid' | 'lock' | 'argv' =
      identity.tier === 'P0'
        ? 'manual'
        : identity.source === 'live_lock'
          ? 'lock'
          : identity.tier === 'P2'
            ? 'pid'
            : identity.tier === 'P3'
              ? 'label'
              : 'argv'
    return {
      kind: 'file',
      engine: identity.engine,
      sessionId: identity.sessionId,
      path: identity.path,
      ...(identity.fullPath ? { fullPath: identity.fullPath } : {}),
      source,
    }
  }
  return {
    kind: 'pending',
    engine: identity.engine,
    sessionId: identity.sessionId,
    reason: 'awaiting_transcript',
  }
}

/**
 * Unconditionally persists `vela.session=<engine>:id:<sessionId>` via `hc` label RPC
 * for ANY launch origin (Vela GUI, ProjectRuntime `--bg --keep`, Herdr.app, or external
 * `hc run`) whenever a confirmed `P1`, `P2`, or `P4` identity is established or updated
 * (e.g. after an in-TUI `/resume`), while remaining idempotent, protecting `P0` manual
 * overrides, and never letting `P4` overwrite an existing `P3` `vela.session` label.
 */
export async function ensurePersistedSessionIdentity(input: {
  readonly terminal: {
    readonly address: string
    readonly labels: Readonly<Record<string, string>>
  }
  readonly identity: ResolvedSessionIdentity | null
  readonly hasManualOverride?: boolean
  readonly labelFn?: (
    terminal: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  readonly persisted?: Set<string>
}): Promise<EnsurePersistedIdentityResult> {
  const { terminal, identity, hasManualOverride, labelFn, persisted } = input
  if (hasManualOverride || identity?.tier === 'P0') {
    return { written: false, label: null, reason: 'manual_override' }
  }
  if (
    !identity ||
    identity.pending ||
    !isValidIdentitySessionId(identity.engine, identity.sessionId) ||
    (identity.tier !== 'P1' && identity.tier !== 'P2' && identity.tier !== 'P4')
  ) {
    return { written: false, label: null, reason: 'not_persistable' }
  }
  if (
    identity.tier === 'P4' &&
    parsePersistedVelaLabel(
      terminal.labels['vela.session'],
      identity.engine,
    ) !== null
  ) {
    return { written: false, label: null, reason: 'not_persistable' }
  }

  const desired = formatVelaSessionLabel(identity.engine, identity.sessionId)
  const prefix = `${terminal.address}:`
  const key = `${prefix}${identity.engine}:${identity.sessionId}`
  if (terminal.labels['vela.session'] === desired) {
    if (persisted) {
      for (const existing of [...persisted]) {
        if (existing.startsWith(prefix)) persisted.delete(existing)
      }
    }
    return { written: false, label: desired, reason: 'already_persisted' }
  }
  if (typeof labelFn !== 'function') {
    return { written: false, label: desired, reason: 'no_label_fn' }
  }
  if (persisted?.has(key)) {
    return { written: false, label: desired, reason: 'deduplicated' }
  }
  if (persisted) {
    for (const existing of [...persisted]) {
      if (existing.startsWith(prefix)) persisted.delete(existing)
    }
    persisted.add(key)
  }
  try {
    await labelFn(terminal.address, { 'vela.session': desired })
    return { written: true, label: desired, reason: 'persisted' }
  } catch {
    persisted?.delete(key)
    return { written: false, label: desired, reason: 'write_failed' }
  }
}
