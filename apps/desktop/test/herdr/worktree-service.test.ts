import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import {
  assertValidGitRef,
  assertValidMachineName,
  assertValidWorktreePath,
  parseGitStatusPorcelain,
  parseWorktreeListPorcelain,
} from '../../src/main/herdr/worktree-exec.ts'
import {
  checkWorktreeLanded,
  WorktreeLandedCache,
} from '../../src/main/herdr/worktree-landed.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
} from '../../src/shared/herdr.ts'

const tempDirs: string[] = []
const services: GitWorktreeService[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackService(svc: GitWorktreeService): GitWorktreeService {
  services.push(svc)
  return svc
}

afterEach(() => {
  for (const svc of services.splice(0)) svc.dispose()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Vela Test',
  GIT_AUTHOR_EMAIL: 'test@vela.local',
  GIT_COMMITTER_NAME: 'Vela Test',
  GIT_COMMITTER_EMAIL: 'test@vela.local',
  GIT_TERMINAL_PROMPT: '0',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  }).trim()
}

function initRepoWithOrigin(
  root: string,
  repoName = 'demo-repo',
): {
  bareOrigin: string
  repoDir: string
  homeDir: string
  cachePath: string
} {
  const bareOrigin = join(root, 'origin.git')
  const repoDir = join(root, repoName)
  const homeDir = join(root, 'home')
  mkdirSync(bareOrigin, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })

  git(bareOrigin, 'init', '--bare', '-b', 'main')
  git(repoDir, 'init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8')
  git(repoDir, 'add', 'README.md')
  git(repoDir, 'commit', '-m', 'Initial commit')
  git(repoDir, 'remote', 'add', 'origin', bareOrigin)
  git(repoDir, 'push', '-u', 'origin', 'main')
  git(repoDir, 'remote', 'set-head', 'origin', 'main')

  return {
    bareOrigin,
    repoDir,
    homeDir,
    cachePath: join(homeDir, '.vela', 'herdr-worktree-landed-cache.json'),
  }
}

function makeLocalBackedRemoteExec(remoteHome: string) {
  const calls: HerdrExecOptions[] = []
  const machineExec = async (
    opts: HerdrExecOptions,
  ): Promise<HerdrExecResult> => {
    calls.push(opts)
    const argv = opts.argv ?? []
    const res = spawnSync(argv[0]!, argv.slice(1), {
      cwd: opts.cwd || remoteHome,
      env: {
        ...GIT_ENV,
        HOME: remoteHome,
        ...(opts.env ?? {}),
      },
      encoding: 'utf8',
      timeout: (opts.timeout ?? 15) * 1000,
    })
    const stdout = res.stdout ?? ''
    const stderr = res.stderr ?? ''
    return {
      stdout,
      stderr,
      stdoutBytes: Buffer.from(stdout, 'utf8'),
      stderrBytes: Buffer.from(stderr, 'utf8'),
      stdoutBase64: Buffer.from(stdout, 'utf8').toString('base64'),
      stderrBase64: Buffer.from(stderr, 'utf8').toString('base64'),
      code: res.status,
      signal: null,
      truncated: false,
      timed_out: res.error?.message?.includes('ETIMEDOUT') === true,
      ms: 5,
    }
  }
  return { machineExec, calls }
}

describe('GitWorktreeService validation & pure Git parsers', () => {
  test('strictly rejects invalid machine names, git refs, and paths', () => {
    expect(assertValidMachineName(null)).toBeNull()
    expect(assertValidMachineName('  ')).toBeNull()
    expect(assertValidMachineName('mbp-1.local_2')).toBe('mbp-1.local_2')
    for (const bad of ['-bad', 'a;rm -rf /', 'bad space', 'a\nb', 'a\0b']) {
      expect(() => assertValidMachineName(bad)).toThrow(TypeError)
    }

    expect(assertValidGitRef('origin/main')).toBe('origin/main')
    expect(assertValidGitRef('feat/worktree-v2.1')).toBe('feat/worktree-v2.1')
    for (const badRef of [
      '',
      '--upload-pack=evil',
      '-c',
      'a..b',
      'main@{0}',
      'feat//x',
      'feat.lock',
      'bad ref',
      'bad\0ref',
      '/abs',
      'tail/',
      'a~1',
      'a^2',
      'a:b',
    ]) {
      expect(() => assertValidGitRef(badRef)).toThrow(TypeError)
    }

    expect(assertValidWorktreePath('/tmp/wt', 'worktreePath', 'mbp')).toBe(
      '/tmp/wt',
    )
    expect(assertValidWorktreePath('~/repo', 'repoPath', 'mbp')).toBe('~/repo')
    expect(() =>
      assertValidWorktreePath('relative/repo', 'repoPath', 'mbp'),
    ).toThrow(TypeError)
    expect(() => assertValidWorktreePath('-flag', 'repoPath', null)).toThrow(
      TypeError,
    )
    expect(() =>
      assertValidWorktreePath('/tmp/bad\npath', 'repoPath', null),
    ).toThrow(TypeError)
  })

  test('parses git worktree list --porcelain and git status --porcelain=v1 accurately', () => {
    const sha1 = '1'.repeat(40)
    const sha2 = '2'.repeat(40)
    const porcelain = [
      "worktree /Users/dev/repo's main",
      `HEAD ${sha1}`,
      'branch refs/heads/main',
      '',
      'worktree /Users/dev/.vela/herdr-worktrees/repo-feat',
      `HEAD ${sha2}`,
      'detached',
      'locked active agent',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')

    expect(parseWorktreeListPorcelain(porcelain)).toEqual([
      {
        path: "/Users/dev/repo's main",
        head: sha1,
        branch: 'main',
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
        isMain: true,
      },
      {
        path: '/Users/dev/.vela/herdr-worktrees/repo-feat',
        head: sha2,
        branch: null,
        bare: false,
        detached: true,
        locked: true,
        lockReason: 'active agent',
        prunable: true,
        pruneReason: 'gitdir file points to non-existent location',
        isMain: false,
      },
    ])

    const status = parseGitStatusPorcelain(
      ['M  staged.ts', ' M unstaged.ts', 'MM both.ts', '?? untracked.txt'].join(
        '\n',
      ),
    )
    expect(status).toEqual({
      dirty: true,
      dirtyCount: 4,
      stagedCount: 2,
      unstagedCount: 2,
      untrackedCount: 1,
      dirtyFiles: ['staged.ts', 'unstaged.ts', 'both.ts', 'untracked.txt'],
    })
  })
})

describe('GitWorktreeService local end-to-end lifecycle & landed cache', () => {
  test('lists branches/worktrees, creates from baseRef, runs .vela/worktree-setup.sh, detects dirty/unmerged/landed, caches (head,base), and removes safely', async () => {
    const root = makeTempDir('vela-wt-local-')
    const { repoDir, homeDir, cachePath } = initRepoWithOrigin(root)

    // Add a second branch and a .vela/worktree-setup.sh hook.
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    writeFileSync(
      join(repoDir, '.vela', 'worktree-setup.sh'),
      [
        '#!/bin/sh',
        'set -eu',
        'printf "%s|%s|%s" "$VELA_WORKTREE_BRANCH" "$VELA_WORKTREE_BASE_REF" "$VELA_REPO_ROOT" > .setup-ran',
      ].join('\n'),
      'utf8',
    )
    chmodSync(join(repoDir, '.vela', 'worktree-setup.sh'), 0o755)
    git(repoDir, 'add', '.vela/worktree-setup.sh')
    git(repoDir, 'commit', '-m', 'Add worktree setup hook')
    git(repoDir, 'push', 'origin', 'main')

    git(repoDir, 'checkout', '-b', 'release/v1')
    writeFileSync(join(repoDir, 'release.txt'), 'v1\n', 'utf8')
    git(repoDir, 'add', 'release.txt')
    git(repoDir, 'commit', '-m', 'Release v1 marker')
    git(repoDir, 'checkout', 'main')

    const svc = trackService(
      new GitWorktreeService({
        home: homeDir,
        landedCachePath: cachePath,
      }),
    )

    // 1. listBranches detects defaultBranch from origin/HEAD and lists local + remote branches.
    const listed = await svc.listBranches(null, repoDir)
    expect(listed.repoRoot).toBe(repoDir)
    expect(listed.defaultBranch).toBe('main')
    expect(listed.currentBranch).toBe('main')
    expect(listed.branches.find((b) => b.name === 'main')?.isDefault).toBe(true)
    expect(listed.branches.some((b) => b.name === 'release/v1')).toBe(true)
    expect(listed.branches.some((b) => b.name === 'origin/main')).toBe(true)
    expect(listed.worktrees).toHaveLength(1)
    expect(listed.worktrees[0]!.isMain).toBe(true)

    // 2. Inspect main checkout -> isWorktree: false, refuses removeWorktree even with force: true.
    const mainInspect = await svc.inspectWorktree({
      machine: null,
      worktreePath: repoDir,
    })
    expect(mainInspect.isGitRepo).toBe(true)
    expect(mainInspect.isWorktree).toBe(false)
    expect(mainInspect.safeToRemove).toBe(false)
    await expect(
      svc.removeWorktree({ machine: null, worktreePath: repoDir, force: true }),
    ).rejects.toThrow(/main repository checkout/)

    // 3. Create worktree from origin/main -> runs .vela/worktree-setup.sh.
    const created = await svc.createWorktree({
      machine: null,
      repoPath: repoDir,
      baseRef: 'origin/main',
      agentHint: 'claude',
      idSuffix: 'wt01',
    })
    expect(created.branchName).toBe('herdr/claude-wt01')
    expect(created.worktreePath).toBe(
      join(homeDir, '.vela', 'herdr-worktrees', 'demo-repo-claude-wt01'),
    )
    expect(created.setup.ran).toBe(true)
    expect(readFileSync(join(created.worktreePath, '.setup-ran'), 'utf8')).toBe(
      `herdr/claude-wt01|origin/main|${repoDir}`,
    )

    // 4. Dirty file (.setup-ran untracked) -> dirty: true, landed: false, unsafe removal fails loudly!
    const dirtyInspect = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(dirtyInspect.isWorktree).toBe(true)
    expect(dirtyInspect.dirty).toBe(true)
    expect(dirtyInspect.untrackedCount).toBe(1)
    expect(dirtyInspect.landed).toBe(false)
    expect(dirtyInspect.landedState.reason).toBe('dirty')
    expect(dirtyInspect.safeToRemove).toBe(false)
    await expect(
      svc.removeWorktree({ machine: null, worktreePath: created.worktreePath }),
    ).rejects.toThrow(/Refusing unsafe worktree removal/)

    // 5. Commit feature change (remove .setup-ran first) -> clean, unmerged -> landed: false.
    rmSync(join(created.worktreePath, '.setup-ran'))
    writeFileSync(
      join(created.worktreePath, 'feature.ts'),
      'export const a = 1\n',
    )
    git(created.worktreePath, 'add', 'feature.ts')
    git(created.worktreePath, 'commit', '-m', 'Add feature a')

    const unmergedInspect = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(unmergedInspect.dirty).toBe(false)
    expect(unmergedInspect.landed).toBe(false)
    expect(unmergedInspect.landedState.reason).toBe('unmerged')
    expect(unmergedInspect.aheadOfDefaultCount).toBe(1)
    expect(unmergedInspect.safeToRemove).toBe(false)
    await expect(
      svc.removeWorktree({ machine: null, worktreePath: created.worktreePath }),
    ).rejects.toThrow(/unmerged commit/)

    // 6. Merge into main (with --no-ff so headSha !== baseSha) and push to origin/main.
    git(repoDir, 'merge', '--no-ff', created.branchName, '-m', 'Merge feature')
    git(repoDir, 'push', 'origin', 'main')

    const landedFirst = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(landedFirst.landed).toBe(true)
    expect(landedFirst.landedState.reason).toBe('ancestor')
    expect(landedFirst.landedState.cached).toBe(false)
    expect(landedFirst.safeToRemove).toBe(true)
    expect(existsSync(cachePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(cachePath).mode & 0o777).toBe(0o600)
    }

    // 7. Brand-new service instance reads on-disk (head, base) JSON cache -> cached: true!
    const freshSvc = trackService(
      new GitWorktreeService({
        home: homeDir,
        landedCachePath: cachePath,
      }),
    )
    const landedSecond = await freshSvc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(landedSecond.landed).toBe(true)
    expect(landedSecond.landedState.reason).toBe('ancestor')
    expect(landedSecond.landedState.cached).toBe(true)

    // 8. Safe removal removes both worktree directory and branch cleanly.
    const removed = await freshSvc.removeWorktree({
      machine: null,
      worktreePath: created.worktreePath,
      deleteBranch: true,
    })
    expect(removed.removed).toBe(true)
    expect(removed.branchDeleted).toBe(true)
    expect(removed.deletedBranch).toBe('herdr/claude-wt01')
    expect(existsSync(created.worktreePath)).toBe(false)
    expect(git(repoDir, 'branch', '--list', 'herdr/claude-wt01')).toBe('')
  })

  test('detects squash-merged PRs via git merge-tree --write-tree and deletes branch cleanly even when local main lags origin/main', async () => {
    const root = makeTempDir('vela-wt-squash-')
    const { bareOrigin, repoDir, homeDir, cachePath } = initRepoWithOrigin(root)
    const svc = trackService(
      new GitWorktreeService({
        home: homeDir,
        landedCachePath: cachePath,
      }),
    )

    const created = await svc.createWorktree({
      machine: null,
      repoPath: repoDir,
      branchName: 'feat/squash-me',
      idSuffix: 'sq01',
    })
    writeFileSync(
      join(created.worktreePath, 'squash.ts'),
      'export const sq = 42\n',
    )
    git(created.worktreePath, 'add', 'squash.ts')
    git(created.worktreePath, 'commit', '-m', 'Part 1')
    writeFileSync(
      join(created.worktreePath, 'squash.ts'),
      'export const sq = 99\n',
    )
    git(created.worktreePath, 'add', 'squash.ts')
    git(created.worktreePath, 'commit', '-m', 'Part 2')

    // Simulate GitHub squash-merge in a separate clone so local `main` lags behind `origin/main`!
    const otherClone = join(root, 'other-clone')
    git(root, 'clone', bareOrigin, otherClone)
    git(otherClone, 'fetch', repoDir, 'feat/squash-me')
    writeFileSync(join(otherClone, 'unrelated.txt'), 'main moved\n')
    git(otherClone, 'add', 'unrelated.txt')
    git(otherClone, 'commit', '-m', 'Unrelated main commit')
    git(otherClone, 'merge', '--squash', 'FETCH_HEAD')
    git(otherClone, 'commit', '-m', 'Squash merge feat/squash-me (#42)')
    git(otherClone, 'push', 'origin', 'main')

    // Fetch origin in repoDir without fast-forwarding local `main`.
    git(repoDir, 'fetch', 'origin')

    const inspect1 = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(inspect1.landed).toBe(true)
    expect(inspect1.landedState.reason).toBe('patch_equivalent')
    expect(inspect1.landedState.cached).toBe(false)
    expect(inspect1.safeToRemove).toBe(true)

    // Repeated inspect reuses on-disk cache.
    const inspect2 = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(inspect2.landed).toBe(true)
    expect(inspect2.landedState.reason).toBe('patch_equivalent')
    expect(inspect2.landedState.cached).toBe(true)

    // Remove worktree + delete branch works without force despite squash-merge + lagging local main!
    const removed = await svc.removeWorktree({
      machine: null,
      worktreePath: created.worktreePath,
      deleteBranch: true,
    })
    expect(removed.removed).toBe(true)
    expect(removed.branchDeleted).toBe(true)
    expect(existsSync(created.worktreePath)).toBe(false)
    expect(git(repoDir, 'branch', '--list', 'feat/squash-me')).toBe('')
  })

  test('rolls back worktree on failing, timed-out, or symlinked .vela/worktree-setup.sh', async () => {
    const root = makeTempDir('vela-wt-setup-fail-')
    const { repoDir, homeDir } = initRepoWithOrigin(root)

    // 1. Failing setup script -> throws actionable error and rolls back worktree + branch.
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    const scriptPath = join(repoDir, '.vela', 'worktree-setup.sh')
    writeFileSync(scriptPath, '#!/bin/sh\necho "missing token" >&2\nexit 7\n')
    const svc = trackService(
      new GitWorktreeService({ home: homeDir, setupTimeoutMs: 2_000 }),
    )
    await expect(
      svc.createWorktree({
        machine: null,
        repoPath: repoDir,
        branchName: 'feat/fail-setup',
        idSuffix: 'f1',
      }),
    ).rejects.toThrow(/exit code 7.*missing token/)
    expect(git(repoDir, 'branch', '--list', 'feat/fail-setup')).toBe('')
    expect((await svc.listWorktrees(null, repoDir)).worktrees).toHaveLength(1)

    // 2. Timed-out setup script -> throws timeout error and rolls back.
    writeFileSync(scriptPath, '#!/bin/sh\nexec sleep 5\n')
    const fastTimeoutSvc = trackService(
      new GitWorktreeService({ home: homeDir, setupTimeoutMs: 200 }),
    )
    await expect(
      fastTimeoutSvc.createWorktree({
        machine: null,
        repoPath: repoDir,
        branchName: 'feat/timeout-setup',
        idSuffix: 'f2',
      }),
    ).rejects.toThrow(/timed out/)
    expect(git(repoDir, 'branch', '--list', 'feat/timeout-setup')).toBe('')

    // 3. Symlinked setup script -> rejected loudly and rolled back!
    const outsideScript = join(root, 'outside.sh')
    writeFileSync(outsideScript, '#!/bin/sh\necho PWNED\n')
    rmSync(scriptPath)
    symlinkSync(outsideScript, scriptPath)
    await expect(
      svc.createWorktree({
        machine: null,
        repoPath: repoDir,
        branchName: 'feat/symlink-setup',
        idSuffix: 'f3',
      }),
    ).rejects.toThrow(/symlinked/)
    expect(git(repoDir, 'branch', '--list', 'feat/symlink-setup')).toBe('')
  })

  test('supports remote worktree create, setup script, symlink guard, inspect, and remove over machineExec with hostile repo names', async () => {
    const root = makeTempDir('vela-wt-remote-')
    // Hostile repo directory name with space + single quote + shell metachars (tests zero shell injection!).
    const { repoDir, homeDir, cachePath } = initRepoWithOrigin(
      root,
      "repo's $(echo nope)",
    )
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    writeFileSync(
      join(repoDir, '.vela', 'worktree-setup.sh'),
      '#!/bin/sh\nprintf "remote-ok:%s" "$VELA_WORKTREE_BRANCH" > .remote-setup\n',
    )
    git(repoDir, 'add', '.vela/worktree-setup.sh')
    git(repoDir, 'commit', '-m', 'Add remote setup script')
    git(repoDir, 'push', 'origin', 'main')

    const { machineExec, calls } = makeLocalBackedRemoteExec(homeDir)
    const svc = trackService(
      new GitWorktreeService({
        machineExec,
        landedCachePath: cachePath,
      }),
    )

    const created = await svc.createWorktree({
      machine: 'mbp',
      repoPath: repoDir,
      baseRef: 'origin/main',
      agentHint: 'codex',
      idSuffix: 'rm01',
    })
    expect(created.machine).toBe('mbp')
    expect(created.branchName).toBe('herdr/codex-rm01')
    expect(
      created.worktreePath.startsWith(
        join(homeDir, '.vela', 'herdr-worktrees'),
      ),
    ).toBe(true)
    expect(created.setup.ran).toBe(true)
    expect(
      readFileSync(join(created.worktreePath, '.remote-setup'), 'utf8'),
    ).toBe('remote-ok:herdr/codex-rm01')
    expect(calls.every((c) => c.on === 'mbp')).toBe(true)

    // Inspect dirty remote worktree -> unsafe removal blocked.
    const dirty = await svc.inspectWorktree({
      machine: 'mbp',
      worktreePath: created.worktreePath,
    })
    expect(dirty.machine).toBe('mbp')
    expect(dirty.isWorktree).toBe(true)
    expect(dirty.dirty).toBe(true)
    expect(dirty.landed).toBe(false)
    await expect(
      svc.removeWorktree({
        machine: 'mbp',
        worktreePath: created.worktreePath,
      }),
    ).rejects.toThrow(/Refusing unsafe worktree removal/)

    // Clean & inspect -> landed on origin/main -> removeWorktree succeeds cleanly!
    rmSync(join(created.worktreePath, '.remote-setup'))
    // Also verify `~/` remote tilde expansion works on real `/bin/sh` without leaving literal `~/`.
    const relFromHome = path.relative(homeDir, created.worktreePath)
    const tildePath = `~/${relFromHome}`
    const clean = await svc.inspectWorktree({
      machine: 'mbp',
      worktreePath: tildePath,
    })
    expect(clean.worktreePath).toBe(created.worktreePath)
    expect(clean.dirty).toBe(false)
    expect(clean.landed).toBe(true)
    expect(clean.safeToRemove).toBe(true)

    // Remote HcReplyError missing-directory spawn_failed maps to actionable "does not exist",
    // while genuine transport errors continue to throw loudly.
    const missingRpcSvc = trackService(
      new GitWorktreeService({
        machineExec: async () => {
          throw new Error(
            'cannot start folder /tmp/missing-remote-dir: No such file or directory (os error 2)',
          )
        },
      }),
    )
    await expect(
      missingRpcSvc.inspectWorktree({
        machine: 'mbp',
        worktreePath: '/tmp/missing-remote-dir',
      }),
    ).rejects.toThrow(/Worktree path does not exist: \/tmp\/missing-remote-dir/)

    const disconnectRpcSvc = trackService(
      new GitWorktreeService({
        machineExec: async () => {
          throw new Error('herdr-core is not connected')
        },
      }),
    )
    await expect(
      disconnectRpcSvc.inspectWorktree({
        machine: 'mbp',
        worktreePath: '/tmp/some-dir',
      }),
    ).rejects.toThrow('herdr-core is not connected')

    const removed = await svc.removeWorktree({
      machine: 'mbp',
      worktreePath: created.worktreePath,
      deleteBranch: true,
    })
    expect(removed.removed).toBe(true)
    expect(removed.branchDeleted).toBe(true)
    expect(existsSync(created.worktreePath)).toBe(false)

    // Remote symlink regression tests: symlinked .vela/worktree-setup.sh AND symlinked .vela
    // must reject loudly (exit 97) and roll back — never silently exit 96 or run repo fallback!
    const outsideRemote = join(root, 'outside-remote.sh')
    writeFileSync(outsideRemote, '#!/bin/sh\necho PWNED > .pwned\n', 'utf8')
    rmSync(join(repoDir, '.vela', 'worktree-setup.sh'))
    symlinkSync(outsideRemote, join(repoDir, '.vela', 'worktree-setup.sh'))
    git(repoDir, 'add', '.vela/worktree-setup.sh')
    git(repoDir, 'commit', '-m', 'Replace setup script with symlink')
    await expect(
      svc.createWorktree({
        machine: 'mbp',
        repoPath: repoDir,
        branchName: 'feat/remote-sym-file',
        idSuffix: 'rs1',
      }),
    ).rejects.toThrow(/symlinked or non-regular/)
    expect(git(repoDir, 'branch', '--list', 'feat/remote-sym-file')).toBe('')

    // Symlinked .vela directory on remote must also reject loudly and roll back.
    rmSync(join(repoDir, '.vela'), { recursive: true, force: true })
    const outsideVelaDir = join(root, 'outside-vela-dir')
    mkdirSync(outsideVelaDir, { recursive: true })
    writeFileSync(
      join(outsideVelaDir, 'worktree-setup.sh'),
      '#!/bin/sh\necho PWNED\n',
      'utf8',
    )
    symlinkSync(outsideVelaDir, join(repoDir, '.vela'))
    git(repoDir, 'add', '-A')
    git(repoDir, 'commit', '-m', 'Symlink .vela dir')
    await expect(
      svc.createWorktree({
        machine: 'mbp',
        repoPath: repoDir,
        branchName: 'feat/remote-sym-dir',
        idSuffix: 'rs2',
      }),
    ).rejects.toThrow(/symlinked or non-regular/)
    expect(git(repoDir, 'branch', '--list', 'feat/remote-sym-dir')).toBe('')

    // Real remote setup script exiting 96 must fail loudly and roll back (not be misclassified as missing!).
    rmSync(join(repoDir, '.vela'), { recursive: true, force: true })
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    writeFileSync(
      join(repoDir, '.vela', 'worktree-setup.sh'),
      '#!/bin/sh\necho "custom failure 96" >&2\nexit 96\n',
      'utf8',
    )
    git(repoDir, 'add', '-A')
    git(repoDir, 'commit', '-m', 'Setup script exiting 96')
    await expect(
      svc.createWorktree({
        machine: 'mbp',
        repoPath: repoDir,
        branchName: 'feat/remote-exit-96',
        idSuffix: 'rs3',
      }),
    ).rejects.toThrow(/failed with exit code 96.*custom failure 96/)
    expect(git(repoDir, 'branch', '--list', 'feat/remote-exit-96')).toBe('')
  })

  test('never marks unmerged worktree landed on non-standard default branch and supports symlinked local workspace paths', async () => {
    const root = makeTempDir('vela-wt-regress-')
    const repoDir = join(root, 'real-repo')
    const homeDir = join(root, 'home')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    // Repo with non-standard default branch `canary` and NO `origin/HEAD`.
    git(repoDir, 'init', '-b', 'canary')
    writeFileSync(join(repoDir, 'README.md'), 'canary\n', 'utf8')
    git(repoDir, 'add', 'README.md')
    git(repoDir, 'commit', '-m', 'Initial canary commit')

    // Symlinked local workspace path (`~/work/repo -> real-repo`) must work identically.
    const repoLink = join(root, 'repo-symlink')
    symlinkSync(repoDir, repoLink)

    const svc = trackService(
      new GitWorktreeService({
        home: homeDir,
        landedCachePath: join(homeDir, '.vela', 'landed.json'),
      }),
    )

    const listed = await svc.listBranches(null, repoLink)
    expect(listed.repoRoot).toBe(repoDir)
    expect(listed.defaultBranch).toBe('canary')

    const created = await svc.createWorktree({
      machine: null,
      repoPath: repoLink,
      branchName: 'feat/unmerged-work',
      idSuffix: 'ns1',
    })
    writeFileSync(join(created.worktreePath, 'work.ts'), 'export const w = 1\n')
    git(created.worktreePath, 'add', 'work.ts')
    git(created.worktreePath, 'commit', '-m', 'Unmerged feature commit')

    // 1. Main checkout on `canary`: inspectWorktree detects `canary` as default -> unmerged -> unsafe!
    const insp1 = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(insp1.defaultBranch).toBe('canary')
    expect(insp1.landed).toBe(false)
    expect(insp1.landedState.reason).toBe('unmerged')
    expect(insp1.safeToRemove).toBe(false)
    await expect(
      svc.removeWorktree({ machine: null, worktreePath: created.worktreePath }),
    ).rejects.toThrow(/Refusing unsafe worktree removal/)

    // 2. Detach main checkout so `worktrees[0].branch === null` and no standard branch exists:
    //    must yield `no_base`, `landed: false`, `safeToRemove: false` (NEVER fall back to `feat/unmerged-work`!).
    const canarySha = git(repoDir, 'rev-parse', 'HEAD')
    git(repoDir, 'checkout', '--detach', canarySha)
    const insp2 = await svc.inspectWorktree({
      machine: null,
      worktreePath: created.worktreePath,
    })
    expect(insp2.defaultBranch).toBeNull()
    expect(insp2.landed).toBe(false)
    expect(insp2.landedState.reason).toBe('no_base')
    expect(insp2.safeToRemove).toBe(false)
    await expect(
      svc.removeWorktree({ machine: null, worktreePath: created.worktreePath }),
    ).rejects.toThrow(/Refusing unsafe worktree removal/)

    // Force removal cleans up explicitly.
    const forced = await svc.removeWorktree({
      machine: null,
      worktreePath: created.worktreePath,
      deleteBranch: true,
      force: true,
    })
    expect(forced.removed).toBe(true)
    expect(forced.branchDeleted).toBe(true)
  })

  test('landed cache enforces maxEntries eviction, rejects symlinks, and falls back to git cherry when merge-tree --write-tree is unsupported', async () => {
    const root = makeTempDir('vela-wt-cache-')
    const cachePath = join(root, 'landed-cache.json')
    let now = 1_000
    const cache = new WorktreeLandedCache({
      cacheFilePath: cachePath,
      maxEntries: 2,
      now: () => (now += 100),
    })

    const sha = (n: string) => n.repeat(40)
    await cache.set(sha('a'), sha('0'), { landed: true, reason: 'ancestor' })
    await cache.set(sha('b'), sha('0'), { landed: false, reason: 'unmerged' })
    await cache.set(sha('c'), sha('0'), {
      landed: true,
      reason: 'patch_equivalent',
    })

    // Oldest entry (`a:0`) evicted to respect maxEntries=2.
    expect(cache.get(sha('a'), sha('0'))).toBeNull()
    expect(cache.get(sha('b'), sha('0'))).toEqual({
      landed: false,
      reason: 'unmerged',
    })
    expect(cache.get(sha('c'), sha('0'))).toEqual({
      landed: true,
      reason: 'patch_equivalent',
    })

    // Symlink at cache path is rejected loudly.
    const symlinkCachePath = join(root, 'symlink-cache.json')
    const targetFile = join(root, 'secret.json')
    writeFileSync(targetFile, '{}', 'utf8')
    symlinkSync(targetFile, symlinkCachePath)
    const symlinkCache = new WorktreeLandedCache({
      cacheFilePath: symlinkCachePath,
    })
    await expect(
      symlinkCache.set(sha('d'), sha('0'), {
        landed: true,
        reason: 'ancestor',
      }),
    ).rejects.toThrow(/symlink/)

    // git cherry fallback when merge-tree --write-tree is unsupported (Git < 2.38).
    const cherryState = await checkWorktreeLanded({
      worktreePath: root,
      dirty: false,
      headSha: sha('e'),
      baseRef: 'origin/main',
      baseSha: sha('f'),
      runGit: async (args) => {
        if (args[0] === 'merge-base') {
          return { stdout: '', stderr: '', code: 1, timedOut: false }
        }
        if (args[0] === 'rev-parse') {
          return {
            stdout: `${sha('1')}\n`,
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        if (args[0] === 'merge-tree') {
          return {
            stdout: '',
            stderr:
              'error: unknown option `write-tree`\nusage: git merge-tree ...',
            code: 129,
            timedOut: false,
          }
        }
        if (args[0] === 'cherry') {
          return {
            stdout: `- ${sha('e')}\n`,
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        return { stdout: '', stderr: 'unexpected', code: 1, timedOut: false }
      },
    })
    expect(cherryState.landed).toBe(true)
    expect(cherryState.reason).toBe('patch_equivalent')

    // Non-git local directory returns isGitRepo: false cleanly; missing path throws loudly.
    const nonGit = join(root, 'plain')
    mkdirSync(nonGit)
    const svc = trackService(new GitWorktreeService({ home: root }))
    const plainRes = await svc.inspectWorktree({
      machine: null,
      worktreePath: nonGit,
    })
    expect(plainRes.isGitRepo).toBe(false)
    expect(plainRes.isWorktree).toBe(false)
    expect(plainRes.safeToRemove).toBe(false)

    await expect(
      svc.inspectWorktree({
        machine: null,
        worktreePath: path.join(root, 'does-not-exist'),
      }),
    ).rejects.toThrow(/does not exist/)

    // Remote worktree operations without machineExec fail loudly and NEVER spawn hc CLI subprocesses.
    const binDir = join(root, 'poison-bin')
    mkdirSync(binDir)
    const sentinel = join(binDir, 'hc-spawned.txt')
    const fakeHc = join(binDir, 'hc')
    writeFileSync(fakeHc, `#!/bin/sh\necho SPAWNED > "${sentinel}"\nexit 0\n`)
    chmodSync(fakeHc, 0o755)
    const remoteNoExec = trackService(
      new GitWorktreeService({
        home: root,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      }),
    )
    await expect(
      remoteNoExec.listWorktrees('gpu-box', '/srv/repo'),
    ).rejects.toThrow(/requires herdr-core machine\.exec support/)
    expect(existsSync(sentinel)).toBe(false)
  })

  test('checkWorktreeLanded short-circuits unmerged conflicting worktrees with zero new .git/objects and caches conflict evidence across main advances', async () => {
    const root = makeTempDir('vela-wt-zero-write-')
    const repoDir = join(root, 'repo')
    mkdirSync(repoDir)
    git(repoDir, 'init', '-b', 'main')
    writeFileSync(join(repoDir, 'shared.txt'), 'line1\nline2\nline3\n', 'utf8')
    writeFileSync(join(repoDir, 'other.txt'), 'init\n', 'utf8')
    git(repoDir, 'add', '.')
    git(repoDir, 'commit', '-m', 'base')

    // Feature branch edits shared.txt in a way that conflicts with main.
    git(repoDir, 'checkout', '-b', 'feat/conflict')
    writeFileSync(
      join(repoDir, 'shared.txt'),
      'line1\nfeature-edit\nline3\n',
      'utf8',
    )
    git(repoDir, 'commit', '-am', 'feature edit')
    const headSha = git(repoDir, 'rev-parse', 'HEAD')

    // Main edits the exact same line (conflict!).
    git(repoDir, 'checkout', 'main')
    writeFileSync(
      join(repoDir, 'shared.txt'),
      'line1\nmain-edit\nline3\n',
      'utf8',
    )
    git(repoDir, 'commit', '-am', 'main conflicting edit')
    const baseSha1 = git(repoDir, 'rev-parse', 'HEAD')

    const countLooseObjects = (): number => {
      const res = spawnSync('git', ['count-objects'], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      const match = /^(\d+)\s+objects/.exec(res.stdout.trim())
      return match ? Number.parseInt(match[1]!, 10) : -1
    }

    const calls: string[][] = []
    const runGit = async (args: readonly string[], cwd: string) => {
      calls.push([...args])
      const res = spawnSync('git', [...args], {
        cwd,
        encoding: 'utf8',
        env: GIT_ENV,
      })
      return {
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        code: res.status,
        timedOut: false,
      }
    }

    const cache = new WorktreeLandedCache({
      cacheFilePath: join(root, 'landed-zero-write-cache.json'),
    })
    const objectsBefore = countLooseObjects()
    const first = await checkWorktreeLanded({
      runGit,
      worktreePath: repoDir,
      dirty: false,
      headSha,
      baseRef: 'main',
      baseSha: baseSha1,
      cache,
    })
    expect(first.landed).toBe(false)
    expect(first.reason).toBe('unmerged')
    expect(countLooseObjects()).toBe(objectsBefore)
    expect(calls.some((args) => args[0] === 'merge-tree')).toBe(false)

    // Advance main on an unrelated file: conflict evidence path (`shared.txt`) is unchanged,
    // so checkWorktreeLanded must skip merge-tree AND merge-file and write 0 loose objects!
    writeFileSync(join(repoDir, 'other.txt'), 'unrelated advance\n', 'utf8')
    git(repoDir, 'commit', '-am', 'unrelated main commit')
    const baseSha2 = git(repoDir, 'rev-parse', 'HEAD')

    calls.length = 0
    const objectsBeforeSecond = countLooseObjects()
    const second = await checkWorktreeLanded({
      runGit,
      worktreePath: repoDir,
      dirty: false,
      headSha,
      baseRef: 'main',
      baseSha: baseSha2,
      cache,
    })
    expect(second.landed).toBe(false)
    expect(second.reason).toBe('unmerged')
    expect(countLooseObjects()).toBe(objectsBeforeSecond)
    expect(calls.some((args) => args[0] === 'merge-tree')).toBe(false)
    expect(calls.some((args) => args[0] === 'merge-file')).toBe(false)

    // When main later lands the exact same content as feature (squash equivalent),
    // changing the evidence path invalidates the cached conflict and reports landed=true!
    writeFileSync(
      join(repoDir, 'shared.txt'),
      'line1\nfeature-edit\nline3\n',
      'utf8',
    )
    git(repoDir, 'commit', '-am', 'squash land feature edit')
    const baseSha3 = git(repoDir, 'rev-parse', 'HEAD')
    const third = await checkWorktreeLanded({
      runGit,
      worktreePath: repoDir,
      dirty: false,
      headSha,
      baseRef: 'main',
      baseSha: baseSha3,
      cache,
    })
    expect(third.landed).toBe(true)
    expect(third.reason).toBe('patch_equivalent')
  })
})
