/**
 * Reference vertical adapter for `vela` CLI sessions (daemon RPC + slash control).
 */

import type { HerdrSlashCommand } from '../../../../shared/herdr.ts'
import { getMainTranslator } from '../../../i18n.ts'
import { isValidVelaSessionId } from '../../parsers/normalize.ts'
import type { IdentityClaim } from '../../session-identity.ts'
import { runVelaFirstTurn, runVelaFollowUpTurn } from '../../side-chat-vela.ts'
import { listRemoteVelaCandidates } from '../../vela-remote.ts'
import {
  builtinCommand as builtin,
  commandScanSpec,
  extractArgvFlagValue,
  resolveAdapterClaimsBinding,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import { velaCapabilityDriver } from './driver.ts'
import {
  buildVelaLaunchArgv,
  buildVelaResumeArgv,
  prepareVelaLaunch,
} from './launch.ts'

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
  ...velaCapabilityDriver,
  capabilities: {
    liveStreamMode: 'osc-7599',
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

  buildLaunchArgv: buildVelaLaunchArgv,
  buildResumeArgv: buildVelaResumeArgv,
  prepareLaunch: prepareVelaLaunch,

  buildCommandScanSpecs(homeDir: string) {
    return [commandScanSpec(homeDir, ['.agents', 'skills'], 'skills')]
  },

  argvHint(argv: readonly string[]) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--session'])
    return val && isValidVelaSessionId(val) ? { sessionId: val } : null
  },

  async collectIdentityClaims(ctx) {
    const phase = ctx.claimPhase ?? 'all'
    if (phase === 'live') return []
    const hint = velaAdapter.argvHint?.(ctx.argv)
    if (!hint?.sessionId) return []
    const claim: IdentityClaim = {
      engine: 'vela',
      sessionId: hint.sessionId,
      tier: 'P4',
      source: 'launch_argv',
      binding: {
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: hint.sessionId,
        source: 'argv',
      },
    }
    return [claim]
  },

  async resolveBinding(ctx) {
    return resolveAdapterClaimsBinding(
      velaAdapter,
      ctx,
      'missing_vela_session_label',
    )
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
        message: getMainTranslator()('main.herdr.sideChat.velaRequiresBinding'),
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
