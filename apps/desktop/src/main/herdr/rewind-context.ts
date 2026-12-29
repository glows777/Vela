/**
 * Context loader and code-checkpoint resolution helpers for `HerdrRewindService`
 * (`main/herdr/rewind-context.ts`), keeping `rewind.ts` concise and cycle-free.
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  type HerdrRewindCheckpointSource,
  type HerdrRewindErrorCode,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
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
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  checkpointWindowForPoint,
  type DiscoveredRewindPoint,
  type DiscoveredTranscriptPoints,
  discoverFileRewindPoints,
  discoverVelaRewindPoints,
} from './rewind-fork.ts'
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
  canSnapshotGit: boolean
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

const GIT_PROBE_TIMEOUT_MS = 3_000

function resolveClaudeConfigDir(
  homeDir: string,
  env?: Record<string, string | undefined>,
): string {
  const raw = (env ?? process.env).CLAUDE_CONFIG_DIR?.trim()
  return raw || join(homeDir, '.claude')
}

/** Read-only check for whether `cwd` resides inside a local Git work tree (0 side effects). */
function isLocalGitWorkTree(cwd: string): Promise<boolean> {
  if (!cwd || !existsSync(cwd)) return Promise.resolve(false)
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
        },
        timeout: GIT_PROBE_TIMEOUT_MS,
        encoding: 'utf8',
      },
      (error, stdout) => {
        resolvePromise(!error && stdout.trim() === 'true')
      },
    )
  })
}

export async function loadRewindContext(input: {
  terminalAddress: string
  terminals: readonly HerdrTerminal[]
  supportedEngines: ReadonlySet<string>
  checkpoints: HerdrCheckpointStore
  homeDir: string
  agyDataDir?: string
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

  if (terminal.machine !== null) {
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
      binding.engine === 'claude' ||
      binding.engine === 'codex' ||
      binding.engine === 'pi' ||
      binding.engine === 'agy'
    ) {
      discovered = discoverFileRewindPoints({
        engine: binding.engine,
        sessionId: binding.sessionId,
        filePath: binding.path,
        homeDir: input.homeDir,
        ...(input.agyDataDir ? { agyDataDir: input.agyDataDir } : {}),
        idMode:
          resolved?.idMode ?? (terminal.machine === null ? 'byte' : 'line'),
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
  const gitCheckpoints = cwd
    ? await input.checkpoints.list(cwd).catch(() => [])
    : []
  const canSnapshotGit =
    gitCheckpoints.length > 0 ||
    (binding.engine === 'agy' && cwd ? await isLocalGitWorkTree(cwd) : false)

  return {
    ok: true,
    ctx: {
      terminal,
      engine: binding.engine,
      cwd,
      binding,
      discovered,
      gitCheckpoints,
      canSnapshotGit,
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
  if (ctx.engine === 'agy') return null
  if (ctx.binding.kind === 'file' && ctx.binding.engine === 'claude') {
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
  if (ctx.engine === 'agy') return null
  if (ctx.binding.kind === 'file' && ctx.binding.engine === 'claude') {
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
}): Promise<number> {
  if (input.checkpoint.kind === 'git-shadow') {
    const res = await input.checkpoints.restore(
      input.cwd,
      input.checkpoint.tree,
    )
    return res.filesChanged
  }
  await input.checkpoints.snapshot(input.cwd).catch(() => {})
  const res = applyFileCheckpointPlan(
    input.checkpoint.plan,
    input.cwd,
    input.backupDir,
  )
  return res.filesChanged
}
