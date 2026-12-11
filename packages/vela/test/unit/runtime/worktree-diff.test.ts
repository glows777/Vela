import { expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import { readSessionDiff } from '../../../src/runtime/worktrees/diff.ts'
import type {
  ExecutionEnv,
  FileInfo,
  ShellExecOptions,
} from '../../../src/shared/execution.ts'

const root = '/workspace/repo'
// Backslash is a literal filename character in the guest, including on Windows clients.
const path = 'nested/子\\目录/条目'
const target = 'link-destination'

function emit(
  options: ShellExecOptions | undefined,
  text: string,
  stream: 'stdout' | 'stderr' = 'stdout',
) {
  options?.onOutput?.(text, undefined, { stream })
}

function exit(exitCode: number) {
  return { ok: true as const, value: { exitCode } }
}

// Only inventory commands run by default. All file and process operations are in memory.
function fixture(
  kind: FileInfo['kind'],
  handle: ExecutionEnv['exec'],
  reads: Partial<
    Pick<ExecutionEnv, 'readTextFile' | 'readBinaryFile' | 'openBinaryReader'>
  > = {},
) {
  async function fileInfo(entry: string) {
    expect(entry).toBe(`${root}/${path}`)
    return {
      ok: true as const,
      value: {
        name: '条目',
        path: entry,
        kind,
        size: target.length,
        mtimeMs: 0,
      },
    }
  }
  const env = {
    ...reads,
    id: 'docker:test',
    cwd: root,
    canonicalPath: async (parent: string) => {
      expect(parent).toBe(`${root}/nested/子\\目录`)
      return { ok: true as const, value: parent }
    },
    fileInfo,
    exec: async (cmd, opts, signal) => {
      if (typeof cmd === 'string') throw Error('Expected an argv command')
      if (cmd.includes('--show-toplevel')) emit(opts, root)
      else if (cmd.includes('rev-parse')) emit(opts, 'HEAD')
      else if (cmd.includes('ls-files')) emit(opts, `${path}\0`)
      else if (cmd.includes('--numstat') && cmd.includes('HEAD')) return exit(0)
      else return handle(cmd, opts, signal)
      return exit(0)
    },
  } satisfies Pick<
    ExecutionEnv,
    'id' | 'cwd' | 'canonicalPath' | 'fileInfo' | 'exec'
  >
  return (selected?: string) =>
    readSessionDiff(
      env as unknown as ExecutionEnv,
      root,
      { scope: 'working', path: selected },
      new Set(),
    )
}

for (const hasTargetEntry of [false, true]) {
  test(`untracked link stays visible when the target entry exists: ${hasTargetEntry}`, async () => {
    const readTarget = mock(async () => {
      if (hasTargetEntry) throw Error('Unexpected target read')
      throw Error('Missing target entry')
    })
    const diffFile = mock(() => {
      throw Error('Unexpected file diff')
    })
    const diff = fixture(
      'symlink',
      async (cmd, opts) => {
        if (cmd.includes('diff')) return diffFile()
        if (cmd[0] === 'readlink' && cmd[1] === `${root}/${path}`) {
          emit(opts, `${target}\n`)
          return exit(0)
        }
        throw Error('Unexpected command')
      },
      {
        readTextFile: readTarget,
        readBinaryFile: readTarget,
        openBinaryReader: readTarget,
      },
    )
    const inventory = await diff()
    expect(inventory.files).toEqual([
      { path, untracked: true, additions: 1, deletions: 0, binary: false },
    ])
    const selected = await diff(path)
    expect(selected.files).toEqual(inventory.files)
    expect(selected.patch?.text).toContain(`+${target}`)
    expect(diffFile).not.toHaveBeenCalled()
    expect(readTarget).not.toHaveBeenCalled()
  })
}

test('uses guest POSIX paths for a nested untracked file', async () => {
  const diff = fixture('file', async (cmd, opts) => {
    expect(cmd.at(-1)).toBe(path)
    emit(opts, `1\t0\t${path}\0`)
    return exit(1)
  })
  expect((await diff()).files.map((file) => file.path)).toEqual([path])
})

test('an unreadable untracked file reports its path and Git diagnostic', async () => {
  const diff = fixture('file', async (_cmd, opts) => {
    emit(opts, 'Permission denied', 'stderr')
    return exit(1)
  })
  await expect(diff()).rejects.toThrow(
    `Cannot inspect ${path}: Permission denied`,
  )
})

for (const [limit, content] of [
  ['bytes', `${'文'.repeat(21845)}x`],
  ['lines', 'x\n'.repeat(1000)],
] as const) {
  test(`stops the patch producer in the chunk reaching the ${limit} limit`, async () => {
    const diff = fixture('file', async (cmd, opts, signal) => {
      if (cmd.includes('--numstat')) {
        emit(opts, `1\t0\t${path}\0`)
        return exit(1)
      }
      emit(opts, content)
      expect(signal?.aborted).toBe(true)
      return {
        ok: false,
        error: Object.assign(Error('aborted'), { code: 'aborted' as const }),
      }
    })
    expect((await diff(path)).patch).toEqual({
      path,
      text: content,
      truncated: true,
      binary: false,
    })
  })
}

test('preserves an execution failure reported after the patch limit', async () => {
  const diff = fixture('file', async (cmd, opts) => {
    if (cmd.includes('--numstat')) {
      emit(opts, `1\t0\t${path}\0`)
      return exit(1)
    }
    emit(opts, 'x\n'.repeat(1001))
    return {
      ok: false,
      error: Object.assign(Error('transport unavailable'), {
        code: 'unavailable' as const,
      }),
    }
  })
  await expect(diff(path)).rejects.toThrow('transport unavailable')
})

async function withRepo(
  run: (
    repo: string,
    git: (...args: string[]) => string,
    diff: (path: string) => ReturnType<typeof readSessionDiff>,
  ) => Promise<void>,
) {
  const dir = tempDir('vela-worktree-diff-')
  try {
    const repo = realpathSync(dir.path)
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trimEnd()
    git('init', '-q')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    const env = createLocalExecutionEnv({ cwd: repo })
    await run(repo, git, (path) =>
      readSessionDiff(env, repo, { scope: 'working', path }, new Set()),
    )
  } finally {
    dir.cleanup()
  }
}

test('unified headers keep CJK filenames readable', async () => {
  await withRepo(async (repo, git, diff) => {
    const name = '中文.txt'
    git('config', 'core.quotepath', 'true')
    writeFileSync(join(repo, name), 'content\n')
    const { patch } = await diff(name)
    expect(patch?.text).toContain(`diff --git a/${name} b/${name}\n`)
    expect(patch?.text).toContain(`+++ b/${name}\n`)
  })
})

test('a regular file replacing a staged-deleted gitlink has an addition patch', async () => {
  await withRepo(async (repo, git, diff) => {
    const name = 'module'
    const missingCommit = '1'.repeat(git('hash-object', '--stdin').length)
    git(
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${missingCommit},${name}`,
    )
    git('commit', '-qm', 'record gitlink')
    git('rm', '--cached', name)
    writeFileSync(join(repo, name), 'replacement\n')
    const { files, patch } = await diff(name)
    expect(files).toEqual([
      {
        path: name,
        additions: 1,
        deletions: 0,
        untracked: true,
        binary: false,
      },
    ])
    expect(patch?.text).toContain('@@ -0,0 +1 @@\n+replacement\n')
  })
})
