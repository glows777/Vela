/**
 * Live Herdr Session Branching (`branchSession`):
 * Forks a bound agent session (`claude`, `codex`, `pi`, local `vela`) at a
 * chosen message boundary (`after` or `before`) and launches a brand-new Herdr
 * tab attached to that branched session, leaving the original tab untouched.
 */

import { homedir } from 'node:os'
import {
  type HerdrBranchErrorCode,
  type HerdrBranchInput,
  type HerdrBranchResult,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { getEngineCapabilityDriver } from './adapters/engine-driver.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  type HerdrLaunchClient,
  type HerdrLaunchOptions,
  launchHerdrTerminal,
} from './launch.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import { resolveExplicitSpaceIdForTerminal } from './resume-terminal.ts'
import {
  type DiscoveredTranscriptPoints,
  discoverVelaRewindPoints,
  type ForkedSessionFile,
  resolveBranchCutTarget,
  statTranscriptSize,
} from './rewind-fork.ts'
import {
  cleanupForkedSessionFile,
  discoverTranscriptPointsForSession,
  forkTranscriptForSession,
  recoverRemotePointText,
} from './rewind-remote.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import { isZstdTranscriptPath } from './transcript-store/addressing.ts'
import {
  type ResolvedActiveBinding,
  toBindingTerminal,
} from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

export type LocalVelaSessionForker = (input: {
  sessionId: string
  entryId?: string
  position: 'before' | 'at'
}) => Promise<{ cancelled: boolean; sessionId?: string }>

export type HerdrBranchServiceDeps = {
  client: HerdrLaunchClient
  transcriptService?: Pick<
    HerdrTranscriptService,
    'resolveActiveBinding' | 'getTranscript'
  >
  fetchVelaMessages?: VelaMessagesFetcher
  forkLocalVelaSession?: LocalVelaSessionForker
  getSettings?: () => {
    bypassPermissionsByDefault: boolean
    injectHostContext?: boolean
  }
  launchOptions?: HerdrLaunchOptions
  homeDir?: string
  now?: () => Date
}

export type HerdrBranchServiceLike = {
  branchSession(input: HerdrBranchInput): Promise<HerdrBranchResult>
}

function branchFail(
  code: HerdrBranchErrorCode,
  message: string,
): HerdrBranchResult {
  return { ok: false, code, message }
}

async function resolveBindingForTerminal(
  deps: HerdrBranchServiceDeps,
  terminal: HerdrTerminal,
): Promise<Pick<ResolvedActiveBinding, 'binding' | 'idMode'> | null> {
  if (!deps.transcriptService) return null
  const resolved = await deps.transcriptService
    .resolveActiveBinding(terminal.address)
    .catch(() => null)
  return resolved
    ? {
        binding: resolved.binding,
        ...(resolved.idMode ? { idMode: resolved.idMode } : {}),
      }
    : null
}

/**
 * Creates a forked session copy at `input.messageId` (`after` or `before`) and
 * launches a brand-new Herdr tab attached to that branch in the same space & cwd.
 */
export async function branchHerdrSession(
  deps: HerdrBranchServiceDeps,
  input: HerdrBranchInput,
): Promise<HerdrBranchResult> {
  const t = getMainTranslator()
  const snapshot = deps.client.getSnapshot()
  const terminal = snapshot.terminals.find(
    (item) => item.address === input.terminal,
  )
  if (!terminal) {
    return branchFail('terminal_not_found', t('main.herdr.branch.terminalGone'))
  }

  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  const resolved = await resolveBindingForTerminal(deps, terminal)
  const binding = resolved?.binding ?? null
  const resolvedEngine =
    binding && (binding.kind === 'file' || binding.kind === 'vela-rpc')
      ? binding.engine
      : detected !== 'unknown'
        ? detected
        : normalizeHerdrEngine(terminal.engine)

  const driver = getEngineCapabilityDriver(resolvedEngine)

  if (
    terminal.machine !== null &&
    (binding?.kind === 'vela-rpc' ||
      (driver?.rewind.supportsBranchLocal &&
        !driver.rewind.supportsBranchRemote))
  ) {
    return branchFail(
      'remote_unsupported',
      t('main.herdr.branch.remoteUnsupported'),
    )
  }

  if (!resolvedEngine || !driver?.rewind.supportsBranchLocal) {
    return branchFail(
      'unsupported_agent',
      t('main.herdr.branch.unsupportedAgent', {
        agent: resolvedEngine || 'This agent',
      }),
    )
  }

  const machineExec = deps.client.machineExec
    ? (opts: Parameters<NonNullable<HerdrLaunchClient['machineExec']>>[0]) =>
        deps.client.machineExec!(opts)
    : undefined

  if (terminal.machine !== null && !machineExec) {
    return branchFail(
      'remote_unsupported',
      t('main.herdr.branch.remoteUnsupported'),
    )
  }

  if (!binding || (binding.kind !== 'file' && binding.kind !== 'vela-rpc')) {
    return branchFail('no_transcript', t('main.herdr.branch.noTranscript'))
  }

  const adapter = getHerdrEngineAdapter(resolvedEngine)
  if (!adapter?.buildResumeArgv) {
    return branchFail(
      'unsupported_agent',
      t('main.herdr.branch.cannotReopen', { agent: resolvedEngine }),
    )
  }

  const homeDir = deps.homeDir ?? deps.launchOptions?.home ?? homedir()
  const mode = input.mode === 'before' ? 'before' : 'after'
  const now = deps.now ? deps.now() : new Date()

  let discovered: DiscoveredTranscriptPoints
  try {
    if (binding.kind === 'vela-rpc') {
      if (!deps.forkLocalVelaSession) {
        return branchFail(
          'unsupported_agent',
          t('main.herdr.branch.velaUnsupported'),
        )
      }
      if (!deps.fetchVelaMessages) {
        return branchFail('no_transcript', t('main.herdr.branch.noTranscript'))
      }
      const page = await deps.fetchVelaMessages({
        sessionId: binding.sessionId,
        recent: true,
        limit: 500,
      })
      discovered = discoverVelaRewindPoints(page.messages)
    } else {
      const bindingDriver = getEngineCapabilityDriver(binding.engine)
      if (!bindingDriver || bindingDriver.rewind.fileForkKind === 'none') {
        return branchFail(
          'unsupported_agent',
          t('main.herdr.branch.unsupportedAgent', {
            agent: binding.engine === 'agy' ? 'Antigravity' : binding.engine,
          }),
        )
      }
      discovered = await discoverTranscriptPointsForSession({
        machine: terminal.machine,
        machineExec,
        engine: binding.engine,
        sessionId: binding.sessionId,
        filePath: binding.path,
        homeDir,
        idMode: resolved?.idMode,
      })
    }
  } catch (error) {
    return branchFail(
      'branch_failed',
      error instanceof Error ? error.message : String(error),
    )
  }

  const target = resolveBranchCutTarget({
    discovered,
    messageId: input.messageId,
    mode,
  })
  if (!target.ok) {
    return branchFail(
      'message_not_found',
      t('main.herdr.branch.messageNotFound'),
    )
  }

  let forkedFile: ForkedSessionFile | null = null
  let forkedSessionId: string | undefined
  let argv: string[]

  try {
    if (binding.kind === 'vela-rpc') {
      if (!deps.forkLocalVelaSession) {
        return branchFail(
          'unsupported_agent',
          t('main.herdr.branch.velaUnsupported'),
        )
      }
      const res = await deps.forkLocalVelaSession({
        sessionId: binding.sessionId,
        entryId: target.velaEntryId,
        position: target.velaPosition,
      })
      if (res.cancelled || !res.sessionId) {
        return branchFail('branch_failed', t('main.herdr.branch.cancelled'))
      }
      forkedSessionId = res.sessionId
      argv = adapter.buildResumeArgv({ sessionId: res.sessionId })
    } else if (target.fresh) {
      argv = adapter.buildLaunchArgv('')
    } else if (driver.rewind.fileForkKind === 'tree-entry') {
      forkedFile = await forkTranscriptForSession({
        machine: terminal.machine,
        machineExec,
        engine: 'pi',
        sourcePath: binding.path,
        targetEntryId: target.piTargetEntryId,
        includeTarget: target.piIncludeTarget,
        homeDir,
        now,
      })
      forkedSessionId = forkedFile.sessionId
      argv = adapter.buildResumeArgv(driver.rewind.buildResumeRef(forkedFile))
    } else {
      const cutByteOffset =
        target.cutBefore && target.cutBefore.byteOffset >= 0
          ? target.cutBefore.byteOffset
          : terminal.machine !== null || isZstdTranscriptPath(binding.path)
            ? discovered.fileSizeBytes
            : statTranscriptSize(binding.path)
      forkedFile = await forkTranscriptForSession({
        machine: terminal.machine,
        machineExec,
        engine: binding.engine === 'codex' ? 'codex' : 'claude',
        sourcePath: binding.path,
        cutByteOffset,
        homeDir,
        now,
      })
      forkedSessionId = forkedFile.sessionId
      argv = adapter.buildResumeArgv(driver.rewind.buildResumeRef(forkedFile))
    }
  } catch (error) {
    await cleanupForkedSessionFile({
      forkedFile,
      engine: resolvedEngine,
      machine: terminal.machine,
      machineExec,
    })
    return branchFail(
      'branch_failed',
      error instanceof Error ? error.message : String(error),
    )
  }

  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim() || undefined
  const spaceId = resolveExplicitSpaceIdForTerminal(terminal, snapshot)
  const settings = deps.getSettings?.()
  const bypassPermissions =
    settings?.bypassPermissionsByDefault ??
    DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
  const injectHostContext =
    settings?.injectHostContext ?? DEFAULT_HERDR_SETTINGS.injectHostContext
  const labels: Record<string, string> = forkedSessionId
    ? driver.transcript.buildSessionLabels(forkedSessionId, forkedFile?.file)
    : {}

  const runInput = {
    argv,
    keep: true,
    labels,
    injectHostContext,
    ...(adapter.capabilities.supportsBypassPermissions
      ? { bypassPermissions }
      : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(terminal.machine ? { on: terminal.machine } : {}),
  }

  const prefillText =
    binding.kind === 'file' && target.prefillPoint?.textTruncated
      ? await recoverRemotePointText({
          machine: terminal.machine,
          machineExec,
          engine: binding.engine,
          sessionId: binding.sessionId,
          filePath: binding.path,
          point: target.prefillPoint,
        }).catch(() => target.prefillText)
      : target.prefillText

  try {
    const spawned = await launchHerdrTerminal(
      deps.client,
      runInput,
      deps.launchOptions,
    )
    return {
      ok: true,
      terminal: spawned,
      ...(forkedSessionId ? { sessionId: forkedSessionId } : {}),
      ...(prefillText !== undefined ? { text: prefillText } : {}),
    }
  } catch (error) {
    await cleanupForkedSessionFile({
      forkedFile,
      engine: resolvedEngine,
      machine: terminal.machine,
      machineExec,
    })
    return branchFail(
      'branch_failed',
      error instanceof Error ? error.message : String(error),
    )
  }
}

export function createHerdrBranchService(
  deps: HerdrBranchServiceDeps,
): HerdrBranchServiceLike {
  return {
    branchSession: (input) => branchHerdrSession(deps, input),
  }
}
