/**
 * Vela (`vela`) capability driver manifest: RPC session titles, RPC
 * rewind/branch capabilities, and `vela.db` `trusted_paths` + `--approve` trust.
 */

import path from 'node:path'
import { normalizeSessionTitle } from '../../parsers/normalize.ts'
import { withReadonlySqliteFile } from '../../sqlite-ro.ts'
import { fetchRemoteVelaTitle } from '../../vela-remote.ts'
import { applyApproveTrustArgv } from '../../worktree-trust-toml.ts'
import {
  isAncestorPathTrusted,
  listStandardRewindPointModes,
  makeCliFlagTrustDriver,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
} from '../engine-driver-types.ts'

const VELA_APPROVE_FLAGS = new Set(['--approve', '--no-approve'])

function isLocalVelaTrusted(
  ctx: EngineLocalTrustContext,
  parentRepoPath: string,
): boolean {
  const env = resolveTrustEnv(ctx)
  const velaDir = env.VELA_AGENT_DIR?.trim() || env.VELA_DIR?.trim()
  const dbPath = path.join(
    velaDir ? path.resolve(velaDir) : path.join(resolveTrustHome(ctx), '.vela'),
    'vela.db',
  )
  try {
    const rows = withReadonlySqliteFile(
      dbPath,
      (db) =>
        db.prepare('SELECT path, trusted FROM trusted_paths').all() as Array<{
          path?: unknown
          trusted?: unknown
        }>,
      { rejectSymlink: true, immutableWhenNoWal: true },
    )
    if (!rows) return false
    const map = new Map<string, boolean>()
    for (const row of rows) {
      if (typeof row.path === 'string' && typeof row.trusted === 'number') {
        map.set(resolveLocalPathStrict(row.path) ?? row.path, row.trusted === 1)
      }
    }
    return isAncestorPathTrusted(map, parentRepoPath)
  } catch {
    return false
  }
}

export const velaCapabilityDriver: EngineCapabilityDriver = {
  id: 'vela',
  cli: {
    supportsAddDir: false,
    addDirFlag: null,
    modelFlag: '--model',
    effortFlag: '--thinking',
    configEnvVar: 'VELA_DIR',
  },
  permission: {
    supported: false,
    unsupportedReasonKey: 'main.herdr.permission.velaManaged',
    defaultTier: 'ask',
    sourceOrder: [],
    bareArgvImpliesAsk: false,
    stopOnFirstArgvMatch: true,
  },
  transcript: {
    storageKind: 'rpc',
    extensions: [],
    supportsZstdFallback: false,
    hasSiblingFullTranscript: false,
    buildSessionLabels: (sessionId) => ({
      'vela.session': `vela:id:${sessionId}`,
    }),
  },
  title: {
    cleanUserPrompt(rawText) {
      const trimmed = rawText.trim()
      return trimmed ? { prompt: trimmed } : {}
    },
    extractFromHead: () => undefined,
    async resolveTitle({ binding, on, io, fetchVelaSessionTitle }) {
      if (binding.kind !== 'vela-rpc') return undefined
      const raw = io.isLocal(on)
        ? await fetchVelaSessionTitle?.(binding.sessionId).catch(
            () => undefined,
          )
        : on !== null
          ? await fetchRemoteVelaTitle(io, on, binding.sessionId).catch(
              () => undefined,
            )
          : undefined
      return raw ? normalizeSessionTitle(raw) : undefined
    },
  },
  rewind: {
    conversationStrategy: 'vela-rpc',
    supportsRemoteRewind: false,
    supportsBranchLocal: true,
    supportsBranchRemote: false,
    supportsLocalFileCheckpoints: true,
    supportsClaudeFileHistory: false,
    fileForkKind: 'none',
    listPointModes: listStandardRewindPointModes,
    buildResumeRef: ({ sessionId }) => ({ sessionId }),
  },
  trust: makeCliFlagTrustDriver({
    buildCliTrustFlags: () => ['--approve'],
    applyTrustArgv: (argv, extra) =>
      applyApproveTrustArgv(argv, extra, VELA_APPROVE_FLAGS),
    isParentTrusted: (ctx, parentRepo) => isLocalVelaTrusted(ctx, parentRepo),
  }),
}
