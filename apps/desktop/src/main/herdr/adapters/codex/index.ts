/**
 * Vertical engine adapter for OpenAI Codex CLI (`codex`).
 */

import type { HerdrSlashCommand } from '../../../../shared/herdr.ts'
import {
  findCodexOpenSession,
  isStaleUncorroboratedCodexLaunch,
} from '../../codex-fd.ts'
import { CODEX_TERMINAL_HINT } from '../../model-catalog.ts'
import { parseCodexTranscript } from '../../parsers/codex.ts'
import {
  asRecord,
  extractTextContent,
  isValidPid,
  isValidSessionId,
} from '../../parsers/normalize.ts'
import type { SideChatCleanupRecord } from '../../side-chat-cleanup.ts'
import {
  buildCodexEnv,
  buildCodexForkArgv,
  buildSideQuestionPrompt,
  clampSideAnswer,
  parseCodexOutput,
} from '../../side-chat-engines.ts'
import {
  checkSideChatRunOutcome,
  localEnvVar,
  runForkFollowUpTurn,
  sideChatFail,
} from '../../side-chat-io.ts'
import {
  extractArgvFlagValue,
  findUniqueEngineFile,
  jsonlStem,
  listEngineFileCandidates,
  makeFileBinding,
  makePendingBinding,
  summarizeCandidateTitle,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'

const CODEX_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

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

const CODEX_BUILTIN_COMMANDS: readonly HerdrSlashCommand[] = [
  builtin('compact', 'Compact conversation context to free up space'),
  builtin('clear', 'Clear conversation history and start fresh'),
  builtin('init', 'Initialize project AGENTS.md guide'),
  builtin('model', 'Switch or inspect active model'),
  builtin('permissions', 'Configure tool approval policy', true),
  builtin('plan', 'Switch to or inspect plan mode'),
  builtin('review', 'Review current repository changes'),
  builtin('resume', 'Resume a previous Codex session', true),
  builtin('status', 'Show session and model status'),
  builtin('mcp', 'Manage MCP server connections', true),
  builtin('skills', 'List available skills'),
  builtin('config', 'Open Codex configuration', true),
  builtin('login', 'Sign in to OpenAI account', true),
  builtin('logout', 'Sign out of OpenAI account', true),
  builtin('help', 'Show available Codex commands'),
]

function codexIdFromPath(filePath: string): string | null {
  const stem = jsonlStem(filePath)
  if (!stem) return null
  const uuid = CODEX_UUID_RE.exec(stem)?.[1]
  if (uuid) return uuid
  if (!stem.startsWith('rollout-')) return null
  const tail = stem.slice(stem.lastIndexOf('-') + 1)
  return isValidSessionId(tail) ? tail : null
}

function codexUserText(value: unknown): string {
  const plain = extractTextContent(value)
  if (plain) return plain
  if (!Array.isArray(value)) return ''
  return value
    .map((item) => {
      const rec = asRecord(item)
      return rec &&
        typeof rec.text === 'string' &&
        (rec.type === 'input_text' || rec.type === 'text')
        ? rec.text
        : ''
    })
    .filter((t) => t && !t.trimStart().startsWith('<environment_context>'))
    .join(' ')
}

function extractCodexTitleFromHead(headText: string): string | undefined {
  for (const line of headText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (!rec) continue
    const payload = asRecord(rec.payload)
    let candidate = ''
    if (rec.type === 'event_msg' && payload?.type === 'user_message') {
      candidate = codexUserText(payload.message)
    } else if (
      rec.type === 'response_item' &&
      payload?.type === 'message' &&
      payload.role === 'user'
    ) {
      candidate = codexUserText(payload.content)
    }
    const title = summarizeCandidateTitle(candidate)
    if (title) return title
  }
  return undefined
}

export const codexAdapter: HerdrEngineAdapter = {
  id: 'codex',
  capabilities: {
    liveStreamMode: 'jsonl-plus-hook',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-bypass-approvals-and-sandbox',
    closesMention: true,
    supportsModes: true,
    supportsModelSwitch: false,
    supportsEffortSwitch: false,
    unsupportedModelHint: CODEX_TERMINAL_HINT,
  },
  builtinCommands: CODEX_BUILTIN_COMMANDS,

  buildLaunchArgv(firstMessage: string): string[] {
    const trimmed = firstMessage.trim()
    return trimmed ? ['codex', '--', trimmed] : ['codex']
  },

  buildCommandScanSpecs(homeDir: string) {
    return [
      {
        baseDir: homeDir,
        segments: ['.codex', 'skills'],
        kind: 'skills',
      },
      {
        baseDir: homeDir,
        segments: ['.agents', 'skills'],
        kind: 'skills',
      },
    ]
  },

  idFromPath: codexIdFromPath,

  argvHint(argv: readonly string[]) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--resume', '-r'])
    if (val && isValidSessionId(val)) return { sessionId: val }
    const idx = argv.indexOf('resume', 1)
    const next = idx >= 1 ? argv[idx + 1] : undefined
    return next && !next.startsWith('-') && isValidSessionId(next)
      ? { sessionId: next }
      : null
  },

  async resolveById(sessionId, _cwd, source, on, io) {
    if (!isValidSessionId(sessionId)) return null
    const found = await findUniqueEngineFile(
      'codex',
      `-${sessionId}.jsonl`,
      4,
      on,
      io,
    )
    return found
      ? makeFileBinding('codex', sessionId, found, source, on, io)
      : null
  },

  async resolveBinding(ctx) {
    if (isValidPid(ctx.probePid)) {
      const open = await findCodexOpenSession({
        pid: ctx.probePid,
        on: ctx.on,
        io: ctx.io,
      })
      if (open?.kind === 'rollout') {
        if (
          !isStaleUncorroboratedCodexLaunch({
            open,
            isGuiLaunch: ctx.isGuiLaunch,
            createdMs: ctx.terminal.created_ms,
            argv: ctx.argv,
            local: ctx.io.isLocal(ctx.on),
          })
        ) {
          const abs = validateTranscriptPath('codex', open.path, ctx.on, ctx.io)
          if (abs) {
            return makeFileBinding(
              'codex',
              open.sessionId,
              abs,
              'pid',
              ctx.on,
              ctx.io,
            )
          }
        }
      } else if (open?.kind === 'lock') {
        const bound = await codexAdapter.resolveById?.(
          open.sessionId,
          ctx.cwd,
          'lock',
          ctx.on,
          ctx.io,
        )
        if (bound) return bound
        if (ctx.isLive) return makePendingBinding('codex', open.sessionId)
      }
    }

    const hint = codexAdapter.argvHint?.(ctx.argv)
    if (hint?.sessionId) {
      const bound = await codexAdapter.resolveById?.(
        hint.sessionId,
        ctx.cwd,
        'argv',
        ctx.on,
        ctx.io,
      )
      if (bound) return bound
      if (ctx.isLive) return makePendingBinding('codex', hint.sessionId)
    }

    if (ctx.isGuiLaunch && ctx.isLive) {
      return makePendingBinding('codex')
    }
    return { kind: 'unbound', engine: 'codex', reason: 'no_session_proof' }
  },

  parseTranscript: parseCodexTranscript,
  extractTitleFromHead: extractCodexTitleFromHead,

  async listCandidates(ctx) {
    return listEngineFileCandidates({
      engine: 'codex',
      depth: 4,
      localFilter: (name) => name.endsWith('.jsonl'),
      remoteGlob: '*.jsonl',
      idFromPath: codexIdFromPath,
      extractTitleFromHead: extractCodexTitleFromHead,
      on: ctx.on,
      io: ctx.io,
      limit: ctx.limit,
    })
  },

  async runSideChatFirstTurn(host, ctx) {
    if (ctx.binding.kind !== 'file') {
      return sideChatFail(
        'side_question_unsupported',
        'Codex side chat requires a file session binding.',
      )
    }
    const machine = ctx.terminal.machine
    const codexHome = localEnvVar(machine, 'CODEX_HOME')
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    const sinceMs = Date.now()
    const makeCleanup = (id: string): SideChatCleanupRecord => ({
      kind: 'codex',
      id,
      parentSessionId: ctx.binding.sessionId,
      machine,
      ...(codexHome ? { codexHome } : {}),
      sinceMs,
    })

    const res = await host.runCommand({
      machine,
      argv: buildCodexForkArgv(ctx.binding.sessionId),
      cwd,
      env: buildCodexEnv(codexHome),
      stdin: buildSideQuestionPrompt(ctx.question),
      timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
      signal: ctx.signal,
      onLateRemoteSettle: (lateStdout) => {
        const late = parseCodexOutput(lateStdout, ctx.binding.sessionId)
        if (late.threadId) {
          const rec = makeCleanup(late.threadId)
          const rel = host.trackCleanup(rec)
          void host.cleanupRecord(rec).finally(rel)
        }
      },
    })

    const parsed = parseCodexOutput(res.stdout, ctx.binding.sessionId)
    const cleanup = parsed.threadId ? makeCleanup(parsed.threadId) : null
    const rel = cleanup ? host.trackCleanup(cleanup) : null
    try {
      const err = checkSideChatRunOutcome(res, parsed, 'Codex side question')
      if (err || !parsed.ok) {
        await host.cleanupRecord(cleanup)
        return (
          err ??
          sideChatFail('side_question_failed', 'Codex side question failed.')
        )
      }
      const answer = clampSideAnswer(parsed.answer)
      const threadId = parsed.threadId
        ? host.saveThread(ctx, {
            cwd,
            via: 'fork',
            copyId: parsed.threadId,
            cleanup,
            answer,
          })
        : null
      return { ok: true, answer, via: 'fork', thread: threadId }
    } finally {
      rel?.()
    }
  },

  async runSideChatFollowUp(host, thread, question, deadlineMs, signal) {
    return runForkFollowUpTurn(
      host.runCommand,
      thread as typeof thread & { engine: 'codex' },
      question,
      deadlineMs,
      signal,
    )
  },
}
