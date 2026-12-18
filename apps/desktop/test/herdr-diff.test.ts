import { afterEach, describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLocalExecutionEnv } from '../../../packages/vela/src/driver/execution/local.ts'
import { readSessionDiff } from '../../../packages/vela/src/runtime/worktrees/diff.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

mock.module('@glows777/vela/internal/driver/execution/local', () => ({
  createLocalExecutionEnv,
}))
mock.module('@glows777/vela/internal/runtime/worktrees/diff', () => ({
  readSessionDiff,
}))

const { createRemoteHerdrExecutionEnv, readHerdrTerminalDiff } = await import(
  '../src/main/herdr/diff.ts'
)

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp',
    state: 'live',
    created_ms: 1000,
    finished_ms: null,
    pid: 123,
    parent: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-1',
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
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
    ms: 5,
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Herdr terminal diff (local & remote)', () => {
  test('reads local git repo tracked + untracked changes and patches via readSessionDiff', async () => {
    const repo = makeTempDir('vela-herdr-diff-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    writeFileSync(path.join(repo, 'hello.txt'), 'line 1\nline 2\n')
    execFileSync('git', ['add', 'hello.txt'], { cwd: repo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })

    writeFileSync(path.join(repo, 'hello.txt'), 'line 1\nline 2 edited\n')
    writeFileSync(path.join(repo, 'notes.md'), 'brand new file\n')

    const terminal = makeTerminal({ address: 't-local', cwd: repo })
    const client = {
      getSnapshot: () => makeSnapshot([terminal]),
      get: async () => terminal,
      machineExec: async () => {
        throw new Error('machineExec must not be called for local terminals')
      },
    }

    const list = await readHerdrTerminalDiff(client, 't-local', {
      scope: 'working',
    })
    expect(list.files).toEqual([
      {
        path: 'hello.txt',
        untracked: false,
        binary: false,
        additions: 1,
        deletions: 1,
      },
      {
        path: 'notes.md',
        untracked: true,
        binary: false,
        additions: 1,
        deletions: 0,
      },
    ])

    const detail = await readHerdrTerminalDiff(client, 't-local', {
      scope: 'working',
      path: 'hello.txt',
    })
    expect(detail.patch?.path).toBe('hello.txt')
    expect(detail.patch?.text).toContain('-line 2')
    expect(detail.patch?.text).toContain('+line 2 edited')
  })

  test('reads remote git diff over machineExec preserving NUL bytes and strict argv', async () => {
    const calls: HerdrExecOptions[] = []
    const terminal = makeTerminal({
      address: 'rohan/t7',
      machine: 'rohan',
      cwd: '/srv/app',
    })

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
            return makeExecResult('/srv/app\n')
          }
          if (argv.includes('rev-parse') && argv.includes('HEAD')) {
            return makeExecResult('abc1234\n')
          }
          if (argv.includes('--numstat') && argv.includes('--no-index')) {
            return makeExecResult('2\t0\tnew file.txt\0', '', 1)
          }
          if (argv.includes('--numstat')) {
            // Multiple NUL-delimited records, including spaces in path.
            return makeExecResult(
              '3\t1\tsrc/index.ts\x001\t0\tREADME.md\x00',
              '',
              0,
            )
          }
          if (argv.includes('ls-files')) {
            return makeExecResult('new file.txt\0', '', 0)
          }
          if (argv.includes('--patch')) {
            return makeExecResult(
              'diff --git a/src/index.ts b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n',
            )
          }
        }
        if (argv[0] === 'realpath') {
          expect(argv).toEqual(['realpath', '--', '/srv/app'])
          return makeExecResult('/srv/app\n')
        }
        if (argv[0] === 'ls') {
          expect(argv).toEqual(['ls', '-ld', '--', '/srv/app/new file.txt'])
          return makeExecResult(
            '-rw-r--r-- 1 user staff 12 Jan 1 00:00 /srv/app/new file.txt\n',
          )
        }
        throw new Error(`Unexpected remote argv: ${JSON.stringify(argv)}`)
      },
    }

    const list = await readHerdrTerminalDiff(client, 'rohan/t7', {
      scope: 'working',
    })
    expect(list.files).toEqual([
      {
        path: 'new file.txt',
        untracked: true,
        binary: false,
        additions: 2,
        deletions: 0,
      },
      {
        path: 'README.md',
        untracked: false,
        binary: false,
        additions: 1,
        deletions: 0,
      },
      {
        path: 'src/index.ts',
        untracked: false,
        binary: false,
        additions: 3,
        deletions: 1,
      },
    ])

    const patch = await readHerdrTerminalDiff(client, 'rohan/t7', {
      scope: 'working',
      path: 'src/index.ts',
    })
    expect(patch.patch?.text).toContain('+new')
    expect(calls.length).toBeGreaterThan(0)
  })

  test('rejects non-argv shell strings in createRemoteHerdrExecutionEnv', async () => {
    const env = createRemoteHerdrExecutionEnv(
      {
        machineExec: async () => {
          throw new Error('should not execute')
        },
      },
      'rohan',
      '/srv/app',
    )
    const res = await env.exec('git status')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('spawn_error')
  })

  test('gracefully handles non-git directories (local and remote)', async () => {
    const nonGit = makeTempDir('vela-herdr-nongit-')
    const localTerminal = makeTerminal({ address: 't-ng', cwd: nonGit })
    const localClient = {
      getSnapshot: () => makeSnapshot([localTerminal]),
      get: async () => localTerminal,
      machineExec: async () => {
        throw new Error('not called')
      },
    }
    const localList = await readHerdrTerminalDiff(localClient, 't-ng', {
      scope: 'working',
    })
    expect(localList).toEqual({ files: [] })
    await expect(
      readHerdrTerminalDiff(localClient, 't-ng', {
        scope: 'working',
        path: 'a.txt',
      }),
    ).rejects.toThrow('Not a git repository')

    const remoteTerminal = makeTerminal({
      address: 'rohan/t-ng',
      machine: 'rohan',
      cwd: '/tmp/not-a-repo',
    })
    const remoteClient = {
      getSnapshot: () => makeSnapshot([remoteTerminal]),
      get: async () => remoteTerminal,
      machineExec: async () =>
        makeExecResult(
          '',
          'fatal: not a git repository (or any of the parent directories): .git\n',
          128,
        ),
    }
    const remoteList = await readHerdrTerminalDiff(remoteClient, 'rohan/t-ng', {
      scope: 'working',
    })
    expect(remoteList).toEqual({ files: [] })
  })
})
