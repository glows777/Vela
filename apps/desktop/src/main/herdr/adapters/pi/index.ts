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
import type { IdentityClaim } from '../../session-identity.ts'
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
import { ADAPTER_CAPABILITIES } from '../capabilities.ts'
import {
  builtinCommand as builtin,
  extractArgvFlagValue,
  extractTitleFromJsonlHead,
  findUniqueEngineFile,
  isValidUuidStem,
  jsonlStem,
  listEngineFileCandidates,
  makeFileBinding,
  makePendingBinding,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import {
  buildPiLaunchArgv,
  buildPiResumeArgv,
  preparePiLaunch,
} from './launch.ts'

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

export function piIdFromPath(filePath: string): string | null {
  const stem = jsonlStem(filePath)
  if (!stem) return null
  const idx = stem.lastIndexOf('_')
  const id = idx >= 0 ? stem.slice(idx + 1) : stem
  return isValidUuidStem(id)
}

export function extractPiTitleFromHead(headText: string): string | undefined {
  return extractTitleFromJsonlHead(headText, (rec) => {
    if (rec.type === 'session_info' && typeof rec.name === 'string') {
      return rec.name
    }
    if (rec.type === 'message') {
      const msg = asRecord(rec.message)
      if (msg?.role === 'user') return extractTextContent(msg.content)
    }
    return undefined
  })
}

export const piAdapter: HerdrEngineAdapter = {
  id: 'pi',
  capabilities: ADAPTER_CAPABILITIES.pi,
  builtinCommands: PI_BUILTIN_COMMANDS,
  prefixDiscoveredSkills: true,

  buildLaunchArgv: buildPiLaunchArgv,
  buildResumeArgv: buildPiResumeArgv,
  prepareLaunch: preparePiLaunch,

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

  async resolveById(sessionId, cwd, source, on, io, remoteLook) {
    if (!isValidSessionId(sessionId)) return null
    const suffix = `_${sessionId}.jsonl`
    const found =
      (await findUniqueEngineFile(
        'pi',
        suffix,
        2,
        on,
        io,
        encodePiCwd(cwd),
        remoteLook,
        sessionId,
      )) ??
      (await findUniqueEngineFile(
        'pi',
        suffix,
        2,
        on,
        io,
        undefined,
        remoteLook,
        sessionId,
      ))
    return found
      ? makeFileBinding('pi', sessionId, found, source, on, io)
      : null
  },

  async collectIdentityClaims(ctx) {
    const phase = ctx.claimPhase ?? 'all'
    if (phase === 'live') return []
    const claims: IdentityClaim[] = []
    const hint = piAdapter.argvHint?.(ctx.argv)
    if (hint?.path) {
      const abs = validateTranscriptPath('pi', hint.path, ctx.on, ctx.io)
      const id = abs ? piIdFromPath(abs) : null
      if (abs && id) {
        const bound = makeFileBinding('pi', id, abs, 'argv', ctx.on, ctx.io)
        claims.push({
          engine: 'pi',
          sessionId: id,
          tier: 'P4',
          source: 'launch_argv',
          path: bound.path,
          binding: bound,
        })
      }
    } else if (hint?.sessionId) {
      const bound = await piAdapter.resolveById?.(
        hint.sessionId,
        ctx.cwd,
        'argv',
        ctx.on,
        ctx.io,
        ctx.remoteLook,
      )
      if (bound) {
        claims.push({
          engine: 'pi',
          sessionId: bound.sessionId,
          tier: 'P4',
          source: 'launch_argv',
          path: bound.path,
          binding: bound,
        })
      } else if (ctx.isLive) {
        claims.push({
          engine: 'pi',
          sessionId: hint.sessionId,
          tier: 'P4',
          source: 'launch_argv',
          pending: true,
          binding: makePendingBinding('pi', hint.sessionId),
        })
      }
    }
    return claims
  },

  async resolveBinding(ctx) {
    return resolveAdapterClaimsBinding(piAdapter, ctx)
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
