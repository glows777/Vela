/**
 * Five-engine managed directory trust inheritance & cleanup (`claude`, `codex`,
 * `agy`, `pi`, `vela`) across local and remote SSH hosts (Liam `1A`), backed
 * by the 5-engine capability driver registry (`adapters/engine-driver.ts`).
 *
 * Security invariants:
 * - Standalone managed worktrees ONLY inherit trust when their parent `repoRoot` is already trusted.
 * - Managed worktrees for repositories explicitly configured in a Vela Project (`project.repos`)
 *   and Vela-owned Project Main directories (`~/.vela/projects/<slug>/workspace`) are pre-trusted
 *   directly after verifying strict containment inside their managed root without symlink escape.
 * - Untrusted GitHub PR checkouts (`<gitDir>/vela-untrusted-pr`) are NEVER auto-trusted under
 *   any policy.
 * - Local config writes serialize per file path, reject symlinks (`O_NOFOLLOW`),
 *   and atomically rename `0600` temp files.
 */

import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  listEngineCapabilityDrivers,
  requireEngineCapabilityDriver,
} from './adapters/engine-driver.ts'
import {
  canonicalLocalPath,
  localPathCandidates,
  readRegularUtf8,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  untrustedResult,
} from './adapters/engine-driver-helpers.ts'
import {
  assertValidMachineName,
  execWorktreeCommand,
  normalizeResolvedPath,
  parseWorktreeListPorcelain,
  resolveEffectiveWorktreePath,
  type WorktreeExecContext,
} from './worktree-exec.ts'
import type { WorktreeGitExecResult } from './worktree-landed.ts'
import {
  hasUntrustedPrWorktreeSentinel,
  UNTRUSTED_PR_WORKTREE_SENTINEL,
} from './worktree-pr.ts'
import {
  prepareRemoteManagedDirectoryTrust,
  revokeRemoteManagedWorktreeTrust,
} from './worktree-trust-remote.ts'
import {
  hasInvalidControlChars,
  isManagedTrustEngine,
  isProjectWorkspaceDirUnderRoot,
  isStrictlyInsideDir,
  looksLikeManagedProjectDir,
  looksLikeManagedWorktreePath,
  type ManagedTrustPolicy,
  type PrepareManagedTrustInput,
  type PrepareManagedTrustResult,
} from './worktree-trust-toml.ts'

export type {
  ManagedTrustPolicy,
  PrepareManagedTrustInput,
  PrepareManagedTrustResult,
}
export { resolveLocalPathStrict }

/**
 * Derives a canonical per-repository lock key so concurrent `git worktree`
 * invocations targeting the same repo (or any linked worktree) serialize cleanly
 * and never race on `.git/worktrees/<entry>/commondir`.
 */
export function resolveWorktreeLockKey(
  machine: string | null,
  cwd: string,
): string {
  if (machine !== null) {
    const norm = path.posix.normalize(cwd).replace(/\/+$/, '') || '/'
    return `${machine}:${norm}`
  }
  let dir = path.resolve(cwd)
  const dotGit = path.join(dir, '.git')
  const st = lstatSync(dotGit, { throwIfNoEntry: false })
  if (st?.isFile()) {
    const raw = readRegularUtf8(dotGit)
    const match = raw
      ? /^gitdir:\s*(.+?)[/\\]\.git[/\\]worktrees[/\\]/m.exec(raw)
      : null
    if (match?.[1]) dir = path.resolve(dir, match[1].trim())
  }
  return `local:${canonicalLocalPath(dir)}`
}

function resolveVelaAgentDir(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  const env = resolveTrustEnv(ctx)
  const velaDir = env.VELA_AGENT_DIR?.trim() || env.VELA_DIR?.trim()
  return velaDir
    ? path.resolve(velaDir)
    : path.join(resolveTrustHome(ctx), '.vela')
}

function resolveManagedWorktreesRoot(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string | null {
  return resolveLocalPathStrict(
    path.join(resolveTrustHome(ctx), '.vela', 'herdr-worktrees'),
  )
}

function assertLocalTargetAllowed(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
  canonicalTarget: string,
  policy: ManagedTrustPolicy,
): boolean {
  const home = resolveTrustHome(ctx)
  if (policy.kind === 'vela_owned_project_dir') {
    const candidateRoots = policy.projectsRoot?.trim()
      ? [policy.projectsRoot.trim()]
      : [
          path.join(home, '.vela', 'projects'),
          path.join(resolveVelaAgentDir(ctx), 'projects'),
        ]
    return candidateRoots.some((rawRoot) => {
      const root = resolveLocalPathStrict(rawRoot)
      return (
        root !== null && isProjectWorkspaceDirUnderRoot(canonicalTarget, root)
      )
    })
  }
  const wtRoot = resolveManagedWorktreesRoot(ctx)
  return wtRoot !== null && isStrictlyInsideDir(canonicalTarget, wtRoot, null)
}

/**
 * Walks every ancestor from `canonicalTarget` up to (strictly inside) `wtRoot`
 * so subdirectories or nested submodules inside an untrusted PR checkout cannot
 * bypass `<gitDir>/vela-untrusted-pr`. Fails closed on symlinked `.git` entries.
 */
function hasLocalUntrustedPrSentinel(
  canonicalTarget: string,
  wtRoot: string,
): boolean {
  let cur = canonicalTarget
  while (isStrictlyInsideDir(cur, wtRoot, null)) {
    const dotGit = path.join(cur, '.git')
    const st = lstatSync(dotGit, { throwIfNoEntry: false })
    if (st) {
      if (st.isSymbolicLink()) return true
      if (st.isFile()) {
        const raw = readRegularUtf8(dotGit)
        const match = raw ? /^gitdir:\s*(.+)$/m.exec(raw) : null
        if (match?.[1]) {
          const rawGitDir = match[1].trim()
          const joinedGitDir = path.isAbsolute(rawGitDir)
            ? rawGitDir
            : path.join(cur, rawGitDir)
          const canonicalGitDir = resolveLocalPathStrict(joinedGitDir)
          const hasSentinel =
            Boolean(
              lstatSync(
                path.join(
                  path.resolve(cur, rawGitDir),
                  UNTRUSTED_PR_WORKTREE_SENTINEL,
                ),
                { throwIfNoEntry: false },
              ),
            ) ||
            (canonicalGitDir !== null &&
              Boolean(
                lstatSync(
                  path.join(canonicalGitDir, UNTRUSTED_PR_WORKTREE_SENTINEL),
                  { throwIfNoEntry: false },
                ),
              ))
          if (hasSentinel) return true
        }
      }
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

async function prepareLocalManagedDirectoryTrust(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
  input: PrepareManagedTrustInput,
): Promise<PrepareManagedTrustResult> {
  const canonicalTarget = resolveLocalPathStrict(input.targetPath)
  if (
    canonicalTarget === null ||
    !assertLocalTargetAllowed(ctx, canonicalTarget, input.policy)
  ) {
    return untrustedResult('outside_managed_root')
  }
  if (input.policy.kind !== 'vela_owned_project_dir') {
    const wtRoot = resolveManagedWorktreesRoot(ctx)
    if (
      wtRoot === null ||
      hasLocalUntrustedPrSentinel(canonicalTarget, wtRoot)
    ) {
      return untrustedResult('untrusted_pr_worktree')
    }
  }
  return requireEngineCapabilityDriver(input.engine).trust.prepareLocal(ctx, {
    canonicalTarget,
    policy: input.policy,
  })
}

async function revokeLocalManagedWorktreeTrust(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
  worktreePath: string,
): Promise<void> {
  const canonicalTarget = resolveLocalPathStrict(worktreePath)
  const wtRoot = resolveLocalPathStrict(
    path.join(resolveTrustHome(ctx), '.vela', 'herdr-worktrees'),
  )
  if (
    canonicalTarget === null ||
    wtRoot === null ||
    !isStrictlyInsideDir(canonicalTarget, wtRoot, null)
  ) {
    return
  }
  const cands = localPathCandidates(worktreePath)
  for (const driver of listEngineCapabilityDrivers()) {
    if (driver.trust.revokesOnWorktreeRemove && driver.trust.revokeLocal) {
      await driver.trust.revokeLocal(ctx, cands)
    }
  }
}

/**
 * Prepares automatic workspace trust for a Vela-managed directory (local or
 * remote SSH) across all 5 supported engines. Fail-open: never throws to block
 * launching an agent if an external config file is unreadable.
 */
export async function prepareManagedDirectoryTrust(
  ctx: WorktreeExecContext,
  input: PrepareManagedTrustInput,
): Promise<PrepareManagedTrustResult> {
  if (hasInvalidControlChars(input.targetPath)) {
    return untrustedResult('invalid_target_path')
  }
  if (
    input.policy.kind === 'inherit' &&
    hasInvalidControlChars(input.policy.parentRepoPath)
  ) {
    return untrustedResult('invalid_parent_path')
  }
  try {
    const machine = assertValidMachineName(input.machine)
    const result =
      machine === null
        ? await prepareLocalManagedDirectoryTrust(ctx, {
            ...input,
            machine: null,
          })
        : await prepareRemoteManagedDirectoryTrust(ctx, {
            ...input,
            machine,
          })
    if (
      !result.trusted &&
      result.reason &&
      result.reason !== 'parent_not_trusted' &&
      result.reason !== 'config_missing' &&
      result.reason !== 'outside_managed_root' &&
      result.reason !== 'untrusted_pr_worktree'
    ) {
      const detail = result.error ? `: ${result.error}` : ''
      console.warn(
        `[worktree-trust] ${input.engine} (${machine ?? 'local'}) skipped "${input.targetPath}" (${result.reason})${detail}`,
      )
    }
    return result
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)
    console.warn(
      `[worktree-trust] ${input.engine} (${input.machine ?? 'local'}) failed "${input.targetPath}": ${error}`,
    )
    return untrustedResult('trust_prep_error', error)
  }
}

/**
 * Resolves the managed trust policy for a launch/wake `cwd`, prepares trust
 * across any of the 5 engines, and returns `argv` with session trust flags
 * merged cleanly (no-op for unmanaged directories).
 */
export async function applyManagedDirectoryTrustToArgv(input: {
  engine: string | null | undefined
  machine: string | null
  cwd: string | undefined
  argv: readonly string[]
  home?: string
  env?: Record<string, string | undefined>
  explicitPolicy?: ManagedTrustPolicy
  knownRepoRoot?: string | null
  prepareTrust: (
    req: PrepareManagedTrustInput,
  ) => Promise<PrepareManagedTrustResult>
  resolveRepoRoot?: (
    machine: string | null,
    worktreePath: string,
  ) => Promise<string | null>
}): Promise<string[]> {
  const effectiveCwd = input.cwd?.trim()
  if (!effectiveCwd || !isManagedTrustEngine(input.engine)) {
    return [...input.argv]
  }
  const env = input.env ?? process.env
  const resolvedLocalHome =
    input.machine === null
      ? resolveLocalPathStrict(
          input.home?.trim() || env.HOME?.trim() || homedir(),
        )
      : undefined
  const matchCwd =
    input.machine === null
      ? (resolveLocalPathStrict(effectiveCwd) ?? effectiveCwd)
      : effectiveCwd
  const matchHome =
    input.machine === null
      ? (resolvedLocalHome ?? undefined)
      : input.home?.trim()

  let policy: ManagedTrustPolicy | undefined = input.explicitPolicy
  if (!policy && input.knownRepoRoot) {
    policy = { kind: 'inherit', parentRepoPath: input.knownRepoRoot }
  } else if (
    !policy &&
    looksLikeManagedWorktreePath(matchCwd, input.machine, matchHome)
  ) {
    const resolvedRepoRoot = await input
      .resolveRepoRoot?.(input.machine, effectiveCwd)
      .catch(() => null)
    if (resolvedRepoRoot) {
      policy = { kind: 'inherit', parentRepoPath: resolvedRepoRoot }
    }
  } else if (!policy && input.machine === null) {
    if (looksLikeManagedProjectDir(matchCwd, null, matchHome)) {
      policy = { kind: 'vela_owned_project_dir' }
    } else {
      const devVelaDir = env.VELA_AGENT_DIR?.trim() || env.VELA_DIR?.trim()
      if (devVelaDir) {
        const devProjectsRoot = resolveLocalPathStrict(
          path.join(path.resolve(devVelaDir), 'projects'),
        )
        if (
          devProjectsRoot &&
          isProjectWorkspaceDirUnderRoot(matchCwd, devProjectsRoot)
        ) {
          policy = {
            kind: 'vela_owned_project_dir',
            projectsRoot: devProjectsRoot,
          }
        }
      }
    }
  }
  if (!policy) return [...input.argv]
  const res = await input
    .prepareTrust({
      engine: input.engine,
      machine: input.machine,
      targetPath: effectiveCwd,
      policy,
    })
    .catch(() => null)
  if (res?.trusted && res.extraArgv.length > 0) {
    return requireEngineCapabilityDriver(input.engine).trust.applyTrustArgv(
      input.argv,
      res.extraArgv,
    )
  }
  return [...input.argv]
}

/**
 * Resolves the parent repository checkout root for a linked Git worktree path,
 * or returns `null` if the path is not a linked Git worktree or is marked as an
 * untrusted pull-request checkout (`<gitDir>/vela-untrusted-pr`).
 */
export async function resolveLinkedWorktreeRepoRoot(
  ctx: WorktreeExecContext,
  runGit: (
    machine: string | null,
    cwd: string,
    args: readonly string[],
  ) => Promise<WorktreeGitExecResult>,
  machine: string | null,
  worktreePath: string,
): Promise<string | null> {
  try {
    const validMachine = assertValidMachineName(machine)
    const effectivePath = await resolveEffectiveWorktreePath(
      ctx,
      validMachine,
      worktreePath,
      'worktreePath',
    )
    const [dirsRes, listRes] = await Promise.all([
      runGit(validMachine, effectivePath, [
        'rev-parse',
        '--git-dir',
        '--git-common-dir',
      ]),
      runGit(validMachine, effectivePath, ['worktree', 'list', '--porcelain']),
    ])
    if (
      dirsRes.timedOut ||
      dirsRes.code !== 0 ||
      listRes.timedOut ||
      listRes.code !== 0
    ) {
      return null
    }
    const dirLines = dirsRes.stdout.trim().split(/\r?\n/)
    const resolvedGitDir = normalizeResolvedPath(
      effectivePath,
      dirLines[0]?.trim() || '.git',
      validMachine,
    )
    const resolvedCommonDir = normalizeResolvedPath(
      effectivePath,
      dirLines[1]?.trim() || '.git',
      validMachine,
    )
    if (resolvedGitDir === resolvedCommonDir) return null
    // SECURITY: Never inherit parent repo trust into untrusted GitHub PR checkouts.
    if (
      await hasUntrustedPrWorktreeSentinel(
        (req) => execWorktreeCommand(ctx, req),
        {
          machine: validMachine,
          worktreePath: effectivePath,
          resolvedGitDir,
        },
      )
    ) {
      return null
    }
    const worktrees = parseWorktreeListPorcelain(listRes.stdout)
    return (
      worktrees[0]?.path ||
      (validMachine === null
        ? path.dirname(resolvedCommonDir)
        : path.posix.dirname(resolvedCommonDir))
    )
  } catch {
    return null
  }
}

/**
 * Removes managed worktree trust entries from config-writing engines (local or
 * remote SSH) when a managed worktree is removed. Strictly scoped to
 * `<home>/.vela/herdr-worktrees/*` and fail-open.
 */
export async function revokeManagedWorktreeTrust(
  ctx: WorktreeExecContext,
  input: { machine: string | null; worktreePath: string },
): Promise<void> {
  if (hasInvalidControlChars(input.worktreePath)) return
  try {
    const machine = assertValidMachineName(input.machine)
    if (machine === null) {
      await revokeLocalManagedWorktreeTrust(ctx, input.worktreePath)
      return
    }
    await revokeRemoteManagedWorktreeTrust(ctx, machine, input.worktreePath)
  } catch {
    // Fail-open: removing a worktree must never fail because of optional trust cleanup.
  }
}
