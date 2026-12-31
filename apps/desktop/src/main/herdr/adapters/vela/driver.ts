/**
 * Vela (`vela`) capability driver manifest: RPC session titles, RPC
 * rewind/branch capabilities, and `vela.db` `trusted_paths` + `--approve` trust.
 */

import { lstatSync } from 'node:fs'
import path from 'node:path'
import { normalizeSessionTitle } from '../../parsers/normalize.ts'
import { withReadonlyVelaDb } from '../../vela-direct-read.ts'
import { fetchRemoteVelaTitle } from '../../vela-remote.ts'
import { applyApproveTrustArgv } from '../../worktree-trust-toml.ts'
import {
  canonicalLocalPath,
  listStandardRewindPointModes,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  resolveTrustPolicyAccess,
  untrustedResult,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
} from '../engine-driver-types.ts'

const VELA_APPROVE_FLAGS = new Set(['--approve', '--no-approve'])

function resolveVelaDbPath(ctx: EngineLocalTrustContext): string {
  const env = resolveTrustEnv(ctx)
  const velaDir = env.VELA_AGENT_DIR?.trim() || env.VELA_DIR?.trim()
  const base = velaDir
    ? path.resolve(velaDir)
    : path.join(resolveTrustHome(ctx), '.vela')
  return path.join(base, 'vela.db')
}

function isLocalVelaTrusted(dbPath: string, parentRepoPath: string): boolean {
  const st = lstatSync(dbPath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isFile()) return false
  try {
    const rows = withReadonlyVelaDb(path.dirname(dbPath), (db) => {
      return db
        .prepare('SELECT path, trusted FROM trusted_paths')
        .all() as Array<{ path?: unknown; trusted?: unknown }>
    })
    if (!rows) return false
    const map = new Map<string, boolean>()
    for (const row of rows) {
      if (typeof row.path === 'string' && typeof row.trusted === 'number') {
        const trusted = row.trusted === 1
        const canonical = resolveLocalPathStrict(row.path)
        map.set(canonical ?? row.path, trusted)
      }
    }
    let cur = canonicalLocalPath(parentRepoPath)
    for (;;) {
      const match = map.get(cur)
      if (match !== undefined) return match
      const parent = path.dirname(cur)
      if (parent === cur) return false
      cur = parent
    }
  } catch {
    return false
  }
}

export const velaCapabilityDriver: EngineCapabilityDriver = {
  id: 'vela',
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
      if (io.isLocal(on)) {
        if (!fetchVelaSessionTitle) return undefined
        const raw = await fetchVelaSessionTitle(binding.sessionId).catch(
          () => undefined,
        )
        return raw ? normalizeSessionTitle(raw) : undefined
      }
      if (on === null) return undefined
      const raw = await fetchRemoteVelaTitle(io, on, binding.sessionId).catch(
        () => undefined,
      )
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
  trust: {
    mode: 'cli_flag',
    needsRemoteWriteLock: false,
    revokesOnWorktreeRemove: false,
    buildCliTrustFlags: () => ['--approve'],
    applyTrustArgv: (argv, extra) =>
      applyApproveTrustArgv(argv, extra, VELA_APPROVE_FLAGS),
    async prepareLocal(ctx, { policy }) {
      const { directManaged, parentRepo } = resolveTrustPolicyAccess(policy)
      const allowed =
        directManaged ||
        (parentRepo !== null &&
          isLocalVelaTrusted(resolveVelaDbPath(ctx), parentRepo))
      if (!allowed) return untrustedResult('parent_not_trusted')
      return { trusted: true, mode: 'cli_flag', extraArgv: ['--approve'] }
    },
  },
}
