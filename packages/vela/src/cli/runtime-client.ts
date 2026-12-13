import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { daemonInstances, readCliRecovery } from '../daemon/cli-recovery.ts'
import { cliSessions } from '../daemon/cli-sessions.ts'
import { connectRuntime } from '../daemon/index.ts'
import { canonicalLocalPath } from '../db/trust.ts'
import type { ImageContent } from '../driver/index.ts'
import type {
  CliSessionInspection,
  RuntimeSessionOverride,
  SessionInspectionOptions,
} from '../driver/runtime-types.ts'
import type { ModelInfo, ThinkingLevel } from '../providers/models/index.ts'
import type {
  RuntimeEvent,
  RuntimeSessionInspection,
  VelaRuntime,
} from '../runtime-sdk-types.ts'
import { desktopDaemonCommand } from '../shared/desktop-installation.ts'
import type { VelaLogger } from '../shared/logger.ts'
import type { CliArgs } from './setup.ts'
import type { QuestionPicker } from './tui/question-picker.ts'

export interface SubmissionDraft {
  text: string
  imageCount: number
}

const TRANSIENT_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENAI_API_BASE_URL',
  'VELA_OFFLINE',
] as const

function readPromptInput(input: string, cwd: string): string {
  const resolved = resolve(cwd, input)
  return existsSync(resolved) && statSync(resolved).isFile()
    ? readFileSync(resolved, 'utf-8')
    : input
}

export function pickTransientEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const overlayEnv: Record<string, string> = {}
  for (const key of TRANSIENT_ENV_KEYS) {
    const val = env[key]
    if (val !== undefined && val !== '') overlayEnv[key] = val
  }
  return overlayEnv
}

export function createCliSession(
  runtime: VelaRuntime,
  id: string,
  cwd: string,
) {
  return runtime.sessions.create({
    id,
    driver: 'vela',
    projectId: null,
    location: { environment: 'local', cwd: canonicalLocalPath(cwd) },
  })
}

/**
 * Extracts per-session transient env overlay and CLI flags passed to `runtime.sessions.configure()`
 * without mutating resident daemon state or `vela.db`.
 */
export function buildCliSessionOverride(
  args: CliArgs,
  env: Record<string, string | undefined>,
  cwd: string,
  trusted?: boolean,
): RuntimeSessionOverride {
  const overlayEnv = pickTransientEnv(env)
  const rawModel =
    args.model ??
    (env.VELA_MODEL === 'mock' || env.VELA_MODEL?.startsWith('faux:')
      ? env.VELA_MODEL
      : undefined)
  const explicitModel = rawModel?.startsWith('faux:')
    ? `faux:${resolve(cwd, rawModel.slice('faux:'.length))}`
    : rawModel
  const resolvedApprove =
    trusted !== undefined
      ? trusted
      : args.approve !== undefined
        ? args.approve
        : undefined
  const resolvedExtensions = args.extensions.map((ext) =>
    /^[+-]?builtin:/.test(ext) ? ext : resolve(cwd, ext),
  )
  return {
    cwd,
    ...(Object.keys(overlayEnv).length > 0 ? { env: overlayEnv } : {}),
    ...(explicitModel !== undefined ? { model: explicitModel } : {}),
    ...(args.thinking ? { thinkingLevel: args.thinking } : {}),
    ...(args.tools ? { tools: args.tools } : {}),
    ...(args.noTools ? { noTools: true } : {}),
    ...(args.excludeTools.length ? { excludeTools: args.excludeTools } : {}),
    ...(args.systemPrompt.length
      ? {
          systemPrompt: args.systemPrompt
            .map((p) => readPromptInput(p, cwd))
            .join('\n\n'),
        }
      : {}),
    ...(args.appendSystemPrompt.length
      ? {
          appendSystemPrompt: args.appendSystemPrompt
            .map((p) => readPromptInput(p, cwd))
            .join('\n\n'),
        }
      : {}),
    ...(args.noContextFiles
      ? { noContextFiles: true }
      : { loadUntrustedContextFiles: true }),
    ...(resolvedApprove !== undefined
      ? { approve: resolvedApprove, approveLocation: resolve(cwd) }
      : {}),
    ...(resolvedExtensions.length ? { extensions: resolvedExtensions } : {}),
    ...(args.noExtensions ? { noExtensions: true } : {}),
    ...(env.VELA_RECORD ? { recordPath: resolve(cwd, env.VELA_RECORD) } : {}),
  }
}

/** Opens either an isolated ephemeral runtime (`--no-session`) or connects to the resident daemon (`connectRuntime`). */
export async function openCliRuntime(options: {
  agentDir: string
  hostEnv: Record<string, string | undefined>
  noSession?: boolean
  logger?: VelaLogger
  onDisconnect?: (error: Error) => void
}): Promise<VelaRuntime> {
  if (options.noSession) {
    const { createRuntime } = await import('../runtime-sdk.ts')
    return createRuntime({
      agentDir: options.agentDir,
      ephemeralSessions: true,
      hostEnv: options.hostEnv,
      logger: options.logger,
    })
  }
  return connectRuntime({
    daemonCommand: desktopDaemonCommand(),
    agentDir: options.agentDir,
    hostEnv: options.hostEnv,
    onDisconnect: options.onDisconnect,
  })
}

/**
 * Thin CLI wrapper over one session on `VelaRuntime`, caching the latest `inspect()` snapshot
 * and routing prompt / command / control calls over IPC or in-process RPC.
 */
export class CliSessionClient {
  private _snapshot?: RuntimeSessionInspection
  private _isRunning = false
  private runRevision = 0
  private _isBashRunning = false
  private unsubEvents: () => void
  private override?: RuntimeSessionOverride
  private readonly outstanding = new Map<
    string,
    SubmissionDraft & { keyed: boolean; instance?: string }
  >()
  disconnected = false
  trackSubmissions = false
  displayedQuestion?: QuestionPicker
  // A typed draft can begin before any question is visible.
  draftQuestion?: { source: 'editor' | 'picker'; question?: QuestionPicker }

  constructor(
    public runtime: VelaRuntime,
    readonly id: string,
    initialSnapshot?: RuntimeSessionInspection,
    readonly modelEnv?: Record<string, string>,
  ) {
    this._snapshot = initialSnapshot
    this._isRunning = initialSnapshot?.isRunning ?? false
    this._isBashRunning = initialSnapshot?.isBashRunning ?? false
    this.unsubEvents = this.subscribeRuns()
  }

  private subscribeRuns(): () => void {
    return this.runtime.events.subscribe((event: RuntimeEvent) => {
      if (event.sessionId !== this.id) return
      if (
        event.type === 'approval_resolved' &&
        event.approvalId === this.displayedQuestion?.approvalId
      ) {
        this.displayedQuestion = undefined
      }
      // A completed run can still be busy compacting its context.
      const postTurnCompaction =
        (event.type === 'compaction_started' ||
          event.type === 'compaction_finished' ||
          event.type === 'compaction_failed') &&
        event.reason === 'threshold'
      if (
        event.type === 'run_started' ||
        event.type === 'run_finished' ||
        postTurnCompaction
      ) {
        this.runRevision++
        this._isRunning =
          event.type === 'run_started' || event.type === 'compaction_started'
      }
    })
  }

  get snapshot(): RuntimeSessionInspection | undefined {
    return this._snapshot
  }

  get cwd(): string {
    return this._snapshot?.cwd ?? process.cwd()
  }

  get name(): string | undefined {
    return this._snapshot?.name
  }

  get channel(): string | undefined {
    return this._snapshot?.channel
  }

  get parentSession(): string | undefined {
    return this._snapshot?.parentSession
  }

  get modelInfo(): ModelInfo | undefined {
    return this._snapshot?.modelInfo
  }

  get thinkingLevel(): ThinkingLevel {
    return this._snapshot?.thinkingLevel ?? 'medium'
  }

  get availableThinkingLevels(): ThinkingLevel[] {
    return (
      this._snapshot?.availableThinkingLevels ?? [
        'off',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
      ]
    )
  }

  get isRunning(): boolean {
    return this._isRunning
  }

  get isBashRunning(): boolean {
    return this._isBashRunning
  }

  async refresh(
    options?: SessionInspectionOptions,
  ): Promise<CliSessionInspection> {
    const revision = this.runRevision
    const runtime = this.runtime
    const snap = await runtime.sessions.inspect(this.id, {
      ...options,
      includeEntries: options?.includeEntries ?? false,
    })
    if (runtime !== this.runtime) return snap
    if (revision !== this.runRevision) snap.isRunning = this._isRunning
    this._snapshot = snap
    this._isRunning = snap.isRunning
    this._isBashRunning = snap.isBashRunning
    return snap
  }

  async configure(override: RuntimeSessionOverride): Promise<void> {
    await this.runtime.sessions.configure(this.id, override)
    // Named model and thinking choices are already persisted. Only mock/faux needs re-installation.
    this.override = {
      ...override,
      thinkingLevel: undefined,
      model:
        override.model === 'mock' || override.model?.startsWith('faux:')
          ? override.model
          : undefined,
    }
  }

  async reattach(runtime: VelaRuntime): Promise<void> {
    await cliSessions(runtime).check(this.id)
    this.unsubEvents()
    this.runtime = runtime
    this.unsubEvents = this.subscribeRuns()
    if (this.override) await runtime.sessions.configure(this.id, this.override)
  }

  async recoverSubmissions(
    restore: (draft: SubmissionDraft, uncertain: boolean) => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.outstanding.size) {
      const { accepted } = await readCliRecovery(this.runtime, this.id, [
        ...this.outstanding.keys(),
      ])
      signal.throwIfAborted()
      const instance = daemonInstances.get(this.runtime)
      for (const [key, submission] of this.outstanding) {
        if (!accepted?.includes(key))
          restore(
            submission,
            !accepted ||
              !submission.keyed ||
              !instance ||
              !submission.instance ||
              instance === submission.instance,
          )
      }
      this.outstanding.clear()
    }
  }

  async prompt(
    text: string,
    options?: { images?: ImageContent[]; steer?: boolean },
  ): Promise<{ handledCommand?: boolean; eventId?: string }> {
    const key = this.trackSubmissions ? randomUUID() : undefined
    const runtime = this.runtime
    const submission = {
      text,
      imageCount: options?.images?.length ?? 0,
      keyed: false,
      instance: daemonInstances.get(runtime),
    }
    if (key) this.outstanding.set(key, submission)
    let keepReceipt = false
    try {
      const trimmed = text.trim()
      if (trimmed.startsWith('/')) {
        const cmd = await runtime.sessions.runCommand(this.id, trimmed)
        if (cmd.handled) return { handledCommand: true }
      }
      if (options?.steer && this._isRunning) {
        await runtime.steer(this.id, text)
        return {}
      }
      submission.keyed = true
      return await this.sendPrompt(runtime, text, options?.images, key)
    } catch (error) {
      keepReceipt =
        this.disconnected ||
        (error as NodeJS.ErrnoException)?.code === 'VELA_DAEMON_DISCONNECTED'
      throw error
    } finally {
      if (key && !keepReceipt) this.outstanding.delete(key)
    }
  }

  private async sendPrompt(
    runtime: VelaRuntime,
    text: string,
    images?: ImageContent[],
    dedupeKey?: string,
  ) {
    const attachments: Array<{
      blobId: string
      name: string
      mimeType?: string
      inlineOnly?: boolean
    }> = []
    if (images?.length) {
      for (let i = 0; i < images.length; i++) {
        const img = images[i]!
        const bytes = new Uint8Array(Buffer.from(img.data, 'base64'))
        const ext = img.mimeType.split('/')[1] || 'png'
        const blob = await runtime.blobs.storeInbound({
          sessionId: this.id,
          filename: `attachment-${i + 1}.${ext}`,
          mimeType: img.mimeType,
          bytes,
        })
        attachments.push({
          blobId: blob.id,
          name: blob.filename,
          mimeType: blob.mimeType ?? undefined,
          inlineOnly: true,
        })
      }
    }
    const res = await cliSessions(runtime).prompt(this.id, {
      autoTitle: true,
      text,
      dedupeKey,
      ...(attachments.length > 0 ? { attachments } : {}),
    })
    return { eventId: res.eventId }
  }

  async waitForSettled(): Promise<void> {
    for (;;) {
      await this.runtime.waitForIdle(this.id)
      const [jobs, status] = await Promise.all([
        this.runtime.jobs.list(this.id),
        this.runtime.sessions.status(this.id).catch(() => undefined),
      ])
      const runningJob = jobs.some((j) => j.snapshot.state === 'running')
      const activeRun =
        status !== undefined &&
        (status.session.state === 'running' || status.activeRunId !== null)
      if (!runningJob && !activeRun) {
        await new Promise((resolve) => setTimeout(resolve, 30))
        await this.runtime.waitForIdle(this.id)
        const [jobsAfter, statusAfter] = await Promise.all([
          this.runtime.jobs.list(this.id),
          this.runtime.sessions.status(this.id).catch(() => undefined),
        ])
        const stillRunningJob = jobsAfter.some(
          (j) => j.snapshot.state === 'running',
        )
        const stillActiveRun =
          statusAfter !== undefined &&
          (statusAfter.session.state === 'running' ||
            statusAfter.activeRunId !== null)
        if (!stillRunningJob && !stillActiveRun) return
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
  }

  async setModel(ref: string): Promise<ModelInfo> {
    const info = await this.runtime.sessions.setModel(this.id, ref)
    if (this.override) this.override.model = undefined
    await this.refresh()
    return info
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<ThinkingLevel> {
    const next = await this.runtime.sessions.setThinkingLevel(this.id, level)
    await this.refresh()
    return next
  }

  async rename(name: string | null): Promise<void> {
    await this.runtime.sessions.rename(this.id, name)
    await this.refresh()
  }

  async execBash(
    command: string,
    options?: { excludeFromContext?: boolean; id?: string },
  ) {
    this._isBashRunning = true
    try {
      const res = await this.runtime.sessions.execBash(this.id, command, {
        ...options,
        id: options?.id ?? randomUUID(),
      })
      await this.refresh().catch(() => {})
      return res
    } finally {
      this._isBashRunning = false
    }
  }

  markDisconnected(): void {
    this.displayedQuestion = undefined
    this.unsubEvents()
    this.runRevision++
    this.disconnected = true
    this._isRunning = false
    this._isBashRunning = false
  }

  dispose(): void {
    this.unsubEvents()
  }
}
