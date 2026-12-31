/**
 * Pure multi-engine Herdr permission tier inspection helpers driven by
 * `HerdrEngineAdapter.permission` descriptors (zero per-engine switches).
 */

import {
  type HerdrObservedPermissionTier,
  type HerdrPermissionState,
  type HerdrPermissionTier,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import {
  extractAllowedLaunchFlags,
  hasEngineProgramInArgv,
} from '../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrEngineAdapter, isHerdrEngineId } from './adapters/registry.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { toBindingTerminal } from './transcript-watch.ts'

export const PERMISSION_MODE_LABEL = 'vela.permission_mode'

export function normalizeTierLabel(
  raw: string | undefined,
): HerdrPermissionTier | null {
  const low = raw?.trim().toLowerCase()
  return low === 'ask' || low === 'bypass' ? low : null
}

function parseConfigPair(kv: string): { key: string; val: string } | null {
  const eq = kv.indexOf('=')
  if (eq <= 0) return null
  const key = kv.slice(0, eq).trim().toLowerCase()
  let val = kv.slice(eq + 1).trim()
  if (
    val.length >= 2 &&
    ((val[0] === '"' && val[val.length - 1] === '"') ||
      (val[0] === "'" && val[val.length - 1] === "'"))
  ) {
    val = val.slice(1, -1)
  }
  return key ? { key, val } : null
}

/**
 * Infers an explicit observed permission tier from an engine's CLI argv flags
 * (ignoring arguments after `--`), returning `null` when no explicit flag is set.
 */
export function permissionTierFromArgv(
  engine: string,
  rawArgv: readonly string[],
): HerdrObservedPermissionTier | null {
  const perm = getHerdrEngineAdapter(engine)?.permission
  if (!perm?.supported) return null
  const argv = unwrapHerdrShellArgv(rawArgv)
  if (argv.length === 0) return null
  const start = argv[0] && !argv[0].startsWith('-') ? 1 : 0
  let observed: HerdrObservedPermissionTier | null = null

  for (let i = start; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (perm.bypassFlags?.has(arg)) return 'bypass'
    if (perm.askFlags?.has(arg)) return 'ask'

    for (const rule of perm.valueFlags ?? []) {
      let rawVal: string | null = null
      for (const flag of rule.flags) {
        if (arg === flag && i + 1 < argv.length) {
          rawVal = argv[++i]!
          break
        }
        if (arg.startsWith(`${flag}=`)) {
          rawVal = arg.slice(flag.length + 1)
          break
        }
      }
      if (rawVal === null) continue
      let value = rawVal
      if (rule.configKey) {
        const pair = parseConfigPair(rawVal)
        if (pair?.key !== rule.configKey) break
        value = pair.val
      }
      const low = value.trim().toLowerCase()
      const tier: HerdrObservedPermissionTier = rule.bypassValues.has(low)
        ? 'bypass'
        : rule.autoValues?.has(low)
          ? 'auto'
          : 'ask'
      if (tier === 'bypass' || perm.stopOnFirstArgvMatch) return tier
      observed = tier
      break
    }
  }
  return observed
}

function tierFromTranscriptMeta(
  engine: string,
  rawPermissionMode: string | undefined,
): HerdrObservedPermissionTier | null {
  const modes = getHerdrEngineAdapter(engine)?.permission.transcriptModes
  const low = rawPermissionMode?.trim().toLowerCase()
  if (!modes || !low) return null
  if (modes.bypass.has(low)) return 'bypass'
  if (modes.auto?.has(low)) return 'auto'
  if (modes.ask.has(low)) return 'ask'
  return null
}

export function detectLiveEngine(terminal: HerdrTerminal): string {
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  return detected !== 'unknown'
    ? detected
    : (normalizeHerdrEngine(terminal.engine) ?? 'unknown')
}

export function extractLiveTerminalFlags(
  engine: ResumableEngineId,
  terminal: HerdrTerminal,
): string[] {
  const fgArgv = terminal.foreground?.argv ?? []
  if (fgArgv.length > 0 && hasEngineProgramInArgv(engine, fgArgv)) {
    const fgFlags = extractAllowedLaunchFlags(engine, fgArgv)
    // Node-based CLIs (`pi`, `claude`) set `process.title`, truncating OS `foreground.argv`
    // to `["pi"]` / `["claude"]` with 0 flags; fall back to `terminal.argv` when present.
    if (fgFlags.length > 0 || !hasEngineProgramInArgv(engine, terminal.argv)) {
      return fgFlags
    }
  }
  return extractAllowedLaunchFlags(engine, terminal.argv)
}

/**
 * Pure multi-engine permission state inspection from terminal labels, launch
 * argv, foreground argv, and optional cached transcript metadata.
 */
export function inspectTerminalPermissionState(
  terminal: HerdrTerminal,
  transcriptMeta?: { permissionMode?: string } | null,
): HerdrPermissionState {
  const engine = detectLiveEngine(terminal)
  const isLive = terminal.state === 'live' && terminal.finished_ms === null
  const t = getMainTranslator()
  const perm = getHerdrEngineAdapter(engine)?.permission

  if (!perm?.supported) {
    return {
      terminal: terminal.address,
      engine,
      supported: false,
      tier: 'ask',
      source: 'default',
      switchMechanism: 'unsupported',
      canSwitch: false,
      reason: perm?.unsupportedReasonKey
        ? t(perm.unsupportedReasonKey)
        : t('main.herdr.permission.unsupported', { engine }),
    }
  }

  const unwrappedArgv = unwrapHerdrShellArgv(terminal.argv)
  const fgArgv = terminal.foreground?.argv ?? []
  const candidates: Record<
    'label' | 'argv' | 'transcript',
    HerdrObservedPermissionTier | null
  > = {
    label: normalizeTierLabel(terminal.labels[PERMISSION_MODE_LABEL]),
    argv:
      permissionTierFromArgv(engine, fgArgv) ??
      permissionTierFromArgv(engine, unwrappedArgv),
    transcript: tierFromTranscriptMeta(engine, transcriptMeta?.permissionMode),
  }

  let tier: HerdrObservedPermissionTier = perm.defaultTier
  let source: HerdrPermissionState['source'] = 'default'
  for (const key of perm.sourceOrder) {
    const val = candidates[key]
    if (val) {
      tier = val
      source = key
      break
    }
  }

  return {
    terminal: terminal.address,
    engine,
    supported: true,
    tier,
    source,
    switchMechanism: perm.supportsLiveLabel?.(unwrappedArgv, fgArgv)
      ? 'live_label'
      : 'restart_resume',
    canSwitch: isLive,
    ...(!isLive
      ? { reason: t('main.herdr.permission.terminalNotRunning') }
      : {}),
  }
}

/**
 * Resolves the effective permission tier to preserve across wake/resume/reconnect:
 * explicit `vela.permission_mode` label > explicit CLI permission flags >
 * observed bare-engine invocation (Ask on engines with `bareArgvImpliesAsk`) > global default.
 * Never upgrades an explicitly observed `Ask` session to `Bypass`.
 */
export function resolvePreservedPermissionMode(input: {
  engine: string
  terminal: HerdrTerminal
  sourceArgv?: readonly string[]
  defaultBypassPermissions: boolean
}): {
  bypassPermissions: boolean
  permissionLabel?: HerdrPermissionTier
} {
  const { engine, terminal, sourceArgv, defaultBypassPermissions } = input
  const labelTier = normalizeTierLabel(terminal.labels[PERMISSION_MODE_LABEL])
  if (labelTier) {
    return {
      bypassPermissions: labelTier === 'bypass',
      permissionLabel: labelTier,
    }
  }

  const argLists = [
    sourceArgv,
    terminal.foreground?.argv,
    terminal.argv,
  ].filter((list): list is readonly string[] =>
    Boolean(list && list.length > 0),
  )

  for (const rawArgv of argLists) {
    const argvTier = permissionTierFromArgv(engine, rawArgv)
    if (argvTier) {
      return {
        bypassPermissions: argvTier === 'bypass',
        ...(argvTier === 'ask' || argvTier === 'bypass'
          ? { permissionLabel: argvTier }
          : {}),
      }
    }
  }

  const perm = getHerdrEngineAdapter(engine)?.permission
  if (
    perm?.bareArgvImpliesAsk &&
    isHerdrEngineId(engine) &&
    argLists.some((rawArgv) => hasEngineProgramInArgv(engine, rawArgv))
  ) {
    return { bypassPermissions: false }
  }

  return { bypassPermissions: defaultBypassPermissions }
}
