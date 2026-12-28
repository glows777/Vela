/**
 * Same-path Git worktree re-materialization for reopened/woken Vela Projects v2
 * threads (Epic #1297 Slice 2).
 *
 * Restoring a cleaned worktree at its EXACT original `worktreePath` preserves
 * path-keyed engine session history (notably Claude Code
 * `~/.claude/projects/<encoded-cwd>/`) while enforcing strict `<worktreesRootDir>`
 * containment and symlink-escape protection on both local and remote SSH hosts.
 */

import { randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import path from 'node:path'
import type { WorktreeCheckoutDeps } from './worktree-checkout.ts'
import {
  assertValidGitRef,
  assertValidMachineName,
  execWorktreeCommand,
  normalizeResolvedPath,
  parseWorktreeListPorcelain,
  resolveWorktreesRootDir,
  runWorktreeSetupScript,
  type WorktreeSetupResult,
} from './worktree-exec.ts'
import { resolveLocalPathStrict } from './worktree-trust.ts'
import {
  hasInvalidControlChars,
  isStrictlyInsideDir,
} from './worktree-trust-toml.ts'

export type RecreateWorktreeAtPathInput = {
  machine?: string | null
  repoPath: string
  worktreePath: string
  branchName?: string
  baseRef?: string
  runSetupScript?: boolean
}

export type RecreateWorktreeAtPathResult = {
  machine: string | null
  repoRoot: string
  worktreePath: string
  branchName: string
  baseRef: string
  recreated: boolean
  reusedBranch: boolean
  setup: WorktreeSetupResult
}

async function resolveDefaultBranch(
  deps: WorktreeCheckoutDeps,
  machine: string | null,
  repoRoot: string,
): Promise<string | null> {
  const sym = await deps.runGit(machine, repoRoot, [
    'symbolic-ref',
    '--quiet',
    '--short',
    'refs/remotes/origin/HEAD',
  ])
  if (!sym.timedOut && sym.code === 0) {
    const raw = sym.stdout.trim()
    if (raw.startsWith('origin/')) return raw.slice('origin/'.length)
  }
  for (const cand of ['main', 'master', 'trunk', 'develop']) {
    const check = await deps.runGit(machine, repoRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${cand}`,
    ])
    if (!check.timedOut && check.code === 0) return cand
  }
  return null
}

async function refExists(
  deps: WorktreeCheckoutDeps,
  machine: string | null,
  repoRoot: string,
  ref: string,
): Promise<boolean> {
  const res = await deps.runGit(machine, repoRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${ref}^{commit}`,
  ])
  return !res.timedOut && res.code === 0
}

async function resolveFreshStartPoint(
  deps: WorktreeCheckoutDeps,
  machine: string | null,
  repoRoot: string,
  requestedBaseRef: string | undefined,
): Promise<string> {
  const defaultBranch = await resolveDefaultBranch(deps, machine, repoRoot)
  const candidates: string[] = []
  if (requestedBaseRef) {
    if (!requestedBaseRef.startsWith('origin/')) {
      candidates.push(`origin/${requestedBaseRef}`)
    }
    candidates.push(requestedBaseRef)
  }
  if (defaultBranch) candidates.push(`origin/${defaultBranch}`)
  if (defaultBranch) candidates.push(defaultBranch)
  candidates.push('HEAD')
  for (const cand of candidates) {
    if (await refExists(deps, machine, repoRoot, cand)) return cand
  }
  return 'HEAD'
}

async function pickFreshBranchName(
  deps: WorktreeCheckoutDeps,
  machine: string | null,
  repoRoot: string,
  preferred: string | undefined,
): Promise<string> {
  const base = preferred?.trim() || `reopen-${randomBytes(3).toString('hex')}`
  if (!(await refExists(deps, machine, repoRoot, `refs/heads/${base}`))) {
    return base
  }
  for (let n = 2; n <= 99; n++) {
    const cand = `${base}-r${n}`
    if (!(await refExists(deps, machine, repoRoot, `refs/heads/${cand}`))) {
      return cand
    }
  }
  return `${base}-r${randomBytes(3).toString('hex')}`
}

async function checkRemotePathStatus(
  execCtx: WorktreeCheckoutDeps['execCtx'],
  machine: string,
  worktreesRoot: string,
  targetPath: string,
): Promise<'missing' | 'dir' | 'other' | 'unsafe'> {
  const res = await execWorktreeCommand(execCtx, {
    machine,
    cwd: '',
    argv: [
      'sh',
      '-c',
      [
        'root="$1"; target="$2"',
        'root_real="$(cd "$root" 2>/dev/null && pwd -P)" || { printf unsafe; exit 0; }',
        'cur="$target"',
        'while [ "$cur" != "$root" ] && [ "$cur" != "$root_real" ] && [ "$cur" != "/" ] && [ -n "$cur" ]; do',
        '  if [ -L "$cur" ]; then printf unsafe; exit 0; fi',
        '  next="$(dirname "$cur")"',
        '  if [ "$next" = "$cur" ]; then break; fi',
        '  cur="$next"',
        'done',
        'anc="$target"',
        'while [ ! -e "$anc" ]; do',
        '  next="$(dirname "$anc")"',
        '  if [ "$next" = "$anc" ]; then break; fi',
        '  anc="$next"',
        'done',
        'if [ ! -d "$anc" ]; then',
        '  if [ "$anc" = "$target" ]; then printf other; exit 0; fi',
        '  printf unsafe; exit 0',
        'fi',
        'anc_real="$(cd "$anc" 2>/dev/null && pwd -P)" || { printf unsafe; exit 0; }',
        'case "$anc_real" in "$root_real"|"$root_real"/*) ;; *) printf unsafe; exit 0 ;; esac',
        'if [ -d "$target" ]; then printf dir; exit 0; fi',
        'if [ -e "$target" ]; then printf other; exit 0; fi',
        'printf missing',
      ].join('\n'),
      '_',
      worktreesRoot,
      targetPath,
    ],
    timeoutMs: 10_000,
  })
  if (res.timedOut || res.code !== 0) return 'unsafe'
  const out = res.stdout.trim()
  if (out === 'missing' || out === 'dir' || out === 'other') return out
  return 'unsafe'
}

function hasLocalSymlinkBeneathRoot(
  rawTarget: string,
  canonicalRoot: string,
): boolean {
  const resolved = path.resolve(rawTarget)
  if (lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return true
  }
  const rel = path.relative(canonicalRoot, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    // Also inspect resolved components when root was referenced via symlinked prefix (e.g. /var -> /private/var).
    let cur = resolved
    for (;;) {
      const st = lstatSync(cur, { throwIfNoEntry: false })
      if (st?.isSymbolicLink()) return true
      const parent = path.dirname(cur)
      if (parent === cur) break
      if (resolveLocalPathStrict(parent) === canonicalRoot) break
      cur = parent
    }
    return false
  }
  const segments = rel.split(path.sep).filter(Boolean)
  let cur = canonicalRoot
  for (const seg of segments) {
    cur = path.join(cur, seg)
    if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return true
    }
  }
  return false
}

async function inspectExistingWorktreeCheckout(
  deps: WorktreeCheckoutDeps,
  machine: string | null,
  repoRoot: string,
  worktreePath: string,
): Promise<{ valid: boolean; branchName: string | null }> {
  const [wtRes, repoCommonRes] = await Promise.all([
    deps.runGit(machine, worktreePath, [
      'rev-parse',
      '--is-inside-work-tree',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
      '--abbrev-ref',
      'HEAD',
    ]),
    deps.runGit(machine, repoRoot, ['rev-parse', '--git-common-dir']),
  ])
  if (
    wtRes.timedOut ||
    wtRes.code !== 0 ||
    repoCommonRes.timedOut ||
    repoCommonRes.code !== 0
  ) {
    return { valid: false, branchName: null }
  }
  const lines = wtRes.stdout.trim().split(/\r?\n/)
  if (lines[0]?.trim() !== 'true') return { valid: false, branchName: null }
  const wtTop = normalizeResolvedPath(
    worktreePath,
    lines[1]?.trim() || worktreePath,
    machine,
  )
  const wtGitDir = normalizeResolvedPath(
    worktreePath,
    lines[2]?.trim() || '.git',
    machine,
  )
  const wtCommon = normalizeResolvedPath(
    worktreePath,
    lines[3]?.trim() || '.git',
    machine,
  )
  const repoCommon = normalizeResolvedPath(
    repoRoot,
    repoCommonRes.stdout.trim() || '.git',
    machine,
  )
  const norm = (p: string) =>
    machine === null ? (resolveLocalPathStrict(p) ?? p) : p
  if (
    norm(wtTop) !== norm(worktreePath) ||
    norm(wtGitDir) === norm(wtCommon) ||
    norm(wtCommon) !== norm(repoCommon)
  ) {
    return { valid: false, branchName: null }
  }
  const branchRaw = lines[4]?.trim()
  return {
    valid: true,
    branchName: branchRaw && branchRaw !== 'HEAD' ? branchRaw : null,
  }
}

export async function isManagedWorktreePathImpl(
  execCtx: WorktreeCheckoutDeps['execCtx'],
  machine: string | null,
  worktreePath: string,
): Promise<boolean> {
  const validMachine = assertValidMachineName(machine)
  const trimmed = worktreePath.trim()
  if (!trimmed || hasInvalidControlChars(trimmed)) return false
  const root = await resolveWorktreesRootDir(execCtx, validMachine)
  if (validMachine === null) {
    const canonicalRoot = resolveLocalPathStrict(root)
    const canonicalTarget = resolveLocalPathStrict(trimmed)
    return (
      canonicalRoot !== null &&
      canonicalTarget !== null &&
      !hasLocalSymlinkBeneathRoot(trimmed, canonicalRoot) &&
      isStrictlyInsideDir(canonicalTarget, canonicalRoot, null)
    )
  }
  const normalizedRemote = path.posix.resolve(trimmed)
  if (!isStrictlyInsideDir(normalizedRemote, root, validMachine)) return false
  const remoteStatus = await checkRemotePathStatus(
    execCtx,
    validMachine,
    root,
    normalizedRemote,
  )
  return remoteStatus === 'dir' || remoteStatus === 'missing'
}

/**
 * Re-materializes a previously removed managed Git worktree at its EXACT
 * original `worktreePath`. Idempotent if the worktree already exists on disk.
 */
export async function recreateWorktreeAtPath(
  deps: WorktreeCheckoutDeps,
  input: RecreateWorktreeAtPathInput,
): Promise<RecreateWorktreeAtPathResult> {
  const machine = assertValidMachineName(input.machine)
  const rawTarget = input.worktreePath.trim()
  if (!rawTarget || hasInvalidControlChars(rawTarget)) {
    throw new Error('Invalid worktreePath for same-path recreation.')
  }
  const requestedBranch = input.branchName?.trim()
    ? assertValidGitRef(input.branchName, 'branchName')
    : undefined
  const requestedBaseRef = input.baseRef?.trim()
    ? assertValidGitRef(input.baseRef, 'baseRef')
    : undefined

  const repoRoot = await deps.resolveRepoTopLevel(machine, input.repoPath)
  const worktreesRoot = await resolveWorktreesRootDir(deps.execCtx, machine)

  // Strict `<worktreesRootDir>` containment & symlink-escape guard.
  let effectiveWorktreePath: string
  let existingKind: 'missing' | 'dir'
  if (machine === null) {
    const canonicalRoot = resolveLocalPathStrict(worktreesRoot)
    const canonicalTarget = resolveLocalPathStrict(rawTarget)
    if (
      canonicalRoot === null ||
      canonicalTarget === null ||
      hasLocalSymlinkBeneathRoot(rawTarget, canonicalRoot) ||
      !isStrictlyInsideDir(canonicalTarget, canonicalRoot, null)
    ) {
      throw new Error(
        `Refusing to recreate worktree outside managed root "${worktreesRoot}": ${rawTarget}`,
      )
    }
    const existingStat = lstatSync(canonicalTarget, { throwIfNoEntry: false })
    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        throw new Error(
          `Refusing to overwrite non-directory or symlink at "${canonicalTarget}"`,
        )
      }
      existingKind = 'dir'
    } else {
      existingKind = 'missing'
    }
    effectiveWorktreePath = canonicalTarget
  } else {
    const normTarget = path.posix.resolve(rawTarget)
    if (!isStrictlyInsideDir(normTarget, worktreesRoot, machine)) {
      throw new Error(
        `Refusing to recreate remote worktree outside managed root "${worktreesRoot}": ${rawTarget}`,
      )
    }
    const status = await checkRemotePathStatus(
      deps.execCtx,
      machine,
      worktreesRoot,
      normTarget,
    )
    if (status === 'unsafe' || status === 'other') {
      throw new Error(
        `Refusing to recreate remote worktree at unsafe or non-directory path "${normTarget}"`,
      )
    }
    existingKind = status
    effectiveWorktreePath = normTarget
  }

  // Idempotent no-op if the exact worktree directory is already a valid checkout of `repoRoot`.
  if (existingKind === 'dir') {
    const existing = await inspectExistingWorktreeCheckout(
      deps,
      machine,
      repoRoot,
      effectiveWorktreePath,
    )
    if (!existing.valid) {
      throw new Error(
        `Refusing to overwrite non-worktree directory at "${effectiveWorktreePath}"`,
      )
    }
    return {
      machine,
      repoRoot,
      worktreePath: effectiveWorktreePath,
      branchName: existing.branchName ?? requestedBranch ?? 'HEAD',
      baseRef: requestedBaseRef ?? 'HEAD',
      recreated: false,
      reusedBranch: true,
      setup: { ran: false },
    }
  }

  // Clear stale admin metadata before recreating at the exact prior path.
  await deps.runGit(machine, repoRoot, ['worktree', 'prune'])

  const listRes = await deps.runGitStrict(
    machine,
    repoRoot,
    ['worktree', 'list', '--porcelain'],
    'Failed to list Git worktrees before recreation',
  )
  const checkedOutBranches = new Set(
    parseWorktreeListPorcelain(listRes.stdout)
      .map((w) => w.branch)
      .filter((b): b is string => Boolean(b)),
  )

  const canReattachBranch =
    Boolean(requestedBranch) &&
    !checkedOutBranches.has(requestedBranch!) &&
    (await refExists(deps, machine, repoRoot, `refs/heads/${requestedBranch!}`))

  let chosenBranch: string
  let startPoint: string
  let reusedBranch: boolean
  let createdNewBranch: boolean

  if (canReattachBranch) {
    chosenBranch = requestedBranch!
    startPoint = requestedBaseRef ?? chosenBranch
    reusedBranch = true
    createdNewBranch = false
    await deps.runGitStrict(
      machine,
      repoRoot,
      ['worktree', 'add', '--', effectiveWorktreePath, chosenBranch],
      `Failed to re-attach Git worktree at "${effectiveWorktreePath}"`,
    )
  } else {
    startPoint = await resolveFreshStartPoint(
      deps,
      machine,
      repoRoot,
      requestedBaseRef,
    )
    chosenBranch = await pickFreshBranchName(
      deps,
      machine,
      repoRoot,
      requestedBranch,
    )
    reusedBranch = false
    createdNewBranch = true
    await deps.runGitStrict(
      machine,
      repoRoot,
      [
        'worktree',
        'add',
        '-b',
        chosenBranch,
        '--',
        effectiveWorktreePath,
        startPoint,
      ],
      `Failed to recreate Git worktree at "${effectiveWorktreePath}"`,
    )
  }

  let setup: WorktreeSetupResult = { ran: false }
  if (input.runSetupScript !== false) {
    try {
      setup = await runWorktreeSetupScript(deps.execCtx, {
        machine,
        repoRoot,
        worktreePath: effectiveWorktreePath,
        branchName: chosenBranch,
        baseRef: startPoint,
      })
    } catch (error) {
      // Roll back the recreated directory; NEVER delete a pre-existing branch.
      await deps
        .runGit(machine, repoRoot, [
          'worktree',
          'remove',
          '--force',
          effectiveWorktreePath,
        ])
        .catch(() => {})
      if (createdNewBranch) {
        await deps
          .runGit(machine, repoRoot, ['branch', '-D', '--', chosenBranch])
          .catch(() => {})
      }
      throw error
    }
  }

  return {
    machine,
    repoRoot,
    worktreePath: effectiveWorktreePath,
    branchName: chosenBranch,
    baseRef: startPoint,
    recreated: true,
    reusedBranch,
    setup,
  }
}
