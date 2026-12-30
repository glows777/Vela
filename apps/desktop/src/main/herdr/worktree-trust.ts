/**
 * Five-engine managed directory trust inheritance & cleanup (`claude`, `codex`,
 * `agy`, `pi`, `vela`) across local and remote SSH hosts (Liam `1A`).
 *
 * Empirically verified on installed local CLIs:
 * - `claude`: exact-path `projects[realpath].hasTrustDialogAccepted = true` in `~/.claude.json`
 *   (parent dirs do not inherit); revoked on `removeWorktree`.
 * - `codex`: exact-path `[projects."<realpath>"] trust_level = "trusted"` in `~/.codex/config.toml`
 *   (`-c` and parent dirs do not inherit); revoked on `removeWorktree`.
 * - `agy`: zero-disk-mutation session flag `--settings '{"trustedWorkspaces":["<realpath>"]}'`.
 * - `pi` / `vela`: zero-disk-mutation session flag `--approve`.
 *
 * Security invariants:
 * - Managed worktrees ONLY inherit trust when their parent `repoRoot` is already trusted.
 * - Vela-owned Project Main directories (`~/.vela/projects/<slug>/`) are pre-trusted directly
 *   after verifying strict containment inside `projectsRoot` without symlink escape.
 * - Local config writes serialize per file path (preventing parallel launch clobbering),
 *   reject symlinks (`O_NOFOLLOW`), and atomically rename `0600` temp files.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { withReadonlyVelaDb } from './vela-direct-read.ts'
import {
  assertValidMachineName,
  execWorktreeCommand,
  normalizeResolvedPath,
  parseWorktreeListPorcelain,
  resolveEffectiveWorktreePath,
  type WorktreeExecContext,
} from './worktree-exec.ts'
import {
  atomicWritePrivateUtf8,
  type WorktreeGitExecResult,
} from './worktree-landed.ts'
import { hasUntrustedPrWorktreeSentinel } from './worktree-pr.ts'
import {
  prepareRemoteManagedDirectoryTrust,
  revokeRemoteManagedWorktreeTrust,
} from './worktree-trust-remote.ts'
import {
  applyManagedTrustArgv,
  hasInvalidControlChars,
  isCodexProjectTrustedInToml,
  isManagedTrustEngine,
  isProjectWorkspaceDirUnderRoot,
  isStrictlyInsideDir,
  looksLikeManagedProjectDir,
  looksLikeManagedWorktreePath,
  type ManagedTrustPolicy,
  type PrepareManagedTrustInput,
  type PrepareManagedTrustResult,
  removeCodexProjectTrustInToml,
  upsertCodexProjectTrustInToml,
  withAsyncKeyLock,
} from './worktree-trust-toml.ts'

export type {
  ManagedTrustPolicy,
  PrepareManagedTrustInput,
  PrepareManagedTrustResult,
}

const configWriteQueues = new Map<string, Promise<void>>()

function withConfigFileLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  return withAsyncKeyLock(configWriteQueues, path.resolve(filePath), fn)
}

/**
 * Resolves a local path to its canonical realpath while failing closed (`null`)
 * on any dangling symlink component so symlinks cannot escape managed roots.
 */
export function resolveLocalPathStrict(rawPath: string): string | null {
  const resolved = path.resolve(rawPath)
  const missing: string[] = []
  let cur = resolved
  for (;;) {
    try {
      const real = realpathSync(cur)
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real
    } catch {
      const st = lstatSync(cur, { throwIfNoEntry: false })
      if (st?.isSymbolicLink()) return null
      const parent = path.dirname(cur)
      if (parent === cur) return null
      missing.push(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
    }
  }
}

function canonicalLocalPath(rawPath: string): string {
  return resolveLocalPathStrict(rawPath) ?? path.resolve(rawPath)
}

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

function expandLeadingTilde(rawPath: string, home: string): string {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(home, rawPath.slice(2))
  }
  return rawPath
}

function localPathCandidates(rawPath: string): Set<string> {
  const resolved = path.resolve(rawPath)
  const canonical = canonicalLocalPath(rawPath)
  return new Set([
    resolved,
    resolved.replace(/\/+$/, '') || '/',
    canonical,
    canonical.replace(/\/+$/, '') || '/',
  ])
}

function readRegularUtf8(filePath: string): string | null {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function resolveEnv(
  ctx: Pick<WorktreeExecContext, 'env'>,
): Record<string, string | undefined> {
  return ctx.env ?? process.env
}

function resolveHome(ctx: Pick<WorktreeExecContext, 'home' | 'env'>): string {
  return ctx.home?.trim() || resolveEnv(ctx).HOME?.trim() || homedir()
}

function resolveClaudeConfigPath(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  const env = resolveEnv(ctx)
  const cfgDir = env.CLAUDE_CONFIG_DIR?.trim()
  return cfgDir
    ? path.join(path.resolve(cfgDir), '.claude.json')
    : path.join(resolveHome(ctx), '.claude.json')
}

function resolveCodexConfigPath(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  const env = resolveEnv(ctx)
  const codexHome = env.CODEX_HOME?.trim()
  return codexHome
    ? path.join(path.resolve(codexHome), 'config.toml')
    : path.join(resolveHome(ctx), '.codex', 'config.toml')
}

function resolveAgySettingsPath(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  return path.join(
    resolveHome(ctx),
    '.gemini',
    'antigravity-cli',
    'settings.json',
  )
}

function resolvePiTrustPath(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  const env = resolveEnv(ctx)
  const piDir = env.PI_CODING_AGENT_DIR?.trim()
  return piDir
    ? path.join(path.resolve(piDir), 'trust.json')
    : path.join(resolveHome(ctx), '.pi', 'agent', 'trust.json')
}

function resolveVelaAgentDir(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  const env = resolveEnv(ctx)
  const velaDir = env.VELA_AGENT_DIR?.trim() || env.VELA_DIR?.trim()
  return velaDir ? path.resolve(velaDir) : path.join(resolveHome(ctx), '.vela')
}

function resolveVelaDbPath(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
): string {
  return path.join(resolveVelaAgentDir(ctx), 'vela.db')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLocalClaudeTrusted(
  projects: Record<string, unknown>,
  parentRepoPath: string,
): boolean {
  for (const key of localPathCandidates(parentRepoPath)) {
    const entry = projects[key]
    if (isRecord(entry) && entry.hasTrustDialogAccepted === true) {
      return true
    }
  }
  return false
}

function isLocalAgyTrusted(
  settingsPath: string,
  parentRepoPath: string,
  home: string,
): boolean {
  const raw = readRegularUtf8(settingsPath)
  if (!raw) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.trustedWorkspaces)) {
    return false
  }
  const cands = localPathCandidates(parentRepoPath)
  return parsed.trustedWorkspaces.some((entry) => {
    if (typeof entry !== 'string') return false
    const trimmed = entry.trim()
    if (!trimmed) return false
    const expanded = expandLeadingTilde(trimmed, home)
    const canonical = resolveLocalPathStrict(expanded)
    return (
      cands.has(trimmed) ||
      cands.has(expanded) ||
      (canonical !== null && cands.has(canonical))
    )
  })
}

function isLocalPiTrusted(
  trustPath: string,
  parentRepoPath: string,
  home: string,
): boolean {
  const raw = readRegularUtf8(trustPath)
  if (!raw) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!isRecord(parsed)) return false
  const normalizedMap = new Map<string, boolean>()
  for (const [k, v] of Object.entries(parsed)) {
    const trimmed = k.trim()
    if (!trimmed || typeof v !== 'boolean') continue
    const canonical = resolveLocalPathStrict(expandLeadingTilde(trimmed, home))
    if (canonical) normalizedMap.set(canonical, v)
  }
  let cur = canonicalLocalPath(parentRepoPath)
  for (;;) {
    const match = normalizedMap.get(cur)
    if (match !== undefined) return match
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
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
        map.set(row.path, row.trusted === 1)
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

function assertLocalTargetAllowed(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
  canonicalTarget: string,
  policy: ManagedTrustPolicy,
): boolean {
  const home = resolveHome(ctx)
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
  const wtRoot = resolveLocalPathStrict(
    path.join(home, '.vela', 'herdr-worktrees'),
  )
  return wtRoot !== null && isStrictlyInsideDir(canonicalTarget, wtRoot, null)
}

function untrustedResult(
  reason: string,
  error?: string,
): PrepareManagedTrustResult {
  return {
    trusted: false,
    mode: 'none',
    extraArgv: [],
    reason,
    ...(error ? { error } : {}),
  }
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

  const home = resolveHome(ctx)
  const directVelaDir = input.policy.kind === 'vela_owned_project_dir'
  const parentRepo =
    input.policy.kind === 'inherit' ? input.policy.parentRepoPath : null

  if (input.engine === 'agy') {
    const allowed =
      directVelaDir ||
      (parentRepo !== null &&
        isLocalAgyTrusted(resolveAgySettingsPath(ctx), parentRepo, home))
    if (!allowed) return untrustedResult('parent_not_trusted')
    return {
      trusted: true,
      mode: 'cli_flag',
      extraArgv: [
        '--settings',
        JSON.stringify({ trustedWorkspaces: [canonicalTarget] }),
      ],
    }
  }

  if (input.engine === 'pi' || input.engine === 'vela') {
    const allowed =
      directVelaDir ||
      (parentRepo !== null &&
        (input.engine === 'pi'
          ? isLocalPiTrusted(resolvePiTrustPath(ctx), parentRepo, home)
          : isLocalVelaTrusted(resolveVelaDbPath(ctx), parentRepo)))
    if (!allowed) return untrustedResult('parent_not_trusted')
    return { trusted: true, mode: 'cli_flag', extraArgv: ['--approve'] }
  }

  if (input.engine === 'claude') {
    const claudeFile = resolveClaudeConfigPath(ctx)
    return withConfigFileLock(claudeFile, () => {
      const raw = readRegularUtf8(claudeFile)
      if (!raw) return untrustedResult('config_missing')
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return untrustedResult('config_invalid')
      }
      if (!isRecord(parsed)) return untrustedResult('config_invalid')
      const projects = isRecord(parsed.projects) ? { ...parsed.projects } : {}
      const allowed =
        directVelaDir ||
        (parentRepo !== null && isLocalClaudeTrusted(projects, parentRepo))
      if (!allowed) return untrustedResult('parent_not_trusted')
      const existing = isRecord(projects[canonicalTarget])
        ? projects[canonicalTarget]
        : null
      if (existing?.hasTrustDialogAccepted !== true) {
        projects[canonicalTarget] = {
          ...(existing ?? {}),
          hasTrustDialogAccepted: true,
        }
        atomicWritePrivateUtf8(
          claudeFile,
          `${JSON.stringify({ ...parsed, projects }, null, 2)}\n`,
        )
      }
      return { trusted: true, mode: 'config_write', extraArgv: [] }
    })
  }

  // `codex`
  const codexFile = resolveCodexConfigPath(ctx)
  return withConfigFileLock(codexFile, () => {
    const raw = readRegularUtf8(codexFile)
    if (raw === null) {
      if (!directVelaDir) return untrustedResult('config_missing')
      const { next } = upsertCodexProjectTrustInToml('', canonicalTarget)
      atomicWritePrivateUtf8(codexFile, next)
      return { trusted: true, mode: 'config_write', extraArgv: [] }
    }
    const allowed =
      directVelaDir ||
      (parentRepo !== null &&
        isCodexProjectTrustedInToml(raw, localPathCandidates(parentRepo)))
    if (!allowed) return untrustedResult('parent_not_trusted')
    const { next, changed, blocked } = upsertCodexProjectTrustInToml(
      raw,
      canonicalTarget,
    )
    if (blocked) {
      return untrustedResult(
        'config_unparseable_header',
        `Unparseable [projects.*] header in ${codexFile}`,
      )
    }
    if (changed) {
      atomicWritePrivateUtf8(codexFile, next)
    }
    return { trusted: true, mode: 'config_write', extraArgv: [] }
  })
}

async function revokeLocalManagedWorktreeTrust(
  ctx: Pick<WorktreeExecContext, 'home' | 'env'>,
  worktreePath: string,
): Promise<void> {
  const canonicalTarget = resolveLocalPathStrict(worktreePath)
  const wtRoot = resolveLocalPathStrict(
    path.join(resolveHome(ctx), '.vela', 'herdr-worktrees'),
  )
  if (
    canonicalTarget === null ||
    wtRoot === null ||
    !isStrictlyInsideDir(canonicalTarget, wtRoot, null)
  ) {
    return
  }
  const cands = localPathCandidates(worktreePath)

  const claudeFile = resolveClaudeConfigPath(ctx)
  await withConfigFileLock(claudeFile, () => {
    const raw = readRegularUtf8(claudeFile)
    if (!raw) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!isRecord(parsed) || !isRecord(parsed.projects)) return
    const projects = { ...parsed.projects }
    let removed = false
    for (const key of Object.keys(projects)) {
      if (cands.has(key)) {
        delete projects[key]
        removed = true
      }
    }
    if (removed) {
      atomicWritePrivateUtf8(
        claudeFile,
        `${JSON.stringify({ ...parsed, projects }, null, 2)}\n`,
      )
    }
  })

  const codexFile = resolveCodexConfigPath(ctx)
  await withConfigFileLock(codexFile, () => {
    const raw = readRegularUtf8(codexFile)
    if (!raw) return
    const { next, changed } = removeCodexProjectTrustInToml(raw, cands)
    if (changed) {
      atomicWritePrivateUtf8(codexFile, next)
    }
  })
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
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason: 'invalid_target_path',
    }
  }
  if (
    input.policy.kind === 'inherit' &&
    hasInvalidControlChars(input.policy.parentRepoPath)
  ) {
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason: 'invalid_parent_path',
    }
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
      result.reason !== 'outside_managed_root'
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
    return {
      trusted: false,
      mode: 'none',
      extraArgv: [],
      reason: 'trust_prep_error',
      error,
    }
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
    return applyManagedTrustArgv(input.engine, input.argv, res.extraArgv)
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
 * Removes managed worktree trust entries from `~/.claude.json` and
 * `~/.codex/config.toml` (local or remote SSH) when a managed worktree is
 * removed. Strictly scoped to `<home>/.vela/herdr-worktrees/*` and fail-open.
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
