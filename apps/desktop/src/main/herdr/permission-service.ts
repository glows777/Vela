/**
 * Multi-engine Herdr permission tier inspection & live switching service
 * (`Ask` <-> `Bypass`).
 *
 * - `pi`: pairs directly with `vela-pi-telemetry.mjs` (`vela.permission_mode`
 *   label) for instant live switching without restarting the process when the
 *   telemetry extension is mounted; externally launched bare `pi` without the
 *   extension switches cleanly via restart-with-resume.
 * - `claude`, `codex`, `agy`: accurately reflect active tier from CLI launch
 *   flags / transcript metadata / label, and switch via clean restart-with-resume
 *   (or clean fresh relaunch for untouched pre-first-message turn-0 tabs).
 * - `vela`: reports honest `unsupported` status (managed by project/environment
 *   settings) — NEVER silently fakes a tier change.
 */

import { homedir } from 'node:os'
import {
  findHerdrDocEntry,
  HERDR_PINNED_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrObservedPermissionTier,
  type HerdrPermissionState,
  type HerdrPermissionTier,
  type HerdrSetPermissionModeInput,
  type HerdrSetPermissionModeResult,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { getMainTranslator } from '../i18n.ts'
import { hasPiTelemetryExtensionArg } from './adapters/pi/launch.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  type HerdrLaunchClient,
  type HerdrLaunchOptions,
  launchHerdrTerminal,
} from './launch.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import { validateSafeLocalPiPath } from './resume-terminal.ts'
import { resolveTerminalSessionIdentity } from './session-identity.ts'
import { createKeyedLock } from './side-chat-io.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const PERMISSION_MODE_LABEL = 'vela.permission_mode'

const SUPPORTED_PERMISSION_ENGINES = new Set(['pi', 'claude', 'codex', 'agy'])
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in space IDs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

function normalizeTierLabel(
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
      if (a === '--dangerously-skip-permissions') return 'bypass'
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

/**
 * Pure multi-engine permission state inspection from terminal labels, launch
 * argv, foreground argv, and optional cached transcript metadata.
 */
export function inspectTerminalPermissionState(
  terminal: HerdrTerminal,
  transcriptMeta?: { permissionMode?: string } | null,
): HerdrPermissionState {
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  const engine =
    detected !== 'unknown'
      ? detected
      : (normalizeHerdrEngine(terminal.engine) ?? 'unknown')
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
    // Bare external `pi` without `vela.permission_mode=ask` executes tools unconditionally.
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

  // claude, codex, agy: CLI launch flags are ground truth over labels/defaults.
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

export type HerdrPermissionClient = HerdrLaunchClient & {
  getSnapshot(): HerdrSnapshot
  kill(terminal: string): Promise<HerdrTerminal>
  rm(terminal: string): Promise<void>
}

export type HerdrPermissionServiceOptions = {
  client: HerdrPermissionClient
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedTranscriptMeta?: (
    address: string,
  ) => { permissionMode?: string; messageCount: number } | null
  getSettings?: () => { injectHostContext?: boolean }
  launchOptions?: HerdrLaunchOptions
  replaceProjectTerminal?: HerdrProjectTerminalReplacer
  onRelaunched?: (oldAddress: string, newAddress: string) => void
}

export type HerdrPermissionServiceLike = Pick<
  HerdrPermissionService,
  'getPermissionState' | 'setPermissionMode'
>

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

function resolveSpaceId(
  terminal: HerdrTerminal,
  snapshot: Pick<HerdrSnapshot, 'docs'>,
): string | undefined {
  const docId = cleanSpaceId(
    findHerdrDocEntry(terminal.address, terminal.machine, snapshot.docs)?.space
      .id,
  )
  return docId ?? cleanSpaceId(terminal.labels[HERDR_SPACE_LABEL])
}

export class HerdrPermissionService implements HerdrPermissionServiceLike {
  private readonly client: HerdrPermissionClient
  private readonly resolveActiveBinding?: HerdrPermissionServiceOptions['resolveActiveBinding']
  private readonly getCachedTranscriptMeta?: HerdrPermissionServiceOptions['getCachedTranscriptMeta']
  private readonly getSettings?: HerdrPermissionServiceOptions['getSettings']
  private readonly launchOptions?: HerdrLaunchOptions
  private readonly replaceProjectTerminal?: HerdrProjectTerminalReplacer
  private readonly onRelaunched?: (
    oldAddress: string,
    newAddress: string,
  ) => void
  private readonly lock = createKeyedLock()
  private disposed = false

  constructor(options: HerdrPermissionServiceOptions) {
    this.client = options.client
    this.resolveActiveBinding = options.resolveActiveBinding
    this.getCachedTranscriptMeta = options.getCachedTranscriptMeta
    this.getSettings = options.getSettings
    this.launchOptions = options.launchOptions
    this.replaceProjectTerminal = options.replaceProjectTerminal
    this.onRelaunched = options.onRelaunched
  }

  async getPermissionState(
    address: string,
  ): Promise<HerdrPermissionState | null> {
    if (this.disposed) return null
    const snapshot = this.client.getSnapshot()
    let terminal = snapshot.terminals.find((t) => t.address === address)
    if (!terminal) {
      try {
        terminal = await this.client.get(address)
      } catch {
        return null
      }
    }
    const meta = this.getCachedTranscriptMeta?.(address) ?? null
    return inspectTerminalPermissionState(terminal, meta)
  }

  async setPermissionMode(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> {
    if (this.disposed) {
      return {
        ok: false,
        code: 'failed',
        message: getMainTranslator()('main.herdr.permission.disposed'),
      }
    }
    return this.lock(input.terminal, () => this.applyLocked(input))
  }

  dispose(): void {
    this.disposed = true
  }

  private async applyLocked(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> {
    const t = getMainTranslator()
    const { terminal: address, tier } = input
    let live: HerdrTerminal
    try {
      live = await this.client.get(address)
    } catch {
      return {
        ok: false,
        code: 'not_found',
        message: t('main.herdr.permission.notAvailable', { address }),
      }
    }

    if (live.state !== 'live' || live.finished_ms !== null) {
      return {
        ok: false,
        code: 'not_found',
        message: t('main.herdr.permission.finished'),
      }
    }

    const meta = this.getCachedTranscriptMeta?.(address) ?? null
    const state = inspectTerminalPermissionState(live, meta)
    if (!state.supported || !state.canSwitch) {
      return {
        ok: false,
        code: 'unsupported',
        message:
          state.reason ??
          t('main.herdr.permission.unsupported', { engine: state.engine }),
      }
    }

    // Reject busy/blocked terminals for restart_resume so we never kill an active turn or approval.
    // For pi live_label, allow switching while idle/done, and also safely update label when not blocked.
    if (live.status?.state === 'blocked') {
      return {
        ok: false,
        code: 'blocked',
        message: t('main.herdr.permission.blocked'),
      }
    }
    if (
      state.switchMechanism === 'restart_resume' &&
      live.status?.state === 'working'
    ) {
      return {
        ok: false,
        code: 'busy',
        message: t('main.herdr.permission.busy'),
      }
    }

    if (state.switchMechanism === 'live_label') {
      try {
        const updated = await this.client.label(address, {
          [PERMISSION_MODE_LABEL]: tier,
        })
        return {
          ok: true,
          tier,
          appliedVia: 'live_label',
          terminal: updated,
          restarted: false,
        }
      } catch (error) {
        return {
          ok: false,
          code: 'failed',
          message:
            error instanceof Error
              ? error.message
              : t('main.herdr.permission.labelFailed'),
        }
      }
    }

    // Already in desired tier and no restart needed.
    if (state.tier === tier) {
      return {
        ok: true,
        tier,
        appliedVia: 'restart_resume',
        terminal: live,
        restarted: false,
      }
    }

    // Restart-with-resume (or fresh relaunch on untouched turn-0 pre-first-message tab).
    const engine = state.engine as ResumableEngineId
    const adapter = getHerdrEngineAdapter(engine)
    if (!adapter?.buildResumeArgv) {
      return {
        ok: false,
        code: 'unsupported',
        message: t('main.herdr.permission.restartUnsupported', { engine }),
      }
    }

    let binding: SessionBinding | null = null
    if (this.resolveActiveBinding) {
      try {
        binding = (await this.resolveActiveBinding(address))?.binding ?? null
      } catch {
        binding = null
      }
    }

    const identity = resolveTerminalSessionIdentity({
      terminal: live,
      activeBinding: binding,
    })
    const boundRef =
      identity && !identity.pending && identity.engine === engine
        ? {
            engine: identity.engine,
            sessionId: identity.sessionId,
            ...(identity.path ? { path: identity.path } : {}),
          }
        : null

    const isFreshEmpty =
      live.turn === 0 &&
      !live.first_message?.sent &&
      (meta === null || meta.messageCount === 0) &&
      binding?.kind !== 'file'

    if (!isFreshEmpty && !boundRef) {
      return {
        ok: false,
        code: 'no_session',
        message: t('main.herdr.permission.noSession'),
      }
    }

    const homeDir = this.launchOptions?.home ?? homedir()
    const safePiPath =
      boundRef && boundRef.engine === 'pi' && live.machine === null
        ? validateSafeLocalPiPath(boundRef.path, homeDir)
        : undefined
    const argv = isFreshEmpty
      ? adapter.buildLaunchArgv('')
      : adapter.buildResumeArgv({
          sessionId: boundRef!.sessionId,
          ...(safePiPath ? { path: safePiPath } : {}),
        })

    const snapshot = this.client.getSnapshot()
    const cwd = (live.foreground?.cwd || live.cwd).trim() || undefined
    const spaceId = resolveSpaceId(live, snapshot)
    const customTitle = live.labels[HERDR_TITLE_LABEL]?.trim()
    const injectHostContext =
      this.getSettings?.()?.injectHostContext ??
      DEFAULT_HERDR_SETTINGS.injectHostContext

    const labels: Record<string, string> = {
      [PERMISSION_MODE_LABEL]: tier,
      ...(!isFreshEmpty && boundRef
        ? { 'vela.session': `${boundRef.engine}:id:${boundRef.sessionId}` }
        : {}),
      ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
      ...(live.labels[HERDR_PINNED_LABEL] === '1'
        ? { [HERDR_PINNED_LABEL]: '1' }
        : {}),
    }

    // Stop the previous process before resuming to avoid session-file/lock contention.
    const stopPriorTerminal = async () => {
      try {
        await this.client.kill(address)
      } catch {
        // Terminal may already have exited.
      }
      try {
        await this.client.rm(address)
      } catch {
        // Terminal may already have been removed.
      }
    }
    const baseRunInput = {
      argv,
      keep: true,
      labels,
      ...(live.machine ? { on: live.machine } : {}),
      ...(cwd ? { cwd } : {}),
      ...(spaceId ? { spaceId } : {}),
      bypassPermissions: tier === 'bypass',
      injectHostContext,
    }

    try {
      const projectReplaced = this.replaceProjectTerminal
        ? await this.replaceProjectTerminal({
            sourceTerminal: live,
            engine,
            sessionId: !isFreshEmpty && boundRef ? boundRef.sessionId : null,
            ...(safePiPath ? { piPath: safePiPath } : {}),
            baseRunInput,
            beforeSpawn: stopPriorTerminal,
            spawn: (runInput, extra) =>
              launchHerdrTerminal(this.client, runInput, {
                ...this.launchOptions,
                ...(extra?.managedTrustPolicy
                  ? { managedTrustPolicy: extra.managedTrustPolicy }
                  : {}),
              }),
          })
        : null
      let spawned: HerdrTerminal
      if (projectReplaced) {
        spawned = projectReplaced
      } else {
        await stopPriorTerminal()
        spawned = await launchHerdrTerminal(
          this.client,
          baseRunInput,
          this.launchOptions,
        )
      }
      if (spawned.address !== address) {
        this.onRelaunched?.(address, spawned.address)
      }
      return {
        ok: true,
        tier,
        appliedVia: 'restart_resume',
        terminal: spawned,
        restarted: true,
      }
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        message:
          error instanceof Error
            ? error.message
            : t('main.herdr.permission.relaunchFailed'),
      }
    }
  }
}
