/**
 * Reference vertical adapter for `vela` CLI sessions (daemon RPC + slash control).
 */

import path from 'node:path'
import {
  evaluateVelaOngoing,
  readVelaSessionEvents,
} from '../../ongoing-detect-engines.ts'
import { isValidVelaSessionId } from '../../parsers/normalize.ts'
import { runVelaFirstTurn, runVelaFollowUpTurn } from '../../side-chat-vela.ts'
import { listRemoteVelaCandidates } from '../../vela-remote.ts'
import {
  builtinCommands,
  commandScanSpec,
  extractArgvFlagValue,
  resolveAdapterClaimsBinding,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import { velaCapabilityDriver } from './driver.ts'
import { velaModelDescriptor, velaScreenDescriptor } from './fallback-screen.ts'

const VELA_BUILTIN_COMMANDS = builtinCommands([
  ['compact', 'Manually compact the session context (optional focus)'],
  [
    'dream',
    'Consolidate memory against recent conversations in an isolated model call',
  ],
  ['memory', 'List memories (/memory search <keywords>, /memory lint)'],
  ['tasks', "List this session's background tasks (/tasks stop <id>)"],
  ['bashes', "List this session's background tasks (/tasks stop <id>)"],
  ['name', 'Set the session name'],
  ['model', 'Select model (/model provider/id switches directly)'],
  [
    'thinking',
    'Set reasoning thinking level (/thinking <level> switches directly)',
  ],
  ['new', 'Start a new session', true],
  ['resume', 'Resume a saved session', true],
  ['tree', 'Move to another point in the session tree', true],
  ['fork', 'Start a new session from before an earlier message', true],
  ['clone', 'Copy the current branch into a new session', true],
  ['export', 'Write the current branch as HTML (or .jsonl) [path]', true],
  [
    'approve',
    'Review or resolve pending tool approvals (/approve [yes|no|cancel])',
    true,
  ],
  ['status', 'Show session overview', true],
  ['context', 'Show context window usage', true],
  ['usage', 'Show token usage and cost', true],
  ['skill', 'List skills (run one with /skill:<name>)', true],
  ['skills', 'List skills (run one with /skill:<name>)', true],
  ['extensions', 'Show loaded extensions', true],
  ['channel', 'Manage channels', true],
  ['hooks', 'Show registered hooks', true],
  ['hotkeys', 'Show keyboard shortcuts', true],
  ['login', 'Sign in to a provider or store its API key', true],
  ['logout', "Remove a provider's stored credential", true],
  ['update', 'Review an update for this installation', true],
  ['reconnect', 'Reconnect to the daemon, starting it if needed', true],
])

const isValidVelaAgentDir = (dir: unknown): boolean =>
  dir === undefined ||
  (typeof dir === 'string' &&
    Boolean(dir.trim()) &&
    !dir.includes('\0') &&
    path.isAbsolute(dir.trim()))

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
  screen: velaScreenDescriptor,
  model: velaModelDescriptor,
  ongoing: {
    evaluate(host) {
      const sessionId =
        host.binding?.kind === 'vela-rpc' ? host.binding.sessionId : undefined
      const events =
        sessionId && host.velaAgentDir
          ? readVelaSessionEvents(host.velaAgentDir, sessionId)
          : []
      return evaluateVelaOngoing({
        events,
        terminal: host.terminal,
        nowMs: host.nowMs,
      })
    },
  },
  builtinCommands: VELA_BUILTIN_COMMANDS,
  prefixDiscoveredSkills: true,
  buildLaunchArgv: (msg) => {
    const trimmed = msg.trim()
    if (!trimmed) return ['vela']
    return trimmed.startsWith('-') && trimmed.length > 1
      ? ['vela', '--', trimmed]
      : ['vela', trimmed]
  },
  buildResumeArgv: ({ sessionId }) => ['vela', '--session', sessionId],
  buildCommandScanSpecs: (homeDir) => [
    commandScanSpec(homeDir, ['.agents', 'skills'], 'skills'),
  ],

  argvHint(argv) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--session'])
    return val && isValidVelaSessionId(val) ? { sessionId: val } : null
  },

  async collectIdentityClaims(ctx) {
    if ((ctx.claimPhase ?? 'all') === 'live') return []
    const hint = velaAdapter.argvHint?.(ctx.argv)
    return hint?.sessionId
      ? [
          {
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
          },
        ]
      : []
  },

  resolveBinding: (ctx) =>
    resolveAdapterClaimsBinding(velaAdapter, ctx, 'missing_vela_session_label'),

  async listCandidates(ctx) {
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const capped = Math.min(ctx.limit, 50)
    if (ctx.io.isLocal(ctx.on)) {
      return ctx.listLocalVelaCandidates?.(cwd, capped) ?? []
    }
    return ctx.on !== null
      ? listRemoteVelaCandidates(ctx.io, ctx.on, cwd, capped)
      : []
  },

  sideChatCleanup: {
    isValidRecord: (rec) =>
      typeof rec.id === 'string' &&
      typeof rec.parentSessionId === 'string' &&
      isValidVelaSessionId(rec.id) &&
      isValidVelaSessionId(rec.parentSessionId) &&
      rec.id.toLowerCase() !== rec.parentSessionId.toLowerCase() &&
      isValidVelaAgentDir(rec.agentDir),
    verifyOwnership(record) {
      if (record.kind !== 'vela') return { ok: false, reason: 'Kind mismatch.' }
      if (!isValidVelaSessionId(record.id)) {
        return {
          ok: false,
          reason: `Invalid vela side session id: ${record.id}`,
        }
      }
      if (!isValidVelaSessionId(record.parentSessionId)) {
        return {
          ok: false,
          reason: `Invalid vela parent session id: ${record.parentSessionId}`,
        }
      }
      return isValidVelaAgentDir(record.agentDir)
        ? { ok: true }
        : { ok: false, reason: 'Invalid vela agentDir.' }
    },
    async executeCleanup(record, _proof, execFn, options) {
      if (record.kind !== 'vela') return false
      if (record.machine === null && options.deleteLocalVelaSideSession) {
        return options.deleteLocalVelaSideSession(
          record.id,
          record.parentSessionId,
        )
      }
      const agentDir =
        record.machine === null && record.agentDir?.trim()
          ? record.agentDir.trim()
          : undefined
      const res = await execFn({
        machine: record.machine,
        argv: [
          'vela',
          ...(agentDir ? ['--agent-dir', agentDir] : []),
          'sessions',
          'delete',
          record.id,
          '--parent',
          record.parentSessionId,
          '--json',
        ],
        ...(agentDir ? { env: { VELA_DIR: agentDir } } : {}),
        timeoutMs: 20_000,
      })
      return res.code === 0
    },
  },

  runSideChatFirstTurn: runVelaFirstTurn,
  runSideChatFollowUp: runVelaFollowUpTurn,
}
