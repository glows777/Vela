/**
 * Context loader and code-checkpoint resolution helpers for `HerdrRewindService`
 * (`main/herdr/rewind-context.ts`), keeping `rewind.ts` concise and cycle-free.
 */

import { join } from 'node:path'
import {
  type HerdrRewindCheckpointSource,
  type HerdrRewindErrorCode,
  type HerdrRewindResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import {
  getEngineCapabilityDriver,
  requireEngineCapabilityDriver,
} from './adapters/engine-driver.ts'
import type { HerdrEngineAdapter } from './adapters/types.ts'
import {
  applyFileCheckpointPlan,
  buildClaudeFileHistoryPlan,
  buildTranscriptPatchPlan,
  type FileCheckpointPlan,
} from './checkpoint-files.ts'
import {
  type HerdrCheckpointStore,
  selectCheckpointForWindow,
  type WorktreeCheckpoint,
} from './checkpoints.ts'
import type { RemoteCheckpointExecFn } from './checkpoints-remote.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  checkpointWindowForPoint,
  type DiscoveredRewindPoint,
  type DiscoveredTranscriptPoints,
  discoverVelaRewindPoints,
  type ForkedSessionFile,
} from './rewind-fork.ts'
import {
  cleanupForkedSessionFile,
  discoverTranscriptPointsForSession,
  forkTranscriptForSession,
} from './rewind-remote.ts'
import { type TranscriptIdMode, toBindingTerminal } from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

export type ResolvedRewindBinding = {
  binding: SessionBinding
  idMode?: TranscriptIdMode
}

export type ResolvedCodeCheckpoint =
  | { kind: 'git-shadow'; tree: string }
  | { kind: 'file-plan'; plan: FileCheckpointPlan }

export type LoadedRewindContext = {
  terminal: HerdrTerminal
  engine: string
  cwd: string
  binding: Extract<SessionBinding, { kind: 'file' | 'vela-rpc' }>
  discovered: DiscoveredTranscriptPoints
  gitCheckpoints: WorktreeCheckpoint[]
}

export type LoadRewindContextResult =
  | { ok: true; ctx: LoadedRewindContext }
  | {
      ok: false
      code: HerdrRewindErrorCode
      reason: string
      message: string
      agent?: string
      canRestoreConversation: boolean
    }

function resolveClaudeConfigDir(
  homeDir: string,
  env?: Record<string, string | undefined>,
): string {
  const raw = (env ?? process.env).CLAUDE_CONFIG_DIR?.trim()
  return raw || join(homeDir, '.claude')
}

export async function loadRewindContext(input: {
  terminalAddress: string
  terminals: readonly HerdrTerminal[]
  supportedEngines: ReadonlySet<string>
  checkpoints: HerdrCheckpointStore
  homeDir: string
  agyDataDir?: string
  machineExec?: RemoteCheckpointExecFn
  resolveBinding: (
    terminal: HerdrTerminal,
  ) => Promise<ResolvedRewindBinding | null>
  fetchVelaMessages?: VelaMessagesFetcher
}): Promise<LoadRewindContextResult> {
  const t = getMainTranslator()
  const terminal = input.terminals.find(
    (item) => item.address === input.terminalAddress,
  )
  if (!terminal) {
    return {
      ok: false,
      code: 'terminal_not_found',
      reason: 'terminal_not_found',
      message: t('main.herdr.rewind.terminalGone'),
      canRestoreConversation: false,
    }
  }
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  const fallbackAgent =
    detected !== 'unknown'
      ? detected
      : (normalizeHerdrEngine(terminal.engine) ?? undefined)

  if (terminal.machine !== null && !input.machineExec) {
    return {
      ok: false,
      code: 'remote_unsupported',
      reason: 'remote',
      message: t('main.herdr.rewind.remoteUnsupported'),
      agent: fallbackAgent,
      canRestoreConversation: false,
    }
  }

  const resolved = await input.resolveBinding(terminal)
  const binding = resolved?.binding ?? null
  const engine =
    binding && (binding.kind === 'file' || binding.kind === 'vela-rpc')
      ? binding.engine
      : fallbackAgent
  const driver = getEngineCapabilityDriver(engine)

  if (
    terminal.machine !== null &&
    (binding?.kind === 'vela-rpc' ||
      (driver && !driver.rewind.supportsRemoteRewind))
  ) {
    return {
      ok: false,
      code: 'remote_unsupported',
      reason: 'remote',
      message: t('main.herdr.rewind.remoteUnsupported'),
      agent: driver?.id ?? engine,
      canRestoreConversation: false,
    }
  }

  if (!binding || (binding.kind !== 'file' && binding.kind !== 'vela-rpc')) {
    return {
      ok: false,
      code: 'no_transcript',
      reason: 'no_transcript',
      message: t('main.herdr.rewind.noTranscript'),
      agent: engine,
      canRestoreConversation: Boolean(
        engine && input.supportedEngines.has(engine),
      ),
    }
  }
  let discovered: DiscoveredTranscriptPoints
  try {
    if (binding.kind === 'vela-rpc') {
      if (!input.fetchVelaMessages) {
        return {
          ok: false,
          code: 'no_transcript',
          reason: 'no_transcript',
          message: t('main.herdr.rewind.noTranscript'),
          agent: 'vela',
          canRestoreConversation: input.supportedEngines.has('vela'),
        }
      }
      const page = await input.fetchVelaMessages({
        sessionId: binding.sessionId,
        recent: true,
        limit: 500,
      })
      discovered = discoverVelaRewindPoints(page.messages)
    } else if (
      getEngineCapabilityDriver(binding.engine)?.transcript.storageKind ===
      'file'
    ) {
      discovered = await discoverTranscriptPointsForSession({
        machine: terminal.machine,
        machineExec: input.machineExec,
        engine: binding.engine,
        sessionId: binding.sessionId,
        filePath: binding.path,
        homeDir: input.homeDir,
        agyDataDir: input.agyDataDir,
        idMode: resolved?.idMode,
      })
    } else {
      return {
        ok: false,
        code: 'unsupported_agent',
        reason: 'unsupported_agent',
        message: t('main.herdr.rewind.unsupportedAgent', {
          agent: binding.engine,
        }),
        agent: binding.engine,
        canRestoreConversation: false,
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'rewind_failed',
      reason: 'read_failed',
      message: error instanceof Error ? error.message : String(error),
      agent: engine,
      canRestoreConversation: Boolean(
        engine && input.supportedEngines.has(engine),
      ),
    }
  }

  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
  const probed = cwd
    ? await input.checkpoints
        .listWithGitProbe(cwd, { machine: terminal.machine })
        .catch(() => ({ isGitRepo: false, checkpoints: [] }))
    : { isGitRepo: false, checkpoints: [] }
  const gitCheckpoints = probed.checkpoints

  return {
    ok: true,
    ctx: {
      terminal,
      engine: binding.engine,
      cwd,
      binding,
      discovered,
      gitCheckpoints,
    },
  }
}

export function detectCodeCheckpointSource(
  ctx: LoadedRewindContext,
  point: DiscoveredRewindPoint,
  homeDir: string,
  env?: Record<string, string | undefined>,
): HerdrRewindCheckpointSource | null {
  if (!ctx.cwd) return null
  const { afterMs, beforeMs } = checkpointWindowForPoint(point)
  if (selectCheckpointForWindow(ctx.gitCheckpoints, afterMs, beforeMs)) {
    return 'git-shadow'
  }
  const driver = getEngineCapabilityDriver(ctx.engine)
  if (
    ctx.terminal.machine !== null ||
    !driver?.rewind.supportsLocalFileCheckpoints
  ) {
    return null
  }
  if (ctx.binding.kind === 'file' && driver.rewind.supportsClaudeFileHistory) {
    try {
      const plan = buildClaudeFileHistoryPlan({
        transcriptLines: ctx.discovered.rawLines,
        targetLineNumber: point.lineNumber,
        targetUuid: point.entryId,
        sessionId: ctx.binding.sessionId,
        workspaceRoot: ctx.cwd,
        claudeConfigDir: resolveClaudeConfigDir(homeDir, env),
      })
      if (plan) return 'claude-file-history'
    } catch {
      return 'claude-file-history'
    }
  }
  for (
    let i = point.messageIndex + 1;
    i < ctx.discovered.messages.length;
    i++
  ) {
    const msg = ctx.discovered.messages[i]!
    if (msg.role === 'assistant' && msg.tools?.length) {
      const hasEditLike = msg.tools.some((tool) => {
        const lower = tool.name.toLowerCase()
        return (
          !tool.isError &&
          tool.status !== 'error' &&
          (lower === 'apply_patch' ||
            lower === 'edit' ||
            lower === 'str_replace' ||
            lower === 'edit_file')
        )
      })
      if (hasEditLike) return 'transcript-patch'
    }
  }
  return null
}

export function resolveCodeCheckpointForPoint(
  ctx: LoadedRewindContext,
  point: DiscoveredRewindPoint,
  homeDir: string,
  env?: Record<string, string | undefined>,
): ResolvedCodeCheckpoint | null {
  const { afterMs, beforeMs } = checkpointWindowForPoint(point)
  const gitCp = selectCheckpointForWindow(ctx.gitCheckpoints, afterMs, beforeMs)
  if (gitCp) return { kind: 'git-shadow', tree: gitCp.tree }
  const driver = getEngineCapabilityDriver(ctx.engine)
  if (
    ctx.terminal.machine !== null ||
    !driver?.rewind.supportsLocalFileCheckpoints
  ) {
    return null
  }
  if (ctx.binding.kind === 'file' && driver.rewind.supportsClaudeFileHistory) {
    const fhPlan = buildClaudeFileHistoryPlan({
      transcriptLines: ctx.discovered.rawLines,
      targetLineNumber: point.lineNumber,
      targetUuid: point.entryId,
      sessionId: ctx.binding.sessionId,
      workspaceRoot: ctx.cwd,
      claudeConfigDir: resolveClaudeConfigDir(homeDir, env),
    })
    if (fhPlan) return { kind: 'file-plan', plan: fhPlan }
  }
  const patchPlan = buildTranscriptPatchPlan({
    messages: ctx.discovered.messages,
    fromMessageIndex: point.messageIndex + 1,
    workspaceRoot: ctx.cwd,
  })
  return patchPlan ? { kind: 'file-plan', plan: patchPlan } : null
}

export async function applyResolvedCodeCheckpoint(input: {
  checkpoints: HerdrCheckpointStore
  cwd: string
  checkpoint: ResolvedCodeCheckpoint
  backupDir?: string
  machine?: string | null
}): Promise<number> {
  if (input.checkpoint.kind === 'git-shadow') {
    const res = await input.checkpoints.restore(
      input.cwd,
      input.checkpoint.tree,
      { machine: input.machine },
    )
    return res.filesChanged
  }
  await input.checkpoints
    .snapshot(input.cwd, { machine: input.machine })
    .catch(() => {})
  const res = applyFileCheckpointPlan(
    input.checkpoint.plan,
    input.cwd,
    input.backupDir,
  )
  return res.filesChanged
}

/** Forks (or resets to fresh launch) a local or remote session up to `point` for conversation rewind. */
export async function prepareForkedRewindTarget(input: {
  ctx: LoadedRewindContext
  point: DiscoveredRewindPoint
  pointIndex: number
  adapter: HerdrEngineAdapter
  homeDir: string
  now: Date
  machineExec?: RemoteCheckpointExecFn
  forkLocalVelaSession?: (req: {
    sessionId: string
    entryId?: string
    position: 'before' | 'at'
  }) => Promise<{ cancelled: boolean; sessionId?: string }>
}): Promise<
  | {
      ok: true
      forkedFile: ForkedSessionFile | null
      nextSessionId?: string
      nextArgv: string[]
    }
  | { ok: false; error: HerdrRewindResult }
> {
  const { ctx, point, pointIndex, adapter } = input
  const t = getMainTranslator()
  let forkedFile: ForkedSessionFile | null = null
  try {
    if (ctx.binding.kind === 'vela-rpc') {
      if (!input.forkLocalVelaSession) {
        return {
          ok: false,
          error: {
            ok: false,
            code: 'unsupported_agent',
            message: t('main.herdr.rewind.velaConversationUnsupported'),
          },
        }
      }
      const res = await input.forkLocalVelaSession({
        sessionId: ctx.binding.sessionId,
        entryId: point.entryId ?? point.id,
        position: 'before',
      })
      if (res.cancelled || !res.sessionId) {
        return {
          ok: false,
          error: {
            ok: false,
            code: 'rewind_failed',
            message: t('main.herdr.rewind.velaCancelled'),
          },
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
    const driver = requireEngineCapabilityDriver(ctx.binding.engine)
    if (driver.rewind.fileForkKind === 'tree-entry') {
      forkedFile = await forkTranscriptForSession({
        machine: ctx.terminal.machine,
        machineExec: input.machineExec,
        engine: 'pi',
        sourcePath: ctx.binding.path,
        targetEntryId: point.entryId,
        includeTarget: false,
        homeDir: input.homeDir,
        now: input.now,
      })
      return {
        ok: true,
        forkedFile,
        nextSessionId: forkedFile.sessionId,
        nextArgv: adapter.buildResumeArgv!(
          driver.rewind.buildResumeRef(forkedFile),
        ),
      }
    }
    if (point.byteOffset < 0) {
      return {
        ok: false,
        error: {
          ok: false,
          code: 'message_not_found',
          message: t('main.herdr.rewind.cannotLocateMessage'),
        },
      }
    }
    forkedFile = await forkTranscriptForSession({
      machine: ctx.terminal.machine,
      machineExec: input.machineExec,
      engine: ctx.binding.engine === 'codex' ? 'codex' : 'claude',
      sourcePath: ctx.binding.path,
      cutByteOffset: point.byteOffset,
      homeDir: input.homeDir,
      now: input.now,
    })
    return {
      ok: true,
      forkedFile,
      nextSessionId: forkedFile.sessionId,
      nextArgv: adapter.buildResumeArgv!(
        driver.rewind.buildResumeRef(forkedFile),
      ),
    }
  } catch (error) {
    await cleanupForkedSessionFile({
      forkedFile,
      engine: ctx.engine,
      machine: ctx.terminal.machine,
      machineExec: input.machineExec,
    })
    return {
      ok: false,
      error: {
        ok: false,
        code: 'rewind_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}
