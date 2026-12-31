/**
 * Multi-engine Herdr permission tier inspection, flag-preserving live switching
 * (`Ask` <-> `Bypass`), and session-level `Restart agent` service driven by
 * `HerdrEngineAdapter.permission` descriptors.
 */

import { homedir } from 'node:os'
import {
  HERDR_PINNED_LABEL,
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
import { getHerdrEngineAdapter, isHerdrEngineId } from './adapters/registry.ts'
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
import { resolveTerminalSessionIdentity } from './session-identity.ts'
import { createKeyedLock } from './side-chat-io.ts'
import {
  type ManagedTerminalLifecycle,
  resolveExplicitSpaceIdForTerminal,
  resolveTerminalSnapshotOrGet,
  validateSafeLocalPiPath,
} from './terminal-lifecycle/index.ts'

export { inspectTerminalPermissionState, permissionTierFromArgv }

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
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replace'>
  onRelaunched?: (oldAddress: string, newAddress: string) => void
}

export type HerdrPermissionServiceLike = Pick<
  HerdrPermissionService,
  'getPermissionState' | 'setPermissionMode'
> & {
  restartTerminal?: HerdrPermissionService['restartTerminal']
}

const permErr = <Code extends string>(code: Code, message: string) => ({
  ok: false as const,
  code,
  message,
})

export class HerdrPermissionService implements HerdrPermissionServiceLike {
  private readonly opts: HerdrPermissionServiceOptions
  private readonly lock = createKeyedLock()
  private disposed = false

  constructor(options: HerdrPermissionServiceOptions) {
    this.opts = options
  }

  async getPermissionState(
    address: string,
  ): Promise<HerdrPermissionState | null> {
    if (this.disposed) return null
    const terminal = await resolveTerminalSnapshotOrGet(
      this.opts.client,
      address,
    )
    return terminal
      ? inspectTerminalPermissionState(
          terminal,
          this.opts.getCachedTranscriptMeta?.(address) ?? null,
        )
      : null
  }

  private runLocked<T>(
    address: string,
    fn: () => Promise<T>,
  ): Promise<T | { ok: false; code: 'failed'; message: string }> {
    return this.disposed
      ? Promise.resolve(
          permErr(
            'failed',
            getMainTranslator()('main.herdr.permission.disposed'),
          ),
        )
      : this.lock(address, fn)
  }

  setPermissionMode(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> {
    return this.runLocked(input.terminal, () => this.applyLocked(input))
  }

  restartTerminal(
    address: string,
  ): Promise<HerdrRestartTerminalResult<HerdrTerminal>> {
    return this.runLocked(address, () => this.restartLocked(address))
  }

  dispose(): void {
    this.disposed = true
  }

  private async readRunningTerminal(
    address: string,
  ): Promise<
    | { ok: true; live: HerdrTerminal }
    | { ok: false; code: 'not_found'; message: string }
  > {
    const t = getMainTranslator()
    const live = await this.opts.client.get(address).catch(() => null)
    if (!live) {
      return permErr(
        'not_found',
        t('main.herdr.permission.notAvailable', { address }),
      )
    }
    if (live.state !== 'live' || live.finished_ms !== null) {
      return permErr('not_found', t('main.herdr.permission.finished'))
    }
    return { ok: true, live }
  }

  private async relaunchBoundSession(input: {
    address: string
    live: HerdrTerminal
    engine: ResumableEngineId
    meta: { permissionMode?: string; messageCount: number } | null
    flags: string[]
    bypassPermissions: boolean
    reason: 'permission' | 'restart'
    permissionLabel?: HerdrPermissionTier
  }): Promise<
    | { ok: true; terminal: HerdrTerminal; sessionId?: string }
    | { ok: false; code: 'no_session' | 'failed'; message: string }
  > {
    const t = getMainTranslator()
    const binding = this.opts.resolveActiveBinding
      ? await this.opts
          .resolveActiveBinding(input.address)
          .then((res) => res?.binding ?? null)
          .catch(() => null)
      : null
    const identity = resolveTerminalSessionIdentity({
      terminal: input.live,
      activeBinding: binding,
    })
    const boundRef =
      identity && !identity.pending && identity.engine === input.engine
        ? {
            engine: identity.engine,
            sessionId: identity.sessionId,
            ...(identity.path ? { path: identity.path } : {}),
          }
        : null
    const isGuiLaunch =
      input.live.labels['vela.gui_launch'] === '1' ||
      input.live.labels['vela.gui'] === '1'
    const isFreshEmpty =
      (input.live.turn === 0 ||
        (isGuiLaunch && input.live.turn <= 1 && !boundRef)) &&
      !input.live.first_message?.sent &&
      (input.meta === null || input.meta.messageCount === 0) &&
      binding?.kind !== 'file' &&
      binding?.kind !== 'vela-rpc'

    if (!isFreshEmpty && !boundRef) {
      return permErr('no_session', t('main.herdr.permission.noSession'))
    }

    const safePiPath =
      boundRef?.engine === 'pi' && input.live.machine === null
        ? validateSafeLocalPiPath(
            boundRef.path,
            this.opts.launchOptions?.home ?? homedir(),
          )
        : undefined
    const argv = isFreshEmpty
      ? [input.engine, ...input.flags]
      : buildResumedEngineArgv(
          input.engine,
          boundRef!.sessionId,
          input.flags,
          safePiPath,
        )

    const snapshot = this.opts.client.getSnapshot()
    const cwd =
      (input.live.foreground?.cwd || input.live.cwd).trim() || undefined
    const spaceId = resolveExplicitSpaceIdForTerminal(input.live, snapshot, {
      walkParents: false,
    })
    const customTitle =
      input.live.labels[HERDR_TITLE_LABEL]?.trim() ||
      snapshot.sessionTitles?.[input.address]?.trim() ||
      undefined
    const branchLabel = input.live.labels['git.branch']?.trim()
    const labels: Record<string, string> = {
      ...(input.permissionLabel
        ? { [PERMISSION_MODE_LABEL]: input.permissionLabel }
        : {}),
      ...(!isFreshEmpty && boundRef
        ? { 'vela.session': `${boundRef.engine}:id:${boundRef.sessionId}` }
        : {}),
      ...(!isFreshEmpty && boundRef?.engine === 'pi' && safePiPath
        ? { 'pi.session_file': safePiPath }
        : {}),
      ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
      ...(input.live.labels[HERDR_PINNED_LABEL] === '1'
        ? { [HERDR_PINNED_LABEL]: '1' }
        : {}),
      ...(branchLabel ? { 'git.branch': branchLabel } : {}),
    }

    const stopPriorTerminal = async () => {
      await this.opts.client.kill(input.address).catch(() => {})
      await this.opts.client.rm(input.address).catch(() => {})
    }
    const baseRunInput = {
      argv,
      keep: true,
      labels,
      ...(input.live.machine ? { on: input.live.machine } : {}),
      ...(cwd ? { cwd } : {}),
      ...(spaceId ? { spaceId } : {}),
      bypassPermissions: input.bypassPermissions,
      injectHostContext:
        this.opts.getSettings?.()?.injectHostContext ??
        DEFAULT_HERDR_SETTINGS.injectHostContext,
    }

    try {
      const spawned = this.opts.lifecycle
        ? await this.opts.lifecycle.replace({
            sourceTerminal: input.live,
            engine: input.engine,
            sessionId: !isFreshEmpty && boundRef ? boundRef.sessionId : null,
            ...(safePiPath ? { piPath: safePiPath } : {}),
            baseRunInput,
            reason: input.reason,
            beforeSpawn: stopPriorTerminal,
          })
        : await (async () => {
            await stopPriorTerminal()
            const next = await launchHerdrTerminal(
              this.opts.client,
              baseRunInput,
              this.opts.launchOptions,
            )
            if (next.address !== input.address) {
              this.opts.onRelaunched?.(input.address, next.address)
            }
            return next
          })()
      return {
        ok: true,
        terminal: spawned,
        ...(boundRef ? { sessionId: boundRef.sessionId } : {}),
      }
    } catch (error) {
      return permErr(
        'failed',
        error instanceof Error
          ? error.message
          : t('main.herdr.permission.relaunchFailed'),
      )
    }
  }

  private async applyLocked(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> {
    const t = getMainTranslator()
    const { terminal: address, tier } = input
    const fetched = await this.readRunningTerminal(address)
    if (!fetched.ok) return fetched
    const { live } = fetched

    const meta = this.opts.getCachedTranscriptMeta?.(address) ?? null
    const state = inspectTerminalPermissionState(live, meta)
    if (!state.supported || !state.canSwitch) {
      return permErr(
        'unsupported',
        state.reason ??
          t('main.herdr.permission.unsupported', { engine: state.engine }),
      )
    }
    if (live.status?.state === 'blocked') {
      return permErr('blocked', t('main.herdr.permission.blocked'))
    }
    if (
      state.switchMechanism === 'restart_resume' &&
      live.status?.state === 'working'
    ) {
      return permErr('busy', t('main.herdr.permission.busy'))
    }

    if (state.switchMechanism === 'live_label') {
      try {
        const updated = await this.opts.client.label(address, {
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
        return permErr(
          'failed',
          error instanceof Error
            ? error.message
            : t('main.herdr.permission.labelFailed'),
        )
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
      return permErr(
        'unsupported',
        t('main.herdr.permission.restartUnsupported', { engine }),
      )
    }

    const preservedFlags = stripPermissionLaunchFlags(
      engine,
      extractLiveTerminalFlags(engine, live),
    )
    if (
      tier === 'ask' &&
      state.source === 'transcript' &&
      adapter.permission.askResetFlagsWhenFromTranscript
    ) {
      preservedFlags.unshift(
        ...adapter.permission.askResetFlagsWhenFromTranscript,
      )
    }

    const relaunched = await this.relaunchBoundSession({
      address,
      live,
      engine,
      meta,
      flags: preservedFlags,
      bypassPermissions: tier === 'bypass',
      reason: 'permission',
      permissionLabel: tier,
    })
    return relaunched.ok
      ? {
          ok: true,
          tier,
          appliedVia: 'restart_resume',
          terminal: relaunched.terminal,
          restarted: true,
        }
      : relaunched
  }

  private async restartLocked(
    address: string,
  ): Promise<HerdrRestartTerminalResult<HerdrTerminal>> {
    const fetched = await this.readRunningTerminal(address)
    if (!fetched.ok) return fetched
    const { live } = fetched
    const detected = detectLiveEngine(live)
    if (!isHerdrEngineId(detected)) {
      return permErr(
        'unsupported',
        getMainTranslator()('main.herdr.permission.restartUnsupported', {
          engine: detected,
        }),
      )
    }
    const meta = this.opts.getCachedTranscriptMeta?.(address) ?? null
    const permState = inspectTerminalPermissionState(live, meta)
    const existingLabelTier = normalizeTierLabel(
      live.labels[PERMISSION_MODE_LABEL],
    )
    return this.relaunchBoundSession({
      address,
      live,
      engine: detected,
      meta,
      flags: extractLiveTerminalFlags(detected, live),
      bypassPermissions: permState.supported && permState.tier === 'bypass',
      reason: 'restart',
      ...(existingLabelTier ? { permissionLabel: existingLabelTier } : {}),
    })
  }
}
