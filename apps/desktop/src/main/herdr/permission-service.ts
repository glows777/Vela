/**
 * Multi-engine Herdr permission tier inspection, flag-preserving live switching
 * (`Ask` <-> `Bypass`), and session-level `Restart agent` service.
 *
 * - `pi`: pairs directly with `vela-pi-telemetry.mjs` (`vela.permission_mode`
 *   label) for instant live switching without restarting the process when the
 *   telemetry extension is mounted; externally launched bare `pi` without the
 *   extension switches cleanly via flag-preserving restart-with-resume.
 * - `claude`, `codex`, `agy`: accurately reflect active tier from CLI launch
 *   flags / transcript metadata / label, and switch via flag-preserving
 *   restart-with-resume (or fresh relaunch for untouched pre-first-message turn-0 tabs).
 * - `restartTerminal` (`Restart agent`): quits/kills the current live agent process
 *   and relaunches the exact bound session in-place / same space & title with all
 *   allowlisted launch flags preserved across `agy`, `claude`, `codex`, `pi`, `vela`.
 */

import { homedir } from 'node:os'
import {
  findHerdrDocEntry,
  HERDR_PINNED_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrPermissionState,
  type HerdrPermissionTier,
  type HerdrRestartTerminalResult,
  type HerdrSetPermissionModeInput,
  type HerdrSetPermissionModeResult,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  buildResumedEngineArgv,
  stripPermissionLaunchFlags,
} from '../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  type HerdrLaunchClient,
  type HerdrLaunchOptions,
  launchHerdrTerminal,
} from './launch.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  detectLiveEngine,
  extractLiveTerminalFlags,
  inspectTerminalPermissionState,
  normalizeTierLabel,
  PERMISSION_MODE_LABEL,
  permissionTierFromArgv,
} from './permission-inspect.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import { validateSafeLocalPiPath } from './resume-terminal.ts'
import { resolveTerminalSessionIdentity } from './session-identity.ts'
import { createKeyedLock } from './side-chat-io.ts'

export { inspectTerminalPermissionState, permissionTierFromArgv }

const SUPPORTED_RESTART_ENGINES = new Set<ResumableEngineId>([
  'agy',
  'claude',
  'codex',
  'pi',
  'vela',
])
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in space IDs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

function isRestartableEngine(engine: string): engine is ResumableEngineId {
  return SUPPORTED_RESTART_ENGINES.has(engine as ResumableEngineId)
}

export type HerdrPermissionClient = Omit<HerdrLaunchClient, 'getSnapshot'> & {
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
> & {
  restartTerminal?: HerdrPermissionService['restartTerminal']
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

  async restartTerminal(
    address: string,
  ): Promise<HerdrRestartTerminalResult<HerdrTerminal>> {
    if (this.disposed) {
      return {
        ok: false,
        code: 'failed',
        message: getMainTranslator()('main.herdr.permission.disposed'),
      }
    }
    return this.lock(address, () => this.restartLocked(address))
  }

  dispose(): void {
    this.disposed = true
  }

  private async resolveBoundSession(
    address: string,
    live: HerdrTerminal,
    engine: ResumableEngineId,
    meta: { permissionMode?: string; messageCount: number } | null,
  ): Promise<{
    boundRef: {
      engine: ResumableEngineId
      sessionId: string
      path?: string
    } | null
    isFreshEmpty: boolean
  }> {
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
    const isGuiLaunch =
      live.labels['vela.gui_launch'] === '1' || live.labels['vela.gui'] === '1'
    const isFreshEmpty =
      (live.turn === 0 || (isGuiLaunch && live.turn <= 1 && !boundRef)) &&
      !live.first_message?.sent &&
      (meta === null || meta.messageCount === 0) &&
      binding?.kind !== 'file' &&
      binding?.kind !== 'vela-rpc'
    return { boundRef, isFreshEmpty }
  }

  private async stopAndRelaunch(input: {
    address: string
    live: HerdrTerminal
    engine: ResumableEngineId
    argv: string[]
    bypassPermissions: boolean
    permissionLabel?: HerdrPermissionTier
    boundRef: {
      engine: ResumableEngineId
      sessionId: string
      path?: string
    } | null
    safePiPath?: string
    isFreshEmpty: boolean
  }): Promise<HerdrTerminal> {
    const {
      address,
      live,
      engine,
      argv,
      bypassPermissions,
      permissionLabel,
      boundRef,
      safePiPath,
      isFreshEmpty,
    } = input
    const snapshot = this.client.getSnapshot()
    const cwd = (live.foreground?.cwd || live.cwd).trim() || undefined
    const spaceId = resolveSpaceId(live, snapshot)
    const customTitle =
      live.labels[HERDR_TITLE_LABEL]?.trim() ||
      snapshot.sessionTitles?.[address]?.trim() ||
      undefined
    const branchLabel = live.labels['git.branch']?.trim()
    const injectHostContext =
      this.getSettings?.()?.injectHostContext ??
      DEFAULT_HERDR_SETTINGS.injectHostContext

    const labels: Record<string, string> = {
      ...(permissionLabel ? { [PERMISSION_MODE_LABEL]: permissionLabel } : {}),
      ...(!isFreshEmpty && boundRef
        ? { 'vela.session': `${boundRef.engine}:id:${boundRef.sessionId}` }
        : {}),
      ...(!isFreshEmpty && boundRef?.engine === 'pi' && safePiPath
        ? { 'pi.session_file': safePiPath }
        : {}),
      ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
      ...(live.labels[HERDR_PINNED_LABEL] === '1'
        ? { [HERDR_PINNED_LABEL]: '1' }
        : {}),
      ...(branchLabel ? { 'git.branch': branchLabel } : {}),
    }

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
      bypassPermissions,
      injectHostContext,
    }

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
    return spawned
  }

  private async readRunningTerminal(
    address: string,
  ): Promise<
    | { ok: true; live: HerdrTerminal }
    | { ok: false; code: 'not_found'; message: string }
  > {
    const t = getMainTranslator()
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
    return { ok: true, live }
  }

  private async applyLocked(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> {
    const t = getMainTranslator()
    const { terminal: address, tier } = input
    const fetched = await this.readRunningTerminal(address)
    if (!fetched.ok) return fetched
    const { live } = fetched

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

    if (state.tier === tier) {
      return {
        ok: true,
        tier,
        appliedVia: 'restart_resume',
        terminal: live,
        restarted: false,
      }
    }

    const engine = state.engine as ResumableEngineId
    const adapter = getHerdrEngineAdapter(engine)
    if (!adapter?.buildResumeArgv) {
      return {
        ok: false,
        code: 'unsupported',
        message: t('main.herdr.permission.restartUnsupported', { engine }),
      }
    }

    const { boundRef, isFreshEmpty } = await this.resolveBoundSession(
      address,
      live,
      engine,
      meta,
    )
    if (!isFreshEmpty && !boundRef) {
      return {
        ok: false,
        code: 'no_session',
        message: t('main.herdr.permission.noSession'),
      }
    }

    const preservedFlags = stripPermissionLaunchFlags(
      engine,
      extractLiveTerminalFlags(engine, live),
    )
    if (
      engine === 'claude' &&
      tier === 'ask' &&
      state.source === 'transcript'
    ) {
      preservedFlags.unshift('--permission-mode', 'default')
    }

    const homeDir = this.launchOptions?.home ?? homedir()
    const safePiPath =
      boundRef && boundRef.engine === 'pi' && live.machine === null
        ? validateSafeLocalPiPath(boundRef.path, homeDir)
        : undefined
    const argv = isFreshEmpty
      ? [engine, ...preservedFlags]
      : buildResumedEngineArgv(
          engine,
          boundRef!.sessionId,
          preservedFlags,
          safePiPath,
        )

    try {
      const spawned = await this.stopAndRelaunch({
        address,
        live,
        engine,
        argv,
        bypassPermissions: tier === 'bypass',
        permissionLabel: tier,
        boundRef,
        safePiPath,
        isFreshEmpty,
      })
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

  private async restartLocked(
    address: string,
  ): Promise<HerdrRestartTerminalResult<HerdrTerminal>> {
    const t = getMainTranslator()
    const fetched = await this.readRunningTerminal(address)
    if (!fetched.ok) return fetched
    const { live } = fetched

    const detected = detectLiveEngine(live)
    if (!isRestartableEngine(detected)) {
      return {
        ok: false,
        code: 'unsupported',
        message: t('main.herdr.permission.restartUnsupported', {
          engine: detected,
        }),
      }
    }

    const meta = this.getCachedTranscriptMeta?.(address) ?? null
    const { boundRef, isFreshEmpty } = await this.resolveBoundSession(
      address,
      live,
      detected,
      meta,
    )
    if (!isFreshEmpty && !boundRef) {
      return {
        ok: false,
        code: 'no_session',
        message: t('main.herdr.permission.noSession'),
      }
    }

    const keptFlags = extractLiveTerminalFlags(detected, live)
    const permState = inspectTerminalPermissionState(live, meta)
    const existingLabelTier = normalizeTierLabel(
      live.labels[PERMISSION_MODE_LABEL],
    )
    const bypassPermissions = permState.supported && permState.tier === 'bypass'

    const homeDir = this.launchOptions?.home ?? homedir()
    const safePiPath =
      boundRef && boundRef.engine === 'pi' && live.machine === null
        ? validateSafeLocalPiPath(boundRef.path, homeDir)
        : undefined
    const argv = isFreshEmpty
      ? [detected, ...keptFlags]
      : buildResumedEngineArgv(
          detected,
          boundRef!.sessionId,
          keptFlags,
          safePiPath,
        )

    try {
      const spawned = await this.stopAndRelaunch({
        address,
        live,
        engine: detected,
        argv,
        bypassPermissions,
        ...(existingLabelTier ? { permissionLabel: existingLabelTier } : {}),
        boundRef,
        safePiPath,
        isFreshEmpty,
      })
      return {
        ok: true,
        terminal: spawned,
        ...(boundRef ? { sessionId: boundRef.sessionId } : {}),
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
