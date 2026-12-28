/**
 * Vertical engine adapter for Antigravity (`agy`).
 */

import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import type { HerdrSlashCommand } from '../../../../shared/herdr.ts'
import { findAgyPresenceLock } from '../../agy-lock.ts'
import { parseAgyTranscript, stripAgyUserEnvelope } from '../../parsers/agy.ts'
import {
  allowedRootRelative,
  isValidSessionId,
  UUID_RE,
} from '../../parsers/normalize.ts'
import type { FileSessionBinding, TranscriptIO } from '../../parsers/types.ts'
import { isStrictlyInside } from '../../safe-fs.ts'
import { runAgyFirstTurn, runAgyFollowUpTurn } from '../../side-chat-agy.ts'
import { sideChatFail } from '../../side-chat-io.ts'
import { ADAPTER_CAPABILITIES } from '../capabilities.ts'
import {
  boundTranscriptPath,
  collectLiveAndArgvClaims,
  extractArgvFlagValue,
  extractTitleFromJsonlHead,
  listEngineFileCandidates,
  makeFileBinding,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import {
  buildAgyLaunchArgv,
  buildAgyResumeArgv,
  prepareAgyLaunch,
} from './launch.ts'

const AGY_LOG_SUFFIX = '.system_generated/logs/transcript.jsonl'
const AGY_PATH_RE =
  /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/
const MAX_AGY_ANCESTOR_DEPTH = 32
const AGY_PROJECT_ROOTS = ['.agents', '_agents', '.agent', '_agent'] as const

function tryRealpath(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

function hasGitMarker(dir: string): boolean {
  try {
    const stat = lstatSync(join(dir, '.git'), { throwIfNoEntry: false })
    return Boolean(stat && (stat.isDirectory() || stat.isFile()))
  } catch {
    return false
  }
}

/**
 * Walks upward from `cwd` to the first `.git` repository/worktree root (bounded
 * depth), stopping before `$HOME` whenever `cwd` starts inside `$HOME` so home
 * directories never shadow global `~/.gemini/config` precedence.
 */
function collectAgyProjectAncestors(cwd: string, homeDir: string): string[] {
  if (!cwd || cwd.includes('\0') || !isAbsolute(cwd)) return []
  const start = resolve(cwd)
  const resolvedHome =
    homeDir && !homeDir.includes('\0') && isAbsolute(homeDir)
      ? resolve(homeDir)
      : ''
  const realHome = resolvedHome ? tryRealpath(resolvedHome) : ''
  const realStart = tryRealpath(start)

  if (resolvedHome && (start === resolvedHome || realStart === realHome)) {
    return []
  }

  const startedInsideHome =
    Boolean(resolvedHome) &&
    (isStrictlyInside(resolvedHome, start) ||
      isStrictlyInside(realHome, realStart))

  const chain: string[] = []
  let current = start
  for (let depth = 0; depth < MAX_AGY_ANCESTOR_DEPTH; depth++) {
    if (
      startedInsideHome &&
      (current === resolvedHome || tryRealpath(current) === realHome)
    ) {
      break
    }
    chain.push(current)
    if (hasGitMarker(current)) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain
}

function builtin(
  name: string,
  description: string,
  opensTerminal = false,
): HerdrSlashCommand {
  return {
    name,
    description,
    source: 'builtin',
    ...(opensTerminal ? { opensTerminal: true } : {}),
  }
}

const AGY_BUILTIN_COMMANDS: readonly HerdrSlashCommand[] = [
  builtin('compact', 'Compact conversation context to free up space'),
  builtin('clear', 'Clear conversation history and start fresh'),
  builtin('model', 'Switch or inspect active model'),
  builtin('plan', 'Switch to or inspect plan mode'),
  builtin('resume', 'Resume a previous conversation', true),
  builtin('review', 'Review current repository changes'),
  builtin('status', 'Show session status'),
  builtin('skills', 'List available skills'),
  builtin('mcp', 'Manage MCP server connections', true),
  builtin('settings', 'Open Antigravity settings', true),
  builtin('login', 'Sign in to Antigravity', true),
  builtin('logout', 'Sign out of Antigravity', true),
  builtin('help', 'Show available Antigravity commands'),
]

export function buildAgyFileBinding(
  sessionId: string,
  source: FileSessionBinding['source'],
  on: string | null,
  io: TranscriptIO,
  overridePath?: string,
): FileSessionBinding | null {
  const defaultPath =
    io.isLocal(on) && io.agyDataDir
      ? join(io.agyDataDir, 'brain', sessionId, AGY_LOG_SUFFIX)
      : `${allowedRootRelative('agy')}/${sessionId}/${AGY_LOG_SUFFIX}`
  const compactAbs = validateTranscriptPath(
    'agy',
    overridePath ?? defaultPath,
    on,
    io,
  )
  if (!compactAbs) return null
  const fullAbs = validateTranscriptPath(
    'agy',
    posix.join(posix.dirname(compactAbs), 'transcript_full.jsonl'),
    on,
    io,
  )
  return {
    ...makeFileBinding('agy', sessionId, compactAbs, source, on, io),
    ...(fullAbs ? { fullPath: boundTranscriptPath(fullAbs, on, io) } : {}),
  }
}

function agyIdFromPath(filePath: string): string | null {
  const id = AGY_PATH_RE.exec(filePath.replaceAll('\\', '/'))?.[1]
  return id && isValidSessionId(id) ? id : null
}

function extractAgyTitleFromHead(headText: string): string | undefined {
  return extractTitleFromJsonlHead(headText, (rec) =>
    rec.type === 'USER_INPUT' && typeof rec.content === 'string'
      ? stripAgyUserEnvelope(rec.content)
      : undefined,
  )
}

export const agyAdapter: HerdrEngineAdapter = {
  id: 'agy',
  capabilities: ADAPTER_CAPABILITIES.agy,
  builtinCommands: AGY_BUILTIN_COMMANDS,

  buildLaunchArgv: buildAgyLaunchArgv,
  buildResumeArgv: buildAgyResumeArgv,
  prepareLaunch: prepareAgyLaunch,

  buildCommandScanSpecs(homeDir: string, cwd: string) {
    const specs: ReturnType<HerdrEngineAdapter['buildCommandScanSpecs']> = []
    for (const dir of collectAgyProjectAncestors(cwd, homeDir)) {
      for (const root of AGY_PROJECT_ROOTS) {
        specs.push({
          baseDir: dir,
          segments: [root, 'skills'],
          kind: 'skills',
        })
      }
      for (const root of AGY_PROJECT_ROOTS) {
        specs.push({
          baseDir: dir,
          segments: [root, 'workflows'],
          kind: 'markdown',
        })
      }
    }
    specs.push(
      {
        baseDir: homeDir,
        segments: ['.gemini', 'config', 'skills'],
        kind: 'skills',
      },
      {
        baseDir: homeDir,
        segments: ['.gemini', 'config', 'global_workflows'],
        kind: 'markdown',
      },
      {
        baseDir: homeDir,
        segments: ['.gemini', 'config', 'workflows'],
        kind: 'markdown',
      },
      {
        baseDir: homeDir,
        segments: ['.gemini', 'skills'],
        kind: 'skills',
      },
      {
        baseDir: homeDir,
        segments: ['.agents', 'skills'],
        kind: 'skills',
      },
    )
    return specs
  },

  idFromPath: agyIdFromPath,

  argvHint(argv: readonly string[]) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--conversation', '--resume', '-r'])
    return val && isValidSessionId(val) ? { sessionId: val } : null
  },

  async resolveById(sessionId, _cwd, source, on, io) {
    if (!isValidSessionId(sessionId)) return null
    return buildAgyFileBinding(sessionId, source, on, io)
  },

  async collectIdentityClaims(ctx) {
    return collectLiveAndArgvClaims({
      phase: ctx.claimPhase,
      isLive: ctx.isLive,
      probePid: ctx.probePid,
      collectLive: async (pid) => {
        const lock = await findAgyPresenceLock({
          pid,
          on: ctx.on,
          io: ctx.io,
          remoteLook: ctx.remoteLook,
        })
        if (!lock || !UUID_RE.test(lock.sessionId)) return null
        const compact = ctx.io.isLocal(ctx.on)
          ? join(lock.dataDir, 'brain', lock.sessionId, AGY_LOG_SUFFIX)
          : undefined
        const bound = buildAgyFileBinding(
          lock.sessionId,
          'lock',
          ctx.on,
          ctx.io,
          compact,
        )
        return bound
          ? {
              engine: 'agy',
              sessionId: bound.sessionId,
              tier: 'P2',
              source: 'live_lock',
              path: bound.path,
              ...(bound.fullPath ? { fullPath: bound.fullPath } : {}),
              binding: bound,
            }
          : null
      },
      collectArgv: async () => {
        const hint = agyAdapter.argvHint?.(ctx.argv)
        if (!hint?.sessionId) return null
        const bound = await agyAdapter.resolveById?.(
          hint.sessionId,
          ctx.cwd,
          'argv',
          ctx.on,
          ctx.io,
        )
        return bound
          ? {
              engine: 'agy',
              sessionId: bound.sessionId,
              tier: 'P4',
              source: 'launch_argv',
              path: bound.path,
              ...(bound.fullPath ? { fullPath: bound.fullPath } : {}),
              binding: bound,
            }
          : null
      },
    })
  },

  async resolveBinding(ctx) {
    return resolveAdapterClaimsBinding(agyAdapter, ctx)
  },

  parseTranscript: parseAgyTranscript,
  extractTitleFromHead: extractAgyTitleFromHead,

  async listCandidates(ctx) {
    return listEngineFileCandidates({
      engine: 'agy',
      depth: 4,
      localFilter: (name) => name === 'transcript.jsonl',
      remoteGlob: 'transcript.jsonl',
      idFromPath: agyIdFromPath,
      extractTitleFromHead: extractAgyTitleFromHead,
      on: ctx.on,
      io: ctx.io,
      limit: ctx.limit,
    })
  },

  async runSideChatFirstTurn(host, ctx) {
    if (ctx.binding.kind !== 'file') {
      return sideChatFail(
        'side_question_unsupported',
        'Antigravity side chat requires a file session binding.',
      )
    }
    const outcome = await runAgyFirstTurn(host.agyHost(), {
      ...ctx,
      binding: ctx.binding,
    })
    if (!outcome.ok) return outcome
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const threadId = outcome.copyId
      ? host.saveThread(ctx, {
          cwd,
          via: outcome.via,
          copyId: outcome.copyId,
          cleanup: outcome.cleanup,
          answer: outcome.answer,
        })
      : null
    host.cleanupAgyKey(outcome.cleanup)
    return {
      ok: true,
      answer: outcome.answer,
      via: outcome.via,
      thread: threadId,
    }
  },

  async runSideChatFollowUp(host, thread, question, deadlineMs, signal) {
    const prevCleanup = thread.cleanup
    try {
      return await runAgyFollowUpTurn(
        host.agyHost(),
        thread,
        question,
        deadlineMs,
        signal,
      )
    } finally {
      if (thread.cleanup && thread.cleanup !== prevCleanup) {
        host.cleanupAgyKey(thread.cleanup)
      }
    }
  },
}
