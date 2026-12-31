import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRemoteHerdrExecutionEnv } from '../src/main/herdr/diff.ts'
import { dispatchWorkspaceInspectorRequest } from '../src/main/workspace-inspector/dispatch.ts'
import {
  listWorkspaceDir,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from '../src/main/workspace-inspector/files.ts'
import {
  commitWorkspaceChanges,
  discardWorkspacePath,
  pushWorkspaceBranch,
  readWorkspaceCommitDetail,
  readWorkspaceCommitDiff,
  readWorkspaceGitDiff,
  readWorkspaceGitLog,
  readWorkspaceGitStatus,
  stageWorkspacePaths,
  unstageWorkspacePaths,
} from '../src/main/workspace-inspector/git.ts'
import { execGit } from '../src/main/workspace-inspector/git-helpers.ts'
import { resolveWorkspaceTarget } from '../src/main/workspace-inspector/resolve.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import type {
  WorkspaceCommitDetail,
  WorkspaceCommitLog,
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceFileSearchResult,
  WorkspaceGitStatus,
} from '../src/shared/workspace-inspector.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return makeBaseTerminal({
    address: 't1',
    machine: null,
    title: 'Claude',
    argv: ['claude'],
    cwd: '/tmp',
    created_ms: 1000,
    pid: 123,
    cols: 80,
    rows: 24,
    keep: false,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1000,
    identity: 'id-1',
    ...overrides,
  })
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return makeBaseSnapshot({
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals,
  })
}

function makeExecResult(
  stdout: string | Uint8Array,
  stderr = '',
  code = 0,
): HerdrExecResult {
  const stdoutBytes =
    typeof stdout === 'string'
      ? Buffer.from(stdout, 'utf8')
      : Buffer.from(stdout)
  const stderrBytes = Buffer.from(stderr, 'utf8')
  return {
    stdout: stdoutBytes.toString('utf8'),
    stderr,
    stdoutBytes,
    stderrBytes,
    stdoutBase64: stdoutBytes.toString('base64'),
    stderrBase64: stderrBytes.toString('base64'),
    code,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 3,
  }
}

async function withLocalWorkspace<T>(
  cwd: string,
  fn: (
    resolved: Awaited<ReturnType<typeof resolveWorkspaceTarget>>,
  ) => Promise<T>,
): Promise<T> {
  const resolved = await resolveWorkspaceTarget(
    { kind: 'session', sessionId: 'sess-1' },
    { resolveSessionCwd: async () => cwd },
  )
  try {
    return await fn(resolved)
  } finally {
    await resolved.cleanup()
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('workspace inspector git backend (local real repo)', () => {
  test('handles unborn HEAD: status, stage, unstage, and empty log', async () => {
    const repo = makeTempDir('vela-wi-unborn-')
    initGitRepo(repo)
    writeFileSync(path.join(repo, 'hello.txt'), 'first\nsecond\n')
    writeFileSync(path.join(repo, 'other.txt'), 'one\n')

    await withLocalWorkspace(repo, async (resolved) => {
      const log = await readWorkspaceGitLog(resolved)
      expect(log).toEqual({
        isRepo: true,
        branch: 'main',
        ahead: 0,
        behind: 0,
        commits: [],
      })

      const initial = await readWorkspaceGitStatus(resolved)
      expect(initial.isRepo).toBe(true)
      expect(initial.branch).toBe('main')
      expect(initial.files).toHaveLength(2)
      expect(initial.files.every((f) => f.status === '?' && !f.staged)).toBe(
        true,
      )
      expect(initial.totalAdditions).toBe(3)

      const afterStage = await stageWorkspacePaths(resolved, ['hello.txt'])
      expect(
        afterStage.files.find((f) => f.path === 'hello.txt' && f.staged),
      ).toMatchObject({
        status: 'A',
        staged: true,
        additions: 2,
        deletions: 0,
      })

      const afterUnstageOne = await unstageWorkspacePaths(resolved, [
        'hello.txt',
      ])
      expect(
        afterUnstageOne.files.find((f) => f.path === 'hello.txt')?.status,
      ).toBe('?')

      await stageWorkspacePaths(resolved, 'all')
      const afterUnstageAll = await unstageWorkspacePaths(resolved, 'all')
      expect(afterUnstageAll.files.every((f) => !f.staged)).toBe(true)
    })
  })

  test('emits separate staged + unstaged entries, diffs, discard, commit, log, detail, and push', async () => {
    const bare = makeTempDir('vela-wi-remote-')
    execFileSync('git', ['init', '--bare', '-q'], { cwd: bare })

    const repo = makeTempDir('vela-wi-repo-')
    initGitRepo(repo)
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: repo })

    writeFileSync(path.join(repo, 'app.ts'), 'const a = 1\nconst b = 2\n')
    writeFileSync(path.join(repo, 'keep.txt'), 'keep\n')
    execFileSync('git', ['add', '-A'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'Initial commit'], { cwd: repo })
    execFileSync('git', ['push', '-q', '-u', 'origin', 'main'], { cwd: repo })

    // Stage one edit to app.ts, then make an additional unstaged edit.
    writeFileSync(
      path.join(repo, 'app.ts'),
      'const a = 1\nconst b = 20\nconst c = 3\n',
    )
    execFileSync('git', ['add', 'app.ts'], { cwd: repo })
    writeFileSync(
      path.join(repo, 'app.ts'),
      'const a = 1\nconst b = 20\nconst c = 3\nconst d = 4\n',
    )

    mkdirSync(path.join(repo, 'nested'), { recursive: true })
    writeFileSync(path.join(repo, 'nested/new.txt'), 'alpha\nbeta\n')
    writeFileSync(
      path.join(repo, 'img.bin'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    )

    await withLocalWorkspace(repo, async (resolved) => {
      const status = await readWorkspaceGitStatus(resolved)
      expect(status.isRepo).toBe(true)
      expect(status.branch).toBe('main')
      expect(status.upstream).toBe('origin/main')

      const stagedApp = status.files.find(
        (f) => f.path === 'app.ts' && f.staged,
      )
      const unstagedApp = status.files.find(
        (f) => f.path === 'app.ts' && !f.staged,
      )
      expect(stagedApp).toMatchObject({
        status: 'M',
        staged: true,
        additions: 2,
        deletions: 1,
        binary: false,
      })
      expect(unstagedApp).toMatchObject({
        status: 'M',
        staged: false,
        additions: 1,
        deletions: 0,
        binary: false,
      })
      expect(
        status.files.find((f) => f.path === 'nested/new.txt'),
      ).toMatchObject({
        status: '?',
        staged: false,
        additions: 2,
        deletions: 0,
        binary: false,
      })
      expect(status.files.find((f) => f.path === 'img.bin')).toMatchObject({
        status: '?',
        staged: false,
        additions: null,
        deletions: null,
        binary: true,
      })

      const stagedPatch = await readWorkspaceGitDiff(resolved, {
        path: 'app.ts',
        staged: true,
      })
      expect(stagedPatch.binary).toBe(false)
      expect(stagedPatch.text).toContain('+const c = 3')
      expect(stagedPatch.text).not.toContain('+const d = 4')

      const unstagedPatch = await readWorkspaceGitDiff(resolved, {
        path: 'app.ts',
        staged: false,
      })
      expect(unstagedPatch.text).toContain('+const d = 4')

      const untrackedPatch = await readWorkspaceGitDiff(resolved, {
        path: 'nested/new.txt',
        staged: false,
        untracked: true,
      })
      expect(untrackedPatch.text).toContain('+alpha')
      expect(untrackedPatch.text).toContain('+beta')

      const binPatch = await readWorkspaceGitDiff(resolved, {
        path: 'img.bin',
        staged: false,
        untracked: true,
      })
      expect(binPatch).toEqual({
        path: 'img.bin',
        text: '',
        binary: true,
        truncated: false,
      })

      // Discard unstaged edit on tracked file and delete untracked binary file.
      await discardWorkspacePath(resolved, 'app.ts', false)
      expect(readFileSync(path.join(repo, 'app.ts'), 'utf8')).not.toContain(
        'const d = 4',
      )
      const afterClean = await discardWorkspacePath(resolved, 'img.bin', true)
      expect(afterClean.files.some((f) => f.path === 'img.bin')).toBe(false)

      // Empty commit message rejected.
      await expect(commitWorkspaceChanges(resolved, '   \n ')).rejects.toThrow(
        'Commit message cannot be empty',
      )

      // Commit with stageAll + multi-line message.
      const committed = await commitWorkspaceChanges(
        resolved,
        'Add feature\n\nDetailed commit body',
        { stageAll: true },
      )
      expect(committed.sha).toMatch(/^[0-9a-f]{40}$/)
      expect(committed.status.files).toEqual([])
      expect(committed.status.ahead).toBe(1)

      const logBeforePush = await readWorkspaceGitLog(resolved, 10)
      expect(logBeforePush.ahead).toBe(1)
      expect(logBeforePush.commits).toHaveLength(2)
      expect(logBeforePush.commits[0]).toMatchObject({
        sha: committed.sha,
        subject: 'Add feature',
        unpushed: true,
      })
      expect(logBeforePush.commits[1]?.unpushed).toBe(false)

      const detail = await readWorkspaceCommitDetail(resolved, committed.sha)
      expect(detail.commit.body).toBe('Detailed commit body')
      expect(detail.commit.unpushed).toBe(true)
      expect(detail.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'app.ts', status: 'M' }),
          expect.objectContaining({
            path: 'nested/new.txt',
            status: 'A',
            additions: 2,
            deletions: 0,
          }),
        ]),
      )

      const commitDiff = await readWorkspaceCommitDiff(
        resolved,
        committed.sha,
        'nested/new.txt',
      )
      expect(commitDiff.binary).toBe(false)
      expect(commitDiff.text).toContain('+alpha')

      const pushRes = await pushWorkspaceBranch(resolved)
      expect(pushRes.summary.length).toBeGreaterThan(0)

      const logAfterPush = await readWorkspaceGitLog(resolved, 10)
      expect(logAfterPush.ahead).toBe(0)
      expect(logAfterPush.commits[0]?.unpushed).toBe(false)
    })
  })

  test('truncates oversized git diffs at 256 KiB cleanly', async () => {
    const repo = makeTempDir('vela-wi-bigdiff-')
    initGitRepo(repo)
    writeFileSync(path.join(repo, 'huge.txt'), 'start\n')
    execFileSync('git', ['add', 'huge.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

    const large = `${'x'.repeat(100)}\n`.repeat(4000)
    writeFileSync(path.join(repo, 'huge.txt'), large)

    await withLocalWorkspace(repo, async (resolved) => {
      const diff = await readWorkspaceGitDiff(resolved, {
        path: 'huge.txt',
        staged: false,
      })
      expect(diff.binary).toBe(false)
      expect(diff.truncated).toBe(true)
      expect(Buffer.byteLength(diff.text, 'utf8')).toBeLessThanOrEqual(
        256 * 1024,
      )
      expect(diff.text.length).toBeGreaterThan(100_000)
    })
  })

  test('handles non-git directory cleanly for status and log', async () => {
    const dir = makeTempDir('vela-wi-nongit-')
    writeFileSync(path.join(dir, 'plain.txt'), 'hello\n')

    await withLocalWorkspace(dir, async (resolved) => {
      expect(await readWorkspaceGitStatus(resolved)).toEqual({
        isRepo: false,
        branch: '',
        ahead: 0,
        behind: 0,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      })
      expect(await readWorkspaceGitLog(resolved)).toEqual({
        isRepo: false,
        branch: '',
        ahead: 0,
        behind: 0,
        commits: [],
      })
    })
  })
})

describe('workspace inspector files backend (local)', () => {
  test('lists directories sorted dirs-first, skips .git and .DS_Store, and caps at 500', async () => {
    const dir = makeTempDir('vela-wi-list-')
    mkdirSync(path.join(dir, '.git'))
    mkdirSync(path.join(dir, 'zeta'))
    mkdirSync(path.join(dir, 'alpha'))
    writeFileSync(path.join(dir, '.DS_Store'), 'junk')
    writeFileSync(path.join(dir, 'b.txt'), 'hello')
    writeFileSync(path.join(dir, 'a.txt'), 'world!')

    await withLocalWorkspace(dir, async (resolved) => {
      const root = await listWorkspaceDir(resolved)
      expect(root.dir).toBe('')
      expect(root.truncated).toBe(false)
      expect(root.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
        'dir:alpha',
        'dir:zeta',
        'file:a.txt',
        'file:b.txt',
      ])
      expect(root.entries.find((e) => e.name === 'a.txt')?.size).toBe(6)
    })

    // Test 500-entry truncation cap.
    const crowded = makeTempDir('vela-wi-cap-')
    for (let i = 0; i < 510; i++) {
      writeFileSync(
        path.join(crowded, `f-${String(i).padStart(4, '0')}.txt`),
        'x',
      )
    }
    await withLocalWorkspace(crowded, async (resolved) => {
      const listing = await listWorkspaceDir(resolved)
      expect(listing.entries).toHaveLength(500)
      expect(listing.truncated).toBe(true)
    })
  })

  test('searches git repos via ls-files and non-git repos via bounded walk', async () => {
    const repo = makeTempDir('vela-wi-search-git-')
    initGitRepo(repo)
    writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n')
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    writeFileSync(path.join(repo, 'src/InspectorPanel.tsx'), 'export {}')
    writeFileSync(path.join(repo, 'ignored.log'), 'skip me')
    execFileSync('git', ['add', '.gitignore', 'src/InspectorPanel.tsx'], {
      cwd: repo,
    })

    await withLocalWorkspace(repo, async (resolved) => {
      const found = await searchWorkspaceFiles(resolved, 'inspector')
      expect(found.entries).toEqual([
        {
          name: 'InspectorPanel.tsx',
          path: 'src/InspectorPanel.tsx',
          kind: 'file',
        },
      ])
      const ignored = await searchWorkspaceFiles(resolved, 'ignored')
      expect(ignored.entries).toEqual([])
    })

    // Non-git repo bounded walk skips node_modules and caps depth at 5.
    const plain = makeTempDir('vela-wi-search-plain-')
    mkdirSync(path.join(plain, 'node_modules/pkg'), { recursive: true })
    writeFileSync(path.join(plain, 'node_modules/pkg/hit.ts'), 'skip')
    mkdirSync(path.join(plain, 'a/b/c/d/e/f'), { recursive: true })
    writeFileSync(path.join(plain, 'a/b/c/d/hit-depth5.ts'), 'ok')
    writeFileSync(path.join(plain, 'a/b/c/d/e/f/hit-too-deep.ts'), 'deep')

    await withLocalWorkspace(plain, async (resolved) => {
      const found = await searchWorkspaceFiles(resolved, 'hit')
      expect(found.entries.map((e) => e.path)).toEqual([
        'a/b/c/d/hit-depth5.ts',
      ])
    })
  })

  test('reads text, binary, and large truncated files safely', async () => {
    const dir = makeTempDir('vela-wi-read-')
    writeFileSync(path.join(dir, 'readme.md'), 'line 1\nline 2\nline 3')
    writeFileSync(
      path.join(dir, 'binary.dat'),
      Buffer.from([0x41, 0x42, 0x00, 0x43]),
    )
    const bigBytes = 600 * 1024
    writeFileSync(path.join(dir, 'large.log'), 'a'.repeat(bigBytes))

    await withLocalWorkspace(dir, async (resolved) => {
      const text = await readWorkspaceFile(resolved, 'readme.md')
      expect(text).toEqual({
        path: 'readme.md',
        content: 'line 1\nline 2\nline 3',
        size: 20,
        binary: false,
        truncated: false,
        lineCount: 3,
      })

      const bin = await readWorkspaceFile(resolved, 'binary.dat')
      expect(bin).toEqual({
        path: 'binary.dat',
        content: '',
        size: 4,
        binary: true,
        truncated: false,
        lineCount: 0,
      })

      const big = await readWorkspaceFile(resolved, 'large.log')
      expect(big.binary).toBe(false)
      expect(big.truncated).toBe(true)
      expect(big.size).toBe(bigBytes)
      expect(Buffer.byteLength(big.content, 'utf8')).toBe(512 * 1024)
    })
  })

  test('rejects path traversal and symlink escapes strictly', async () => {
    const outer = makeTempDir('vela-wi-outer-')
    const secretFile = path.join(outer, 'secret.txt')
    const secretDir = path.join(outer, 'secret-dir')
    writeFileSync(secretFile, 'top-secret')
    mkdirSync(secretDir)
    writeFileSync(path.join(secretDir, 'inside.txt'), 'secret')

    const workspace = path.join(outer, 'ws')
    mkdirSync(workspace)
    initGitRepo(workspace)
    writeFileSync(path.join(workspace, 'inside.txt'), 'hello inside')
    mkdirSync(path.join(workspace, 'inside-dir'))
    symlinkSync(secretFile, path.join(workspace, 'escape-file.txt'))
    symlinkSync(secretDir, path.join(workspace, 'escape-dir'))
    symlinkSync(
      path.join(workspace, 'inside.txt'),
      path.join(workspace, 'in-root-file-link'),
    )
    symlinkSync(
      path.join(workspace, 'inside-dir'),
      path.join(workspace, 'in-root-dir-link'),
    )
    symlinkSync(
      path.join(workspace, 'missing-target.txt'),
      path.join(workspace, 'broken-link'),
    )

    await withLocalWorkspace(workspace, async (resolved) => {
      // Listing the workspace root must not stat symlinks escaping realRoot
      // (no external target kind or size disclosure), while keeping in-root
      // files and symlinks intact.
      const listing = await listWorkspaceDir(resolved)
      const byName = new Map(
        listing.entries.map((entry) => [entry.name, entry]),
      )
      expect(byName.get('escape-file.txt')).toEqual({
        name: 'escape-file.txt',
        path: 'escape-file.txt',
        kind: 'file',
      })
      expect(byName.get('escape-dir')).toEqual({
        name: 'escape-dir',
        path: 'escape-dir',
        kind: 'file',
      })
      expect(byName.get('broken-link')).toEqual({
        name: 'broken-link',
        path: 'broken-link',
        kind: 'file',
      })
      expect(byName.get('inside.txt')).toEqual({
        name: 'inside.txt',
        path: 'inside.txt',
        kind: 'file',
        size: 12,
      })
      expect(byName.get('in-root-file-link')).toEqual({
        name: 'in-root-file-link',
        path: 'in-root-file-link',
        kind: 'file',
        size: 12,
      })
      expect(byName.get('in-root-dir-link')).toEqual({
        name: 'in-root-dir-link',
        path: 'in-root-dir-link',
        kind: 'dir',
      })

      for (const badPath of [
        '../secret.txt',
        'sub/../../secret.txt',
        '/etc/passwd',
        'a\\b.txt',
        'bad\0name.txt',
      ]) {
        await expect(readWorkspaceFile(resolved, badPath)).rejects.toThrow()
        await expect(
          discardWorkspacePath(resolved, badPath, true),
        ).rejects.toThrow()
      }

      await expect(
        readWorkspaceFile(resolved, 'escape-file.txt'),
      ).rejects.toThrow(/symlink|escapes/)
      await expect(listWorkspaceDir(resolved, 'escape-dir')).rejects.toThrow(
        /symlink|escapes/,
      )
      await expect(
        listWorkspaceDir(resolved, '../secret-dir'),
      ).rejects.toThrow()
    })
  })
})

describe('workspace inspector target resolution & remote mocked paths', () => {
  test('executes remote git status, dir listing, search, and file preview over HerdrClient.machineExec', async () => {
    const calls: HerdrExecOptions[] = []
    const terminal = makeTerminal({
      address: 'rohan/t9',
      machine: 'rohan',
      cwd: '/srv/project',
    })

    let gitLsFilesFails = false
    let oversizedFind = false
    const client = {
      getSnapshot: () => makeSnapshot([terminal]),
      get: async () => terminal,
      machineExec: async (opts: HerdrExecOptions): Promise<HerdrExecResult> => {
        calls.push(opts)
        expect(opts.line).toBeUndefined()
        expect(Array.isArray(opts.argv)).toBe(true)
        expect(opts.on).toBe('rohan')

        const argv = opts.argv!
        if (argv[0] === 'git') {
          if (argv.includes('--show-toplevel')) {
            return makeExecResult('/srv/project\n')
          }
          if (argv.includes('status')) {
            return makeExecResult(
              [
                '# branch.oid abcdef1234567890',
                '# branch.head main',
                '# branch.upstream origin/main',
                '# branch.ab +2 -1',
                '1 MM N... 100644 100644 100644 aaa bbb src/index.ts',
                '? notes.md',
                '',
              ].join('\0'),
            )
          }
          if (argv.includes('--cached') && argv.includes('--numstat')) {
            return makeExecResult('4\t1\tsrc/index.ts\0')
          }
          if (argv.includes('--no-index') && argv.includes('--numstat')) {
            return makeExecResult('3\t0\tnotes.md\0', '', 1)
          }
          if (argv.includes('--numstat')) {
            return makeExecResult('1\t0\tsrc/index.ts\0')
          }
          if (argv.includes('ls-files')) {
            if (gitLsFilesFails) {
              return makeExecResult('', 'fatal: not a git repository', 128)
            }
            return makeExecResult('src/index.ts\0README.md\0notes.md\0')
          }
        }
        if (argv[0] === 'realpath') {
          const targetPath = argv[argv.length - 1]
          if (targetPath === '/srv/project/escape-link') {
            return makeExecResult('/etc/passwd\n')
          }
          if (targetPath === '/srv/project/escape-dir') {
            return makeExecResult('/etc\n')
          }
          return makeExecResult(`${targetPath}\n`)
        }
        if (argv[0] === 'ls' && argv[1] === '-ld') {
          const targetPath = argv[argv.length - 1]
          if (
            targetPath === '/srv/project' ||
            targetPath === '/srv/project/src'
          ) {
            return makeExecResult(`drwxr-xr-x 2 u g 0 Jan 1 ${targetPath}\n`)
          }
          return makeExecResult(`-rw-r--r-- 1 u g 25 Jan 1 ${targetPath}\n`)
        }
        if (argv[0] === 'ls') {
          expect(argv).toEqual(['ls', '-1Ap', '--', '/srv/project'])
          return makeExecResult('.git/\n.DS_Store\nsrc/\nREADME.md\napp.ts\n')
        }
        if (argv[0] === 'find') {
          if (oversizedFind) {
            const bigLine = './src/match-hit.ts\n'
            const pad =
              './nested/file-with-long-name-padding-0123456789.ts\n'.repeat(
                46000,
              )
            return makeExecResult(bigLine + pad)
          }
          return makeExecResult('./README.md\n./src/index.ts\n')
        }
        if (argv[0] === 'head') {
          const target = argv[argv.length - 1]
          if (target === '/srv/project/bin.dat') {
            return makeExecResult(new Uint8Array([0x00, 0x01, 0x02]))
          }
          return makeExecResult('hello remote\nsecond line\n')
        }
        if (argv[0] === 'wc') {
          const target = argv[argv.length - 1]
          if (target === '/srv/project/bin.dat') {
            return makeExecResult('3 /srv/project/bin.dat\n')
          }
          return makeExecResult('25 /srv/project/README.md\n')
        }
        throw new Error(`Unexpected remote argv: ${JSON.stringify(argv)}`)
      },
    }

    const deps = { getHerdrClient: () => client }
    const target = { kind: 'herdr' as const, address: 'rohan/t9' }

    const status = (await dispatchWorkspaceInspectorRequest(
      { method: 'gitStatus', target },
      deps,
    )) as WorkspaceGitStatus
    expect(status.isRepo).toBe(true)
    expect(status.branch).toBe('main')
    expect(status.ahead).toBe(2)
    expect(status.behind).toBe(1)
    expect(status.files).toEqual([
      {
        path: 'notes.md',
        status: '?',
        staged: false,
        additions: 3,
        deletions: 0,
        binary: false,
      },
      {
        path: 'src/index.ts',
        status: 'M',
        staged: true,
        additions: 4,
        deletions: 1,
        binary: false,
      },
      {
        path: 'src/index.ts',
        status: 'M',
        staged: false,
        additions: 1,
        deletions: 0,
        binary: false,
      },
    ])

    const dir = (await dispatchWorkspaceInspectorRequest(
      { method: 'listDir', target },
      deps,
    )) as WorkspaceDirListing
    expect(dir).toEqual({
      rootName: 'project',
      dir: '',
      entries: [
        { name: 'src', path: 'src', kind: 'dir' },
        { name: 'app.ts', path: 'app.ts', kind: 'file' },
        { name: 'README.md', path: 'README.md', kind: 'file' },
      ],
      truncated: false,
    })

    const searchGit = (await dispatchWorkspaceInspectorRequest(
      { method: 'searchFiles', target, query: 'readme' },
      deps,
    )) as WorkspaceFileSearchResult
    expect(searchGit.entries).toEqual([
      { name: 'README.md', path: 'README.md', kind: 'file' },
    ])

    gitLsFilesFails = true
    const searchFind = (await dispatchWorkspaceInspectorRequest(
      { method: 'searchFiles', target, query: 'index' },
      deps,
    )) as WorkspaceFileSearchResult
    expect(searchFind.entries).toEqual([
      { name: 'index.ts', path: 'src/index.ts', kind: 'file' },
    ])

    const textPreview = (await dispatchWorkspaceInspectorRequest(
      { method: 'readFile', target, path: 'README.md' },
      deps,
    )) as WorkspaceFilePreview
    expect(textPreview).toEqual({
      path: 'README.md',
      content: 'hello remote\nsecond line\n',
      size: 25,
      binary: false,
      truncated: false,
      lineCount: 2,
    })

    const binPreview = (await dispatchWorkspaceInspectorRequest(
      { method: 'readFile', target, path: 'bin.dat' },
      deps,
    )) as WorkspaceFilePreview
    expect(binPreview).toEqual({
      path: 'bin.dat',
      content: '',
      size: 3,
      binary: true,
      truncated: false,
      lineCount: 0,
    })

    // Remote symlink escape & listDir-on-file confinement checks
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'readFile', target, path: 'escape-link' },
        deps,
      ),
    ).rejects.toThrow(/symlink/i)
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'listDir', target, dir: 'escape-dir' },
        deps,
      ),
    ).rejects.toThrow(/symlink/i)
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'listDir', target, dir: 'README.md' },
        deps,
      ),
    ).rejects.toThrow(/Not a directory/)

    // Oversized remote find output (> 2 MiB) preserves prefix matches and flags truncated
    oversizedFind = true
    const searchOverflow = (await dispatchWorkspaceInspectorRequest(
      { method: 'searchFiles', target, query: 'match-hit' },
      deps,
    )) as WorkspaceFileSearchResult
    expect(searchOverflow.truncated).toBe(true)
    expect(searchOverflow.entries).toEqual([
      { name: 'match-hit.ts', path: 'src/match-hit.ts', kind: 'file' },
    ])

    expect(calls.length).toBeGreaterThan(0)
  })

  test('literal pathspecs block glob discard and merge commits expose first-parent files', async () => {
    const repo = makeTempDir('vela-wi-merge-glob-')
    initGitRepo(repo)
    writeFileSync(path.join(repo, 'base.txt'), 'v1\n')
    execFileSync('git', ['add', 'base.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'base commit'], { cwd: repo })

    // Create a feature branch and merge --no-ff to produce a merge commit
    execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: repo })
    writeFileSync(path.join(repo, 'feature.ts'), 'export const feat = 1\n')
    execFileSync('git', ['add', 'feature.ts'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'add feature'], { cwd: repo })
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: repo })
    execFileSync(
      'git',
      ['merge', '--no-ff', '-q', '-m', 'Merge feat', 'feat'],
      {
        cwd: repo,
      },
    )

    const resolved = await resolveWorkspaceTarget(
      { kind: 'session', sessionId: 'sess-merge' },
      { resolveSessionCwd: async () => repo },
    )
    try {
      const log = await readWorkspaceGitLog(resolved, 5)
      expect(log.commits[0]?.subject).toBe('Merge feat')
      const mergeDetail = await readWorkspaceCommitDetail(
        resolved,
        log.commits[0]!.sha,
      )
      expect(mergeDetail.files).toEqual([
        {
          path: 'feature.ts',
          status: 'A',
          additions: 1,
          deletions: 0,
          binary: false,
        },
      ])

      // Glob/pathspec injection must NOT wipe modified or untracked files
      writeFileSync(path.join(repo, 'base.txt'), 'modified\n')
      mkdirSync(path.join(repo, 'sub'), { recursive: true })
      writeFileSync(path.join(repo, 'sub', 'keep.txt'), 'untracked\n')

      await expect(discardWorkspacePath(resolved, '*', false)).rejects.toThrow()
      expect(readFileSync(path.join(repo, 'base.txt'), 'utf8')).toBe(
        'modified\n',
      )

      await discardWorkspacePath(resolved, ':(glob)**', true).catch(() => {})
      expect(readFileSync(path.join(repo, 'sub', 'keep.txt'), 'utf8')).toBe(
        'untracked\n',
      )

      // Staged pure rename preserves rename diff when origPath is supplied
      execFileSync('git', ['checkout', '--', 'base.txt'], { cwd: repo })
      execFileSync('git', ['mv', 'base.txt', 'renamed.txt'], { cwd: repo })
      const renameStatus = await readWorkspaceGitStatus(resolved)
      const renamedEntry = renameStatus.files.find(
        (f) => f.path === 'renamed.txt' && f.staged,
      )
      expect(renamedEntry).toMatchObject({
        status: 'R',
        origPath: 'base.txt',
        additions: 0,
        deletions: 0,
      })
      const renamePatch = await readWorkspaceGitDiff(resolved, {
        path: 'renamed.txt',
        origPath: renamedEntry?.origPath,
        staged: true,
      })
      expect(renamePatch.text).toContain('rename from base.txt')
      expect(renamePatch.text).toContain('rename to renamed.txt')
      expect(renamePatch.text).not.toContain('+v1')
    } finally {
      await resolved.cleanup()
    }
  })

  test('unborn HEAD unstage forces index-only removal when working file changed after staging, and remote ls-files truncation propagates', async () => {
    const repo = makeTempDir('vela-wi-unborn-dirty-')
    initGitRepo(repo)
    writeFileSync(path.join(repo, 'draft.txt'), 'v1\n')
    await withLocalWorkspace(repo, async (resolved) => {
      await stageWorkspacePaths(resolved, ['draft.txt'])
      writeFileSync(path.join(repo, 'draft.txt'), 'v2-edited\n')

      // Single-path unstage succeeds and keeps working file content
      const afterSingle = await unstageWorkspacePaths(resolved, ['draft.txt'])
      expect(afterSingle.files.some((f) => f.staged)).toBe(false)
      expect(readFileSync(path.join(repo, 'draft.txt'), 'utf8')).toBe(
        'v2-edited\n',
      )

      // All-path unstage also succeeds with diverged index/worktree
      await stageWorkspacePaths(resolved, ['draft.txt'])
      writeFileSync(path.join(repo, 'draft.txt'), 'v3-edited\n')
      const afterAll = await unstageWorkspacePaths(resolved, 'all')
      expect(afterAll.files.some((f) => f.staged)).toBe(false)
      expect(readFileSync(path.join(repo, 'draft.txt'), 'utf8')).toBe(
        'v3-edited\n',
      )
    })

    // Remote transport truncation on git ls-files must propagate truncated=true even with 0 matches
    const terminal = makeTerminal({
      address: 'rohan/t10',
      machine: 'rohan',
      cwd: '/srv/big',
    })
    const truncClient = {
      getSnapshot: () => makeSnapshot([terminal]),
      get: async () => terminal,
      machineExec: async (): Promise<HerdrExecResult> => ({
        ...makeExecResult('first.txt\0partial'),
        truncated: true,
      }),
    }
    const res = (await dispatchWorkspaceInspectorRequest(
      {
        method: 'searchFiles',
        target: { kind: 'herdr', address: 'rohan/t10' },
        query: 'missing-later-file',
      },
      { getHerdrClient: () => truncClient },
    )) as WorkspaceFileSearchResult
    expect(res.entries).toEqual([])
    expect(res.truncated).toBe(true)
  })

  test('IPC dispatcher validates malformed payloads loudly before execution', async () => {
    const repo = makeTempDir('vela-wi-ipc-')
    initGitRepo(repo)
    writeFileSync(path.join(repo, 'a.txt'), 'a\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

    const deps = { resolveSessionCwd: async () => repo }
    const target = { kind: 'session' as const, sessionId: 'sess-ok' }

    await expect(
      dispatchWorkspaceInspectorRequest(null, deps),
    ).rejects.toThrow()
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'gitStatus', target: { kind: 'invalid', id: 'x' } },
        deps,
      ),
    ).rejects.toThrow()
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'unknownMethod', target },
        deps,
      ),
    ).rejects.toThrow(/Unsupported/)
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'stage', target, paths: [] },
        deps,
      ),
    ).rejects.toThrow()
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'discard', target, path: '../escape' },
        deps,
      ),
    ).rejects.toThrow()
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'commit', target, message: '   ' },
        deps,
      ),
    ).rejects.toThrow()
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'gitCommitDetail', target, sha: 'HEAD~1' },
        deps,
      ),
    ).rejects.toThrow(/SHA/)
    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'gitLog', target, limit: 0 },
        deps,
      ),
    ).rejects.toThrow()

    const log = (await dispatchWorkspaceInspectorRequest(
      { method: 'gitLog', target, limit: 5 },
      deps,
    )) as WorkspaceCommitLog
    expect(log.commits).toHaveLength(1)

    const detail = (await dispatchWorkspaceInspectorRequest(
      { method: 'gitCommitDetail', target, sha: log.commits[0]!.sha },
      deps,
    )) as WorkspaceCommitDetail
    expect(detail.commit.subject).toBe('init')
  })

  test('execGit enforces bounded default maxStdoutBytes, readWorkspaceGitStatus caps huge status & trims partial trailing records, and remote diff chunks abort early', async () => {
    // 1. execGit default maxStdoutBytes bounds runaway stdout cleanly.
    const bigChunk = 'x'.repeat(256 * 1024)
    let emittedChunks = 0
    const mockResolved = {
      cwd: '/repo',
      isRemote: false,
      cleanup: async () => {},
      env: {
        id: 'mock',
        cwd: '/repo',
        async exec(
          _cmd: string | readonly string[],
          opts?: {
            onOutput?: (
              chunk: string,
              signal: AbortSignal | undefined,
              meta: { stream: 'stdout' | 'stderr' },
            ) => void
          },
          signal?: AbortSignal,
        ) {
          for (let i = 0; i < 32; i++) {
            if (signal?.aborted) {
              const err = new Error('Aborted') as Error & { code: string }
              err.code = 'aborted'
              return { ok: false as const, error: err }
            }
            emittedChunks += 1
            opts?.onOutput?.(bigChunk, signal, { stream: 'stdout' })
          }
          return { ok: true as const, value: { exitCode: 0 } }
        },
      },
    }
    const execRes = await execGit(
      mockResolved as unknown as Parameters<typeof execGit>[0],
      ['status'],
    )
    expect(execRes.truncated).toBe(true)
    expect(Buffer.byteLength(execRes.stdout, 'utf8')).toBeLessThanOrEqual(
      4 * 1024 * 1024,
    )
    expect(emittedChunks).toBeLessThan(32)

    // 2. readWorkspaceGitStatus caps huge dirty file lists (e.g. 2,500 files) with honest totalFiles & truncated flag.
    const totalDirty = 2_500
    const statusHeader = '# branch.oid 1111111\0# branch.head main\0'
    const statusEntries = Array.from(
      { length: totalDirty },
      (_, idx) => `? dir/file-${String(idx).padStart(5, '0')}.txt\0`,
    ).join('')
    const statusResolved = {
      cwd: '/repo',
      isRemote: true,
      cleanup: async () => {},
      env: {
        id: 'mock-huge',
        cwd: '/repo',
        async exec(
          cmd: string | readonly string[],
          opts?: {
            onOutput?: (
              chunk: string,
              signal: AbortSignal | undefined,
              meta: { stream: 'stdout' | 'stderr' },
            ) => void
          },
          signal?: AbortSignal,
        ) {
          const argv = Array.isArray(cmd) ? cmd : [cmd]
          if (argv.includes('--show-toplevel')) {
            opts?.onOutput?.('/repo\n', signal, { stream: 'stdout' })
          } else if (argv.includes('status')) {
            opts?.onOutput?.(statusHeader + statusEntries, signal, {
              stream: 'stdout',
            })
          }
          return { ok: true as const, value: { exitCode: 0 } }
        },
      },
    }
    const hugeStatus = await readWorkspaceGitStatus(
      statusResolved as unknown as Parameters<typeof readWorkspaceGitStatus>[0],
    )
    expect(hugeStatus.isRepo).toBe(true)
    expect(hugeStatus.files.length).toBeLessThanOrEqual(2_000)
    expect(hugeStatus.truncated).toBe(true)
    expect(hugeStatus.totalFiles).toBe(totalDirty)

    // 3. createRemoteHerdrExecutionEnv chunks large stdoutBytes and stops on abort without decoding all bytes.
    const payload = Buffer.alloc(1024 * 1024, 0x61) // 1 MiB of 'a'
    const remoteEnv = createRemoteHerdrExecutionEnv(
      {
        machineExec: async () => ({
          code: 0,
          signal: null,
          timed_out: false,
          truncated: false,
          stdout: '',
          stderr: '',
          stdoutBytes: payload,
          stderrBytes: new Uint8Array(0),
        }),
      },
      'box',
      '/srv/repo',
    )
    const ctrl = new AbortController()
    let deliveredBytes = 0
    let chunkCount = 0
    const remoteRes = await remoteEnv.exec(
      ['git', 'diff'],
      {
        onOutput(chunk) {
          chunkCount += 1
          deliveredBytes += Buffer.byteLength(chunk, 'utf8')
          ctrl.abort()
        },
      },
      ctrl.signal,
    )
    expect(remoteRes.ok).toBe(false)
    expect(chunkCount).toBe(1)
    expect(deliveredBytes).toBeLessThan(payload.byteLength)
  })
})
