import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { loadOwnerRuntimeConfig } from '../../../src/config/owner.ts'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { saveTrust } from '../../../src/db/trust.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import { resolveRuntimeMemoryStores } from '../../../src/driver/runtime-resources.ts'
import { MemoryRegistry } from '../../../src/runtime/memory/index.ts'
import { hydrateCheckout } from '../../../src/runtime/worktrees/hydrate.ts'
import { WorktreeManager } from '../../../src/runtime/worktrees/manager.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'

let dir: ReturnType<typeof tempDir>
let repo: string
let db: VelaDatabase
let manager: WorktreeManager
function git(...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}
function create() {
  return manager.create({
    env: createLocalExecutionEnv({ cwd: repo }),
    environment: 'local',
    worktreeBasePath: join(dir.path, 'trees'),
    title: 'child',
  })
}
beforeEach(() => {
  dir = tempDir('vela-hydrate-')
  repo = join(realpathSync(dir.path), 'project')
  mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, '.gitignore'), '.env\nprivate/\nnode_modules/\n')
  git('add', '.gitignore')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'initial',
  )
  db = openDatabase({ path: ':memory:' })
  manager = new WorktreeManager(db, undefined, {
    settings: () => loadOwnerRuntimeConfig(dir.path, {}).settings,
    trustScope: dir.path,
  })
})
afterEach(() => {
  db.close()
  dir.cleanup()
})

test('hydrates ignored files and directories as independent private copies', async () => {
  writeFileSync(join(repo, '.env'), 'fixture')
  mkdirSync(join(repo, 'private'))
  writeFileSync(join(repo, 'private', 'a [1]'), Buffer.from([0, 255]))
  writeFileSync(join(repo, '.worktreeinclude'), '.env\nprivate\n')
  const child = await create()
  expect(readFileSync(join(child.path, '.env'), 'utf8')).toBe('fixture')
  expect(readFileSync(join(child.path, 'private/a [1]'))).toEqual(
    Buffer.from([0, 255]),
  )
  writeFileSync(join(child.path, '.env'), 'changed')
  expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('fixture')
})

function configure(settings: object) {
  saveTrust(db, repo, true)
  mkdirSync(join(repo, '.vela'), { recursive: true })
  writeFileSync(join(repo, '.vela/config.json'), JSON.stringify(settings))
}

test('rejects overlapping roots and destination symlinks before writing outside the checkout', async () => {
  const outside = join(dir.path, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(repo, 'private'))
  git('add', '-f', 'private')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'linked destination parent',
  )
  git('rm', '-q', 'private')
  mkdirSync(join(repo, 'private'))
  writeFileSync(join(repo, 'private/file'), 'fixture')
  writeFileSync(join(repo, '.worktreeinclude'), 'private/file\n')
  await expect(create()).rejects.toThrow('symlink')
  expect(existsSync(join(outside, 'file'))).toBe(false)
  writeFileSync(join(repo, '.worktreeinclude'), 'private/file\nprivate/file\n')
  await expect(create()).rejects.toThrow('Overlapping')
})

test('reports changed registered links even when ignored and preserves the main directory', async () => {
  mkdirSync(join(repo, 'node_modules'))
  writeFileSync(join(repo, 'node_modules/sentinel'), 'main')
  configure({ sharedDirectories: ['node_modules'] })
  const child = await create()
  const path = join(child.path, 'node_modules')
  expect(lstatSync(path).isSymbolicLink()).toBe(true)
  const env = createLocalExecutionEnv({ cwd: repo })
  expect(await manager.status(child.id, env, 'local')).toEqual([])
  unlinkSync(path)
  symlinkSync(join(repo, 'node_modules'), path)
  expect(await manager.status(child.id, env, 'local')).toContain('node_modules')
  unlinkSync(path)
  symlinkSync(repo, path)
  expect(await manager.status(child.id, env, 'local')).toContain('node_modules')
  expect(readFileSync(join(repo, 'node_modules/sentinel'), 'utf8')).toBe('main')
})

test('enforces the private file-count limit before copying', async () => {
  const child = await create()
  mkdirSync(join(repo, 'private'))
  writeFileSync(join(repo, '.worktreeinclude'), 'private\n')
  for (let i = 0; i < 11; i++)
    writeFileSync(join(repo, 'private', String(i)), '')
  await expect(
    hydrateCheckout(repo, child.path, [], undefined, {
      files: 10,
      bytes: 1024,
    }),
  ).rejects.toThrow('10 files')
  expect(existsSync(join(child.path, 'private'))).toBe(false)
})

test('skips absent optional entries and accepts comment lines, blank lines and directory suffixes', async () => {
  configure({ sharedDirectories: ['node_modules'] })
  mkdirSync(join(repo, 'private'))
  writeFileSync(join(repo, 'private/value'), 'copied')
  writeFileSync(
    join(repo, '.worktreeinclude'),
    '  # optional files\r\n  \r\n.env.local\r\nprivate/\r\n',
  )
  const child = await create()
  expect(readFileSync(join(child.path, 'private/value'), 'utf8')).toBe('copied')
  expect(existsSync(join(child.path, '.env.local'))).toBe(false)
  expect(existsSync(join(child.path, 'node_modules'))).toBe(false)
  writeFileSync(join(repo, '.worktreeinclude'), 'missing/\nmissing/nested\n')
  await expect(create()).rejects.toThrow('Overlapping')
})

test('managed sessions inherit trusted checkout resources, retain Lark ancestors and share hub memory', async () => {
  const rt = createRuntime({
    db,
    agentDir: join(dir.path, 'owner'),
    offline: true,
  })
  try {
    const group = join(realpathSync(dir.path), 'group')
    mkdirSync(join(group, 'workspace'), { recursive: true })
    writeFileSync(join(group, 'AGENTS.md'), 'Group instructions')
    writeFileSync(join(repo, 'AGENTS.md'), 'Repo instructions')
    mkdirSync(join(repo, '.skills', 'sample'), { recursive: true })
    writeFileSync(
      join(repo, '.skills/sample/SKILL.md'),
      '---\nname: sample\ndescription: A test skill\n---\nfixture',
    )
    git('add', 'AGENTS.md', '.skills')
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'workspace resources',
    )
    const project = await rt.projects.create({
      name: 'group',
      cwd: join(group, 'workspace'),
      dataDir: group,
    })
    await rt.bindings.upsert({
      projectId: project.id,
      channel: 'lark',
      kind: 'group',
      externalId: 'group',
    })
    const child = await manager.create({
      env: createLocalExecutionEnv({ cwd: repo }),
      environment: 'local',
      projectId: project.id,
      groupDataDir: group,
      title: 'topic',
    })
    expect(child.path).toStartWith(`${join(group, 'worktrees')}/`)
    const session = await rt.sessions.create({
      projectId: project.id,
      kind: 'topic',
      location: { environment: 'local', cwd: child.path },
    })
    db.run('UPDATE sessions SET worktree_id=? WHERE id=?', child.id, session.id)
    await rt.trust.approve(repo, true)
    const resources = (await rt.sessions.inspect(session.id)).resources
    expect(resources.trusted).toBe(true)
    expect(resources.contextFiles.map((f) => f.content)).toEqual(
      expect.arrayContaining(['Group instructions', 'Repo instructions']),
    )
    expect(resources.skills.map((s) => s.name)).toContain('sample')
    await rt.trust.approve(repo, false)
    expect((await rt.sessions.inspect(session.id)).resources.trusted).toBe(
      false,
    )
    await rt.trust.approve(repo, true)
    await rt.trust.approve(child.path, false)
    expect((await rt.sessions.inspect(session.id)).resources.trusted).toBe(
      false,
    )
    const registry = new MemoryRegistry()
    const common = {
      db,
      registry,
      agentDir: join(dir.path, 'owner'),
      projectId: project.id,
    }
    const hub = resolveRuntimeMemoryStores({
      ...common,
      cwd: join(group, 'workspace'),
    })
    const topic = resolveRuntimeMemoryStores({ ...common, cwd: child.path })
    expect(topic.local).toBe(hub.local)
    writeFileSync(join(group, 'workspace/guide.md'), 'guide')
    await rt.memory.save(
      {
        name: 'guide',
        type: 'project',
        description: 'guide',
        content: 'See guide.md',
      },
      { projectId: project.id },
    )
    expect(topic.local.list()).toHaveLength(1)
    expect(await topic.local.lintAsync(async (p) => existsSync(p))).toEqual([])
    expect(await rt.memory.lint(project.id)).toEqual([])
  } finally {
    await rt.dispose()
  }
})

test('setup requires the exact owner-approved bytes, canonical repo and environment', async () => {
  const script = 'printf %s "$VELA_ROOT_PATH" > "$VELA_WORKTREE_PATH/ran"\n'
  const entry = {
    environment: 'local',
    repoRoot: repo,
    sha256: createHash('sha256').update(script).digest('hex'),
  }
  configure({ worktreeSetup: script, worktreeSetupApprovals: [entry] })
  for (const approval of [
    [],
    [{ ...entry, environment: 'other' }],
    [{ ...entry, repoRoot: dir.path }],
  ]) {
    writeFileSync(
      join(dir.path, 'config.json'),
      JSON.stringify({ worktreeSetupApprovals: approval }),
    )
    const child = await create()
    expect(child.notice).toContain(entry.sha256)
    expect(existsSync(join(child.path, 'ran'))).toBe(false)
  }
  writeFileSync(
    join(dir.path, 'config.json'),
    JSON.stringify({ worktreeSetupApprovals: [entry] }),
  )
  const approved = await create()
  const admin = git('-C', approved.path, 'rev-parse', '--absolute-git-dir')
  expect(readFileSync(join(admin, 'vela/setup-runner.sh'), 'utf8')).toBe(script)
  expect(readFileSync(join(approved.path, 'ran'), 'utf8')).toBe(repo)
  configure({ worktreeSetup: `${script}\n` })
  const changed = await create()
  expect(existsSync(join(changed.path, 'ran'))).toBe(false)
})

test('rejects a symlink in a private tree, a tracked descendant and an oversized source before copying', async () => {
  writeFileSync(join(repo, '.worktreeinclude'), 'private\n')
  mkdirSync(join(repo, 'private'))
  symlinkSync(repo, join(repo, 'private/link'))
  await expect(create()).rejects.toThrow('regular worktree file')
  unlinkSync(join(repo, 'private/link'))
  writeFileSync(join(repo, 'private/large'), '')
  git('add', '-f', 'private/large')
  await expect(create()).rejects.toThrow('Tracked worktree entry')
  git('reset', '-q', '--', 'private/large')
  truncateSync(join(repo, 'private/large'), 2 * 1024 ** 3 + 1)
  await expect(create()).rejects.toThrow('2147483648 bytes')
})
