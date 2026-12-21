/**
 * Reference vertical adapter for `vela` CLI sessions (daemon RPC + slash control).
 */

import type { HerdrSlashCommand } from '../../../../shared/herdr.ts'
import { isValidVelaSessionId } from '../../parsers/normalize.ts'
import { runVelaFirstTurn, runVelaFollowUpTurn } from '../../side-chat-vela.ts'
import { listRemoteVelaCandidates } from '../../vela-remote.ts'
import { extractArgvFlagValue, makePendingBinding } from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'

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

const VELA_BUILTIN_COMMANDS: readonly HerdrSlashCommand[] = [
  builtin('compact', 'Manually compact the session context (optional focus)'),
  builtin(
    'dream',
    'Consolidate memory against recent conversations in an isolated model call',
  ),
  builtin('memory', 'List memories (/memory search <keywords>, /memory lint)'),
  builtin('tasks', "List this session's background tasks (/tasks stop <id>)"),
  builtin('bashes', "List this session's background tasks (/tasks stop <id>)"),
  builtin('name', 'Set the session name'),
  builtin('model', 'Select model (/model provider/id switches directly)'),
  builtin(
    'thinking',
    'Set reasoning thinking level (/thinking <level> switches directly)',
  ),
  builtin('new', 'Start a new session', true),
  builtin('resume', 'Resume a saved session', true),
  builtin('tree', 'Move to another point in the session tree', true),
  builtin('fork', 'Start a new session from before an earlier message', true),
  builtin('clone', 'Copy the current branch into a new session', true),
  builtin(
    'export',
    'Write the current branch as HTML (or .jsonl) [path]',
    true,
  ),
  builtin(
    'approve',
    'Review or resolve pending tool approvals (/approve [yes|no|cancel])',
    true,
  ),
  builtin('status', 'Show session overview', true),
  builtin('context', 'Show context window usage', true),
  builtin('usage', 'Show token usage and cost', true),
  builtin('skill', 'List skills (run one with /skill:<name>)', true),
  builtin('skills', 'List skills (run one with /skill:<name>)', true),
  builtin('extensions', 'Show loaded extensions', true),
  builtin('channel', 'Manage channels', true),
  builtin('hooks', 'Show registered hooks', true),
  builtin('hotkeys', 'Show keyboard shortcuts', true),
  builtin('login', 'Sign in to a provider or store its API key', true),
  builtin('logout', "Remove a provider's stored credential", true),
  builtin('update', 'Review an update for this installation', true),
  builtin('reconnect', 'Reconnect to the daemon, starting it if needed', true),
]

export const velaAdapter: HerdrEngineAdapter = {
  id: 'vela',
  capabilities: {
    liveStreamMode: 'daemon-rpc',
    modelControlMode: 'slash',
    supportsSideChat: true,
    supportsBypassPermissions: false,
    closesMention: false,
    supportsModes: false,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  builtinCommands: VELA_BUILTIN_COMMANDS,
  prefixDiscoveredSkills: true,

  buildLaunchArgv(firstMessage: string): string[] {
    const trimmed = firstMessage.trim()
    if (!trimmed) return ['vela']
    return trimmed.startsWith('-') && trimmed.length > 1
      ? ['vela', '--', trimmed]
      : ['vela', trimmed]
  },

  buildCommandScanSpecs(homeDir: string) {
    return [
      {
        baseDir: homeDir,
        segments: ['.agents', 'skills'],
        kind: 'skills',
      },
    ]
  },

  argvHint(argv: readonly string[]) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--session'])
    return val && isValidVelaSessionId(val) ? { sessionId: val } : null
  },

  async resolveBinding(ctx) {
    const hint = velaAdapter.argvHint?.(ctx.argv)
    if (hint?.sessionId) {
      return {
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: hint.sessionId,
        source: 'argv',
      }
    }
    if (ctx.isGuiLaunch && ctx.isLive) {
      return makePendingBinding('vela')
    }
    return {
      kind: 'unbound',
      engine: 'vela',
      reason: 'missing_vela_session_label',
    }
  },

  async listCandidates(ctx) {
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const capped = Math.min(ctx.limit, 50)
    if (ctx.io.isLocal(ctx.on)) {
      return ctx.listLocalVelaCandidates
        ? ctx.listLocalVelaCandidates(cwd, capped)
        : []
    }
    return ctx.on !== null
      ? listRemoteVelaCandidates(ctx.io, ctx.on, cwd, capped)
      : []
  },

  async runSideChatFirstTurn(host, ctx) {
    if (ctx.binding.kind !== 'vela-rpc') {
      return {
        ok: false,
        code: 'side_question_unsupported',
        message: 'Vela side chat requires a vela-rpc session binding.',
      }
    }
    const parentId = ctx.binding.sessionId
    return runVelaFirstTurn(
      {
        runCommand: host.runCommand,
        trackCleanup: (rec) => host.trackCleanup(rec),
        cleanupRecord: (rec) => host.cleanupRecord(rec),
        readTranscriptSummary: host.velaOpts.readTranscriptSummary,
        saveThread: (extra) => host.saveThread(ctx, extra),
      },
      {
        terminal: ctx.terminal,
        parentSessionId: parentId,
        question: ctx.question,
        deadlineMs: ctx.deadlineMs,
        signal: ctx.signal,
        agentDir: host.velaOpts.velaAgentDir,
      },
    )
  },

  async runSideChatFollowUp(host, thread, question, deadlineMs, signal) {
    return runVelaFollowUpTurn(
      host.runCommand,
      thread,
      question,
      deadlineMs,
      signal,
      {
        localAgentDir: host.velaOpts.velaAgentDir,
        readTranscriptSummary: host.velaOpts.readTranscriptSummary,
      },
    )
  },
}
