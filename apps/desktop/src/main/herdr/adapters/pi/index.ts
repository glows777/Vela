/**
 * Vertical engine adapter for `pi` coding agent sessions.
 */

import path from 'node:path'
import type { HerdrSlashCommand } from '../../../../shared/herdr.ts'
import {
  asRecord,
  encodePiCwd,
  extractTextContent,
  isValidSessionId,
} from '../../parsers/normalize.ts'
import { parsePiTranscript } from '../../parsers/pi.ts'
import type { SideChatCleanupRecord } from '../../side-chat-cleanup.ts'
import {
  buildPiEnv,
  buildPiForkArgv,
  buildSideQuestionPrompt,
  clampSideAnswer,
  parsePiOutput,
  resolvePiForkArg,
} from '../../side-chat-engines.ts'
import {
  checkSideChatRunOutcome,
  createPiScratchDir,
  findPiCopyFile,
  localEnvVar,
  runForkFollowUpTurn,
  sideChatFail,
} from '../../side-chat-io.ts'
import {
  extractArgvFlagValue,
  findUniqueEngineFile,
  isValidUuidStem,
  jsonlStem,
  listEngineFileCandidates,
  makeFileBinding,
  makePendingBinding,
  summarizeCandidateTitle,
  validateTranscriptPath,
} from '../shared.ts'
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

const PI_BUILTIN_COMMANDS: readonly HerdrSlashCommand[] = [
  builtin('compact', 'Compact conversation context to free up space'),
  builtin('clear', 'Clear conversation history and start fresh'),
  builtin('model', 'Switch or inspect active model'),
  builtin('thinking', 'Set reasoning thinking level'),
  builtin('tree', 'Browse and switch conversation branches', true),
  builtin('fork', 'Fork conversation from a previous message'),
  builtin('resume', 'Resume a saved pi session', true),
  builtin('settings', 'Open pi settings', true),
  builtin('login', 'Sign in to a model provider', true),
  builtin('logout', 'Manage stored provider credentials', true),
  builtin('skills', 'List loaded skills'),
  builtin('status', 'Show session overview'),
  builtin('help', 'Show available pi commands'),
]

function piIdFromPath(filePath: string): string | null {
  const stem = jsonlStem(filePath)
  if (!stem) return null
  const idx = stem.lastIndexOf('_')
  const id = idx >= 0 ? stem.slice(idx + 1) : stem
  return isValidUuidStem(id)
}

function extractPiTitleFromHead(headText: string): string | undefined {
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
    let candidate = ''
    if (rec.type === 'session_info' && typeof rec.name === 'string') {
      candidate = rec.name
    } else if (rec.type === 'message') {
      const msg = asRecord(rec.message)
      if (msg?.role === 'user') candidate = extractTextContent(msg.content)
    }
    const title = summarizeCandidateTitle(candidate)
    if (title) return title
  }
  return undefined
}

export const piAdapter: HerdrEngineAdapter = {
  id: 'pi',
  capabilities: {
    liveStreamMode: 'jsonl-plus-hook',
    modelControlMode: 'slash',
    supportsSideChat: true,
    supportsBypassPermissions: false,
    closesMention: false,
    supportsModes: false,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  builtinCommands: PI_BUILTIN_COMMANDS,
  prefixDiscoveredSkills: true,

  buildLaunchArgv(firstMessage: string): string[] {
    const trimmed = firstMessage.trim()
    return trimmed ? ['pi', '--', trimmed] : ['pi']
  },

  buildCommandScanSpecs(homeDir: string) {
    return [
      {
        baseDir: homeDir,
        segments: ['.pi', 'agent', 'prompts'],
        kind: 'markdown',
      },
      {
        baseDir: homeDir,
        segments: ['.agents', 'skills'],
        kind: 'skills',
      },
    ]
  },

  idFromPath: piIdFromPath,

  argvHint(argv: readonly string[]) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--session', '--session-id'])
    if (!val) return null
    if (val.endsWith('.jsonl') || val.includes('/')) return { path: val }
    return isValidSessionId(val) ? { sessionId: val } : null
  },

  async resolveById(sessionId, cwd, source, on, io) {
    if (!isValidSessionId(sessionId)) return null
    const suffix = `_${sessionId}.jsonl`
    const found =
      (await findUniqueEngineFile('pi', suffix, 2, on, io, encodePiCwd(cwd))) ??
      (await findUniqueEngineFile('pi', suffix, 2, on, io))
    return found
      ? makeFileBinding('pi', sessionId, found, source, on, io)
      : null
  },

  async resolveBinding(ctx) {
    const hint = piAdapter.argvHint?.(ctx.argv)
    if (hint?.path) {
      const abs = validateTranscriptPath('pi', hint.path, ctx.on, ctx.io)
      const id = abs ? piIdFromPath(abs) : null
      if (abs && id)
        return makeFileBinding('pi', id, abs, 'argv', ctx.on, ctx.io)
    } else if (hint?.sessionId) {
      const bound = await piAdapter.resolveById?.(
        hint.sessionId,
        ctx.cwd,
        'argv',
        ctx.on,
        ctx.io,
      )
      if (bound) return bound
      if (ctx.isLive) return makePendingBinding('pi', hint.sessionId)
    }
    if (ctx.isGuiLaunch && ctx.isLive) {
      return makePendingBinding('pi')
    }
    return { kind: 'unbound', engine: 'pi', reason: 'no_session_proof' }
  },

  parseTranscript: parsePiTranscript,
  extractTitleFromHead: extractPiTitleFromHead,

  async listCandidates(ctx) {
    return listEngineFileCandidates({
      engine: 'pi',
      depth: 2,
      localFilter: (name) => name.endsWith('.jsonl'),
      remoteGlob: '*.jsonl',
      idFromPath: piIdFromPath,
      extractTitleFromHead: extractPiTitleFromHead,
      on: ctx.on,
      io: ctx.io,
      limit: ctx.limit,
    })
  },

  async runSideChatFirstTurn(host, ctx) {
    if (ctx.binding.kind !== 'file') {
      return sideChatFail(
        'side_question_unsupported',
        'pi side chat requires a file session binding.',
      )
    }
    const machine = ctx.terminal.machine
    const scratchDir = await createPiScratchDir(
      host.client,
      machine,
      host.tmpDir,
    )
    if (!scratchDir) {
      return sideChatFail(
        'side_question_failed',
        'Could not create temporary scratch directory for pi side question.',
      )
    }
    const scratchId =
      machine === null
        ? path.basename(scratchDir)
        : path.posix.basename(scratchDir)
    const piAgentDir = localEnvVar(machine, 'PI_CODING_AGENT_DIR')
    const cleanup: SideChatCleanupRecord = {
      kind: 'pi',
      id: scratchId,
      parentSessionId: ctx.binding.sessionId,
      machine,
      scratchDir,
      sinceMs: Date.now(),
    }
    const release = host.trackCleanup(cleanup)
    let handOffLateSettle = false
    try {
      const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
      const forkArg = resolvePiForkArg(ctx.binding.path, machine !== null)
      const res = await host.runCommand({
        machine,
        argv: buildPiForkArgv(forkArg, scratchDir),
        cwd,
        env: buildPiEnv(piAgentDir),
        stdin: buildSideQuestionPrompt(ctx.question),
        timeoutMs: Math.max(1_000, ctx.deadlineMs - Date.now()),
        signal: ctx.signal,
        onLateRemoteSettle: () => {
          void host.cleanupRecord(cleanup).finally(release)
        },
      })
      const parsed = parsePiOutput(res.stdout)
      const err = checkSideChatRunOutcome(res, parsed, 'pi side question')
      if (err || !parsed.ok) {
        if (res.aborted && machine !== null) {
          handOffLateSettle = true
        } else {
          await host.cleanupRecord(cleanup)
        }
        return (
          err ??
          sideChatFail('side_question_failed', 'pi side question failed.')
        )
      }
      const answer = clampSideAnswer(parsed.answer)
      const copyFile = await findPiCopyFile(host.client, machine, scratchDir)
      if (!copyFile) {
        await host.cleanupRecord(cleanup)
        return { ok: true, answer, via: 'fork', thread: null }
      }
      const threadId = host.saveThread(ctx, {
        cwd,
        via: 'fork',
        copyId: scratchId,
        copyFile,
        scratchDir,
        cleanup,
        answer,
      })
      return { ok: true, answer, via: 'fork', thread: threadId }
    } finally {
      if (!handOffLateSettle) release()
    }
  },

  async runSideChatFollowUp(host, thread, question, deadlineMs, signal) {
    return runForkFollowUpTurn(
      host.runCommand,
      thread as typeof thread & { engine: 'pi' },
      question,
      deadlineMs,
      signal,
    )
  },
}
