import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import { acquireWorktreeLease } from '../../../src/runtime/worktrees/lease.ts'
import { WorktreeManager } from '../../../src/runtime/worktrees/manager.ts'

let dir: ReturnType<typeof tempDir>
let root: string
let repo: string
let db: VelaDatabase
let manager: WorktreeManager
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

beforeEach(() => {
  dir = tempDir('vela-worktree-allocation-')
  root = realpathSync(dir.path)
  repo = join(root, 'app')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'initial',
  )
  db = openDatabase({ path: ':memory:' })
  manager = new WorktreeManager(db)
})
afterEach(() => {
  db?.close()
  dir?.cleanup()
})

function addRemote() {
  const remote = join(root, 'origin.git')
  git(root, 'init', '--bare', remote)
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', 'origin', 'main')
}

function options() {
  return {
    env: createLocalExecutionEnv({ cwd: repo }),
    environment: 'local',
    worktreeBasePath: join(root, 'allocations'),
    title: 'Fix docs',
  }
}

test('allocates from a fetched remote base with an independent user-named branch', async () => {
  addRemote()
  const result = await manager.create({ ...options(), branch: 'feat/docs' })
  expect(result.notice).toBeUndefined()
  expect(result.path).toMatch(/[/\\]app[/\\]fix-docs-[a-z0-9]{6}$/)
  expect(git(result.path, 'branch', '--show-current')).toBe('feat/docs')
  expect(
    git(
      result.path,
      'for-each-ref',
      '--format=%(upstream)',
      'refs/heads/feat/docs',
    ),
  ).toBe('')
  expect(git(repo, 'config', 'branch.feat/docs.base')).toBe('origin/main')
  expect(git(repo, 'config', 'push.autoSetupRemote')).toBe('true')
  expect(git(repo, 'branch', '--show-current')).toBe('main')
  expect(
    db.get(
      'SELECT id,repo_root,environment,path,branch_user_chosen,base_ref,status,preserve_branch_on_delete,meta_json FROM worktrees',
    ),
  ).toEqual({
    id: result.id,
    repo_root: repo,
    environment: 'local',
    path: result.path,
    branch_user_chosen: 1,
    base_ref: 'origin/main',
    status: 'active',
    preserve_branch_on_delete: 0,
    meta_json: null,
  })
})

test('offline and absent remotes select local main over the current branch', async () => {
  git(repo, 'switch', '-c', 'feature')
  git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'feature',
  )
  const first = await manager.create(options())
  expect(first.baseRef).toBe('main')
  expect(first.notice).toContain('No remote')
  expect(git(first.path, 'rev-parse', 'HEAD')).toBe(
    git(repo, 'rev-parse', 'main'),
  )
  git(repo, 'remote', 'add', 'origin', join(root, 'offline.git'))
  const next = await manager.create(options())
  expect(next.notice).toContain('Fetch of origin failed')
  expect(next.baseRef).toBe('main')
  expect(next.head).toBe(first.head)
  expect(next.path).not.toBe(first.path)
  expect(
    db.get('SELECT branch_user_chosen FROM worktrees WHERE id=?', next.id)
      ?.branch_user_chosen,
  ).toBe(0)
})

test('uses the current branch when the default base and local main are missing', async () => {
  git(repo, 'branch', '-m', 'master')
  const result = await manager.create(options())
  expect(result.baseRef).toBe('refs/heads/master')
  expect(result.notice).toContain('Using master.')
  expect(git(result.path, 'rev-parse', 'HEAD')).toBe(
    git(repo, 'rev-parse', 'refs/heads/master'),
  )
})

test('names the missing worktree base and setting in an empty repository', async () => {
  const empty = join(root, 'empty')
  mkdirSync(empty)
  git(empty, 'init', '-b', 'master')
  await expect(
    manager.create({
      ...options(),
      env: createLocalExecutionEnv({ cwd: empty }),
    }),
  ).rejects.toThrow(
    'Worktree base "origin/main" could not be resolved to a commit. Create an initial commit if the repository is empty. Set baseRef to an existing branch in .vela/config.json in the folder shown in Project / Workspace Settings.',
  )
  expect(db.all('SELECT id FROM worktrees')).toHaveLength(0)
})

test('uses a detached HEAD commit as a stable base when the default is missing', async () => {
  git(repo, 'branch', '-m', 'master')
  git(repo, 'switch', '--detach')
  const head = git(repo, 'rev-parse', 'HEAD')
  const result = await manager.create(options())
  expect(result.baseRef).toBe(head)
  expect(result.notice).toContain('Using detached HEAD.')
  expect(git(result.path, 'rev-parse', 'HEAD')).toBe(head)
})

test('uses a local branch as the configured base without requiring a remote', async () => {
  git(repo, 'branch', 'release')
  const result = await manager.create({
    ...options(),
    baseRef: 'refs/heads/release',
  })
  expect(result.baseRef).toBe('refs/heads/release')
  expect(result.notice).toBeUndefined()
})

test('reports a missing explicit base instead of switching to the current branch', async () => {
  git(repo, 'branch', '-m', 'master')
  for (const baseRef of ['release', 'origin/main']) {
    await expect(manager.create({ ...options(), baseRef })).rejects.toThrow(
      `Worktree base "${baseRef}" could not be resolved to a commit.`,
    )
  }
})

test('concurrent allocations share a fetch and concurrent claims have one winner', async () => {
  addRemote()
  const opts = options()
  const exec = opts.env.exec.bind(opts.env)
  let fetches = 0
  opts.env.exec = async (cmd, ...args) => {
    if (Array.isArray(cmd) && cmd.includes('fetch')) {
      fetches++
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return exec(cmd, ...args)
  }
  const results = await Promise.allSettled([
    manager.create({ ...opts, branch: 'topic' }),
    manager.create({ ...opts, branch: 'topic' }),
  ])
  expect(fetches).toBe(1)
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
  expect(db.all('SELECT id FROM worktrees')).toHaveLength(1)
})

test('another allocator waits for merged-branch cleanup before choosing a base and can create unrelated branches', async () => {
  addRemote()
  const opts = options()
  const original = await manager.create({ ...opts, branch: 'topic' })
  git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'new base',
  )
  git(repo, 'push', 'origin', 'main')
  const release = Promise.withResolvers<void>()
  const exec = opts.env.exec.bind(opts.env)
  opts.env.exec = async (cmd, ...args) => {
    if (
      Array.isArray(cmd) &&
      cmd.includes('worktree') &&
      cmd.includes('remove')
    )
      await release.promise
    return exec(cmd, ...args)
  }
  const other = new WorktreeManager(db)
  try {
    await manager.lifecycle.archive(
      opts.env,
      original.id,
      false,
      () => {},
      () => {},
    )
    const reuse = Promise.allSettled([
      other.create({ ...options(), branch: 'topic' }),
    ])
    try {
      await other.create({ ...options(), branch: 'independent' })
    } finally {
      release.resolve()
    }
    const [result] = await reuse
    if (result.status === 'rejected') throw result.reason
    expect(git(result.value.path, 'rev-parse', 'HEAD')).toBe(
      git(repo, 'rev-parse', 'main'),
    )
  } finally {
    release.resolve()
    await manager.lifecycle.drain()
  }
})

test('reuse waits for a removing checkout while an unrelated branch can be allocated', async () => {
  const opts = options()
  const original = await manager.create({ ...opts, branch: 'topic' })
  const move = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const exec = opts.env.exec.bind(opts.env)
  opts.env.exec = async (cmd, ...args) => {
    if (Array.isArray(cmd) && cmd.includes('move')) {
      move.resolve()
      await resume.promise
    }
    return exec(cmd, ...args)
  }
  const release = acquireWorktreeLease(db, original.id, 'operationOwner')
  const archive = manager.lifecycle
    .archive(
      opts.env,
      original.id,
      false,
      () => {},
      () => {},
    )
    .finally(release)
  const other = new WorktreeManager(db)
  try {
    await move.promise
    const reuse = Promise.allSettled([
      other.create({ ...options(), branch: 'topic' }),
    ])
    await other.create({ ...options(), branch: 'independent' })
    resume.resolve()
    const [result] = await reuse
    if (result.status === 'rejected') throw result.reason
    expect(result.value.branch).toBe('topic')
  } finally {
    resume.resolve()
    await archive
    await manager.lifecycle.drain()
  }
})

test('force persists when retrying an interrupted unforced move', async () => {
  const opts = options()
  const tree = await manager.create(opts)
  const exec = opts.env.exec.bind(opts.env)
  opts.env.exec = (cmd, ...args) => {
    if (Array.isArray(cmd) && cmd.includes('move'))
      throw Error('interrupted move')
    return exec(cmd, ...args)
  }
  const archive = (force: boolean) =>
    manager.lifecycle.archive(
      opts.env,
      tree.id,
      force,
      () => {},
      () => {},
    )
  await expect(archive(false)).rejects.toThrow('interrupted move')
  writeFileSync(join(tree.path, 'dirty'), 'edit')
  opts.env.exec = exec
  await expect(archive(false)).rejects.toThrow('Git changes')
  await archive(true)
  await manager.lifecycle.finish(opts.env, tree.id)
  expect(existsSync(tree.path)).toBe(false)
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(
    '.vela-trash-',
  )
})

test('retry finishes branch config cleanup after deletion of a merged ref', async () => {
  addRemote()
  const opts = options()
  const original = await manager.create({ ...opts, branch: 'retry' })
  const exec = opts.env.exec.bind(opts.env)
  opts.env.exec = (cmd, ...args) => {
    if (Array.isArray(cmd) && cmd.includes('--unset-all'))
      throw Error('config locked')
    return exec(cmd, ...args)
  }
  await manager.lifecycle.archive(
    opts.env,
    original.id,
    false,
    () => {},
    () => {},
  )
  await expect(manager.lifecycle.finish(opts.env, original.id)).rejects.toThrow(
    'config locked',
  )
  expect(git(repo, 'branch', '--list', 'retry')).toBe('')
  opts.env.exec = exec
  await manager.lifecycle.finish(opts.env, original.id)
  expect(git(repo, 'config', '--local', '--list')).not.toContain(
    'branch.retry.base=',
  )
  expect(
    db.get(
      "SELECT json_extract(meta_json,'$.branchDeleted') AS deleted FROM worktrees WHERE id=?",
      original.id,
    )?.deleted,
  ).toBe(1)
})

test('an unpublished branch that advances during cleanup keeps its new tip and config', async () => {
  const opts = options()
  const original = await manager.create(opts)
  const ref = `refs/heads/${original.branch}`
  const advanced = git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit-tree',
    'main^{tree}',
    '-p',
    'main',
    '-m',
    'new work',
  )
  const exec = opts.env.exec.bind(opts.env)
  opts.env.exec = (cmd, ...args) => {
    if (Array.isArray(cmd) && cmd.includes('update-ref'))
      git(repo, 'update-ref', ref, advanced, original.head)
    return exec(cmd, ...args)
  }
  await manager.lifecycle.rollbackUnpublished(opts.env, original)
  expect(git(repo, 'rev-parse', ref)).toBe(advanced)
  expect(git(repo, 'config', `branch.${original.branch}.base`)).toBe('main')
  expect(db.all('SELECT id FROM worktrees')).toEqual([])
})

test('post-add configuration failure retains a discoverable standalone checkout', async () => {
  const opts = options()
  const exec = opts.env.exec.bind(opts.env)
  opts.env.exec = (cmd, ...args) => {
    if (Array.isArray(cmd) && cmd.includes('push.autoSetupRemote'))
      throw Error('config unavailable')
    return exec(cmd, ...args)
  }
  await expect(manager.create(opts)).rejects.toThrow('config unavailable')
  expect(
    db.get(
      "SELECT status,json_extract(meta_json,'$.standalone') AS standalone FROM worktrees",
    ),
  ).toEqual({ status: 'active', standalone: 1 })
})

test('preserves existing branches and refuses branches held in other checkouts', async () => {
  git(repo, 'branch', 'existing')
  git(repo, 'branch', '-m', 'trunk')
  const result = await manager.create({ ...options(), branch: 'existing' })
  expect(git(result.path, 'branch', '--show-current')).toBe('existing')
  expect(
    db.get('SELECT preserve_branch_on_delete FROM worktrees')
      ?.preserve_branch_on_delete,
  ).toBe(1)
  await expect(
    manager.create({ ...options(), branch: 'trunk' }),
  ).rejects.toThrow()
  expect(git(repo, 'branch', '--show-current')).toBe('trunk')
  expect(db.all('SELECT id FROM worktrees')).toHaveLength(1)
})

test('concurrent children with distinct branches both complete repo-local configuration', async () => {
  const children = await Promise.all(
    ['one', 'two', 'three', 'four'].map((branch) =>
      manager.create({ ...options(), branch }),
    ),
  )
  for (const child of children)
    expect(git(repo, 'config', `branch.${child.branch}.base`)).toBe('main')
})

test('retries archived database paths and occupied directories without reusing either', async () => {
  const suffixes = ['000001', '000001', '000002', '000003']
  manager = new WorktreeManager(db, () => suffixes.shift()!)
  const opts = options()
  const first = await manager.create(opts)
  git(repo, 'worktree', 'remove', first.path)
  db.run(
    "UPDATE worktrees SET status='archived',archived_at=updated_at WHERE id=?",
    first.id,
  )
  mkdirSync(join(opts.worktreeBasePath, 'app', 'fix-docs-000002'))
  const next = await manager.create(opts)
  expect(next.path).toEndWith('fix-docs-000003')
  expect(db.all('SELECT path FROM worktrees ORDER BY path')).toEqual([
    { path: first.path },
    { path: next.path },
  ])
})
