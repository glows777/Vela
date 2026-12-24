/**
 * Vertical engine adapter for OpenAI Codex CLI (`codex`).
 */

import {
  type HerdrSlashCommand,
  normalizeHerdrEngine,
  unwrapHerdrShellArgv,
} from '../../../../shared/herdr.ts'
import { parseCodexTranscript } from '../../parsers/codex.ts'
import {
  asRecord,
  extractTextContent,
  isValidPid,
  isValidSessionId,
} from '../../parsers/normalize.ts'
import type { BindingTerminal } from '../../parsers/types.ts'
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
import { ADAPTER_CAPABILITIES } from '../capabilities.ts'
import {
  extractArgvFlagValue,
  extractTitleFromJsonlHead,
  findUniqueEngineFile,
  jsonlStem,
  listEngineFileCandidates,
  makeFileBinding,
  makePendingBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import {
  findCodexOpenSession,
  isStaleUncorroboratedCodexLaunch,
} from './fallback-fd.ts'
import { buildCodexLaunchArgv, prepareCodexLaunch } from './launch.ts'

const CODEX_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: match OSC 7577 terminal.keep resume-command frames
const OSC_7577_RE = /\x1b\]7577;([^\x07\x1b]*)(?:\x07|\x1b\\|$)/g
const OSC_7577_META_SUFFIX_RE = /(?::(?:pid|time|mac)=[^:\s]*)+$/

function splitCommandTokens(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let hasToken = false

  for (const ch of command.trim()) {
    if (escaped) {
      current += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

const WRAPPER_SHELLS = new Set([
  'sh',
  'zsh',
  'bash',
  'dash',
  'ksh',
  'ash',
  'fish',
])
const SHELL_C_FLAG_RE = /^-[a-zA-Z]*c[a-zA-Z]*$/

function parseCodexResumeTokens(argv: readonly string[]): string | null {
  let unwrapped = unwrapHerdrShellArgv(argv)
  if (
    unwrapped.length === 3 &&
    SHELL_C_FLAG_RE.test(unwrapped[1] ?? '') &&
    WRAPPER_SHELLS.has(normalizeHerdrEngine(unwrapped[0]) ?? '')
  ) {
    const inner = splitCommandTokens(unwrapped[2] ?? '')
    unwrapped = inner[0] === 'exec' ? inner.slice(1) : inner
  }
  if (unwrapped.length < 2) return null
  if (normalizeHerdrEngine(unwrapped[0]) !== 'codex') return null
  const val = extractArgvFlagValue(unwrapped, ['--resume', '-r'])
  if (val && isValidSessionId(val)) return val
  for (let i = 1; i < unwrapped.length; i++) {
    const arg = unwrapped[i]!
    if (arg === '--') break
    if (arg === 'resume') {
      const next = unwrapped[i + 1]
      return next && !next.startsWith('-') && isValidSessionId(next)
        ? next
        : null
    }
  }
  return null
}

/**
 * Parses a `herdr-core` `OSC 7577` / `terminal.keep` resume-command payload
 * (e.g. `codex resume <uuid>` or `\x1b]7577;codex resume <uuid>:pid=...:mac=...\x07`).
 * Returns `null` for `clear`, non-Codex commands, `--last`, or arguments after `--`.
 */
export function parseCodexOsc7577ResumeCommand(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let payload = trimmed
  if (trimmed.includes('\x1b]7577;')) {
    let lastPayload: string | null = null
    OSC_7577_RE.lastIndex = 0
    for (
      let match = OSC_7577_RE.exec(trimmed);
      match;
      match = OSC_7577_RE.exec(trimmed)
    ) {
      lastPayload = match[1]?.trim() ?? ''
    }
    if (!lastPayload) return null
    payload = lastPayload
  }
  payload = payload.replace(OSC_7577_META_SUFFIX_RE, '').trim()
  if (!payload || payload === 'clear') return null
  if (payload.startsWith('cmd=')) payload = payload.slice(4).trim()
  const tokens = splitCommandTokens(payload)
  return parseCodexResumeTokens(tokens)
}

function extractCodexKeepResumeSessionId(
  terminal: BindingTerminal,
  argv: readonly string[],
): string | null {
  const recordExtras = terminal as BindingTerminal & {
    records?: Record<string, { msg?: unknown }>
    resumeCommand?: unknown
    resume_command?: unknown
  }
  const keepSources: unknown[] = [
    terminal.labels['herdr.resume'],
    terminal.labels['hc.resume'],
    terminal.labels['vela.keep_resume'],
    recordExtras.resumeCommand,
    recordExtras.resume_command,
    recordExtras.records?.['7577']?.msg,
  ]
  for (const src of keepSources) {
    if (typeof src !== 'string') continue
    const parsed = parseCodexOsc7577ResumeCommand(src)
    if (parsed) return parsed
  }
  return parseCodexResumeTokens(argv) ?? parseCodexResumeTokens(terminal.argv)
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
  return extractTitleFromJsonlHead(headText, (rec) => {
    const payload = asRecord(rec.payload)
    if (rec.type === 'event_msg' && payload?.type === 'user_message') {
      return codexUserText(payload.message)
    }
    if (
      rec.type === 'response_item' &&
      payload?.type === 'message' &&
      payload.role === 'user'
    ) {
      return codexUserText(payload.content)
    }
    return undefined
  })
}

export const codexAdapter: HerdrEngineAdapter = {
  id: 'codex',
  capabilities: ADAPTER_CAPABILITIES.codex,
  builtinCommands: CODEX_BUILTIN_COMMANDS,

  buildLaunchArgv: buildCodexLaunchArgv,
  prepareLaunch: prepareCodexLaunch,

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
    const sessionId = parseCodexResumeTokens(argv)
    return sessionId ? { sessionId } : null
  },

  async resolveById(sessionId, _cwd, source, on, io) {
    if (!isValidSessionId(sessionId)) return null
    const found =
      (await findUniqueEngineFile('codex', `-${sessionId}.jsonl`, 4, on, io)) ??
      (await findUniqueEngineFile('codex', `-${sessionId}_`, 4, on, io))
    return found
      ? makeFileBinding('codex', sessionId, found, source, on, io)
      : null
  },

  async resolveBinding(ctx) {
    const resolveFromOpenFd = async () => {
      if (!isValidPid(ctx.probePid)) return null
      const open = await findCodexOpenSession({
        pid: ctx.probePid,
        title: ctx.terminal.title,
        cwd: ctx.cwd,
        persistedSessionId: ctx.terminal.labels['vela.session']?.trim(),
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
            title: ctx.terminal.title,
            cwd: ctx.cwd,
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
      return null
    }

    const hasPersistedLabel = Boolean(
      ctx.terminal.labels['vela.session']?.trim(),
    )
    if (ctx.isLive && hasPersistedLabel) {
      const fdBound = await resolveFromOpenFd()
      if (fdBound) return fdBound
    }

    // Tier 1: OSC 7577 / terminal.keep resume command & explicit argv hints BEFORE codex-fd.ts fallback.
    const keepSessionId = extractCodexKeepResumeSessionId(
      ctx.terminal,
      ctx.argv,
    )
    if (keepSessionId) {
      const bound = await codexAdapter.resolveById?.(
        keepSessionId,
        ctx.cwd,
        'argv',
        ctx.on,
        ctx.io,
      )
      if (bound) return bound
      if (ctx.isLive) return makePendingBinding('codex', keepSessionId)
    }

    if (!ctx.isLive || !hasPersistedLabel) {
      const fdBound = await resolveFromOpenFd()
      if (fdBound) return fdBound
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
