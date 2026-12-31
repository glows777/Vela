/**
 * Vertical engine adapter for OpenAI Codex CLI (`codex`).
 */

import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  extractCodexResumeIdFromArgv,
  parseHerdrSessionLabel,
  toStaticResumeTarget,
} from '../../../../shared/herdr-resume.ts'
import { stripAnsi } from '../../ansi.ts'
import { isExcludedCodexLeftSession } from '../../codex-left-session.ts'
import {
  createCodexOngoingFoldState,
  evaluateCodexOngoing,
  foldCodexOngoingLine,
  readCodexGoalFromSqlite,
  resolveCodexHomeFromRollout,
} from '../../ongoing-detect-engines.ts'
import { parseCodexTranscript } from '../../parsers/codex.ts'
import {
  allowedRootPath,
  isValidPid,
  isValidSessionId,
} from '../../parsers/normalize.ts'
import {
  extractOsc7577Claim,
  type IdentityClaim,
} from '../../session-identity.ts'
import {
  buildCodexEnv,
  buildCodexForkArgv,
  buildCodexResumeArgv,
  parseCodexOutput,
  verifyLocalCleanupPaths,
} from '../../side-chat-engines.ts'
import {
  localEnvVar,
  runForkFirstTurn,
  runForkFollowUpTurn,
  sideChatFail,
} from '../../side-chat-io.ts'
import { isTranscriptFilePath } from '../../transcript-store/addressing.ts'
import {
  builtinCommands,
  commandScanSpec,
  fileIdentityClaim,
  findUniqueEngineFile,
  makeFileBinding,
  makeFileCandidateLister,
  pendingIdentityClaim,
  resolveAdapterClaimsBinding,
  validateTranscriptPath,
} from '../shared.ts'
import type { HerdrEngineAdapter } from '../types.ts'
import { codexCapabilityDriver } from './driver.ts'
import {
  findCodexOpenSession,
  isStaleUncorroboratedCodexLaunch,
} from './fallback-fd.ts'
import {
  codexModelDescriptor,
  codexScreenDescriptor,
} from './fallback-picker.ts'

const EXACT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODEX_SCREEN_RESUME_LINE_RE =
  /^\s*codex(?:\.exe)?\s+resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/i
const CODEX_SCREEN_EXIT_BANNER_RE =
  /To\s+(?:continue\s+this\s+session|reconnect),\s*run:\s*codex(?:\.exe)?\s+resume\s+([0-9a-f\s-]{36,64})/gi

/** Extracts the session UUID from Codex CLI's normal-exit banner or standalone `codex resume <uuid>` line. */
export function extractCodexScreenResumeSessionId(raw: string): string | null {
  if (!raw) return null
  const clean = stripAnsi(raw, 'screen')
  let bannerId: string | null = null
  for (const match of clean.matchAll(CODEX_SCREEN_EXIT_BANNER_RE)) {
    const compact = match[1]!.replace(/\s+/g, '').slice(0, 36)
    if (EXACT_UUID_RE.test(compact)) bannerId = compact.toLowerCase()
  }
  if (bannerId) return bannerId
  const lines = clean.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = CODEX_SCREEN_RESUME_LINE_RE.exec(lines[i]!)
    if (match?.[1]) return match[1].toLowerCase()
  }
  return null
}

const CODEX_BUILTIN_COMMANDS = builtinCommands([
  ['compact', 'Compact conversation context to free up space'],
  ['clear', 'Clear conversation history and start fresh'],
  ['init', 'Initialize project AGENTS.md guide'],
  ['model', 'Switch or inspect active model'],
  ['permissions', 'Configure tool approval policy', true],
  ['plan', 'Switch to or inspect plan mode'],
  ['review', 'Review current repository changes'],
  ['resume', 'Resume a previous Codex session', true],
  ['status', 'Show session and model status'],
  ['mcp', 'Manage MCP server connections', true],
  ['skills', 'List available skills'],
  ['config', 'Open Codex configuration', true],
  ['login', 'Sign in to OpenAI account', true],
  ['logout', 'Sign out of OpenAI account', true],
  ['help', 'Show available Codex commands'],
])

function findLocalCodexRollout(
  sessionsRoot: string,
  id: string,
  sinceMs: number,
): string | null {
  const suffix = `-${id}.jsonl`
  const pad = (n: number) => String(n).padStart(2, '0')
  const dirs = new Set<string>([sessionsRoot])
  const addDateDir = (y: number, m: number, day: number) => {
    dirs.add(path.join(sessionsRoot, String(y), pad(m), pad(day)))
  }
  const nowMs = Date.now()
  for (const ms of [
    sinceMs,
    sinceMs - 86_400_000,
    sinceMs + 86_400_000,
    nowMs,
    nowMs - 86_400_000,
  ]) {
    const d = new Date(ms)
    addDateDir(d.getFullYear(), d.getMonth() + 1, d.getDate())
    addDateDir(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
  }
  const scanDir = (dir: string, depth: number): string | null => {
    try {
      for (const e of readdirSync(dir, {
        withFileTypes: true,
        encoding: 'utf8',
      })) {
        if (e.isSymbolicLink()) continue
        const full = path.join(dir, e.name)
        if (e.isFile() && e.name.endsWith(suffix)) return full
        if (depth > 1 && e.isDirectory()) {
          const hit = scanDir(full, depth - 1)
          if (hit) return hit
        }
      }
    } catch {
      // Missing or unreadable directory.
    }
    return null
  }
  for (const dir of dirs) {
    const hit = scanDir(dir, 1)
    if (hit) return hit
  }
  return scanDir(sessionsRoot, 4)
}

export const codexAdapter: HerdrEngineAdapter = {
  ...codexCapabilityDriver,
  capabilities: {
    liveStreamMode: 'jsonl',
    modelControlMode: 'tui-picker-fallback',
    supportsSideChat: true,
    supportsBypassPermissions: true,
    bypassFlag: '--dangerously-bypass-approvals-and-sandbox',
    closesMention: true,
    supportsModes: true,
    supportsModelSwitch: true,
    supportsEffortSwitch: true,
  },
  screen: codexScreenDescriptor,
  model: codexModelDescriptor,
  ongoing: {
    evaluate(host) {
      const fileBinding = host.binding?.kind === 'file' ? host.binding : null
      const threadId =
        fileBinding?.sessionId ??
        /^codex:id:([A-Za-z0-9._-]+)$/.exec(
          host.terminal.labels['vela.session'] ?? '',
        )?.[1]
      if (!threadId) return null
      const codexHome = resolveCodexHomeFromRollout(
        fileBinding?.path,
        host.env.CODEX_HOME,
        host.homeDir,
      )
      if (codexHome) {
        const sqlRes = readCodexGoalFromSqlite(codexHome, threadId)
        if (sqlRes.available)
          return evaluateCodexOngoing(sqlRes.goal, host.nowMs)
      }
      if (!fileBinding) return null
      const state = host.scanFile(fileBinding.path, {
        createState: createCodexOngoingFoldState,
        foldLine: foldCodexOngoingLine,
      })
      return state?.status
        ? evaluateCodexOngoing(
            {
              objective: state.objective ?? '',
              status: state.status,
              sinceMs: state.atMs,
              updatedAtMs: state.atMs,
            },
            host.nowMs,
          )
        : null
    },
  },
  builtinCommands: CODEX_BUILTIN_COMMANDS,
  buildLaunchArgv: (msg) =>
    msg.trim() ? ['codex', '--', msg.trim()] : ['codex'],
  buildResumeArgv: ({ sessionId }) => ['codex', 'resume', sessionId],
  buildCommandScanSpecs: (homeDir) => [
    commandScanSpec(homeDir, ['.codex', 'skills'], 'skills'),
    commandScanSpec(homeDir, ['.agents', 'skills'], 'skills'),
  ],

  argvHint(argv) {
    const sessionId = extractCodexResumeIdFromArgv(argv)
    return sessionId ? { sessionId } : null
  },

  async resolveById(sessionId, _cwd, source, on, io, remoteLook) {
    if (!isValidSessionId(sessionId)) return null
    const found =
      (await findUniqueEngineFile(
        'codex',
        `-${sessionId}.jsonl`,
        4,
        on,
        io,
        undefined,
        remoteLook,
      )) ??
      (await findUniqueEngineFile(
        'codex',
        `-${sessionId}_`,
        4,
        on,
        io,
        undefined,
        remoteLook,
      ))
    return found
      ? makeFileBinding('codex', sessionId, found, source, on, io)
      : null
  },

  async collectIdentityClaims(ctx) {
    const phase = ctx.claimPhase ?? 'all'
    const claims: IdentityClaim[] = []
    let hasConfirmedLiveClaim = false
    const left = ctx.io.getCodexLeftSession?.(ctx.terminal.address)
    const resolveId = (id: string, source: 'argv' | 'lock') =>
      codexAdapter.resolveById?.(
        id,
        ctx.cwd,
        source,
        ctx.on,
        ctx.io,
        ctx.remoteLook,
      )
    const pushResolvedOrPending = async (
      id: string,
      tier: IdentityClaim['tier'],
      source: IdentityClaim['source'],
      base?: IdentityClaim,
    ): Promise<boolean> => {
      if (isExcludedCodexLeftSession(left, id)) return false
      const bound = await resolveId(id, 'argv')
      if (bound) {
        claims.push(
          base
            ? { ...base, path: bound.path, binding: bound }
            : fileIdentityClaim(tier, source, bound),
        )
        return true
      }
      if (ctx.isLive) {
        const pending = pendingIdentityClaim('codex', id, tier, source)
        claims.push(
          base ? { ...base, pending: true, binding: pending.binding } : pending,
        )
      }
      return false
    }

    if (phase === 'all' || phase === 'live') {
      const oscClaim = extractOsc7577Claim(ctx.terminal)
      if (
        oscClaim &&
        (await pushResolvedOrPending(
          oscClaim.sessionId,
          oscClaim.tier,
          oscClaim.source,
          oscClaim,
        ))
      ) {
        return claims
      }

      if (ctx.isLive && isValidPid(ctx.probePid)) {
        const rawLabel = ctx.terminal.labels['vela.session']
        const rawPersisted = rawLabel
          ? toStaticResumeTarget(parseHerdrSessionLabel(rawLabel, 'codex'))
          : null
        const rawId =
          rawPersisted?.engine === 'codex' ? rawPersisted.sessionId : undefined
        const open = await findCodexOpenSession({
          pid: ctx.probePid,
          title: ctx.terminal.title,
          cwd: ctx.cwd,
          argv: ctx.argv,
          persistedSessionId: isExcludedCodexLeftSession(left, rawId)
            ? undefined
            : rawId,
          ...(left ? { excluded: left } : {}),
          on: ctx.on,
          io: ctx.io,
          remoteLook: ctx.remoteLook,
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
            const abs = validateTranscriptPath(
              'codex',
              open.path,
              ctx.on,
              ctx.io,
            )
            if (abs) {
              claims.push(
                fileIdentityClaim(
                  'P2',
                  'live_writable_fd',
                  makeFileBinding(
                    'codex',
                    open.sessionId,
                    abs,
                    'pid',
                    ctx.on,
                    ctx.io,
                  ),
                ),
              )
              hasConfirmedLiveClaim = true
            }
          }
        } else if (open?.kind === 'lock') {
          const bound = await resolveId(open.sessionId, 'lock')
          if (bound) {
            claims.push(fileIdentityClaim('P2', 'live_lock', bound))
            hasConfirmedLiveClaim = true
          } else {
            claims.push(
              pendingIdentityClaim('codex', open.sessionId, 'P2', 'live_lock'),
            )
          }
        }
      }
    }

    if ((phase === 'all' || phase === 'fallback') && !hasConfirmedLiveClaim) {
      const argvId =
        extractCodexResumeIdFromArgv(ctx.argv) ??
        extractCodexResumeIdFromArgv(ctx.terminal.argv)
      if (
        argvId &&
        (await pushResolvedOrPending(argvId, 'P4', 'launch_argv'))
      ) {
        return claims
      }

      if (!ctx.isLive && ctx.io.readScreen) {
        const screen = await ctx.io.readScreen(ctx.terminal.address)
        const screenId = screen
          ? extractCodexScreenResumeSessionId(screen)
          : null
        if (screenId) {
          await pushResolvedOrPending(screenId, 'P4', 'exit_screen_banner')
        }
      }
    }
    return claims
  },

  resolveBinding: (ctx) => resolveAdapterClaimsBinding(codexAdapter, ctx),
  parseTranscript: parseCodexTranscript,
  listCandidates: makeFileCandidateLister({
    engine: 'codex',
    depth: 4,
    localFilter: isTranscriptFilePath,
    remoteGlob: '*.jsonl*',
    driver: codexCapabilityDriver,
  }),

  sideChatCleanup: {
    requireUuid: true,
    isValidRecord: (rec) =>
      rec.codexHome === undefined || typeof rec.codexHome === 'string',
    verifyOwnership(record, options) {
      if (record.kind !== 'codex') {
        return { ok: false, reason: 'Kind mismatch.' }
      }
      if (record.machine !== null) return { ok: true }
      const home = path.resolve(options.homeDir ?? homedir())
      const sessionsRoot = record.codexHome
        ? path.resolve(record.codexHome, 'sessions')
        : allowedRootPath('codex', home)
      const rollout = findLocalCodexRollout(
        sessionsRoot,
        record.id,
        record.sinceMs,
      )
      return rollout
        ? verifyLocalCleanupPaths(
            sessionsRoot,
            [rollout],
            record.sinceMs,
            [],
            `Codex rollout escapes root: ${rollout}`,
          )
        : { ok: true, alreadyGone: true }
    },
    async executeCleanup(record, _proof, execFn) {
      if (record.kind !== 'codex') return false
      const env =
        record.machine === null && record.codexHome
          ? { CODEX_HOME: record.codexHome }
          : undefined
      const res = await execFn({
        machine: record.machine,
        argv: ['codex', 'delete', '--force', record.id],
        ...(env ? { env } : {}),
        timeoutMs: 20_000,
      })
      return res.code === 0
    },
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
    return runForkFirstTurn(host, {
      ctx,
      machine,
      argv: buildCodexForkArgv(ctx.binding.sessionId),
      cwd,
      env: buildCodexEnv(codexHome),
      question: ctx.question,
      deadlineMs: ctx.deadlineMs,
      signal: ctx.signal,
      parseOutput: (stdout) => parseCodexOutput(stdout, ctx.binding.sessionId),
      postCleanup: {
        getCopyId: (parsed) => parsed.threadId,
        makeCleanup: (id) => ({
          kind: 'codex',
          id,
          parentSessionId: ctx.binding.sessionId,
          machine,
          ...(codexHome ? { codexHome } : {}),
          sinceMs,
        }),
      },
      opName: 'Codex side question',
    })
  },

  runSideChatFollowUp: (host, thread, question, deadlineMs, signal) =>
    runForkFollowUpTurn(
      host.runCommand,
      thread,
      {
        argv: buildCodexResumeArgv(thread.copyId),
        env: buildCodexEnv(localEnvVar(thread.machine, 'CODEX_HOME')),
        parseOutput: (stdout) =>
          parseCodexOutput(stdout, thread.parentSessionId),
        opName: 'codex follow-up',
      },
      question,
      deadlineMs,
      signal,
    ),
}
