/**
 * Main-process Herdr Checkpoint, Rewind Preview, Rewind Execution (`both` /
 * `conversation` / `code`), and destructive Rewind-and-Resend service (`main/herdr/rewind.ts`).
 */

import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_PINNED_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrRewindErrorCode,
  type HerdrRewindForResendInput,
  type HerdrRewindForResendResult,
  type HerdrRewindInfo,
  type HerdrRewindInput,
  type HerdrRewindMode,
  type HerdrRewindPoint,
  type HerdrRewindPreview,
  type HerdrRewindResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import type { LocalVelaSessionForker } from './branch.ts'
import {
  buildFileCheckpointPreview,
  PatchConflictError,
} from './checkpoint-files.ts'
import type { HerdrCheckpointStore } from './checkpoints.ts'
import {
  type HerdrLaunchClient,
  type HerdrLaunchOptions,
  launchHerdrTerminal,
} from './launch.ts'
import type { SessionBinding } from './parsers/types.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import { resolveExplicitSpaceIdForTerminal } from './resume-terminal.ts'
import { type AgyRewindTiming, executeAgyRewindMode } from './rewind-agy.ts'
import {
  applyResolvedCodeCheckpoint,
  detectCodeCheckpointSource,
  type LoadedRewindContext,
  loadRewindContext,
  type ResolvedCodeCheckpoint,
  type ResolvedRewindBinding,
  resolveCodeCheckpointForPoint,
} from './rewind-context.ts'
import {
  type DiscoveredRewindPoint,
  type ForkedSessionFile,
  forkClaudeJsonl,
  forkCodexJsonl,
  forkPiJsonl,
} from './rewind-fork.ts'
import {
  type HerdrRewindInteractiveClient,
  runHerdrRewindForResend,
} from './rewind-resend.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'
import { WorkspaceContainmentError } from './workspace-path-guard.ts'

const FILE_CONVERSATION_REWIND_ENGINES = new Set([
  'claude',
  'codex',
  'pi',
  'agy',
])
const CONVERSATION_REWIND_ENGINES = new Set([
  'claude',
  'codex',
  'pi',
  'agy',
  'vela',
])
const DIRECT_AGENT_COMMANDS = new Set(['claude', 'codex', 'pi', 'vela', 'agy'])

const STOP_WAIT_TIMEOUT_MS = 6_000
const RESEND_READY_TIMEOUT_MS = 15_000
const RESEND_INITIAL_SETTLE_MS = 900

export type HerdrRewindClient = HerdrLaunchClient &
  HerdrRewindInteractiveClient & {
    kill(terminal: string): Promise<HerdrTerminal>
    rm(terminal: string): Promise<void>
  }

export type HerdrRewindServiceOptions = {
  client: HerdrRewindClient
  checkpoints: HerdrCheckpointStore
  transcriptService?: Pick<
    HerdrTranscriptService,
    'resolveActiveBinding' | 'notifySent'
  >
  fetchVelaMessages?: VelaMessagesFetcher
  forkLocalVelaSession?: LocalVelaSessionForker
  getSettings?: () => {
    bypassPermissionsByDefault: boolean
    injectHostContext?: boolean
  }
  launchOptions?: HerdrLaunchOptions
  replaceProjectTerminal?: HerdrProjectTerminalReplacer
  onRelaunched?: (oldAddress: string, newAddress: string) => void
  homeDir?: string
  agyDataDir?: string
  backupDir?: string
  env?: Record<string, string | undefined>
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  agyTiming?: Partial<AgyRewindTiming>
  resendInitialSettleMs?: number
  resendReadyTimeoutMs?: number
  stopWaitTimeoutMs?: number
}

export type HerdrRewindServiceLike = {
  listRewindPoints(terminal: string): Promise<HerdrRewindInfo>
  previewRewind(
    terminal: string,
    messageId: string,
  ): Promise<HerdrRewindPreview>
  executeRewind(input: HerdrRewindInput): Promise<HerdrRewindResult>
  rewindForResend(
    input: HerdrRewindForResendInput,
  ): Promise<HerdrRewindForResendResult>
  snapshotBeforeSend?(terminal: string): Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

function rewindFail(
  code: HerdrRewindErrorCode,
  message: string,
): HerdrRewindResult {
  return { ok: false, code, message }
}

function isDirectAgentTerminal(terminal: HerdrTerminal): boolean {
  if (terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1') return true
  const effective = unwrapHerdrShellArgv(terminal.argv)
  const first = normalizeHerdrEngine(effective[0])
  return Boolean(first && DIRECT_AGENT_COMMANDS.has(first))
}

export class HerdrRewindService implements HerdrRewindServiceLike {
  private readonly client: HerdrRewindClient
  private readonly checkpoints: HerdrCheckpointStore
  private readonly transcriptService?: HerdrRewindServiceOptions['transcriptService']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly forkLocalVelaSession?: LocalVelaSessionForker
  private readonly getSettings?: HerdrRewindServiceOptions['getSettings']
  private readonly launchOptions?: HerdrLaunchOptions
  private readonly replaceProjectTerminal?: HerdrProjectTerminalReplacer
  private readonly onRelaunched?: (
    oldAddress: string,
    newAddress: string,
  ) => void
  private readonly homeDir: string
  private readonly agyDataDir?: string
  private readonly backupDir?: string
  private readonly env?: Record<string, string | undefined>
  private readonly now: () => Date
  private readonly sleep: (ms: number) => Promise<void>
  private readonly agyTiming?: Partial<AgyRewindTiming>
  private readonly resendInitialSettleMs: number
  private readonly resendReadyTimeoutMs: number
  private readonly stopWaitTimeoutMs: number
  private readonly activeRewinds = new Map<string, Promise<HerdrRewindResult>>()

  constructor(options: HerdrRewindServiceOptions) {
    this.client = options.client
    this.checkpoints = options.checkpoints
    this.transcriptService = options.transcriptService
    this.fetchVelaMessages = options.fetchVelaMessages
    this.forkLocalVelaSession = options.forkLocalVelaSession
    this.getSettings = options.getSettings
    this.launchOptions = options.launchOptions
    this.replaceProjectTerminal = options.replaceProjectTerminal
    this.onRelaunched = options.onRelaunched
    this.homeDir = options.homeDir ?? options.launchOptions?.home ?? homedir()
    this.backupDir = options.backupDir
    this.env = options.env ?? options.launchOptions?.env
    this.agyDataDir =
      options.agyDataDir ??
      this.env?.ANTIGRAVITY_APP_DATA_DIR ??
      process.env.ANTIGRAVITY_APP_DATA_DIR
    this.now = options.now ?? (() => new Date())
    this.sleep = options.sleep ?? defaultSleep
    this.agyTiming = options.agyTiming
    this.resendInitialSettleMs =
      options.resendInitialSettleMs ?? RESEND_INITIAL_SETTLE_MS
    this.resendReadyTimeoutMs =
      options.resendReadyTimeoutMs ?? RESEND_READY_TIMEOUT_MS
    this.stopWaitTimeoutMs = options.stopWaitTimeoutMs ?? STOP_WAIT_TIMEOUT_MS
  }

  /** Captures a bounded pre-send shadow git snapshot for local terminals before prompt delivery. */
  async snapshotBeforeSend(terminalAddress: string): Promise<void> {
    const terminal = this.client
      .getSnapshot()
      .terminals.find((item) => item.address === terminalAddress)
    if (!terminal || terminal.machine !== null || terminal.state !== 'live') {
      return
    }
    const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
    if (!cwd) return
    await Promise.race([
      this.checkpoints.snapshot(cwd).catch(() => null),
      this.sleep(250),
    ])
  }

  /** Lists available rewind checkpoints and supported modes for `terminalAddress`. */
  async listRewindPoints(terminalAddress: string): Promise<HerdrRewindInfo> {
    const loaded = await this.load(terminalAddress)
    if (!loaded.ok) {
      return {
        supported: false,
        reason: loaded.reason,
        ...(loaded.agent ? { agent: loaded.agent } : {}),
        canRestoreConversation: loaded.canRestoreConversation,
        canRestoreCode: false,
        points: [],
      }
    }
    const ctx = loaded.ctx
    const isAgy = ctx.engine === 'agy'
    const canConv =
      CONVERSATION_REWIND_ENGINES.has(ctx.engine) &&
      (ctx.binding.kind !== 'vela-rpc' || Boolean(this.forkLocalVelaSession))
    let anyCode = false
    const points: HerdrRewindPoint[] = ctx.discovered.points.map((pt) => {
      const codeSource = detectCodeCheckpointSource(
        ctx,
        pt,
        this.homeDir,
        this.env,
      )
      const canCode = codeSource !== null
      if (canCode) anyCode = true
      const modes: HerdrRewindMode[] = []
      if (isAgy) {
        // agy's native `/rewind` always reverts both conversation and its own edits;
        // `conversation`-only requires a Git repo to snapshot & restore code around it.
        modes.push('both')
        if (ctx.canSnapshotGit) modes.push('conversation')
        if (canCode) modes.push('code')
      } else {
        if (canConv && canCode) modes.push('both')
        if (canConv) modes.push('conversation')
        if (canCode) modes.push('code')
      }
      return {
        id: pt.id,
        text: pt.text,
        ...(pt.time ? { time: pt.time } : {}),
        canRestoreCode: canCode,
        modes,
        ...(codeSource ? { checkpointSource: codeSource } : {}),
      }
    })
    return {
      supported: canConv || anyCode,
      agent: ctx.engine,
      canRestoreConversation: canConv,
      canRestoreCode: anyCode,
      points,
    }
  }

  /** Computes a live code-change diff preview (`shared/line-diff.ts`) for rewinding to `messageId`. */
  async previewRewind(
    terminalAddress: string,
    messageId: string,
  ): Promise<HerdrRewindPreview> {
    const t = getMainTranslator()
    const loaded = await this.load(terminalAddress)
    if (!loaded.ok) {
      return {
        available: false,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        files: [],
        error: loaded.message,
      }
    }
    const ctx = loaded.ctx
    const point = ctx.discovered.points.find((pt) => pt.id === messageId)
    if (!point) {
      return {
        available: false,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        files: [],
        error: t('main.herdr.rewind.messageNotFound'),
      }
    }
    if (!ctx.cwd) {
      return {
        available: false,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        files: [],
      }
    }
    try {
      const resolved = resolveCodeCheckpointForPoint(
        ctx,
        point,
        this.homeDir,
        this.env,
      )
      if (!resolved) {
        return {
          available: false,
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        }
      }
      if (resolved.kind === 'git-shadow') {
        return await this.checkpoints.previewRestore(ctx.cwd, resolved.tree)
      }
      return buildFileCheckpointPreview(resolved.plan, ctx.cwd)
    } catch (error) {
      return {
        available: false,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        files: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Executes a rewind (`both`, `conversation`, or `code`), serialized per terminal address. */
  executeRewind(input: HerdrRewindInput): Promise<HerdrRewindResult> {
    return this.executeRewindInternal(input, false)
  }

  /** True destructive rewind-and-resend for Herdr `Retry` and `Edit & resend`. */
  rewindForResend(
    input: HerdrRewindForResendInput,
  ): Promise<HerdrRewindForResendResult> {
    return runHerdrRewindForResend(
      {
        client: this.client,
        supportedEngines: this.supportedConversationEngines(),
        resolveBinding: (terminal) => this.resolveBinding(terminal),
        executeConversationRewind: (rwInput, allowBusy) =>
          this.executeRewindInternal(rwInput, allowBusy),
        notifySent: (address) => this.transcriptService?.notifySent(address),
        sleep: this.sleep,
        stopWaitTimeoutMs: this.stopWaitTimeoutMs,
        resendInitialSettleMs: this.resendInitialSettleMs,
        resendReadyTimeoutMs: this.resendReadyTimeoutMs,
      },
      input,
    )
  }

  private executeRewindInternal(
    input: HerdrRewindInput,
    allowStoppingBusy: boolean,
  ): Promise<HerdrRewindResult> {
    const existing = this.activeRewinds.get(input.terminal)
    if (existing) return existing
    const run = this.runRewind(input, allowStoppingBusy).finally(() => {
      if (this.activeRewinds.get(input.terminal) === run) {
        this.activeRewinds.delete(input.terminal)
      }
    })
    this.activeRewinds.set(input.terminal, run)
    return run
  }

  private async runRewind(
    input: HerdrRewindInput,
    allowStoppingBusy: boolean,
  ): Promise<HerdrRewindResult> {
    const t = getMainTranslator()
    const loaded = await this.load(input.terminal)
    if (!loaded.ok) return rewindFail(loaded.code, loaded.message)
    const ctx = loaded.ctx
    const pointIndex = ctx.discovered.points.findIndex(
      (pt) => pt.id === input.messageId,
    )
    if (pointIndex < 0) {
      return rewindFail(
        'message_not_found',
        t('main.herdr.rewind.messageNotFound'),
      )
    }
    const point = ctx.discovered.points[pointIndex]!
    const wantCode = input.mode !== 'conversation'
    const wantConversation = input.mode !== 'code'

    if (
      !allowStoppingBusy &&
      ctx.terminal.state === 'live' &&
      ctx.terminal.status?.state === 'working'
    ) {
      return rewindFail(
        'agent_busy',
        t('main.herdr.rewind.agentBusy', { agent: ctx.engine }),
      )
    }
    if (
      wantConversation &&
      !this.supportedConversationEngines().has(ctx.engine)
    ) {
      return rewindFail(
        'unsupported_agent',
        ctx.engine === 'vela'
          ? t('main.herdr.rewind.velaConversationUnsupported')
          : t('main.herdr.rewind.unsupportedAgent', { agent: ctx.engine }),
      )
    }

    const isAgy = ctx.engine === 'agy'
    let codeCheckpoint: ResolvedCodeCheckpoint | null = null
    if (wantCode) {
      if (ctx.cwd) {
        try {
          codeCheckpoint = resolveCodeCheckpointForPoint(
            ctx,
            point,
            this.homeDir,
            this.env,
          )
        } catch (error) {
          return this.mapRestoreError(error)
        }
      }
      if (!codeCheckpoint && !(isAgy && wantConversation)) {
        return rewindFail(
          'no_checkpoint',
          !ctx.cwd
            ? t('main.herdr.rewind.noWorkspace')
            : t('main.herdr.rewind.noCheckpoint'),
        )
      }
    }

    if (!wantConversation) {
      try {
        const filesChanged = await applyResolvedCodeCheckpoint({
          checkpoints: this.checkpoints,
          cwd: ctx.cwd,
          checkpoint: codeCheckpoint!,
          backupDir: this.backupDir,
        })
        return {
          ok: true,
          mode: 'code',
          terminal: ctx.terminal,
          text: point.text,
          filesChanged,
        }
      } catch (error) {
        return this.mapRestoreError(error)
      }
    }

    if (isAgy) {
      return executeAgyRewindMode({
        client: this.client,
        checkpoints: this.checkpoints,
        terminal: ctx.terminal,
        cwd: ctx.cwd,
        mode: input.mode === 'conversation' ? 'conversation' : 'both',
        back: ctx.discovered.points.length - pointIndex,
        targetText: point.text,
        codeCheckpoint,
        backupDir: this.backupDir,
        sleep: this.sleep,
        timing: this.agyTiming,
        mapRestoreError: (error) => this.mapRestoreError(error),
      })
    }

    const adapter = getHerdrEngineAdapter(ctx.engine)
    if (!adapter?.buildResumeArgv) {
      return rewindFail(
        'unsupported_agent',
        t('main.herdr.rewind.cannotReopen', { agent: ctx.engine }),
      )
    }

    const prepared = await this.prepareForkedRewindTarget(
      ctx,
      point,
      pointIndex,
      adapter,
    )
    if (!prepared.ok) return prepared.error

    // Restore workspace code BEFORE terminating or replacing the idle terminal,
    // so containment/conflict errors leave the live terminal unharmed.
    let filesChanged = 0
    if (wantCode && codeCheckpoint) {
      try {
        filesChanged = await applyResolvedCodeCheckpoint({
          checkpoints: this.checkpoints,
          cwd: ctx.cwd,
          checkpoint: codeCheckpoint,
          backupDir: this.backupDir,
        })
      } catch (error) {
        if (prepared.forkedFile)
          rmSync(prepared.forkedFile.file, { force: true })
        return this.mapRestoreError(error)
      }
    }

    const latestSnapshot = this.client.getSnapshot()
    const spaceId = resolveExplicitSpaceIdForTerminal(
      ctx.terminal,
      latestSnapshot,
    )
    const customTitle = ctx.terminal.labels[HERDR_TITLE_LABEL]?.trim()
    const pinned = ctx.terminal.labels[HERDR_PINNED_LABEL]?.trim()
    const settings = this.getSettings?.()
    const bypassPermissions =
      settings?.bypassPermissionsByDefault ??
      DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
    const injectHostContext =
      settings?.injectHostContext ?? DEFAULT_HERDR_SETTINGS.injectHostContext
    const labels: Record<string, string> = {
      ...(customTitle ? { [HERDR_TITLE_LABEL]: customTitle } : {}),
      ...(pinned ? { [HERDR_PINNED_LABEL]: pinned } : {}),
    }
    if (prepared.nextSessionId) {
      labels['vela.session'] = `${ctx.engine}:id:${prepared.nextSessionId}`
      if (ctx.engine === 'pi' && prepared.forkedFile?.file) {
        labels['pi.session_file'] = prepared.forkedFile.file
      }
    }

    // Spawn the replacement terminal BEFORE killing/removing the old terminal,
    // so spawn failures never strand the user with a dead terminal.
    const baseRunInput = {
      argv: prepared.nextArgv,
      keep: true,
      labels,
      ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      ...(spaceId ? { spaceId } : {}),
      ...(adapter.capabilities.supportsBypassPermissions
        ? { bypassPermissions }
        : {}),
      injectHostContext,
    }
    let spawned: HerdrTerminal
    try {
      const projectReplaced = this.replaceProjectTerminal
        ? await this.replaceProjectTerminal({
            sourceTerminal: ctx.terminal,
            engine: ctx.engine as ResumableEngineId,
            sessionId: prepared.nextSessionId ?? null,
            ...(ctx.engine === 'pi' && prepared.forkedFile?.file
              ? { piPath: prepared.forkedFile.file }
              : {}),
            baseRunInput,
            spawn: (runInput, extra) =>
              launchHerdrTerminal(this.client, runInput, {
                ...this.launchOptions,
                ...(extra?.managedTrustPolicy
                  ? { managedTrustPolicy: extra.managedTrustPolicy }
                  : {}),
              }),
          })
        : null
      spawned =
        projectReplaced ??
        (await launchHerdrTerminal(
          this.client,
          baseRunInput,
          this.launchOptions,
        ))
    } catch (error) {
      if (prepared.forkedFile) rmSync(prepared.forkedFile.file, { force: true })
      return rewindFail(
        'rewind_failed',
        error instanceof Error ? error.message : String(error),
      )
    }

    const directAgent = isDirectAgentTerminal(ctx.terminal)
    if (spawned.address !== ctx.terminal.address) {
      if (ctx.terminal.state === 'live') {
        if (directAgent) {
          await this.client.kill(ctx.terminal.address).catch(() => {})
        } else {
          await this.client.interrupt(ctx.terminal.address).catch(() => {})
        }
      }
      if (directAgent) {
        await this.client.rm(ctx.terminal.address).catch(() => {})
      }
      this.onRelaunched?.(ctx.terminal.address, spawned.address)
    }

    return {
      ok: true,
      mode: input.mode,
      terminal: spawned,
      ...(spawned.address !== ctx.terminal.address
        ? { replacedTerminal: ctx.terminal.address }
        : {}),
      ...(prepared.nextSessionId ? { sessionId: prepared.nextSessionId } : {}),
      text: point.text,
      filesChanged,
    }
  }

  private async prepareForkedRewindTarget(
    ctx: LoadedRewindContext,
    point: DiscoveredRewindPoint,
    pointIndex: number,
    adapter: NonNullable<ReturnType<typeof getHerdrEngineAdapter>>,
  ): Promise<
    | {
        ok: true
        forkedFile: ForkedSessionFile | null
        nextSessionId?: string
        nextArgv: string[]
      }
    | { ok: false; error: HerdrRewindResult }
  > {
    const t = getMainTranslator()
    let forkedFile: ForkedSessionFile | null = null
    try {
      if (ctx.binding.kind === 'vela-rpc') {
        if (!this.forkLocalVelaSession) {
          return {
            ok: false,
            error: rewindFail(
              'unsupported_agent',
              t('main.herdr.rewind.velaConversationUnsupported'),
            ),
          }
        }
        const res = await this.forkLocalVelaSession({
          sessionId: ctx.binding.sessionId,
          entryId: point.entryId ?? point.id,
          position: 'before',
        })
        if (res.cancelled || !res.sessionId) {
          return {
            ok: false,
            error: rewindFail(
              'rewind_failed',
              t('main.herdr.rewind.velaCancelled'),
            ),
          }
        }
        return {
          ok: true,
          forkedFile: null,
          nextSessionId: res.sessionId,
          nextArgv: adapter.buildResumeArgv!({ sessionId: res.sessionId }),
        }
      }
      if (pointIndex === 0) {
        return {
          ok: true,
          forkedFile: null,
          nextArgv: adapter.buildLaunchArgv(''),
        }
      }
      if (ctx.binding.engine === 'pi') {
        forkedFile = forkPiJsonl({
          sourcePath: ctx.binding.path,
          targetEntryId: point.entryId,
          includeTarget: false,
          homeDir: this.homeDir,
          now: this.now(),
        })
        return {
          ok: true,
          forkedFile,
          nextSessionId: forkedFile.sessionId,
          nextArgv: adapter.buildResumeArgv!({
            sessionId: forkedFile.sessionId,
            path: forkedFile.file,
          }),
        }
      }
      if (point.byteOffset < 0) {
        return {
          ok: false,
          error: rewindFail(
            'message_not_found',
            t('main.herdr.rewind.cannotLocateMessage'),
          ),
        }
      }
      forkedFile =
        ctx.binding.engine === 'codex'
          ? forkCodexJsonl({
              sourcePath: ctx.binding.path,
              cutByteOffset: point.byteOffset,
              homeDir: this.homeDir,
              now: this.now(),
            })
          : forkClaudeJsonl({
              sourcePath: ctx.binding.path,
              cutByteOffset: point.byteOffset,
              homeDir: this.homeDir,
            })
      return {
        ok: true,
        forkedFile,
        nextSessionId: forkedFile.sessionId,
        nextArgv: adapter.buildResumeArgv!({ sessionId: forkedFile.sessionId }),
      }
    } catch (error) {
      if (forkedFile) rmSync(forkedFile.file, { force: true })
      return {
        ok: false,
        error: rewindFail(
          'rewind_failed',
          error instanceof Error ? error.message : String(error),
        ),
      }
    }
  }

  private mapRestoreError(error: unknown): HerdrRewindResult {
    if (error instanceof WorkspaceContainmentError) {
      return rewindFail('unsafe_path', error.message)
    }
    if (error instanceof PatchConflictError) {
      return rewindFail('patch_conflict', error.message)
    }
    return rewindFail(
      'rewind_failed',
      error instanceof Error ? error.message : String(error),
    )
  }

  private supportedConversationEngines(): ReadonlySet<string> {
    return this.forkLocalVelaSession
      ? CONVERSATION_REWIND_ENGINES
      : FILE_CONVERSATION_REWIND_ENGINES
  }

  private load(terminalAddress: string) {
    return loadRewindContext({
      terminalAddress,
      terminals: this.client.getSnapshot().terminals,
      supportedEngines: this.supportedConversationEngines(),
      checkpoints: this.checkpoints,
      homeDir: this.homeDir,
      agyDataDir: this.agyDataDir,
      resolveBinding: (terminal) => this.resolveActive(terminal),
      fetchVelaMessages: this.fetchVelaMessages,
    })
  }

  private async resolveActive(
    terminal: HerdrTerminal,
  ): Promise<ResolvedRewindBinding | null> {
    if (!this.transcriptService) return null
    const resolved = await this.transcriptService
      .resolveActiveBinding(terminal.address)
      .catch(() => null)
    return resolved
      ? {
          binding: resolved.binding,
          ...(resolved.idMode ? { idMode: resolved.idMode } : {}),
        }
      : null
  }

  private async resolveBinding(
    terminal: HerdrTerminal,
  ): Promise<SessionBinding | null> {
    return (await this.resolveActive(terminal))?.binding ?? null
  }
}
