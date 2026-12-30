/**
 * Unified stateless local + remote `GitWorktreeService` for Herdr and Projects.
 *
 * - Git (`git worktree list --porcelain`) is the single source of truth (zero SQLite state).
 * - Delegates execution/validation/parsing to `worktree-exec.ts`, landed verification to
 *   `worktree-landed.ts`, and throttled `gh pr` queries to `worktree-pr.ts`.
 * - Strictly Electron-free so Desktop main, Mobile Bridge, and tests share one implementation.
 */

import { statSync } from 'node:fs'
import path from 'node:path'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import type {
  HerdrCheckoutPrWorktreeInput,
  HerdrCheckoutPrWorktreeResult,
  HerdrGetWorktreePrStatusInput,
  HerdrInspectWorktreeInput,
  HerdrListWorktreeBranchesResult,
  HerdrLookupWorktreePrInput,
  HerdrLookupWorktreePrResult,
  HerdrRemoveWorktreeInput,
  HerdrRemoveWorktreeResult,
  HerdrWorktreeBranch,
  HerdrWorktreeEntry,
  HerdrWorktreeInspection,
  HerdrWorktreePrStatus,
} from '../../shared/herdr-worktree.ts'
import {
  type CreatedWorktreeResult,
  type CreateWorktreeInput,
  checkoutPrWorktree as checkoutPrWorktreeImpl,
  createLinkedWorktree,
  lookupWorktreePr as lookupWorktreePrImpl,
  type WorktreeCheckoutDeps,
} from './worktree-checkout.ts'
import {
  assertValidGitRef,
  assertValidMachineName,
  assertValidWorktreePath,
  buildNonGitWorktreeInspection,
  buildWorktreeInspectionWarnings,
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_SETUP_TIMEOUT_MS,
  execWorktreeCommand,
  HEX_SHA_RE,
  isMissingPathError,
  isNotGitRepoStderr,
  type LocalGitCommandRunner,
  normalizeResolvedPath,
  parseGitStatusPorcelain,
  parseWorktreeListPorcelain,
  resolveDefaultBranchFromRefs,
  resolveEffectiveWorktreePath,
  type WorktreeExecContext,
} from './worktree-exec.ts'
import {
  checkWorktreeLanded,
  type WorktreeGitExecResult,
  WorktreeLandedCache,
} from './worktree-landed.ts'
import {
  type WorktreeCommandExec,
  WorktreePrService,
  type WorktreePrServiceOptions,
} from './worktree-pr.ts'
import {
  isManagedWorktreePathImpl,
  type RecreateWorktreeAtPathInput,
  type RecreateWorktreeAtPathResult,
  recreateWorktreeAtPath as recreateWorktreeAtPathImpl,
} from './worktree-recreate.ts'
import {
  type PrepareManagedTrustInput,
  type PrepareManagedTrustResult,
  prepareManagedDirectoryTrust,
  resolveLinkedWorktreeRepoRoot,
  resolveWorktreeLockKey,
  revokeManagedWorktreeTrust,
} from './worktree-trust.ts'
import { withAsyncKeyLock } from './worktree-trust-toml.ts'

const worktreeGitQueues = new Map<string, Promise<void>>()

export type {
  CreatedWorktreeResult,
  CreateWorktreeInput,
  LocalGitCommandRunner,
  PrepareManagedTrustInput,
  PrepareManagedTrustResult,
}

export type GitWorktreeServiceOptions = {
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
  home?: string
  env?: Record<string, string | undefined>
  userDataDir?: string
  landedCachePath?: string
  gitTimeoutMs?: number
  setupTimeoutMs?: number
  /** Optional local git override (preserves `launch.ts` / `worktree.ts` test hooks). */
  runGit?: LocalGitCommandRunner
  /** Optional full local+remote command runner override for deterministic tests. */
  execCommand?: WorktreeCommandExec
  /** Fall back to `hc exec --on <machine>` when `machineExec` is omitted (default `true`). */
  allowHcCliFallback?: boolean
  prServiceOptions?: Partial<Omit<WorktreePrServiceOptions, 'exec'>>
}

export class GitWorktreeService {
  readonly landedCache: WorktreeLandedCache
  private readonly execCtx: WorktreeExecContext
  private readonly prService: WorktreePrService
  private disposed = false

  constructor(options: GitWorktreeServiceOptions = {}) {
    this.execCtx = {
      machineExec: options.machineExec,
      home: options.home,
      env: options.env,
      gitTimeoutMs: options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      setupTimeoutMs: options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS,
      localGitOverride: options.runGit,
      execOverride: options.execCommand,
      allowHcCliFallback: options.allowHcCliFallback ?? true,
    }
    this.landedCache = new WorktreeLandedCache({
      cacheFilePath: options.landedCachePath,
      home: options.home,
      userDataDir: options.userDataDir,
    })
    this.prService = new WorktreePrService({
      exec: (input) => {
        this.assertNotDisposed()
        return execWorktreeCommand(this.execCtx, input)
      },
      ...options.prServiceOptions,
    })
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('GitWorktreeService is disposed')
    }
  }

  private assertLocalDirectoryExists(dirPath: string, label: string): void {
    if (this.execCtx.execOverride || this.execCtx.localGitOverride) return
    const st = statSync(dirPath, { throwIfNoEntry: false })
    if (!st) {
      throw new Error(`${label} does not exist: ${dirPath}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`${label} is not a directory: ${dirPath}`)
    }
  }

  /**
   * Unified Git runner across local (`machine === null`) and remote (`machine !== null`)
   * hosts. Uses argv arrays only — zero shell interpolation.
   */
  async runGit(
    machine: string | null,
    cwd: string,
    args: readonly string[],
    options?: { timeoutMs?: number },
  ): Promise<WorktreeGitExecResult> {
    this.assertNotDisposed()
    const validMachine = assertValidMachineName(machine)
    const validCwd = assertValidWorktreePath(cwd, 'cwd', validMachine)
    const run = () =>
      execWorktreeCommand(this.execCtx, {
        machine: validMachine,
        cwd: validCwd,
        argv: ['git', ...args],
        env: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
        timeoutMs: options?.timeoutMs ?? this.execCtx.gitTimeoutMs,
      })
    return args[0] === 'worktree'
      ? withAsyncKeyLock(
          worktreeGitQueues,
          resolveWorktreeLockKey(validMachine, validCwd),
          run,
        )
      : run()
  }

  private async runGitStrict(
    machine: string | null,
    cwd: string,
    args: readonly string[],
    errorPrefix: string,
    options?: { timeoutMs?: number },
  ): Promise<WorktreeGitExecResult> {
    const res = await this.runGit(machine, cwd, args, options)
    if (res.timedOut) {
      throw new Error(`${errorPrefix}: timed out`)
    }
    if (res.code !== 0) {
      const detail = res.stderr.trim() || `exit code ${res.code ?? 1}`
      throw new Error(`${errorPrefix}: ${detail}`)
    }
    return res
  }

  private async resolveRepoTopLevel(
    machine: string | null,
    repoPath: string,
  ): Promise<string> {
    const effective = await resolveEffectiveWorktreePath(
      this.execCtx,
      machine,
      repoPath,
      'repoPath',
    )
    if (machine === null) {
      this.assertLocalDirectoryExists(effective, 'Workspace folder')
    }
    const res = await this.runGit(machine, effective, [
      'rev-parse',
      '--show-toplevel',
    ])
    if (res.timedOut) {
      throw new Error(`Timed out inspecting Git repository at ${effective}`)
    }
    if (res.code !== 0) {
      if (isMissingPathError(res)) {
        throw new Error(`Workspace folder does not exist: ${effective}`)
      }
      const detail = res.stderr.trim() || `exit code ${res.code ?? 1}`
      throw new Error(`Selected folder is not a Git repository (${detail})`)
    }
    const top = res.stdout.trim()
    if (!top) throw new Error('Selected folder is not a Git repository')
    return top
  }

  private async detectDefaultBranch(
    machine: string | null,
    repoRoot: string,
    currentBranch: string | null,
  ): Promise<{
    defaultBranch: string | null
    baseRef: string | null
    refs: Map<string, string>
  }> {
    const [originHeadRes, refsRes] = await Promise.all([
      this.runGit(machine, repoRoot, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'refs/remotes/origin/HEAD',
      ]),
      this.runGit(machine, repoRoot, [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname)%09%(objectname)',
        'refs/heads',
        'refs/remotes/origin',
      ]),
    ])
    const originHead =
      !originHeadRes.timedOut && originHeadRes.code === 0
        ? originHeadRes.stdout.trim() || null
        : null
    const refs = new Map<string, string>()
    if (!refsRes.timedOut && refsRes.code === 0) {
      for (const line of refsRes.stdout.split(/\r?\n/)) {
        if (!line) continue
        const tab = line.indexOf('\t')
        const refName = tab >= 0 ? line.slice(0, tab).trim() : line.trim()
        const sha = tab >= 0 ? line.slice(tab + 1).trim() : ''
        if (!refName || refName === 'refs/remotes/origin/HEAD') continue
        refs.set(refName, HEX_SHA_RE.test(sha) ? sha : '')
      }
    }
    const { defaultBranch, baseRef } = resolveDefaultBranchFromRefs(
      originHead,
      new Set(refs.keys()),
      currentBranch,
    )
    return { defaultBranch, baseRef, refs }
  }

  async listWorktrees(
    machine: string | null,
    repoPath: string,
  ): Promise<{ repoRoot: string; worktrees: HerdrWorktreeEntry[] }> {
    this.assertNotDisposed()
    const validMachine = assertValidMachineName(machine)
    const topLevel = await this.resolveRepoTopLevel(validMachine, repoPath)
    const listRes = await this.runGitStrict(
      validMachine,
      topLevel,
      ['worktree', 'list', '--porcelain'],
      'Failed to list Git worktrees',
    )
    const worktrees = parseWorktreeListPorcelain(listRes.stdout)
    const repoRoot = worktrees[0]?.path || topLevel
    return { repoRoot, worktrees }
  }

  async listBranches(
    machine: string | null,
    repoPath: string,
  ): Promise<HerdrListWorktreeBranchesResult> {
    this.assertNotDisposed()
    const validMachine = assertValidMachineName(machine)
    const topLevel = await this.resolveRepoTopLevel(validMachine, repoPath)
    const [listRes, currentRes] = await Promise.all([
      this.runGitStrict(
        validMachine,
        topLevel,
        ['worktree', 'list', '--porcelain'],
        'Failed to list Git worktrees',
      ),
      this.runGit(validMachine, topLevel, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ]),
    ])
    const worktrees = parseWorktreeListPorcelain(listRes.stdout)
    const repoRoot = worktrees[0]?.path || topLevel
    const currentBranch =
      !currentRes.timedOut && currentRes.code === 0
        ? currentRes.stdout.trim() || null
        : null
    const { defaultBranch, refs } = await this.detectDefaultBranch(
      validMachine,
      topLevel,
      currentBranch,
    )

    const localBranches: HerdrWorktreeBranch[] = []
    const remoteBranches: HerdrWorktreeBranch[] = []
    for (const [refName, sha] of refs) {
      if (refName.startsWith('refs/heads/')) {
        const name = refName.slice('refs/heads/'.length)
        localBranches.push({
          name,
          kind: 'local',
          isCurrent: name === currentBranch,
          isDefault: name === defaultBranch,
          commitSha: sha || null,
        })
      } else if (refName.startsWith('refs/remotes/origin/')) {
        const short = refName.slice('refs/remotes/origin/'.length)
        remoteBranches.push({
          name: `origin/${short}`,
          kind: 'remote',
          isCurrent: false,
          isDefault: short === defaultBranch,
          commitSha: sha || null,
        })
      }
    }

    localBranches.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return 0
    })
    remoteBranches.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
      return 0
    })

    return {
      repoRoot,
      currentBranch,
      defaultBranch,
      branches: [...localBranches, ...remoteBranches],
      worktrees,
    }
  }

  private checkoutDeps(): WorktreeCheckoutDeps {
    return {
      execCtx: this.execCtx,
      resolveRepoTopLevel: (machine, repoPath) =>
        this.resolveRepoTopLevel(machine, repoPath),
      runGit: (machine, cwd, args, options) =>
        this.runGit(machine, cwd, args, options),
      runGitStrict: (machine, cwd, args, errorPrefix, options) =>
        this.runGitStrict(machine, cwd, args, errorPrefix, options),
    }
  }

  async createWorktree(
    input: CreateWorktreeInput,
  ): Promise<CreatedWorktreeResult> {
    this.assertNotDisposed()
    return createLinkedWorktree(this.checkoutDeps(), input)
  }

  async recreateWorktreeAtPath(
    input: RecreateWorktreeAtPathInput,
  ): Promise<RecreateWorktreeAtPathResult> {
    this.assertNotDisposed()
    return recreateWorktreeAtPathImpl(this.checkoutDeps(), input)
  }

  async isManagedWorktreePath(
    machine: string | null,
    worktreePath: string,
  ): Promise<boolean> {
    this.assertNotDisposed()
    return isManagedWorktreePathImpl(this.execCtx, machine, worktreePath)
  }

  async lookupPr(
    input: HerdrLookupWorktreePrInput,
  ): Promise<HerdrLookupWorktreePrResult> {
    this.assertNotDisposed()
    return lookupWorktreePrImpl(this.checkoutDeps(), input)
  }

  async checkoutPrWorktree(
    input: HerdrCheckoutPrWorktreeInput,
  ): Promise<HerdrCheckoutPrWorktreeResult> {
    this.assertNotDisposed()
    return checkoutPrWorktreeImpl(this.checkoutDeps(), input)
  }

  /**
   * Resolves the parent repository checkout root for a linked worktree path.
   * Returns `null` when `worktreePath` is not a linked Git worktree.
   */
  async resolveManagedWorktreeRepoRoot(
    machine: string | null,
    worktreePath: string,
  ): Promise<string | null> {
    this.assertNotDisposed()
    return resolveLinkedWorktreeRepoRoot(
      this.execCtx,
      (m, cwd, args) => this.runGit(m, cwd, args),
      machine,
      worktreePath,
    )
  }

  /** Prepares automatic 5-engine directory trust for a Vela-managed directory. */
  async prepareManagedDirectoryTrust(
    input: PrepareManagedTrustInput,
  ): Promise<PrepareManagedTrustResult> {
    this.assertNotDisposed()
    return prepareManagedDirectoryTrust(this.execCtx, input)
  }

  /** Removes Claude/Codex trust entries for a removed managed worktree. */
  async revokeManagedWorktreeTrust(input: {
    machine: string | null
    worktreePath: string
  }): Promise<void> {
    if (this.disposed) return
    return revokeManagedWorktreeTrust(this.execCtx, input)
  }

  async inspectWorktree(
    input: HerdrInspectWorktreeInput,
  ): Promise<HerdrWorktreeInspection> {
    this.assertNotDisposed()
    const machine = assertValidMachineName(input.machine)
    const effectivePath = await resolveEffectiveWorktreePath(
      this.execCtx,
      machine,
      input.worktreePath,
      'worktreePath',
    )
    if (machine === null) {
      this.assertLocalDirectoryExists(effectivePath, 'Worktree path')
    }

    const topRes = await this.runGit(machine, effectivePath, [
      'rev-parse',
      '--show-toplevel',
    ])
    if (topRes.timedOut) {
      throw new Error(`Timed out inspecting worktree at ${effectivePath}`)
    }
    if (topRes.code !== 0) {
      if (isMissingPathError(topRes)) {
        throw new Error(`Worktree path does not exist: ${effectivePath}`)
      }
      if (isNotGitRepoStderr(topRes.stderr)) {
        return buildNonGitWorktreeInspection(machine, effectivePath)
      }
      throw new Error(
        `Failed to inspect Git worktree at ${effectivePath}: ${topRes.stderr.trim() || `exit code ${topRes.code ?? 1}`}`,
      )
    }

    const worktreePath = topRes.stdout.trim() || effectivePath
    const [dirsRes, listRes, statusRes, headRes, branchRes] = await Promise.all(
      [
        this.runGitStrict(
          machine,
          worktreePath,
          ['rev-parse', '--git-dir', '--git-common-dir'],
          'Failed to inspect Git worktree metadata',
        ),
        this.runGitStrict(
          machine,
          worktreePath,
          ['worktree', 'list', '--porcelain'],
          'Failed to list Git worktrees',
        ),
        this.runGitStrict(
          machine,
          worktreePath,
          ['status', '--porcelain=v1'],
          'Failed to inspect Git worktree status',
        ),
        this.runGit(machine, worktreePath, [
          'rev-parse',
          '--verify',
          'HEAD^{commit}',
        ]),
        this.runGit(machine, worktreePath, [
          'symbolic-ref',
          '--quiet',
          '--short',
          'HEAD',
        ]),
      ],
    )

    const dirLines = dirsRes.stdout.trim().split(/\r?\n/)
    const resolvedGitDir = normalizeResolvedPath(
      worktreePath,
      dirLines[0]?.trim() || '.git',
      machine,
    )
    const resolvedCommonDir = normalizeResolvedPath(
      worktreePath,
      dirLines[1]?.trim() || '.git',
      machine,
    )
    const worktrees = parseWorktreeListPorcelain(listRes.stdout)
    const repoRoot =
      worktrees[0]?.path ||
      (machine === null
        ? path.dirname(resolvedCommonDir)
        : path.posix.dirname(resolvedCommonDir))
    const isWorktree = resolvedGitDir !== resolvedCommonDir

    const status = parseGitStatusPorcelain(statusRes.stdout)
    const headSha =
      !headRes.timedOut &&
      headRes.code === 0 &&
      HEX_SHA_RE.test(headRes.stdout.trim())
        ? headRes.stdout.trim()
        : null
    const branchName =
      !branchRes.timedOut && branchRes.code === 0
        ? branchRes.stdout.trim() || null
        : null
    const detached = headSha !== null && branchName === null

    const mainBranch = worktrees[0]?.branch ?? null
    const defaultBranchFallback = isWorktree
      ? mainBranch && mainBranch !== branchName
        ? mainBranch
        : null
      : branchName
    const { defaultBranch, baseRef } = await this.detectDefaultBranch(
      machine,
      worktreePath,
      defaultBranchFallback,
    )
    let baseSha: string | null = null
    if (baseRef) {
      const baseRes = await this.runGit(machine, worktreePath, [
        'rev-parse',
        '--verify',
        `${baseRef}^{commit}`,
      ])
      if (
        !baseRes.timedOut &&
        baseRes.code === 0 &&
        HEX_SHA_RE.test(baseRes.stdout.trim())
      ) {
        baseSha = baseRes.stdout.trim()
      }
    }

    const [upstreamCountRes, aheadDefaultRes, landedState] = await Promise.all([
      headSha
        ? this.runGit(machine, worktreePath, [
            'rev-list',
            '--count',
            '@{upstream}..HEAD',
          ])
        : Promise.resolve(null),
      headSha && baseSha
        ? this.runGit(machine, worktreePath, [
            'rev-list',
            '--count',
            `${baseSha}..${headSha}`,
          ])
        : Promise.resolve(null),
      checkWorktreeLanded({
        runGit: (args, cwd) => this.runGit(machine, cwd, args),
        worktreePath,
        dirty: status.dirty,
        headSha,
        baseRef,
        baseSha,
        cache: this.landedCache,
      }),
    ])

    const aheadOfDefaultCount =
      aheadDefaultRes && !aheadDefaultRes.timedOut && aheadDefaultRes.code === 0
        ? Math.max(0, Number.parseInt(aheadDefaultRes.stdout.trim(), 10) || 0)
        : 0
    const unpushedCount =
      upstreamCountRes &&
      !upstreamCountRes.timedOut &&
      upstreamCountRes.code === 0
        ? Math.max(0, Number.parseInt(upstreamCountRes.stdout.trim(), 10) || 0)
        : landedState.landed
          ? 0
          : aheadOfDefaultCount

    const warnings = buildWorktreeInspectionWarnings({
      isWorktree,
      dirty: status.dirty,
      dirtyCount: status.dirtyCount,
      stagedCount: status.stagedCount,
      unstagedCount: status.unstagedCount,
      untrackedCount: status.untrackedCount,
      branchName,
      baseRef,
      unpushedCount,
      landedState,
    })

    const safeToRemove = isWorktree && !status.dirty && landedState.landed
    return {
      machine,
      isGitRepo: true,
      isWorktree,
      repoRoot,
      worktreePath,
      branchName,
      detached,
      defaultBranch,
      headSha,
      ...status,
      unpushedCount,
      aheadOfDefaultCount,
      landed: landedState.landed,
      landedState,
      safeToRemove,
      warnings,
    }
  }

  async removeWorktree(
    input: HerdrRemoveWorktreeInput,
  ): Promise<HerdrRemoveWorktreeResult> {
    this.assertNotDisposed()
    const machine = assertValidMachineName(input.machine)
    const force = input.force === true
    const deleteBranch = input.deleteBranch === true

    const inspection = await this.inspectWorktree({
      machine,
      worktreePath: input.worktreePath,
    })
    if (!inspection.isGitRepo || !inspection.repoRoot) {
      throw new Error(
        `Cannot remove worktree: "${input.worktreePath}" is not a Git repository`,
      )
    }
    if (!inspection.isWorktree) {
      throw new Error(
        `Refusing to remove main repository checkout "${inspection.worktreePath}"; only linked Git worktrees can be removed`,
      )
    }
    if (!force && !inspection.safeToRemove) {
      const reasons =
        inspection.warnings.length > 0
          ? inspection.warnings.join(' ')
          : 'Worktree is not clean and landed on the default branch.'
      throw new Error(
        `Refusing unsafe worktree removal for "${inspection.worktreePath}": ${reasons} Pass force: true to override.`,
      )
    }

    await this.runGitStrict(
      machine,
      inspection.repoRoot,
      [
        'worktree',
        'remove',
        ...(force ? ['--force'] : []),
        inspection.worktreePath,
      ],
      `Failed to remove Git worktree "${inspection.worktreePath}"`,
    )

    // Revoke managed worktree trust immediately after removing the worktree
    // directory so a subsequent branch-deletion error never leaks stale entries.
    await this.revokeManagedWorktreeTrust({
      machine,
      worktreePath: inspection.worktreePath,
    }).catch(() => undefined)

    let branchDeleted = false
    let deletedBranch: string | null = null
    if (deleteBranch && inspection.branchName) {
      if (
        inspection.defaultBranch &&
        inspection.branchName === inspection.defaultBranch
      ) {
        throw new Error(
          `Worktree removed, but refusing to delete default branch "${inspection.branchName}"`,
        )
      }
      const useForceDelete =
        force || inspection.landedState.reason === 'patch_equivalent'
      const delRes = await this.runGit(machine, inspection.repoRoot, [
        'branch',
        useForceDelete ? '-D' : '-d',
        '--',
        inspection.branchName,
      ])
      if (delRes.timedOut) {
        throw new Error(
          `Worktree removed, but deleting branch "${inspection.branchName}" timed out`,
        )
      }
      if (delRes.code !== 0) {
        const notMergedLocally = delRes.stderr
          .toLowerCase()
          .includes('not fully merged')
        if (!useForceDelete && inspection.landed && notMergedLocally) {
          await this.runGitStrict(
            machine,
            inspection.repoRoot,
            ['branch', '-D', '--', inspection.branchName],
            `Worktree removed, but failed to delete branch "${inspection.branchName}"`,
          )
        } else {
          const detail = delRes.stderr.trim() || `exit code ${delRes.code ?? 1}`
          throw new Error(
            `Worktree removed, but failed to delete branch "${inspection.branchName}": ${detail}`,
          )
        }
      }
      branchDeleted = true
      deletedBranch = inspection.branchName
    }

    return {
      removed: true,
      worktreePath: inspection.worktreePath,
      branchDeleted,
      deletedBranch,
      inspection,
    }
  }

  async getPrStatus(
    input: HerdrGetWorktreePrStatusInput,
  ): Promise<HerdrWorktreePrStatus> {
    this.assertNotDisposed()
    const machine = assertValidMachineName(input.machine)
    const topLevel = await this.resolveRepoTopLevel(machine, input.repoPath)
    let branch: string | null
    if (input.branch?.trim()) {
      branch = assertValidGitRef(input.branch, 'branch')
    } else {
      const branchRes = await this.runGit(machine, topLevel, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ])
      branch =
        !branchRes.timedOut && branchRes.code === 0
          ? branchRes.stdout.trim() || null
          : null
    }
    return this.prService.getPrStatus(input, {
      machine,
      repoRoot: topLevel,
      branch,
    })
  }

  dispose(): void {
    this.disposed = true
    this.prService.dispose()
  }
}
