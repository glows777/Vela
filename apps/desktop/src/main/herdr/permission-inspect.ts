/**
 * Pure multi-engine Herdr permission tier inspection helpers (`permissionTierFromArgv`,
 * `inspectTerminalPermissionState`, and live engine/flag extraction).
 * Kept free of RPC/process mutations so `permission-service.ts` stays focused and compact.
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
import { hasPiTelemetryExtensionArg } from './adapters/pi/launch.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { toBindingTerminal } from './transcript-watch.ts'

export const PERMISSION_MODE_LABEL = 'vela.permission_mode'

const SUPPORTED_PERMISSION_ENGINES = new Set(['pi', 'claude', 'codex', 'agy'])

export function normalizeTierLabel(
  raw: string | undefined,
): HerdrPermissionTier | null {
  if (!raw) return null
  const low = raw.trim().toLowerCase()
  if (low === 'ask' || low === 'bypass') return low
  return null
}

function isClaudeBypassMode(v: string): boolean {
  const low = v.trim().toLowerCase()
  return low === 'bypasspermissions' || low === 'dontask'
}

function isClaudeAutoMode(v: string): boolean {
  return v.trim().toLowerCase() === 'auto'
}

function parseCodexConfigPair(kv: string): { key: string; val: string } | null {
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
  const argv = unwrapHerdrShellArgv(rawArgv)
  if (argv.length === 0) return null
  const start = argv[0] && !argv[0].startsWith('-') ? 1 : 0

  if (engine === 'claude') {
    let observed: HerdrObservedPermissionTier | null = null
    for (let i = start; i < argv.length; i++) {
      const a = argv[i]!
      if (a === '--') break
      if (
        a === '--dangerously-skip-permissions' ||
        a === '--allow-dangerously-skip-permissions'
      ) {
        return 'bypass'
      }
      if (a === '--permission-mode' && i + 1 < argv.length) {
        const v = argv[++i]!
        if (isClaudeBypassMode(v)) return 'bypass'
        observed = isClaudeAutoMode(v) ? 'auto' : 'ask'
      } else if (a.startsWith('--permission-mode=')) {
        const v = a.slice('--permission-mode='.length)
        if (isClaudeBypassMode(v)) return 'bypass'
        observed = isClaudeAutoMode(v) ? 'auto' : 'ask'
      }
    }
    return observed
  }

  if (engine === 'codex') {
    for (let i = start; i < argv.length; i++) {
      const a = argv[i]!
      if (a === '--') break
      if (
        a === '--dangerously-bypass-approvals-and-sandbox' ||
        a === '--yolo'
      ) {
        return 'bypass'
      }
      if ((a === '-a' || a === '--ask-for-approval') && i + 1 < argv.length) {
        return argv[++i]!.trim().toLowerCase() === 'never' ? 'bypass' : 'ask'
      }
      if (a.startsWith('-a=')) {
        return a.slice(3).trim().toLowerCase() === 'never' ? 'bypass' : 'ask'
      }
      if (a.startsWith('--ask-for-approval=')) {
        return a.slice('--ask-for-approval='.length).trim().toLowerCase() ===
          'never'
          ? 'bypass'
          : 'ask'
      }
      if ((a === '-c' || a === '--config') && i + 1 < argv.length) {
        const pair = parseCodexConfigPair(argv[++i]!)
        if (pair?.key === 'approval_policy') {
          return pair.val.toLowerCase() === 'never' ? 'bypass' : 'ask'
        }
      } else if (a.startsWith('-c=') || a.startsWith('--config=')) {
        const pair = parseCodexConfigPair(a.slice(a.indexOf('=') + 1))
        if (pair?.key === 'approval_policy') {
          return pair.val.toLowerCase() === 'never' ? 'bypass' : 'ask'
        }
      }
    }
    return null
  }

  if (engine === 'agy') {
    for (let i = start; i < argv.length; i++) {
      const a = argv[i]!
      if (a === '--') break
      if (a === '--dangerously-skip-permissions') return 'bypass'
      if (a === '--mode' && i + 1 < argv.length) {
        return argv[++i]!.trim().toLowerCase() === 'auto' ? 'bypass' : 'ask'
      }
      if (a.startsWith('--mode=')) {
        return a.slice('--mode='.length).trim().toLowerCase() === 'auto'
          ? 'bypass'
          : 'ask'
      }
    }
    return null
  }

  if (engine === 'pi') {
    for (let i = start; i < argv.length; i++) {
      const a = argv[i]!
      if (a === '--') break
      if (a === '--approve' || a === '-a') return 'bypass'
      if (a === '--no-approve' || a === '-na') return 'ask'
    }
    return null
  }

  return null
}

function tierFromTranscriptMeta(
  engine: string,
  rawPermissionMode: string | undefined,
): HerdrObservedPermissionTier | null {
  if (!rawPermissionMode?.trim()) return null
  const low = rawPermissionMode.trim().toLowerCase()
  if (engine === 'claude') {
    if (isClaudeBypassMode(low)) return 'bypass'
    if (isClaudeAutoMode(low)) return 'auto'
    if (low === 'default' || low === 'plan' || low === 'acceptedits') {
      return 'ask'
    }
  }
  if (engine === 'agy') {
    if (low === 'auto' || low === 'bypass') return 'bypass'
    if (low === 'default' || low === 'plan' || low === 'accept-edits') {
      return 'ask'
    }
  }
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

  if (!SUPPORTED_PERMISSION_ENGINES.has(engine)) {
    return {
      terminal: terminal.address,
      engine,
      supported: false,
      tier: 'ask',
      source: 'default',
      switchMechanism: 'unsupported',
      canSwitch: false,
      reason:
        engine === 'vela'
          ? t('main.herdr.permission.velaManaged')
          : t('main.herdr.permission.unsupported', { engine }),
    }
  }

  const labelTier = normalizeTierLabel(terminal.labels[PERMISSION_MODE_LABEL])
  const unwrappedArgv = unwrapHerdrShellArgv(terminal.argv)
  const fgArgv = terminal.foreground?.argv ?? []
  const argvTier =
    permissionTierFromArgv(engine, fgArgv) ??
    permissionTierFromArgv(engine, unwrappedArgv)
  const txTier = tierFromTranscriptMeta(engine, transcriptMeta?.permissionMode)
  const notRunningReason = !isLive
    ? { reason: t('main.herdr.permission.terminalNotRunning') }
    : {}

  if (engine === 'pi') {
    const hasTelemetry =
      hasPiTelemetryExtensionArg(unwrappedArgv) ||
      hasPiTelemetryExtensionArg(fgArgv)
    const switchMechanism = hasTelemetry ? 'live_label' : 'restart_resume'
    if (labelTier) {
      return {
        terminal: terminal.address,
        engine,
        supported: true,
        tier: labelTier,
        source: 'label',
        switchMechanism,
        canSwitch: isLive,
        ...notRunningReason,
      }
    }
    if (argvTier) {
      return {
        terminal: terminal.address,
        engine,
        supported: true,
        tier: argvTier,
        source: 'argv',
        switchMechanism,
        canSwitch: isLive,
        ...notRunningReason,
      }
    }
    return {
      terminal: terminal.address,
      engine,
      supported: true,
      tier: 'bypass',
      source: 'default',
      switchMechanism,
      canSwitch: isLive,
      ...notRunningReason,
    }
  }

  let tier: HerdrObservedPermissionTier = 'ask'
  let source: HerdrPermissionState['source'] = 'default'
  if (argvTier) {
    tier = argvTier
    source = 'argv'
  } else if (txTier) {
    tier = txTier
    source = 'transcript'
  } else if (labelTier) {
    tier = labelTier
    source = 'label'
  }

  return {
    terminal: terminal.address,
    engine,
    supported: true,
    tier,
    source,
    switchMechanism: 'restart_resume',
    canSwitch: isLive,
    ...notRunningReason,
  }
}

/**
 * Resolves the effective permission tier to preserve across wake/resume/reconnect:
 * explicit `vela.permission_mode` label > explicit CLI permission flags >
 * observed bare-engine invocation (Ask for claude/codex/agy) > global default.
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

  const argLists: Array<readonly string[]> = []
  if (sourceArgv && sourceArgv.length > 0) argLists.push(sourceArgv)
  if (terminal.foreground?.argv.length) argLists.push(terminal.foreground.argv)
  if (terminal.argv.length > 0) argLists.push(terminal.argv)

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

  if (engine === 'claude' || engine === 'codex' || engine === 'agy') {
    const sawEngineArgv = argLists.some((rawArgv) =>
      hasEngineProgramInArgv(engine, rawArgv),
    )
    if (sawEngineArgv) {
      return { bypassPermissions: false }
    }
  }

  return { bypassPermissions: defaultBypassPermissions }
}
