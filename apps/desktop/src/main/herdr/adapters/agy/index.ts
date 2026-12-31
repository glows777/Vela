/**
 * Vertical engine adapter for Antigravity (`agy`).
 */

import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { findAgyPresenceLock } from '../../agy-lock.ts'
import {
  createAgyOngoingFoldState,
  evaluateAgyOngoing,
  foldAgyOngoingLine,
  parseAgyScreenCrons,
} from '../../ongoing-detect-engines.ts'
import { parseAgyTranscript } from '../../parsers/agy.ts'
import {
  allowedRootRelative,
  isValidSessionId,
  UUID_RE,
} from '../../parsers/normalize.ts'
import type { FileSessionBinding, TranscriptIO } from '../../parsers/types.ts'
import { isStrictlyInside } from '../../safe-fs.ts'
import { runAgyFirstTurn, runAgyFollowUpTurn } from '../../side-chat-agy.ts'
import {
  removeCleanupTargets,
  verifyLocalCleanupPaths,
} from '../../side-chat-engines.ts'
import {
  boundTranscriptPath,
  builtinCommands,
  collectLiveAndArgvClaims,
  commandScanSpec,
  extractArgvFlagValue,
  fileIdentityClaim,
  makeFileBinding,
  makeFileCandidateLister,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import { agyCapabilityDriver } from './driver.ts'
import { agyModelDescriptor, agyScreenDescriptor } from './fallback-picker.ts'

const AGY_LOG_SUFFIX = '.system_generated/logs/transcript.jsonl'
const MAX_AGY_ANCESTOR_DEPTH = 32
const AGY_PROJECT_ROOTS = ['.agents', '_agents', '.agent', '_agent'] as const

function tryRealpath(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

function collectAgyProjectAncestors(cwd: string, homeDir: string): string[] {
  if (!cwd || cwd.includes('\0') || !isAbsolute(cwd)) return []
  const start = resolve(cwd)
  const resolvedHome =
    homeDir && !homeDir.includes('\0') && isAbsolute(homeDir)
      ? resolve(homeDir)
      : ''
  const realHome = resolvedHome ? tryRealpath(resolvedHome) : ''
  const realStart = tryRealpath(start)
  if (resolvedHome && (start === resolvedHome || realStart === realHome)) {
    return []
  }
  const startedInsideHome =
    Boolean(resolvedHome) &&
    (isStrictlyInside(resolvedHome, start) ||
      isStrictlyInside(realHome, realStart))

  const chain: string[] = []
  let current = start
  for (let depth = 0; depth < MAX_AGY_ANCESTOR_DEPTH; depth++) {
    if (
      startedInsideHome &&
      (current === resolvedHome || tryRealpath(current) === realHome)
    ) {
      break
    }
    chain.push(current)
    const git = lstatSync(join(current, '.git'), { throwIfNoEntry: false })
    if (git && (git.isDirectory() || git.isFile())) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain
}

const AGY_BUILTIN_COMMANDS = builtinCommands([
  ['compact', 'Compact conversation context to free up space'],
  ['clear', 'Clear conversation history and start fresh'],
  ['model', 'Switch or inspect active model'],
  ['plan', 'Switch to or inspect plan mode'],
  ['resume', 'Resume a previous conversation', true],
  ['review', 'Review current repository changes'],
  ['status', 'Show session status'],
  ['skills', 'List available skills'],
  ['mcp', 'Manage MCP server connections', true],
  ['settings', 'Open Antigravity settings', true],
  ['login', 'Sign in to Antigravity', true],
  ['logout', 'Sign out of Antigravity', true],
  ['help', 'Show available Antigravity commands'],
])

export function buildAgyFileBinding(
  sessionId: string,
  source: FileSessionBinding['source'],
  on: string | null,
  io: TranscriptIO,
  overridePath?: string,
): FileSessionBinding | null {
  const defaultPath =
    io.isLocal(on) && io.agyDataDir
      ? join(io.agyDataDir, 'brain', sessionId, AGY_LOG_SUFFIX)
      : `${allowedRootRelative('agy')}/${sessionId}/${AGY_LOG_SUFFIX}`
  const compactAbs = validateTranscriptPath(
    'agy',
    overridePath ?? defaultPath,
    on,
    io,
  )
  if (!compactAbs) return null
  const fullAbs = validateTranscriptPath(
    'agy',
    posix.join(posix.dirname(compactAbs), 'transcript_full.jsonl'),
    on,
    io,
  )
  return {
    ...makeFileBinding('agy', sessionId, compactAbs, source, on, io),
    ...(fullAbs ? { fullPath: boundTranscriptPath(fullAbs, on, io) } : {}),
  }
}

export const agyAdapter: HerdrEngineAdapter = {
  ...agyCapabilityDriver,
  capabilities: {
    liveStreamMode: 'jsonl',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-skip-permissions',
    closesMention: false,
    supportsModes: true,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  screen: agyScreenDescriptor,
  model: agyModelDescriptor,
  ongoing: {
    async evaluate(host) {
      if (host.binding?.kind !== 'file') return null
      const state = host.scanFile(host.binding.path, {
        createState: createAgyOngoingFoldState,
        foldLine: foldAgyOngoingLine,
      })
      if (!state || state.crons.size === 0) return null
      const screenCheck = await host.readScreenCached(
        host.terminal.address,
        parseAgyScreenCrons,
        { count: 0, known: false },
      )
      return evaluateAgyOngoing(state, screenCheck, host.nowMs)
    },
  },
  builtinCommands: AGY_BUILTIN_COMMANDS,
  buildLaunchArgv: (msg) =>
    msg.trim() ? ['agy', `--prompt-interactive=${msg.trim()}`] : ['agy'],
  buildResumeArgv: ({ sessionId }) => ['agy', '--resume', sessionId],

  buildCommandScanSpecs(homeDir, cwd) {
    const specs: ReturnType<HerdrEngineAdapter['buildCommandScanSpecs']> = []
    for (const dir of collectAgyProjectAncestors(cwd, homeDir)) {
      for (const root of AGY_PROJECT_ROOTS) {
        specs.push(commandScanSpec(dir, [root, 'skills'], 'skills'))
      }
      for (const root of AGY_PROJECT_ROOTS) {
        specs.push(commandScanSpec(dir, [root, 'workflows'], 'markdown'))
      }
    }
    specs.push(
      commandScanSpec(homeDir, ['.gemini', 'config', 'skills'], 'skills'),
      commandScanSpec(
        homeDir,
        ['.gemini', 'config', 'global_workflows'],
        'markdown',
      ),
      commandScanSpec(homeDir, ['.gemini', 'config', 'workflows'], 'markdown'),
      commandScanSpec(homeDir, ['.gemini', 'skills'], 'skills'),
      commandScanSpec(homeDir, ['.agents', 'skills'], 'skills'),
    )
    return specs
  },

  argvHint(argv) {
    if (argv.length < 2) return null
    const val = extractArgvFlagValue(argv, ['--conversation', '--resume', '-r'])
    return val && isValidSessionId(val) ? { sessionId: val } : null
  },

  async resolveById(sessionId, _cwd, source, on, io) {
    return isValidSessionId(sessionId)
      ? buildAgyFileBinding(sessionId, source, on, io)
      : null
  },

  collectIdentityClaims: (ctx) =>
    collectLiveAndArgvClaims(agyAdapter, ctx, async (pid) => {
      const lock = await findAgyPresenceLock({
        pid,
        on: ctx.on,
        io: ctx.io,
        remoteLook: ctx.remoteLook,
      })
      if (!lock || !UUID_RE.test(lock.sessionId)) return null
      const compact = ctx.io.isLocal(ctx.on)
        ? join(lock.dataDir, 'brain', lock.sessionId, AGY_LOG_SUFFIX)
        : undefined
      const bound = buildAgyFileBinding(
        lock.sessionId,
        'lock',
        ctx.on,
        ctx.io,
        compact,
      )
      return bound ? fileIdentityClaim('P2', 'live_lock', bound) : null
    }),

  resolveBinding: (ctx) => resolveAdapterClaimsBinding(agyAdapter, ctx),
  parseTranscript: parseAgyTranscript,
  listCandidates: makeFileCandidateLister({
    engine: 'agy',
    depth: 4,
    localFilter: (name) => name === 'transcript.jsonl',
    remoteGlob: 'transcript.jsonl',
    driver: agyCapabilityDriver,
  }),

  sideChatCleanup: {
    requireUuid: true,
    isValidRecord: (rec) =>
      typeof rec.agyRoot === 'string' &&
      (rec.agyDataDir === undefined || typeof rec.agyDataDir === 'string'),
    verifyOwnership(record, options) {
      if (record.kind !== 'agy') return { ok: false, reason: 'Kind mismatch.' }
      if (record.machine !== null) {
        return record.agyRoot === '.gemini/antigravity-cli'
          ? {
              ok: true,
              targets: [`.gemini/antigravity-cli/brain/${record.id}`],
            }
          : { ok: false, reason: `Invalid remote agy root: ${record.agyRoot}` }
      }
      const home = resolve(options.homeDir ?? homedir())
      const expectedRoot = record.agyDataDir
        ? resolve(record.agyDataDir)
        : resolve(home, '.gemini', 'antigravity-cli')
      if (resolve(record.agyRoot) !== expectedRoot) {
        return {
          ok: false,
          reason: `Local agy root mismatch: ${record.agyRoot}`,
        }
      }
      const brainRoot = join(expectedRoot, 'brain')
      const brainDir = join(brainRoot, record.id)
      return verifyLocalCleanupPaths(
        brainRoot,
        [brainDir],
        record.sinceMs,
        [],
        `agy brain dir escapes root: ${brainDir}`,
      )
    },
    async executeCleanup(record, proof, execFn) {
      if (record.kind !== 'agy') return false
      const brainTarget = proof.targets?.[0]
      if (!brainTarget) return false
      const agyEnv =
        record.machine === null && record.agyDataDir
          ? { ANTIGRAVITY_APP_DATA_DIR: record.agyDataDir }
          : undefined
      await execFn({
        machine: record.machine,
        argv: ['agy', 'conversations', 'clean', '-y', record.id],
        ...(agyEnv ? { env: agyEnv } : {}),
        timeoutMs: 20_000,
      }).catch(() => ({ code: null }))
      return removeCleanupTargets(record.machine, [brainTarget], execFn)
    },
  },

  runSideChatFirstTurn: runAgyFirstTurn,
  runSideChatFollowUp: runAgyFollowUpTurn,
}
