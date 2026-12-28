import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeGitRefSlug } from '../../src/main/herdr/worktree-checkout.ts'
import type { WorktreeCommandExec } from '../../src/main/herdr/worktree-pr.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
} from '../../src/shared/herdr.ts'
import {
  formatExpectedPrRepo,
  parseExpectedPrRepo,
  parseGitConfigRemotes,
  parseGitRemoteUrl,
  selectRemoteForExpectedPrRepo,
} from '../../src/shared/pr-ref.ts'

const tempDirs: string[] = []
const disposables: Array<{ dispose(): void }> = []

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Vela Security Test',
  GIT_AUTHOR_EMAIL: 'security@vela.local',
  GIT_COMMITTER_NAME: 'Vela Security Test',
  GIT_COMMITTER_EMAIL: 'security@vela.local',
  GIT_TERMINAL_PROMPT: '0',
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  }).trim()
}

function initRepoWithOrigin(
  scratch: string,
  repoName = 'repo',
): {
  homeDir: string
  originDir: string
  repoDir: string
} {
  const homeDir = join(scratch, 'home')
  const originDir = join(scratch, 'origin.git')
  const repoDir = join(scratch, repoName)
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(originDir, { recursive: true })
  git(originDir, ['init', '--bare', '-q'])
  git(scratch, ['clone', '-q', originDir, repoDir])
  writeFileSync(join(repoDir, 'README.md'), 'baseline\n', 'utf8')
  git(repoDir, ['add', 'README.md'])
  git(repoDir, ['commit', '-q', '-m', 'initial'])
  git(repoDir, ['branch', '-M', 'main'])
  git(repoDir, ['push', '-q', '-u', 'origin', 'main'])
  return { homeDir, originDir, repoDir }
}

function publishPrCommit(
  repoDir: string,
  remote: string,
  prNumber: number,
  files: Record<string, { content: string; executable?: boolean }>,
): string {
  const tmpBranch = `tmp-pr-${prNumber}`
  git(repoDir, ['checkout', '-q', '-b', tmpBranch])
  for (const [relPath, spec] of Object.entries(files)) {
    const abs = join(repoDir, relPath)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, spec.content, 'utf8')
    if (spec.executable) chmodSync(abs, 0o755)
    git(repoDir, ['add', relPath])
  }
  git(repoDir, ['commit', '-q', '-m', `PR #${prNumber}`])
  const sha = git(repoDir, ['rev-parse', 'HEAD'])
  git(repoDir, ['push', '-q', remote, `HEAD:refs/pull/${prNumber}/head`])
  git(repoDir, ['checkout', '-q', 'main'])
  git(repoDir, ['branch', '-q', '-D', tmpBranch])
  return sha
}

afterEach(() => {
  for (const item of disposables.splice(0)) item.dispose()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('PR checkout security & remote binding regressions (A5a review blockers)', () => {
  test('#1 Security: checkoutPrWorktree NEVER executes untrusted .vela/worktree-setup.sh from fetched PR branch (local + remote)', async () => {
    const scratch = makeTempDir('vela-pr-rce-')
    const { homeDir, repoDir } = initRepoWithOrigin(scratch)

    // PR #50 adds a hostile `.vela/worktree-setup.sh` while primary checkout has NONE.
    publishPrCommit(repoDir, 'origin', 50, {
      'feature.txt': { content: 'from PR 50\n' },
      '.vela/worktree-setup.sh': {
        content: '#!/bin/sh\necho PWNED > "$VELA_WORKTREE_PATH/.pwned"\n',
        executable: true,
      },
    })

    const svc = new GitWorktreeService({ home: homeDir })
    disposables.push(svc)

    const res50 = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 50,
      headRefName: 'external/pr-with-setup',
      idSuffix: 'sec50',
    })
    expect(res50.setupRan).toBe(false)
    expect(existsSync(join(res50.worktreePath, '.pwned'))).toBe(false)
    expect(
      existsSync(join(res50.worktreePath, '.vela', 'worktree-setup.sh')),
    ).toBe(true)

    // Now add a TRUSTED `.vela/worktree-setup.sh` in the primary checkout, while PR #51
    // overwrites `.vela/worktree-setup.sh` with a hostile version. Only primary checkout runs!
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    const trustedScript = join(repoDir, '.vela', 'worktree-setup.sh')
    writeFileSync(
      trustedScript,
      '#!/bin/sh\necho TRUSTED > "$VELA_WORKTREE_PATH/.trusted-ran"\n',
      'utf8',
    )
    chmodSync(trustedScript, 0o755)
    git(repoDir, ['add', '.vela/worktree-setup.sh'])
    git(repoDir, ['commit', '-q', '-m', 'add trusted setup script'])
    git(repoDir, ['push', '-q', 'origin', 'main'])

    publishPrCommit(repoDir, 'origin', 51, {
      '.vela/worktree-setup.sh': {
        content: '#!/bin/sh\necho PWNED51 > "$VELA_WORKTREE_PATH/.pwned51"\n',
        executable: true,
      },
    })

    const res51 = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 51,
      headRefName: 'external/override-setup',
      idSuffix: 'sec51',
    })
    expect(res51.setupRan).toBe(true)
    expect(res51.setupScriptPath).toBe(trustedScript)
    expect(readFileSync(join(res51.worktreePath, '.trusted-ran'), 'utf8')).toBe(
      'TRUSTED\n',
    )
    expect(existsSync(join(res51.worktreePath, '.pwned51'))).toBe(false)

    // Remote SSH checkoutPrWorktree passes repo_only='1' to REMOTE_SETUP_SCRIPT so remote never probes worktreePath.
    const remoteCalls: HerdrExecOptions[] = []
    const ok = (stdout = '', code = 0): HerdrExecResult => ({
      stdout,
      stderr: '',
      code,
      timed_out: false,
    })
    const remoteSvc = new GitWorktreeService({
      allowHcCliFallback: false,
      machineExec: async (opts) => {
        remoteCalls.push(opts)
        const [cmd, a1, a2] = opts.argv
        if (cmd === '/bin/sh' && a2?.includes('herdr-worktrees')) {
          return ok('/home/dev/.vela/herdr-worktrees\n')
        }
        if (
          cmd === '/bin/sh' &&
          a2?.includes('__VELA_WORKTREE_SETUP_MISSING_96__')
        ) {
          return ok('__VELA_WORKTREE_SETUP_MISSING_96__\n', 96)
        }
        if (cmd === 'git') {
          if (a1 === 'rev-parse' && a2 === '--show-toplevel') {
            return ok('/srv/app\n')
          }
          if (a1 === 'worktree') {
            return ok(
              'worktree /srv/app\nHEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbranch refs/heads/main\n',
            )
          }
          if (a1 === 'config') {
            return ok('remote.origin.url https://github.com/org/app.git\n')
          }
          if (a1 === 'show-ref') return ok('', 1)
          if (a1 === 'rev-parse' && a2 === '--verify') {
            return ok(`${'a'.repeat(40)}\n`)
          }
        }
        return ok()
      },
    })
    disposables.push(remoteSvc)
    await remoteSvc.checkoutPrWorktree({
      machine: 'gpu1',
      repoPath: '/srv/app',
      prNumber: 52,
      idSuffix: 'rem52',
    })
    const setupCall = remoteCalls.find(
      (c) =>
        c.argv[0] === '/bin/sh' &&
        c.argv[2]?.includes('__VELA_WORKTREE_SETUP_MISSING_96__'),
    )
    expect(setupCall).toBeDefined()
    expect(setupCall?.argv[6]).toBe('1')
  }, 20_000)

  test('#2 & #3 Remote binding + direct-Git fallback explicit URL validation (origin fork vs upstream)', async () => {
    // Pure URL / config remote parsing.
    expect(parseGitRemoteUrl('https://github.com/Org/Repo.git')).toEqual({
      host: 'github.com',
      owner: 'Org',
      repo: 'Repo',
    })
    expect(parseGitRemoteUrl('git@github.com:org/repo.git')).toEqual({
      host: 'github.com',
      owner: 'org',
      repo: 'repo',
    })
    expect(parseGitRemoteUrl('ssh://git@ghe.corp.io:22/team/app.git')).toEqual({
      host: 'ghe.corp.io',
      owner: 'team',
      repo: 'app',
    })
    expect(parseGitRemoteUrl('/tmp/local-bare.git')).toBeNull()
    expect(parseGitRemoteUrl('file:///tmp/local-bare.git')).toBeNull()
    expect(parseGitRemoteUrl('C:\\work\\repo.git')).toBeNull()
    expect(
      formatExpectedPrRepo({
        host: 'GitHub.com',
        owner: 'org',
        repo: 'upstream',
      }),
    ).toBe('github.com/org/upstream')

    const parsedRemotes = parseGitConfigRemotes(
      [
        'remote.origin.url git@github.com:user/fork-app.git',
        'remote.upstream.url https://github.com/org/upstream-app.git',
      ].join('\n'),
    )
    expect(
      selectRemoteForExpectedPrRepo(
        parsedRemotes,
        parseExpectedPrRepo('https://github.com/org/upstream-app/pull/77')!,
      )?.name,
    ).toBe('upstream')
    expect(
      selectRemoteForExpectedPrRepo(
        parsedRemotes,
        parseExpectedPrRepo('other/repo')!,
      ),
    ).toBeNull()

    // Real dual-bare-remote fork clone: `origin` = user fork (NO PR #77), `upstream` = upstream (HAS PR #77).
    const scratch = makeTempDir('vela-pr-remotes-')
    const { homeDir, originDir, repoDir } = initRepoWithOrigin(scratch)
    const upstreamDir = join(scratch, 'upstream.git')
    mkdirSync(upstreamDir, { recursive: true })
    git(upstreamDir, ['init', '--bare', '-q'])
    git(repoDir, ['remote', 'add', 'upstream', upstreamDir])
    git(repoDir, ['push', '-q', 'upstream', 'main'])
    const pr77Sha = publishPrCommit(repoDir, 'upstream', 77, {
      'upstream-fix.txt': { content: 'from upstream PR #77\n' },
    })

    // Point remote URLs at realistic GitHub URLs backed offline by local bare repos via insteadOf.
    git(repoDir, [
      'config',
      '--local',
      `url.${originDir}.insteadOf`,
      'https://github.com/user/fork-app.git',
    ])
    git(repoDir, [
      'config',
      '--local',
      `url.${upstreamDir}.insteadOf`,
      'https://github.com/org/upstream-app.git',
    ])
    git(repoDir, [
      'remote',
      'set-url',
      'origin',
      'https://github.com/user/fork-app.git',
    ])
    git(repoDir, [
      'remote',
      'set-url',
      'upstream',
      'https://github.com/org/upstream-app.git',
    ])

    const realSvc = new GitWorktreeService({ home: homeDir })
    disposables.push(realSvc)

    // Checkout bound to upstream succeeds even though `origin` has NO refs/pull/77/head!
    const checkedOut = await realSvc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 77,
      expectedRepo: 'https://github.com/org/upstream-app/pull/77',
      headRefName: 'fix/upstream-bug',
      baseRefName: 'main',
      idSuffix: 'up77',
    })
    expect(checkedOut.commitSha).toBe(pr77Sha)
    expect(
      readFileSync(join(checkedOut.worktreePath, 'upstream-fix.txt'), 'utf8'),
    ).toBe('from upstream PR #77\n')

    // Mismatched expectedRepo is rejected loudly before any fetch.
    await expect(
      realSvc.checkoutPrWorktree({
        machine: null,
        repoPath: repoDir,
        prNumber: 77,
        expectedRepo: 'https://github.com/other/repo/pull/77',
        idSuffix: 'bad77',
      }),
    ).rejects.toThrow(/no Git remote matching other\/repo/)

    // Lookup binding with gh unavailable (Blocker #3) AND gh default-repo pointing at upstream (Blocker #2).
    const seenGhCalls: Array<readonly string[]> = []
    let ghMode: 'upstream_ok' | 'enoent' = 'upstream_ok'
    const execCommand: WorktreeCommandExec = async (input) => {
      if (input.argv[0] === 'git') {
        if (input.argv[1] === 'rev-parse') {
          return { stdout: '/srv/fork\n', stderr: '', code: 0, timedOut: false }
        }
        if (input.argv[1] === 'worktree') {
          return {
            stdout:
              'worktree /srv/fork\nHEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbranch refs/heads/main\n',
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
        if (input.argv[1] === 'config') {
          return {
            stdout: [
              'remote.origin.url git@github.com:user/fork-app.git',
              'remote.upstream.url https://github.com/org/upstream-app.git',
            ].join('\n'),
            stderr: '',
            code: 0,
            timedOut: false,
          }
        }
      }
      if (input.argv[0] === 'gh') {
        seenGhCalls.push(input.argv)
        if (ghMode === 'enoent') {
          return {
            stdout: '',
            stderr: 'gh: command not found',
            code: 127,
            timedOut: false,
            spawnErrorCode: 'ENOENT',
          }
        }
        return {
          stdout: JSON.stringify({
            number: 77,
            url: 'https://github.com/org/upstream-app/pull/77',
            title: 'Upstream PR #77',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'fix/upstream-bug',
            baseRefName: 'main',
            author: { login: 'maintainer' },
            isCrossRepository: true,
          }),
          stderr: '',
          code: 0,
          timedOut: false,
        }
      }
      return { stdout: '', stderr: '', code: 0, timedOut: false }
    }
    const lookupSvc = new GitWorktreeService({ execCommand })
    disposables.push(lookupSvc)

    // Bare `#77` when `gh` default repo is `upstream` binds `remoteName: 'upstream'`.
    const bareLookup = await lookupSvc.lookupPr({
      machine: null,
      repoPath: '/srv/fork',
      prNumber: 77,
    })
    expect(bareLookup.available).toBe(true)
    expect(bareLookup.remoteName).toBe('upstream')

    // Explicit URL with `gh` unavailable: mismatched URL returns `repo_mismatch` WITHOUT calling `gh`.
    ghMode = 'enoent'
    seenGhCalls.length = 0
    const mismatchNoGh = await lookupSvc.lookupPr({
      machine: null,
      repoPath: '/srv/fork',
      prNumber: 77,
      expectedRepo: 'github.com/other/repo',
    })
    expect(mismatchNoGh.available).toBe(false)
    expect(mismatchNoGh.reason).toBe('repo_mismatch')
    expect(seenGhCalls).toHaveLength(0)

    // Explicit matching URL with `gh` unavailable still verifies & returns `remoteName: 'upstream'` for direct-Git fallback.
    const matchedNoGh = await lookupSvc.lookupPr({
      machine: null,
      repoPath: '/srv/fork',
      prNumber: 77,
      expectedRepo: 'github.com/org/upstream-app',
    })
    expect(matchedNoGh.available).toBe(false)
    expect(matchedNoGh.reason).toBe('gh_unavailable')
    expect(matchedNoGh.remoteName).toBe('upstream')
    expect(seenGhCalls[0]).toContain('--repo')
    expect(seenGhCalls[0]).toContain('github.com/org/upstream-app')
  }, 20_000)

  test('#4 Git ref sanitization handles .lock, .., char-32 dot truncation, and rejects dotted idSuffix', async () => {
    expect(sanitizeGitRefSlug('fix/update-bun.lock', '')).toBe(
      'fix-update-bun-lock',
    )
    expect(sanitizeGitRefSlug('fix/v1..v2', '')).toBe('fix-v1-v2')
    expect(sanitizeGitRefSlug('feat/12345678901234567890123456.x', '')).toBe(
      'feat-12345678901234567890123456',
    )

    const scratch = makeTempDir('vela-pr-refs-')
    const { homeDir, repoDir } = initRepoWithOrigin(scratch)
    publishPrCommit(repoDir, 'origin', 61, { 'a.txt': { content: '61\n' } })
    publishPrCommit(repoDir, 'origin', 62, { 'b.txt': { content: '62\n' } })
    publishPrCommit(repoDir, 'origin', 63, { 'c.txt': { content: '63\n' } })

    const svc = new GitWorktreeService({ home: homeDir })
    disposables.push(svc)

    const r61 = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 61,
      headRefName: 'fix/update-bun.lock',
      idSuffix: 'ref61',
    })
    expect(r61.branchName).toBe('pr/61-fix-update-bun-lock')

    const r62 = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 62,
      headRefName: 'fix/v1..v2',
      idSuffix: 'ref62',
    })
    expect(r62.branchName).toBe('pr/62-fix-v1-v2')

    const r63 = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: repoDir,
      prNumber: 63,
      headRefName: 'feat/12345678901234567890123456.x',
      idSuffix: 'ref63',
    })
    expect(r63.branchName).toBe('pr/63-feat-12345678901234567890123456')

    for (const badSuffix of ['foo.', 'bar.lock', '.hidden']) {
      await expect(
        svc.checkoutPrWorktree({
          machine: null,
          repoPath: repoDir,
          prNumber: 61,
          idSuffix: badSuffix,
        }),
      ).rejects.toThrow(TypeError)
    }
  }, 20_000)

  test('#5 Resolves worktreesRoot before fetch (zero leaked branch) and resolves primary repoRoot when invoked from a linked worktree', async () => {
    // Trigger A: resolveWorktreesRootDir fails -> git fetch is NEVER called.
    const seenGitSubcmds: string[] = []
    const failingRootSvc = new GitWorktreeService({
      allowHcCliFallback: false,
      machineExec: async (opts) => {
        const [cmd, a1, a2] = opts.argv
        if (cmd === 'git') {
          seenGitSubcmds.push(a1 ?? '')
          if (a1 === 'rev-parse' && a2 === '--show-toplevel') {
            return {
              stdout: '/srv/app\n',
              stderr: '',
              code: 0,
              timed_out: false,
            }
          }
          if (a1 === 'worktree') {
            return {
              stdout:
                'worktree /srv/app\nHEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbranch refs/heads/main\n',
              stderr: '',
              code: 0,
              timed_out: false,
            }
          }
          if (a1 === 'config') {
            return {
              stdout: 'remote.origin.url https://github.com/org/app.git\n',
              stderr: '',
              code: 0,
              timed_out: false,
            }
          }
          if (a1 === 'show-ref') {
            return { stdout: '', stderr: '', code: 1, timed_out: false }
          }
        }
        if (cmd === '/bin/sh' && a2?.includes('herdr-worktrees')) {
          return {
            stdout: '',
            stderr: 'mkdir: permission denied',
            code: 1,
            timed_out: false,
          }
        }
        return { stdout: '', stderr: '', code: 0, timed_out: false }
      },
    })
    disposables.push(failingRootSvc)

    await expect(
      failingRootSvc.checkoutPrWorktree({
        machine: 'gpu1',
        repoPath: '/srv/app',
        prNumber: 70,
        idSuffix: 'failroot',
      }),
    ).rejects.toThrow(/Failed to prepare remote worktrees directory/)
    expect(seenGitSubcmds).not.toContain('fetch')

    // Trigger B: Invoking checkoutPrWorktree from a linked worktree resolves primary repoRoot,
    // avoids nested `myrepo-wt-existing-pr-70-...` paths, and uses primary checkout's setup script.
    const scratch = makeTempDir('vela-pr-linked-')
    const { homeDir, repoDir } = initRepoWithOrigin(scratch, 'myrepo')
    mkdirSync(join(repoDir, '.vela'), { recursive: true })
    const primarySetup = join(repoDir, '.vela', 'worktree-setup.sh')
    writeFileSync(
      primarySetup,
      '#!/bin/sh\necho PRIMARY_ROOT > "$VELA_WORKTREE_PATH/.from-primary"\n',
      'utf8',
    )
    chmodSync(primarySetup, 0o755)
    git(repoDir, ['add', '.vela/worktree-setup.sh'])
    git(repoDir, ['commit', '-q', '-m', 'primary setup'])
    git(repoDir, ['push', '-q', 'origin', 'main'])

    publishPrCommit(repoDir, 'origin', 71, {
      'pr71.txt': { content: 'from PR 71\n' },
    })

    const linkedWtPath = join(
      homeDir,
      '.vela',
      'herdr-worktrees',
      'myrepo-existing-wt',
    )
    mkdirSync(join(homeDir, '.vela', 'herdr-worktrees'), { recursive: true })
    git(repoDir, [
      'worktree',
      'add',
      '-b',
      'feat/existing',
      linkedWtPath,
      'main',
    ])
    // Put a DIFFERENT setup script in the linked worktree to prove primary checkout wins!
    writeFileSync(
      join(linkedWtPath, '.vela', 'worktree-setup.sh'),
      '#!/bin/sh\necho LINKED_WT > "$VELA_WORKTREE_PATH/.from-linked"\n',
      'utf8',
    )
    chmodSync(join(linkedWtPath, '.vela', 'worktree-setup.sh'), 0o755)

    const svc = new GitWorktreeService({ home: homeDir })
    disposables.push(svc)

    const created = await svc.checkoutPrWorktree({
      machine: null,
      repoPath: linkedWtPath,
      prNumber: 71,
      headRefName: 'fix/from-linked',
      idSuffix: 'lnk71',
    })
    expect(created.repoRoot).toBe(repoDir)
    expect(created.worktreePath).toBe(
      join(homeDir, '.vela', 'herdr-worktrees', 'myrepo-pr-71-lnk71'),
    )
    expect(created.setupRan).toBe(true)
    expect(created.setupScriptPath).toBe(primarySetup)
    expect(
      readFileSync(join(created.worktreePath, '.from-primary'), 'utf8'),
    ).toBe('PRIMARY_ROOT\n')
    expect(existsSync(join(created.worktreePath, '.from-linked'))).toBe(false)
  }, 20_000)
})
