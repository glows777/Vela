/**
 * Vertical engine adapter for `pi` coding agent sessions.
 */

import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createPiOngoingFoldState,
  evaluatePiOngoing,
  foldPiOngoingLine,
} from '../../ongoing-detect-engines.ts'
import { encodePiCwd, isValidSessionId } from '../../parsers/normalize.ts'
import { parsePiTranscript } from '../../parsers/pi.ts'
import {
  buildPiEnv,
  buildPiForkArgv,
  buildPiResumeArgv,
  parsePiOutput,
  removeCleanupTargets,
  resolvePiForkArg,
  verifyLocalCleanupPaths,
} from '../../side-chat-engines.ts'
import {
  type HerdrSideChatClient,
  localEnvVar,
  runForkFirstTurn,
  runForkFollowUpTurn,
  type SideChatCleanupRecord,
  sideChatFail,
} from '../../side-chat-io.ts'
import {
  builtinCommands,
  commandScanSpec,
  extractArgvFlagValue,
  fileIdentityClaim,
  fileOngoingDriver,
  findUniqueEngineFile,
  makeFileBinding,
  makeFileCandidateLister,
  pendingIdentityClaim,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import { piCapabilityDriver } from './driver.ts'
import { piModelDescriptor, piScreenDescriptor } from './fallback-screen.ts'

const PI_SCRATCH_NAME_RE = /^vela-side-[A-Za-z0-9._-]+$/
const REMOTE_PI_SCRATCH_RE = /^\/tmp\/vela-side-[A-Za-z0-9._-]+$/

async function createPiScratchDir(
  client: HerdrSideChatClient,
  machine: string | null,
  tmpDir: string,
): Promise<string | null> {
  if (machine === null) return mkdtempSync(path.join(tmpDir, 'vela-side-'))
  const res = await client
    .machineExec({
      on: machine,
      argv: ['mktemp', '-d', '/tmp/vela-side-XXXXXX'],
      timeout: 10,
    })
    .catch(() => null)
  const dir = res?.code === 0 ? res.stdout.trim() : ''
  return REMOTE_PI_SCRATCH_RE.test(dir) ? dir : null
}

async function findPiCopyFile(
  client: HerdrSideChatClient,
  machine: string | null,
  scratchDir: string,
): Promise<string | null> {
  if (machine === null) {
    try {
      const hit = readdirSync(scratchDir).find((n) => n.endsWith('.jsonl'))
      return hit ? path.join(scratchDir, hit) : null
    } catch {
      return null
    }
  }
  const res = await client
    .machineExec({
      on: machine,
      argv: ['ls', '-1', '--', scratchDir],
      timeout: 10,
    })
    .catch(() => null)
  const hit =
    res?.code === 0
      ? res.stdout
          .split('\n')
          .map((l) => l.trim())
          .find((n) => n.endsWith('.jsonl') && !n.includes('/'))
      : undefined
  return hit ? `${scratchDir}/${hit}` : null
}

const PI_BUILTIN_COMMANDS = builtinCommands([
  ['compact', 'Compact conversation context to free up space'],
  ['clear', 'Clear conversation history and start fresh'],
  ['model', 'Switch or inspect active model'],
  ['thinking', 'Set reasoning thinking level'],
  ['tree', 'Browse and switch conversation branches', true],
  ['fork', 'Fork conversation from a previous message'],
  ['resume', 'Resume a saved pi session', true],
  ['settings', 'Open pi settings', true],
  ['login', 'Sign in to a model provider', true],
  ['logout', 'Manage stored provider credentials', true],
  ['skills', 'List loaded skills'],
  ['status', 'Show session overview'],
  ['help', 'Show available pi commands'],
])

export const piAdapter: HerdrEngineAdapter = {
  ...piCapabilityDriver,
  capabilities: {
    liveStreamMode: 'osc-7599',
    modelControlMode: 'slash',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    closesMention: false,
    supportsModes: false,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  screen: piScreenDescriptor,
  model: piModelDescriptor,
  ongoing: fileOngoingDriver(
    { createState: createPiOngoingFoldState, foldLine: foldPiOngoingLine },
    evaluatePiOngoing,
  ),
  builtinCommands: PI_BUILTIN_COMMANDS,
  prefixDiscoveredSkills: true,
  buildLaunchArgv: (msg) => (msg.trim() ? ['pi', '--', msg.trim()] : ['pi']),
  buildResumeArgv: ({ sessionId, path: p }) => [
    'pi',
    '--session',
    p?.trim() || sessionId,
  ],
  buildCommandScanSpecs: (homeDir) => [
    commandScanSpec(homeDir, ['.pi', 'agent', 'prompts'], 'markdown'),
    commandScanSpec(homeDir, ['.agents', 'skills'], 'skills'),
  ],

  argvHint(argv) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--session', '--session-id'])
    if (!val) return null
    if (val.endsWith('.jsonl') || val.includes('/')) return { path: val }
    return isValidSessionId(val) ? { sessionId: val } : null
  },

  async resolveById(sessionId, cwd, source, on, io, remoteLook) {
    if (!isValidSessionId(sessionId)) return null
    const suffix = `_${sessionId}.jsonl`
    for (const subDir of [encodePiCwd(cwd), undefined]) {
      const found = await findUniqueEngineFile(
        'pi',
        suffix,
        2,
        on,
        io,
        subDir,
        remoteLook,
        sessionId,
      )
      if (found) return makeFileBinding('pi', sessionId, found, source, on, io)
    }
    return null
  },

  async collectIdentityClaims(ctx) {
    if ((ctx.claimPhase ?? 'all') === 'live') return []
    const hint = piAdapter.argvHint?.(ctx.argv)
    if (hint?.path) {
      const abs = validateTranscriptPath('pi', hint.path, ctx.on, ctx.io)
      const id = abs ? piCapabilityDriver.transcript.idFromPath!(abs) : null
      return abs && id
        ? [
            fileIdentityClaim(
              'P4',
              'launch_argv',
              makeFileBinding('pi', id, abs, 'argv', ctx.on, ctx.io),
            ),
          ]
        : []
    }
    if (hint?.sessionId) {
      const bound = await piAdapter.resolveById?.(
        hint.sessionId,
        ctx.cwd,
        'argv',
        ctx.on,
        ctx.io,
        ctx.remoteLook,
      )
      if (bound) return [fileIdentityClaim('P4', 'launch_argv', bound)]
      if (ctx.isLive) {
        return [pendingIdentityClaim('pi', hint.sessionId, 'P4', 'launch_argv')]
      }
    }
    return []
  },

  resolveBinding: (ctx) => resolveAdapterClaimsBinding(piAdapter, ctx),
  parseTranscript: parsePiTranscript,
  listCandidates: makeFileCandidateLister({
    engine: 'pi',
    depth: 2,
    localFilter: (name) => name.endsWith('.jsonl'),
    remoteGlob: '*.jsonl',
    driver: piCapabilityDriver,
  }),

  sideChatCleanup: {
    isValidRecord: (rec) => typeof rec.scratchDir === 'string',
    verifyOwnership(record, options) {
      if (record.kind !== 'pi') return { ok: false, reason: 'Kind mismatch.' }
      if (!PI_SCRATCH_NAME_RE.test(record.id)) {
        return { ok: false, reason: `Invalid pi scratch id: ${record.id}` }
      }
      if (record.machine !== null) {
        return REMOTE_PI_SCRATCH_RE.test(record.scratchDir) &&
          path.posix.basename(record.scratchDir) === record.id
          ? { ok: true, targets: [record.scratchDir] }
          : {
              ok: false,
              reason: `Invalid remote pi scratch dir: ${record.scratchDir}`,
            }
      }
      const baseTmp = path.resolve(options.tmpDir ?? tmpdir())
      const resolvedScratch = path.resolve(record.scratchDir)
      if (path.basename(resolvedScratch) !== record.id) {
        return {
          ok: false,
          reason: `Local pi scratch dir escapes tmpdir: ${record.scratchDir}`,
        }
      }
      return verifyLocalCleanupPaths(
        baseTmp,
        [resolvedScratch],
        record.sinceMs,
        [],
        `Local pi scratch dir escapes tmpdir: ${record.scratchDir}`,
      )
    },
    async executeCleanup(record, proof, execFn) {
      const target = proof.targets?.[0]
      return target
        ? removeCleanupTargets(record.machine, [target], execFn)
        : false
    },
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
    const cleanup: SideChatCleanupRecord = {
      kind: 'pi',
      id: scratchId,
      parentSessionId: ctx.binding.sessionId,
      machine,
      scratchDir,
      sinceMs: Date.now(),
    }
    const cwd = ctx.terminal.foreground?.cwd || ctx.terminal.cwd
    return runForkFirstTurn(host, {
      machine,
      preCleanup: cleanup,
      argv: buildPiForkArgv(
        resolvePiForkArg(ctx.binding.path, machine !== null),
        scratchDir,
      ),
      cwd,
      env: buildPiEnv(localEnvVar(machine, 'PI_CODING_AGENT_DIR')),
      question: ctx.question,
      deadlineMs: ctx.deadlineMs,
      signal: ctx.signal,
      parseOutput: parsePiOutput,
      opName: 'pi side question',
      onSuccess: async (answer) => {
        const copyFile = await findPiCopyFile(host.client, machine, scratchDir)
        if (!copyFile) {
          await host.cleanupRecord(cleanup)
          return { ok: true, answer, via: 'fork', thread: null }
        }
        return {
          ok: true,
          answer,
          via: 'fork',
          thread: host.saveThread(ctx, {
            cwd,
            via: 'fork',
            copyId: scratchId,
            copyFile,
            scratchDir,
            cleanup,
            answer,
          }),
        }
      },
    })
  },

  async runSideChatFollowUp(host, thread, question, deadlineMs, signal) {
    if (!thread.copyFile || !thread.scratchDir) {
      return sideChatFail(
        'side_question_gone',
        'That pi side conversation is no longer available.',
      )
    }
    return runForkFollowUpTurn(
      host.runCommand,
      thread,
      {
        argv: buildPiResumeArgv(thread.copyFile, thread.scratchDir),
        env: buildPiEnv(localEnvVar(thread.machine, 'PI_CODING_AGENT_DIR')),
        parseOutput: parsePiOutput,
        opName: 'pi follow-up',
      },
      question,
      deadlineMs,
      signal,
    )
  },
}
