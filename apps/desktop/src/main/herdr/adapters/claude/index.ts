/**
 * Vertical engine adapter for Claude Code (`claude`).
 */

import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import path, { join } from 'node:path'
import {
  createClaudeOngoingFoldState,
  evaluateClaudeOngoing,
  foldClaudeOngoingLine,
  shouldParseClaudeOngoingLine,
} from '../../ongoing-detect.ts'
import { parseClaudeTranscript } from '../../parsers/claude.ts'
import {
  allowedRootPath,
  allowedRootRelative,
  encodeClaudeCwd,
  isValidPid,
  isValidSessionId,
} from '../../parsers/normalize.ts'
import type { FileSessionBinding, TranscriptIO } from '../../parsers/types.ts'
import {
  lookupRemoteClaudeSession,
  parseClaudePidSessionJson,
  type RemoteMachineLook,
} from '../../remote-look.ts'
import {
  buildClaudeEnv,
  buildClaudeForkArgv,
  buildClaudeResumeArgv,
  extractClaudeSessionCwd,
  parseClaudeOutput,
  removeCleanupTargets,
  verifyLocalCleanupPaths,
} from '../../side-chat-engines.ts'
import {
  localEnvVar,
  runForkFirstTurn,
  runForkFollowUpTurn,
  type SideChatCleanupRecord,
  sideChatFail,
} from '../../side-chat-io.ts'
import {
  builtinCommands,
  collectLiveAndArgvClaims,
  commandScanSpec,
  extractArgvFlagValue,
  fileIdentityClaim,
  fileOngoingDriver,
  findUniqueEngineFile,
  makeFileBinding,
  makeFileCandidateLister,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import { claudeCapabilityDriver } from './driver.ts'
import {
  claudeModelDescriptor,
  claudeScreenDescriptor,
} from './fallback-picker.ts'

const MAX_META_BYTES = 64 * 1024
const REMOTE_CLAUDE_PROJECT_DIR_RE =
  /^\.claude\/projects\/(?!\.\.?$)[A-Za-z0-9._-]+$/

const CLAUDE_BUILTIN_COMMANDS = builtinCommands([
  ['compact', 'Compact conversation context to free up space'],
  ['clear', 'Clear conversation history and start fresh'],
  ['cost', 'Show token usage and session cost'],
  ['context', 'Inspect current context window usage'],
  ['doctor', 'Check Claude Code installation health', true],
  ['help', 'Show available Claude Code commands'],
  ['init', 'Initialize project CLAUDE.md guide'],
  ['login', 'Sign in or switch Anthropic account', true],
  ['logout', 'Sign out of Anthropic account', true],
  ['memory', 'View or edit CLAUDE.md memory files'],
  ['model', 'Switch or inspect active model'],
  ['effort', 'Set reasoning effort level'],
  ['permissions', 'View or edit tool permission rules', true],
  ['config', 'Open Claude Code configuration', true],
  ['resume', 'Resume a saved conversation', true],
  ['review', 'Request a code review of current changes'],
  ['plan', 'Switch to or inspect plan mode'],
  ['status', 'Show session, account, and connection status'],
  ['usage', 'Show current plan usage limits'],
  ['mcp', 'Manage MCP server connections', true],
  ['skills', 'List available skills'],
])

function claudeTranscriptTarget(
  io: TranscriptIO,
  on: string | null,
  encodedCwd: string,
  fileName: string,
): string {
  return io.isLocal(on) && io.claudeConfigDir
    ? join(
        allowedRootPath('claude', io.homeDir, undefined, undefined, {
          claudeConfigDir: io.claudeConfigDir,
        }),
        encodedCwd,
        fileName,
      )
    : `${allowedRootRelative('claude')}/${encodedCwd}/${fileName}`
}

async function resolveClaudePid(
  pid: number,
  on: string | null,
  io: TranscriptIO,
  remoteLook?: RemoteMachineLook,
): Promise<FileSessionBinding | null> {
  if (!isValidPid(pid)) return null
  let rec: { sessionId: string; cwd: string } | null = null
  if (!io.isLocal(on) && remoteLook) {
    const looked = lookupRemoteClaudeSession(remoteLook, pid)
    if (looked.hit) rec = looked.record
  } else {
    const rel = `.claude/sessions/${pid}.json`
    const text = io.isLocal(on)
      ? await io
          .readLocalFile(
            io.claudeConfigDir
              ? join(io.claudeConfigDir, 'sessions', `${pid}.json`)
              : join(io.homeDir, rel),
            MAX_META_BYTES,
          )
          .catch(() => null)
      : await io
          .readLines({ on, path: rel, offset: 1, limit: 200 })
          .then((res) => (res.last >= res.first ? res.text : null))
          .catch(() => null)
    rec = parseClaudePidSessionJson(text, pid, { allowWindowsAbs: true })
  }
  if (!rec) return null
  const abs = validateTranscriptPath(
    'claude',
    claudeTranscriptTarget(
      io,
      on,
      encodeClaudeCwd(rec.cwd),
      `${rec.sessionId}.jsonl`,
    ),
    on,
    io,
  )
  return abs
    ? makeFileBinding('claude', rec.sessionId, abs, 'pid', on, io)
    : null
}

export const claudeAdapter: HerdrEngineAdapter = {
  ...claudeCapabilityDriver,
  capabilities: {
    liveStreamMode: 'jsonl',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-skip-permissions',
    closesMention: true,
    supportsModes: true,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  screen: claudeScreenDescriptor,
  model: claudeModelDescriptor,
  ongoing: fileOngoingDriver(
    {
      createState: createClaudeOngoingFoldState,
      shouldParseLine: (raw, s) => shouldParseClaudeOngoingLine(raw, s.pending),
      foldLine: foldClaudeOngoingLine,
    },
    evaluateClaudeOngoing,
  ),
  builtinCommands: CLAUDE_BUILTIN_COMMANDS,
  buildLaunchArgv: (msg) =>
    msg.trim() ? ['claude', '--', msg.trim()] : ['claude'],
  buildResumeArgv: ({ sessionId }) => ['claude', '--resume', sessionId],
  buildCommandScanSpecs: (homeDir, cwd) => [
    ...(cwd
      ? [
          commandScanSpec(cwd, ['.claude', 'commands'], 'markdown'),
          commandScanSpec(cwd, ['.claude', 'skills'], 'skills'),
        ]
      : []),
    commandScanSpec(homeDir, ['.claude', 'commands'], 'markdown'),
    commandScanSpec(homeDir, ['.claude', 'skills'], 'skills'),
    commandScanSpec(homeDir, ['.agents', 'skills'], 'skills'),
  ],

  argvHint(argv) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--resume', '-r', '--session-id'])
    return val && isValidSessionId(val) ? { sessionId: val } : null
  },

  async resolveById(sessionId, cwd, source, on, io, remoteLook) {
    if (!isValidSessionId(sessionId)) return null
    const encodedCwd = encodeClaudeCwd(cwd)
    const fileName = `${sessionId}.jsonl`
    const abs = validateTranscriptPath(
      'claude',
      claudeTranscriptTarget(io, on, encodedCwd, fileName),
      on,
      io,
    )
    if (io.isLocal(on)) {
      if (abs && lstatSync(abs, { throwIfNoEntry: false })?.isFile()) {
        return makeFileBinding('claude', sessionId, abs, source, on, io)
      }
      const cross = await findUniqueEngineFile('claude', fileName, 2, on, io)
      if (cross)
        return makeFileBinding('claude', sessionId, cross, source, on, io)
    } else if (on !== null) {
      for (const subDir of [encodedCwd, undefined]) {
        const hit = await findUniqueEngineFile(
          'claude',
          fileName,
          2,
          on,
          io,
          subDir,
          remoteLook,
        )
        if (hit)
          return makeFileBinding('claude', sessionId, hit, source, on, io)
      }
    }
    return abs
      ? makeFileBinding('claude', sessionId, abs, source, on, io)
      : null
  },

  collectIdentityClaims: (ctx) =>
    collectLiveAndArgvClaims(claudeAdapter, ctx, async (pid) => {
      const bound = await resolveClaudePid(pid, ctx.on, ctx.io, ctx.remoteLook)
      return bound ? fileIdentityClaim('P2', 'live_pid_session', bound) : null
    }),

  resolveBinding: (ctx) => resolveAdapterClaimsBinding(claudeAdapter, ctx),
  parseTranscript: parseClaudeTranscript,
  listCandidates: makeFileCandidateLister({
    engine: 'claude',
    depth: 2,
    localFilter: (name) => name.endsWith('.jsonl'),
    remoteGlob: '*.jsonl',
    driver: claudeCapabilityDriver,
  }),

  sideChatCleanup: {
    requireUuid: true,
    isValidRecord: (rec) =>
      typeof rec.projectDir === 'string' &&
      (rec.claudeConfigDir === undefined ||
        typeof rec.claudeConfigDir === 'string'),
    verifyOwnership(record, options) {
      if (record.kind !== 'claude') {
        return { ok: false, reason: 'Kind mismatch.' }
      }
      if (record.machine !== null) {
        if (!REMOTE_CLAUDE_PROJECT_DIR_RE.test(record.projectDir)) {
          return {
            ok: false,
            reason: `Invalid remote Claude project dir: ${record.projectDir}`,
          }
        }
        return {
          ok: true,
          targets: [
            `${record.projectDir}/${record.id}`,
            `${record.projectDir}/${record.id}.jsonl`,
          ],
        }
      }
      const home = path.resolve(options.homeDir ?? homedir())
      const root = record.claudeConfigDir
        ? path.resolve(record.claudeConfigDir, 'projects')
        : allowedRootPath('claude', home)
      const projDir = path.resolve(record.projectDir)
      return verifyLocalCleanupPaths(
        root,
        [
          path.join(projDir, record.id),
          path.join(projDir, `${record.id}.jsonl`),
        ],
        record.sinceMs,
        [projDir],
        `Claude projectDir escapes allowed root: ${record.projectDir}`,
      )
    },
    async executeCleanup(record, proof, execFn) {
      const [siblingDir, jsonlFile] = proof.targets ?? []
      return siblingDir && jsonlFile
        ? removeCleanupTargets(
            record.machine,
            [siblingDir, jsonlFile],
            execFn,
            [true, false],
          )
        : false
    },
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
    const headText = await host.readTextFile(machine, ctx.binding.path, 'head')
    const cwd =
      (headText ? extractClaudeSessionCwd(headText) : null) ??
      ctx.terminal.foreground?.cwd ??
      ctx.terminal.cwd
    return runForkFirstTurn(host, {
      ctx,
      machine,
      fixedCopyId: copyId,
      preCleanup: cleanup,
      argv: buildClaudeForkArgv(ctx.binding.sessionId, copyId),
      cwd,
      env: buildClaudeEnv(claudeConfigDir),
      question: ctx.question,
      deadlineMs: ctx.deadlineMs,
      signal: ctx.signal,
      parseOutput: parseClaudeOutput,
      opName: 'Claude side question',
    })
  },

  runSideChatFollowUp: (host, thread, question, deadlineMs, signal) =>
    runForkFollowUpTurn(
      host.runCommand,
      thread,
      {
        argv: buildClaudeResumeArgv(thread.copyId),
        env: buildClaudeEnv(localEnvVar(thread.machine, 'CLAUDE_CONFIG_DIR')),
        parseOutput: parseClaudeOutput,
        opName: 'claude follow-up',
      },
      question,
      deadlineMs,
      signal,
    ),
}
