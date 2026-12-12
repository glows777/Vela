import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { openDatabase } from '../../../src/db/index.ts'
import type { ChannelAdapterContext } from '../../../src/runtime/channels.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'

// Real Git operations and runtime disposal can outlast the runner's default deadline.
setDefaultTimeout(30_000)

let dir: ReturnType<typeof tempDir>
let repo: string
let rt: ReturnType<typeof createRuntime>
let projectId: string
let model: ReturnType<typeof createFauxModel>
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim()
}
beforeEach(async () => {
  dir = tempDir('vela-lifecycle-')
  repo = join(realpathSync(dir.path), 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '--allow-empty', '-qm', 'initial')
  const owner = join(dir.path, 'owner')
  mkdirSync(owner)
  writeFileSync(
    join(owner, 'config.json'),
    JSON.stringify({ worktreeBasePath: join(dir.path, 'trees') }),
  )
  model = createFauxModel({
    responses: [fauxText('first response'), fauxText('second response')],
  })
  rt = createRuntime({
    agentDir: owner,
    offline: true,
    defaultModel: model,
  })
  projectId = (await rt.projects.create({ name: 'project', cwd: repo })).id
})
afterEach(async () => {
  await rt.dispose()
  dir.cleanup()
})

test('archive preserves the branch, private configuration and session history across a fresh restore path', async () => {
  writeFileSync(join(repo, '.gitignore'), '.env\nbuild/\nnode_modules/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-qm', 'ignores')
  writeFileSync(join(repo, '.worktreeinclude'), '.env\n')
  writeFileSync(join(repo, '.env'), 'original')
  const session = await rt.sessions.create({ projectId, kind: 'work' })
  const path = session.location!.cwd
  writeFileSync(join(path, '.env'), 'modified')
  await expect(rt.sessions.setArchived(session.id, true)).rejects.toThrow(
    'private file',
  )
  writeFileSync(join(path, '.env'), 'original')
  mkdirSync(join(path, 'build'))
  writeFileSync(join(path, 'build/cache'), 'cache')
  writeFileSync(join(path, 'edit'), 'content')
  await expect(rt.sessions.setArchived(session.id, true)).rejects.toThrow(
    'Git changes',
  )
  git(path, 'add', 'edit')
  git(path, 'commit', '-qm', 'unmerged')
  const branch = git(path, 'branch', '--show-current')
  const tip = git(path, 'rev-parse', 'HEAD')
  expect((await rt.sessions.setArchived(session.id, true)).archived).toBe(true)
  expect(existsSync(path)).toBe(false)
  const restored = await rt.sessions.setArchived(session.id, false)
  expect(restored.location?.cwd).not.toBe(path)
  expect(restored.id).toBe(session.id)
  expect(git(restored.location!.cwd, 'branch', '--show-current')).toBe(branch)
  expect(git(restored.location!.cwd, 'rev-parse', 'HEAD')).toBe(tip)
  expect(readFileSync(join(restored.location!.cwd, '.env'), 'utf8')).toBe(
    'original',
  )
})

test('wake restores before admission, preserves history, and reports a missing manually deleted branch once', async () => {
  const child = await rt.sessions.create({ projectId, kind: 'work' })
  await rt.prompt(child.id, { text: 'before' })
  await rt.waitForIdle(child.id)
  const original = await rt.sessions.inspect(child.id)
  const branch = git(child.location!.cwd, 'branch', '--show-current')
  await rt.sessions.setArchived(child.id, true)
  await rt.prompt(child.id, { text: 'after' })
  await rt.waitForIdle(child.id)
  const after = await rt.sessions.get(child.id)
  expect(after?.archived).toBe(false)
  expect(after?.location?.cwd).not.toBe(child.location!.cwd)
  const resumed = await rt.sessions.inspect(child.id)
  expect(resumed.entries.length).toBeGreaterThan(original.entries.length)
  expect(JSON.stringify(resumed.entries)).toContain('first response')
  expect(JSON.stringify(resumed.entries)).not.toContain(after!.location!.cwd)
  expect(model.calls.at(-1)?.lastUserText).toContain(after!.location!.cwd)
  expect(
    (await rt.sessions.inspect(child.id, { previewPrompt: true }))
      .promptSnapshot?.systemPrompt,
  ).not.toContain(after!.location!.cwd)
  await rt.sessions.setArchived(child.id, true)
  await rt.dispose()
  git(
    repo,
    'update-ref',
    '-d',
    `refs/heads/${branch}`,
    git(repo, 'rev-parse', branch),
  )
  rt = createRuntime({ agentDir: join(dir.path, 'owner'), offline: true })
  await rt.prompt(child.id, { text: 'missing' })
  await rt.waitForIdle(child.id)
  expect((await rt.sessions.get(child.id))?.archived).toBe(true)
  const db = openDatabase({
    path: join(dir.path, 'owner/vela.db'),
    readonly: true,
  })
  try {
    expect(
      db.get(
        "SELECT count(*) AS n FROM inbox_events WHERE session_id=? AND status='dropped' AND json_extract(payload_json,'$.worktreeError') LIKE '%missing%'",
        child.id,
      )?.n,
    ).toBe(1)
  } finally {
    db.close()
  }
}, 30000)

test('managed checkout HEAD and restored location change only the turn message across real model requests', async () => {
  const child = await rt.sessions.create({ projectId, kind: 'work' })
  const path = child.location!.cwd
  const firstHead = git(path, 'rev-parse', 'HEAD')
  await rt.prompt(child.id, { text: 'first turn' })
  await rt.waitForIdle(child.id)
  git(path, 'commit', '--allow-empty', '-qm', 'advance')
  const secondHead = git(path, 'rev-parse', 'HEAD')
  await rt.worktrees.archive(child.worktreeId!)
  const fresh = await rt.worktrees.restore(child.worktreeId!)
  await rt.prompt(child.id, { text: 'second turn' })
  await rt.waitForIdle(child.id)
  expect(model.calls.length).toBe(2)
  const [first, second] = model.calls
  expect(first!.lastUserText).toContain(firstHead)
  expect(second!.lastUserText).toContain(secondHead)
  expect(second!.lastUserText).toContain(fresh.path)
  expect(first!.system).toBe(second!.system)
  expect(first!.system).not.toContain(path)
  expect(first!.system).not.toContain(firstHead)
}, 30000)

test('parallel same-PR subscriptions derive the actual project and recheck ownership on reopen', async () => {
  const topic = (name: string) =>
    rt.sessions.create({ projectId, kind: 'topic', name })
  const [a, b] = await Promise.all([topic('alpha'), topic('beta')])
  const sub = (sessionId: string, eventKey: string) =>
    rt.subscriptions.create({
      sessionId,
      source: 'github',
      eventKey,
      projectId: null,
    })
  const key = 'github:fixture/repo#pr/12'
  const claims = await Promise.allSettled([
    sub(a.id, key),
    sub(b.id, key.toUpperCase()),
  ])
  expect(claims.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const owner = claims[0]!.status === 'fulfilled' ? a : b
  const other = owner === a ? b : a
  expect((await sub(owner.id, key.toUpperCase())).projectId).toBe(projectId)
  await rt.sessions.setArchived(owner.id, true)
  await sub(other.id, key)
  await expect(rt.sessions.setArchived(owner.id, false)).rejects.toThrow(
    other.id,
  )
})

for (const squash of [false, true])
  test(`branch cleanup proves ${squash ? 'squash equivalence' : 'ancestry'} against a fetched target`, async () => {
    const remote = join(dir.path, 'origin.git')
    git(dir.path, 'init', '--bare', '-q', remote)
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-q', 'origin', 'main')
    const child = await rt.sessions.create({ projectId, kind: 'work' })
    const path = child.location!.cwd,
      branch = git(path, 'branch', '--show-current')
    writeFileSync(join(path, 'feature'), 'feature')
    git(path, 'add', 'feature')
    git(path, 'commit', '-qm', 'feature')
    writeFileSync(join(repo, 'other'), 'other')
    git(repo, 'add', 'other')
    git(repo, 'commit', '-qm', 'independent')
    git(repo, 'merge', ...(squash ? ['--squash'] : ['--no-edit']), branch)
    if (squash) git(repo, 'commit', '-qm', 'squash')
    git(repo, 'push', '-q', 'origin', 'main')
    await rt.sessions.setArchived(child.id, true)
    await rt.dispose()
    expect(git(repo, 'branch', '--list', branch)).toBe('')
    expect(git(repo, 'config', '--local', '--list')).not.toContain(
      `branch.${branch}.base=`,
    )
    rt = createRuntime({ agentDir: join(dir.path, 'owner'), offline: true })
    const reopened = await rt.sessions.setArchived(child.id, false)
    expect(git(reopened.location!.cwd, 'rev-parse', 'HEAD')).toBe(
      git(repo, 'rev-parse', 'main'),
    )
  })

test('forced removal refuses a swapped link and clean removal preserves the shared target', async () => {
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-qm', 'ignore')
  mkdirSync(join(repo, 'node_modules'))
  writeFileSync(join(repo, 'node_modules/sentinel'), 'main')
  mkdirSync(join(repo, '.vela'))
  writeFileSync(
    join(repo, '.vela/config.json'),
    JSON.stringify({ sharedDirectories: ['node_modules'] }),
  )
  await rt.trust.approve(repo, true)
  const a = await rt.sessions.create({ kind: 'work', projectId })
  await rt.sessions.delete(a.id)
  expect(readFileSync(join(repo, 'node_modules/sentinel'), 'utf8')).toBe('main')
  const b = await rt.sessions.create({ kind: 'work', projectId })
  const link = join(b.location!.cwd, 'node_modules')
  unlinkSync(link)
  symlinkSync(repo, link)
  await expect(rt.sessions.delete(b.id, { force: true })).rejects.toThrow(
    'link identity',
  )
  expect(readFileSync(join(repo, 'node_modules/sentinel'), 'utf8')).toBe('main')
})

test('recovery completes a persisted move and keeps a branch that advanced beyond the observed head', async () => {
  const remote = join(dir.path, 'origin.git')
  git(dir.path, 'init', '--bare', '-q', remote)
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', 'origin', 'main')
  const child = await rt.sessions.create({ projectId, kind: 'work' })
  const path = child.location!.cwd
  const admin = git(path, 'rev-parse', '--absolute-git-dir'),
    branch = git(path, 'branch', '--show-current'),
    head = git(path, 'rev-parse', 'HEAD')
  await rt.dispose()
  const trashPath = join(path, '..', '.vela-trash-crash-fixture')
  const db = openDatabase({ path: join(dir.path, 'owner/vela.db') })
  try {
    db.run(
      "UPDATE worktrees SET status='removing',meta_json=? WHERE path=?",
      JSON.stringify({ removal: { admin, head, trashPath, force: false } }),
      path,
    )
  } finally {
    db.close()
  }
  git(repo, 'worktree', 'move', path, trashPath)
  const advanced = git(
    repo,
    'commit-tree',
    `${head}^{tree}`,
    '-p',
    head,
    '-m',
    'advanced outside Vela',
  )
  git(repo, 'update-ref', `refs/heads/${branch}`, advanced, head)
  rt = createRuntime({ agentDir: join(dir.path, 'owner'), offline: true })
  await rt.recover()
  await rt.recover()
  expect(existsSync(trashPath)).toBe(false)
  expect((await rt.sessions.get(child.id))?.archived).toBe(true)
  expect(git(repo, 'rev-parse', branch)).toBe(advanced)
  const reopened = await rt.sessions.setArchived(child.id, false)
  expect(git(reopened.location!.cwd, 'rev-parse', 'HEAD')).toBe(advanced)
})

test('a new runtime completes an interrupted restore using its unpublished checkout', async () => {
  const session = await rt.sessions.create({ kind: 'work', projectId })
  const path = session.location!.cwd
  const branch = git(path, 'branch', '--show-current')
  await rt.sessions.setArchived(session.id, true)
  await rt.dispose()
  const db = openDatabase({ path: join(dir.path, 'owner/vela.db') })
  const pending = join(dir.path, 'pending-restore')
  git(repo, 'worktree', 'add', '-q', pending, branch)
  try {
    db.run(
      `INSERT INTO worktrees (id,project_id,repo_root,environment,path,branch,base_ref,status,meta_json,created_at,updated_at) SELECT 'interrupted',project_id,repo_root,environment,?,branch,base_ref,'active',json_object('restoredFrom',id,'ready',1),created_at,updated_at FROM worktrees WHERE path=?`,
      realpathSync(pending),
      path,
    )
  } finally {
    db.close()
  }
  rt = createRuntime({ agentDir: join(dir.path, 'owner'), offline: true })
  const active = await rt.sessions.setArchived(session.id, false)
  expect(active.location?.cwd).toBe(realpathSync(pending))
  expect(active.archived).toBe(false)
  await rt.sessions.delete(session.id)
})

test('a shell owned by a second runtime prevents archive or forced deletion', async () => {
  const child = await rt.sessions.create({ projectId, kind: 'work' })
  const path = child.location!.cwd
  const other = createRuntime({
    agentDir: join(dir.path, 'owner'),
    offline: true,
  })
  const cmd = other.sessions
    .execBash(child.id, 'touch external && sleep 20')
    .catch(() => {})
  try {
    const deadline = Date.now() + 3000
    while (!existsSync(join(path, 'external')) && Date.now() < deadline)
      await Bun.sleep(10)
    expect(existsSync(join(path, 'external'))).toBe(true)
    await expect(rt.sessions.setArchived(child.id, true)).rejects.toThrow(
      'active writers',
    )
    await expect(rt.sessions.delete(child.id, { force: true })).rejects.toThrow(
      'active writers',
    )
    expect(existsSync(path)).toBe(true)
  } finally {
    await other.sessions.abortBash(child.id)
    await cmd
    await other.dispose()
  }
})

test('delete refuses dirty files and force removes only the managed checkout', async () => {
  const session = await rt.sessions.create({ projectId, kind: 'topic' })
  const path = session.location!.cwd
  writeFileSync(join(path, 'untracked'), 'changed')
  await expect(rt.sessions.delete(session.id)).rejects.toThrow('Git changes')
  expect(await rt.sessions.delete(session.id, { force: true })).toBe(true)
  expect(existsSync(path)).toBe(false)
  expect(existsSync(join(repo, '.git'))).toBe(true)
})

for (const isolate of [true, false])
  test(`session_start provisions its child with worktree=${isolate}`, async () => {
    await rt.dispose()
    rt = createRuntime({
      agentDir: join(dir.path, 'owner'),
      offline: true,
      defaultModel: createFauxModel({
        responses: [
          fauxToolCall('session_start', {
            title: 'child',
            brief: 'inspect',
            ...(isolate ? {} : { worktree: false }),
          }),
          fauxText('started'),
          fauxText('child response'),
        ],
      }),
    })
    const hub = (await rt.projects.get(projectId))!.hubSessionId!
    await rt.prompt(hub, { text: 'start' })
    await rt.waitForIdle()
    const child = (await rt.sessions.list({ projectId })).find(
      (s) => s.parentSessionId === hub,
    )
    expect(child?.kind).toBe('work')
    expect(child?.location?.cwd === repo).toBe(!isolate)
  })

test('Lark messages coalesce concurrent topic creation, and passive and duplicate events leave an archived topic closed', async () => {
  let ctx!: ChannelAdapterContext
  await rt.registerChannel({
    name: 'lark',
    start: async (c) => {
      ctx = c
    },
    stop: async () => {},
    deliver: async () => ({}),
  })
  await rt.bindings.upsert({
    kind: 'group',
    channel: 'lark',
    externalId: 'chat',
    projectId,
  })
  const msg = {
    channel: 'lark',
    externalChatId: 'chat',
    kind: 'group' as const,
    threadId: 'topic',
    senderId: 'human',
    senderName: 'Human',
    text: 'note',
    timestamp: new Date().toISOString(),
    passive: true,
    wake: false,
    dedupeKey: 'one',
  }
  const results = await Promise.all([
    ctx.ingestWithReceipt!(msg),
    ctx.ingestWithReceipt!({ ...msg, dedupeKey: 'two' }),
  ])
  const id = results[0]!.sessionId!
  expect(results[1]!.sessionId).toBe(id)
  const child = await rt.sessions.get(id)
  expect(child?.location?.cwd).not.toBe(repo)
  await rt.sessions.setArchived(id, true)
  await ctx.ingest({ ...msg, passive: false, wake: true })
  await ctx.ingest({ ...msg, dedupeKey: 'passive', wake: true })
  await rt.waitForIdle(id)
  expect((await rt.sessions.get(id))?.archived).toBe(true)
  await ctx.ingest({ ...msg, dedupeKey: 'new', passive: false, wake: true })
  await rt.waitForIdle(id)
  expect((await rt.sessions.get(id))?.archived).toBe(false)
  expect((await rt.sessions.get(id))?.location?.cwd).not.toBe(
    child?.location?.cwd,
  )
})

test('delete stops an owned background process before removing the checkout', async () => {
  await rt.dispose()
  rt = createRuntime({
    agentDir: join(dir.path, 'owner'),
    offline: true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('bash', { command: 'sleep 20', run_in_background: true }),
        fauxText('running'),
      ],
    }),
  })
  const child = await rt.sessions.create({ projectId, kind: 'work' })
  await rt.prompt(child.id, { text: 'start' })
  await rt.waitForIdle(child.id)
  expect(await rt.jobs.list(child.id)).toHaveLength(1)
  await expect(rt.sessions.setArchived(child.id, true)).rejects.toThrow(
    'active writers',
  )
  await rt.sessions.delete(child.id)
  expect(existsSync(child.location!.cwd)).toBe(false)
})

test('project removal rejects a live hub before archiving children or removing their checkouts', async () => {
  const hub = (await rt.projects.get(projectId))!.hubSessionId!
  const child = await rt.sessions.create({ projectId, kind: 'work' })
  const db = openDatabase({ path: join(dir.path, 'owner/vela.db') })
  const now = new Date().toISOString()
  try {
    db.run(
      "INSERT INTO runs(id,session_id,owner_token,trigger,status,started_at,updated_at) VALUES('live-hub',?,?,'user','running',?,?)",
      hub,
      `fixture:${process.pid}:active`,
      now,
      now,
    )
    for (const deleteSessions of [false, true]) {
      await expect(
        rt.projects.remove(projectId, { deleteSessions }),
      ).rejects.toThrow('Cannot delete session')
      expect(existsSync(child.location!.cwd)).toBe(true)
      expect((await rt.sessions.get(child.id))?.archived).toBe(false)
    }
    db.run("DELETE FROM runs WHERE id='live-hub'")
    expect(await rt.projects.remove(projectId)).toBe(true)
  } finally {
    db.close()
  }
})

test('project removal preflights all checkouts and relocates surviving sessions', async () => {
  const [a, b] = await Promise.all([
    rt.sessions.create({ projectId, kind: 'work' }),
    rt.sessions.create({ projectId, kind: 'work' }),
  ])
  const standalone = await rt.worktrees.create({
    projectId,
    title: 'unattached',
  })
  const dirty = join(b.location!.cwd, 'edit')
  writeFileSync(dirty, 'edit')
  await expect(rt.projects.remove(projectId)).rejects.toThrow('Git changes')
  expect(existsSync(a.location!.cwd)).toBe(true)
  unlinkSync(dirty)
  const pending = join(standalone.path, 'untracked')
  writeFileSync(pending, 'change')
  await expect(rt.projects.remove(projectId)).rejects.toThrow('Git changes')
  expect(existsSync(a.location!.cwd)).toBe(true)
  unlinkSync(pending)
  await rt.projects.remove(projectId)
  expect(existsSync(standalone.path)).toBe(false)
  expect((await rt.sessions.get(a.id))?.location?.cwd).toBe(repo)
  expect((await rt.sessions.get(b.id))?.archived).toBe(true)
  expect(existsSync(a.location!.cwd)).toBe(false)
})

test('archive refuses a live foreground writer and delete waits for its exit', async () => {
  const child = await rt.sessions.create({ kind: 'work', projectId })
  const path = child.location!.cwd
  const command = rt.sessions
    .execBash(child.id, 'touch active && sleep 15 && touch completed')
    .catch(() => undefined)
  const until = Date.now() + 3000
  while (!existsSync(join(path, 'active')) && Date.now() < until)
    await Bun.sleep(10)
  expect(existsSync(join(path, 'active'))).toBe(true)
  await expect(rt.sessions.setArchived(child.id, true)).rejects.toThrow(
    'active writers',
  )
  await rt.sessions.delete(child.id, { force: true })
  await command
  expect(existsSync(path)).toBe(false)
})

test('standalone workspaces can opt in, non-Git children keep their location, and provisioning failure cannot launch a child in main', async () => {
  const standalone = await rt.sessions.create({
    kind: 'work',
    worktree: true,
    location: { environment: 'local', cwd: repo },
  })
  expect(standalone.projectId).toBeNull()
  expect(standalone.location?.cwd).not.toBe(repo)
  const folder = join(dir.path, 'plain')
  mkdirSync(folder)
  const plain = await rt.projects.create({ name: 'plain', cwd: folder })
  expect(
    (await rt.sessions.create({ projectId: plain.id, kind: 'work' })).location
      ?.cwd,
  ).toBe(folder)
  mkdirSync(join(repo, '.vela'))
  writeFileSync(
    join(repo, '.vela/config.json'),
    JSON.stringify({ baseRef: 'missing' }),
  )
  await rt.trust.approve(repo, true)
  await expect(
    rt.sessions.create({ id: 'failed', projectId, kind: 'work' }),
  ).rejects.toThrow()
  expect(await rt.sessions.get('failed')).toBeUndefined()
})

async function approveSetup(script: string) {
  await rt.dispose()
  const owner = join(dir.path, 'owner')
  writeFileSync(
    join(owner, 'config.json'),
    JSON.stringify({
      worktreeBasePath: '.worktrees',
      worktreeSetup: script,
      worktreeSetupApprovals: [
        {
          environment: 'local',
          repoRoot: repo,
          sha256: createHash('sha256').update(script).digest('hex'),
        },
      ],
    }),
  )
  rt = createRuntime({ agentDir: owner, offline: true, defaultModel: model })
}

for (const fork of [false, true])
  test(`failed ${fork ? 'fork' : 'session'} publication discards setup output, branch config and orphan row without a remote`, async () => {
    await approveSetup('touch generated')
    const parent = await rt.sessions.create({ projectId, kind: 'work' })
    if (fork) {
      await rt.prompt(parent.id, { text: 'source' })
      await rt.waitForIdle(parent.id)
    }
    const db = openDatabase({ path: join(dir.path, 'owner/vela.db') })
    try {
      const branches = git(repo, 'branch', '--list')
      const checkouts = git(repo, 'worktree', 'list', '--porcelain')
      const config = git(repo, 'config', '--local', '--list')
      db.run(
        "CREATE TRIGGER reject_child BEFORE INSERT ON sessions WHEN NEW.id='unpublished' BEGIN SELECT RAISE(ABORT, 'publication refused'); END",
      )
      if (fork)
        db.run(
          `CREATE TRIGGER require_child_lease BEFORE DELETE ON worktrees WHEN json_extract(OLD.meta_json,'$.operationOwner') IS NULL BEGIN SELECT RAISE(ABORT,'missing child lease'); END`,
        )
      const create = () =>
        fork
          ? rt.sessions.clone(parent.id, { sessionId: 'unpublished' })
          : rt.sessions.create({ projectId, kind: 'work', id: 'unpublished' })
      await expect(create()).rejects.toThrow('publication refused')
      expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(checkouts)
      expect(git(repo, 'branch', '--list')).toBe(branches)
      expect(git(repo, 'config', '--local', '--list')).toBe(config)
      expect(db.all('SELECT id FROM worktrees')).toEqual([
        { id: parent.worktreeId },
      ])
      expect(existsSync(join(parent.location!.cwd, 'generated'))).toBe(true)
      db.run('DROP TRIGGER reject_child')
      await create()
      const child = await rt.sessions.get('unpublished')
      expect(join(child!.location!.cwd, '..')).toBe(
        join(parent.location!.cwd, '..'),
      )
    } finally {
      db.close()
    }
  }, 30000)

test('failed session publication preserves a checkout advanced by setup and its branch config', async () => {
  await approveSetup(
    "git -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm 'setup commit'",
  )
  const db = openDatabase({ path: join(dir.path, 'owner/vela.db') })
  try {
    db.run(
      "CREATE TRIGGER reject_child BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'publication refused'); END",
    )
    await expect(
      rt.sessions.create({ projectId, kind: 'work' }),
    ).rejects.toThrow('publication refused')
    const [retained] = await rt.worktrees.list({ projectId })
    expect(git(retained!.path, 'log', '-1', '--format=%s')).toBe('setup commit')
    expect(git(repo, 'config', `branch.${retained!.branch}.base`)).toBe('main')
    expect(await rt.worktrees.remove(retained!.id)).toBe(true)
    expect(git(repo, 'rev-parse', retained!.branch)).toBe(retained!.head!)
  } finally {
    db.close()
  }
})

// The test performs two real allocations and a removal before fixture cleanup.
test('a failed hydration leaves a removable checkout and the branch can be reused', async () => {
  writeFileSync(join(repo, '.worktreeinclude'), 'invalid\ninvalid\n')
  const input = { projectId, branch: 'retry' }
  await expect(rt.worktrees.create(input)).rejects.toThrow('Overlapping')
  const [failed] = await rt.worktrees.list({ projectId })
  expect(failed?.branch).toBe('retry')
  expect(await rt.worktrees.remove(failed!.id)).toBe(true)
  unlinkSync(join(repo, '.worktreeinclude'))
  expect((await rt.worktrees.create(input)).currentBranch).toBe('retry')
}, 30_000)

test('parallel work and topic sessions allocate independent checkouts while the hub and opt-out stay in main', async () => {
  const [a, b] = await Promise.all([
    rt.sessions.create({ kind: 'work', projectId }),
    rt.sessions.create({ kind: 'topic', projectId }),
  ])
  expect(a.location?.cwd).not.toBe(repo)
  expect(a.location?.cwd).not.toBe(b.location?.cwd)
  expect(git(a.location!.cwd, 'branch', '--show-current')).not.toBe('main')
  const opt = await rt.sessions.create({
    kind: 'work',
    projectId,
    worktree: false,
  })
  expect(opt.location?.cwd).toBe(repo)
  expect(
    (await rt.sessions.list({ projectId })).find((s) => s.kind === 'hub')
      ?.location?.cwd,
  ).toBe(repo)
})
