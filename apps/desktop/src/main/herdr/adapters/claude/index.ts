/**
 * Vertical engine adapter for Claude Code (`claude`).
 */

import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import path, { join } from 'node:path'
import type { HerdrSlashCommand } from '../../../../shared/herdr.ts'
import { parseClaudeTranscript } from '../../parsers/claude.ts'
import {
  allowedRootRelative,
  asRecord,
  encodeClaudeCwd,
  extractTextContent,
  isValidPid,
  isValidSessionId,
} from '../../parsers/normalize.ts'
import type { FileSessionBinding, TranscriptIO } from '../../parsers/types.ts'
import {
  lookupRemoteClaudeSession,
  parseClaudePidSessionJson,
  type RemoteMachineLook,
} from '../../remote-look.ts'
import type { SideChatCleanupRecord } from '../../side-chat-cleanup.ts'
import {
  buildClaudeEnv,
  buildClaudeForkArgv,
  buildSideQuestionPrompt,
  clampSideAnswer,
  extractClaudeSessionCwd,
  parseClaudeOutput,
} from '../../side-chat-engines.ts'
import {
  checkSideChatRunOutcome,
  localEnvVar,
  runForkFollowUpTurn,
  sideChatFail,
} from '../../side-chat-io.ts'
import { ADAPTER_CAPABILITIES } from '../capabilities.ts'
import {
  collectLiveAndArgvClaims,
  extractArgvFlagValue,
  extractTitleFromJsonlHead,
  findUniqueEngineFile,
  isValidUuidStem,
  jsonlStem,
  listEngineFileCandidates,
  makeFileBinding,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import {
  buildClaudeLaunchArgv,
  buildClaudeResumeArgv,
  prepareClaudeLaunch,
} from './launch.ts'

const MAX_META_BYTES = 64 * 1024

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

const CLAUDE_BUILTIN_COMMANDS: readonly HerdrSlashCommand[] = [
  builtin('compact', 'Compact conversation context to free up space'),
  builtin('clear', 'Clear conversation history and start fresh'),
  builtin('cost', 'Show token usage and session cost'),
  builtin('context', 'Inspect current context window usage'),
  builtin('doctor', 'Check Claude Code installation health', true),
  builtin('help', 'Show available Claude Code commands'),
  builtin('init', 'Initialize project CLAUDE.md guide'),
  builtin('login', 'Sign in or switch Anthropic account', true),
  builtin('logout', 'Sign out of Anthropic account', true),
  builtin('memory', 'View or edit CLAUDE.md memory files'),
  builtin('model', 'Switch or inspect active model'),
  builtin('effort', 'Set reasoning effort level'),
  builtin('permissions', 'View or edit tool permission rules', true),
  builtin('config', 'Open Claude Code configuration', true),
  builtin('resume', 'Resume a saved conversation', true),
  builtin('review', 'Request a code review of current changes'),
  builtin('plan', 'Switch to or inspect plan mode'),
  builtin('status', 'Show session, account, and connection status'),
  builtin('usage', 'Show current plan usage limits'),
  builtin('mcp', 'Manage MCP server connections', true),
  builtin('skills', 'List available skills'),
]

async function resolveClaudePid(
  pid: number,
  on: string | null,
  io: TranscriptIO,
  remoteLook?: RemoteMachineLook,
): Promise<FileSessionBinding | null> {
  if (!isValidPid(pid)) return null
  if (!io.isLocal(on) && remoteLook) {
    const looked = lookupRemoteClaudeSession(remoteLook, pid)
    if (looked.hit) {
      if (!looked.record) return null
      const target = `${allowedRootRelative('claude')}/${encodeClaudeCwd(looked.record.cwd)}/${looked.record.sessionId}.jsonl`
      const abs = validateTranscriptPath('claude', target, on, io)
      return abs
        ? makeFileBinding('claude', looked.record.sessionId, abs, 'pid', on, io)
        : null
    }
  }
  const rel = `.claude/sessions/${pid}.json`
  const text = io.isLocal(on)
    ? await io
        .readLocalFile(join(io.homeDir, rel), MAX_META_BYTES)
        .catch(() => null)
    : await io
        .readLines({ on, path: rel, offset: 1, limit: 200 })
        .then((res) => (res.last >= res.first ? res.text : null))
        .catch(() => null)
  const rec = parseClaudePidSessionJson(text, pid, { allowWindowsAbs: true })
  if (!rec) return null
  const target = `${allowedRootRelative('claude')}/${encodeClaudeCwd(rec.cwd)}/${rec.sessionId}.jsonl`
  const abs = validateTranscriptPath('claude', target, on, io)
  return abs
    ? makeFileBinding('claude', rec.sessionId, abs, 'pid', on, io)
    : null
}

function claudeIdFromPath(filePath: string): string | null {
  return isValidUuidStem(jsonlStem(filePath))
}

function extractClaudeTitleFromHead(headText: string): string | undefined {
  return extractTitleFromJsonlHead(headText, (rec) => {
    if (rec.type === 'summary' && typeof rec.summary === 'string') {
      return rec.summary
    }
    if (rec.type === 'user') {
      return extractTextContent(asRecord(rec.message)?.content)
    }
    return undefined
  })
}

export const claudeAdapter: HerdrEngineAdapter = {
  id: 'claude',
  capabilities: ADAPTER_CAPABILITIES.claude,
  builtinCommands: CLAUDE_BUILTIN_COMMANDS,

  buildLaunchArgv: buildClaudeLaunchArgv,
  buildResumeArgv: buildClaudeResumeArgv,
  prepareLaunch: prepareClaudeLaunch,

  buildCommandScanSpecs(homeDir: string, cwd: string) {
    return [
      ...(cwd
        ? [
            {
              baseDir: cwd,
              segments: ['.claude', 'commands'],
              kind: 'markdown' as const,
            },
            {
              baseDir: cwd,
              segments: ['.claude', 'skills'],
              kind: 'skills' as const,
            },
          ]
        : []),
      {
        baseDir: homeDir,
        segments: ['.claude', 'commands'],
        kind: 'markdown',
      },
      {
        baseDir: homeDir,
        segments: ['.claude', 'skills'],
        kind: 'skills',
      },
      {
        baseDir: homeDir,
        segments: ['.agents', 'skills'],
        kind: 'skills',
      },
    ]
  },

  idFromPath: claudeIdFromPath,

  argvHint(argv: readonly string[]) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--resume', '-r', '--session-id'])
    return val && isValidSessionId(val) ? { sessionId: val } : null
  },

  async resolveById(sessionId, cwd, source, on, io, remoteLook) {
    if (!isValidSessionId(sessionId)) return null
    const encodedCwd = encodeClaudeCwd(cwd)
    const fileName = `${sessionId}.jsonl`
    const rel = `${allowedRootRelative('claude')}/${encodedCwd}/${fileName}`
    const abs = validateTranscriptPath('claude', rel, on, io)
    if (io.isLocal(on)) {
      if (abs) {
        const stat = lstatSync(abs, { throwIfNoEntry: false })
        if (stat?.isFile()) {
          return makeFileBinding('claude', sessionId, abs, source, on, io)
        }
      }
      const crossProject = await findUniqueEngineFile(
        'claude',
        fileName,
        2,
        on,
        io,
      )
      if (crossProject) {
        return makeFileBinding(
          'claude',
          sessionId,
          crossProject,
          source,
          on,
          io,
        )
      }
    } else if (on !== null) {
      const exactRemote = await findUniqueEngineFile(
        'claude',
        fileName,
        2,
        on,
        io,
        encodedCwd,
        remoteLook,
      )
      if (exactRemote) {
        return makeFileBinding('claude', sessionId, exactRemote, source, on, io)
      }
      const crossRemote = await findUniqueEngineFile(
        'claude',
        fileName,
        2,
        on,
        io,
        undefined,
        remoteLook,
      )
      if (crossRemote) {
        return makeFileBinding('claude', sessionId, crossRemote, source, on, io)
      }
    }
    return abs
      ? makeFileBinding('claude', sessionId, abs, source, on, io)
      : null
  },

  async collectIdentityClaims(ctx) {
    return collectLiveAndArgvClaims({
      phase: ctx.claimPhase,
      isLive: ctx.isLive,
      probePid: ctx.probePid,
      collectLive: async (pid) => {
        const pidBound = await resolveClaudePid(
          pid,
          ctx.on,
          ctx.io,
          ctx.remoteLook,
        )
        return pidBound
          ? {
              engine: 'claude',
              sessionId: pidBound.sessionId,
              tier: 'P2',
              source: 'live_pid_session',
              path: pidBound.path,
              binding: pidBound,
            }
          : null
      },
      collectArgv: async () => {
        const hint = claudeAdapter.argvHint?.(ctx.argv)
        if (!hint?.sessionId) return null
        const bound = await claudeAdapter.resolveById?.(
          hint.sessionId,
          ctx.cwd,
          'argv',
          ctx.on,
          ctx.io,
          ctx.remoteLook,
        )
        return bound
          ? {
              engine: 'claude',
              sessionId: bound.sessionId,
              tier: 'P4',
              source: 'launch_argv',
              path: bound.path,
              binding: bound,
            }
          : null
      },
    })
  },

  async resolveBinding(ctx) {
    return resolveAdapterClaimsBinding(claudeAdapter, ctx)
  },

  parseTranscript: parseClaudeTranscript,
  extractTitleFromHead: extractClaudeTitleFromHead,

  async listCandidates(ctx) {
    return listEngineFileCandidates({
      engine: 'claude',
      depth: 2,
      localFilter: (name) => name.endsWith('.jsonl'),
      remoteGlob: '*.jsonl',
      idFromPath: claudeIdFromPath,
      extractTitleFromHead: extractClaudeTitleFromHead,
      on: ctx.on,
      io: ctx.io,
      limit: ctx.limit,
    })
  },

  async runSideChatFirstTurn(host, ctx) {
    if (ctx.binding.kind !== 'file') {
      return sideChatFail(
        'side_question_unsupported',
        'Claude side chat requires a file session binding.',
      )
    }
    const machine = ctx.terminal.machine
    let copyId = randomUUID()
    if (copyId.toLowerCase() === ctx.binding.sessionId.toLowerCase()) {
      copyId = randomUUID()
    }
    const projectDir =
      machine === null
        ? path.dirname(ctx.binding.path)
        : path.posix.dirname(ctx.binding.path)
    const claudeConfigDir = localEnvVar(machine, 'CLAUDE_CONFIG_DIR')
    const cleanup: SideChatCleanupRecord = {
      kind: 'claude',
      id: copyId,
      parentSessionId: ctx.binding.sessionId,
      machine,
      projectDir,
      ...(claudeConfigDir ? { claudeConfigDir } : {}),
      sinceMs: Date.now(),
    }
    const release = host.trackCleanup(cleanup)
    let handOffLateSettle = false
    try {
      const headText = await host.readTextFile(
        machine,
        ctx.binding.path,
        'head',
      )
      const cwd =
        (headText ? extractClaudeSessionCwd(headText) : null) ??
        ctx.terminal.foreground?.cwd ??
        ctx.terminal.cwd
      const res = await host.runCommand({
        machine,
        argv: buildClaudeForkArgv(ctx.binding.sessionId, copyId),
        cwd,
        env: buildClaudeEnv(claudeConfigDir),
        stdin: buildSideQuestionPrompt(ctx.question),
        timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
        signal: ctx.signal,
        onLateRemoteSettle: () => {
          void host.cleanupRecord(cleanup).finally(release)
        },
      })
      const parsed = parseClaudeOutput(res.stdout)
      const err = checkSideChatRunOutcome(res, parsed, 'Claude side question')
      if (err || !parsed.ok) {
        if (res.aborted && machine !== null) {
          handOffLateSettle = true
        } else {
          await host.cleanupRecord(cleanup)
        }
        return (
          err ??
          sideChatFail('side_question_failed', 'Claude side question failed.')
        )
      }
      const answer = clampSideAnswer(parsed.answer)
      const threadId = host.saveThread(ctx, {
        cwd,
        via: 'fork',
        copyId,
        cleanup,
        answer,
      })
      return { ok: true, answer, via: 'fork', thread: threadId }
    } finally {
      if (!handOffLateSettle) release()
    }
  },

  runSideChatFollowUp: (host, thread, question, deadlineMs, signal) =>
    runForkFollowUpTurn(
      host.runCommand,
      thread as typeof thread & { engine: 'claude' },
      question,
      deadlineMs,
      signal,
    ),
}
