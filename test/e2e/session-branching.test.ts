import { afterAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanupTestVelas,
  createFauxModel,
  createTestVela,
  fauxText,
  tempDir,
} from '@glows777/vela/testing'
import { connectRuntime } from '../../packages/vela/src/daemon/client.ts'
import { startDaemonServer } from '../../packages/vela/src/daemon/server.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

// Each case creates its own database and workspace. Drain the shared fixture registry after all cases finish.
afterAll(cleanupTestVelas, 30_000)

test.concurrent('daemon enforces guarded prompts, queue, parked decisions and disabled Lark ownership', async () => {
  const dir = tempDir('vela-branch-rpc-')
  const server = await startDaemonServer({
    agentDir: dir.path,
    defaultModel: createFauxModel({ responses: [fauxText('reply')] }),
    enableLark: false,
    enableWebhooks: false,
    registerSignalHandlers: false,
  })
  const rt = await connectRuntime({ agentDir: dir.path, autoStart: false })
  const db = openDatabase({ path: join(dir.path, 'vela.db') })
  const failure = (action: Promise<unknown>) =>
    action.then(
      () => undefined,
      (error: Error) => error.message,
    )
  try {
    const s = await rt.sessions.create({
      location: { environment: 'local', cwd: dir.path },
    })
    await rt.prompt(s.id, { text: 'first' })
    await rt.waitForIdle(s.id)
    const { leafId, entries } = await rt.sessions.branchInfo(s.id)
    expect(leafId).toBeTruthy()
    const user = entries.find((e) => e.role === 'user')!.id
    expect(
      await failure(rt.prompt(s.id, { text: 'stale', expectedLeafId: null })),
    ).toMatch(/changed/i)
    const now = new Date().toISOString()
    db.run(
      "INSERT INTO runs(id,session_id,trigger,status,started_at,updated_at) VALUES('queued',?,'user','queued',?,?)",
      s.id,
      now,
      now,
    )
    expect((await rt.sessions.branchInfo(s.id)).busy).toBe(true)
    expect(await failure(rt.sessions.clone(s.id))).toMatch(/pending work/)
    db.run("UPDATE runs SET status='completed' WHERE id='queued'")
    db.run("UPDATE sessions SET state='waiting_human' WHERE id=?", s.id)
    expect(await failure(rt.sessions.navigateTree(s.id, user))).toMatch(
      /human decision/,
    )
    db.run("UPDATE sessions SET state='idle' WHERE id=?", s.id)
    db.run(
      "INSERT INTO channel_bindings(id,channel,external_id,kind,session_id,enabled,created_at,updated_at) VALUES('disabled','lark','test','direct',?,0,?,?)",
      s.id,
      now,
      now,
    )
    expect(await failure(rt.sessions.setLabel(s.id, user, 'blocked'))).toMatch(
      /Lark/,
    )
    expect(await failure(rt.sessions.navigateTree(s.id, user))).toMatch(/Lark/)
    expect((await rt.sessions.branchInfo(s.id)).leafId).toBe(leafId)
    db.run("DELETE FROM channel_bindings WHERE id='disabled'")
    await rt.sessions.setArchived(s.id, true)
    expect(await failure(rt.sessions.clone(s.id))).toMatch(/archived/)
  } finally {
    db.close()
    await rt.dispose()
    await server.close()
    dir.cleanup()
  }
}, 30000)

test.concurrent('a Lark project binding protects its hub and allows edits in a local work thread', async () => {
  const t = createTestVela({ responses: [fauxText('reply')] })
  await t.ready()
  const project = await t.runtime.projects.create({
    name: 'Lark project',
    cwd: t.agentDir,
  })
  const sessions = t.runtime.sessions
  const work = await sessions.create({ projectId: project.id, kind: 'work' })
  await t.runtime.prompt(work.id, { text: 'local question' })
  await t.runtime.waitForIdle(work.id)
  const leaf = (await sessions.tree(work.id)).leafId!
  await t.runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'group',
    kind: 'group',
    threadId: null,
    projectId: project.id,
    enabled: true,
  })
  await expect(
    sessions.setLabel(project.hubSessionId!, leaf, 'blocked'),
  ).rejects.toThrow('Lark')
  await sessions.setLabel(work.id, leaf, 'local')
  expect(
    (await sessions.branchInfo(work.id)).entries.find((e) => e.id === leaf)
      ?.label,
  ).toBe('local')
})

test.concurrent('editing the first turn restores the original leaf from null, then switches root siblings', async () => {
  const t = createTestVela({
    responses: [fauxText('old reply'), fauxText('new reply')],
  })
  await t.run('original question')
  const sessions = t.runtime.sessions
  const id = t.sessionId
  const old = await sessions.tree(id)
  const first = old.branch.find(
    (e) => e.type === 'message' && e.message.role === 'user',
  )!
  expect(first.parentId).toBeNull()
  const edit = await sessions.navigateTree(id, first.id)
  expect(edit.editorText).toBe('original question')
  expect((await sessions.tree(id)).leafId).toBeNull()
  await sessions.navigateTree(id, old.leafId!, {
    exact: true,
    expectedLeafId: null,
  })
  expect((await sessions.tree(id)).leafId).toBe(old.leafId)
  await sessions.navigateTree(id, first.id)
  await t.run('revised question')
  const info = await sessions.branchInfo(id)
  expect(
    info.entries.filter((e) => e.parentId === null && e.role === 'user'),
  ).toHaveLength(2)
  await sessions.navigateTree(id, old.leafId!, {
    exact: true,
    expectedLeafId: info.leafId,
  })
  expect(
    await sessions.searchMessages({ query: 'revised question' }),
  ).toHaveLength(0)
  expect(
    await sessions.searchMessages({ query: 'original question' }),
  ).toHaveLength(1)
  await expect(
    sessions.navigateTree(id, first.id, { expectedLeafId: null }),
  ).rejects.toThrow('changed')
})

test.concurrent('summarized navigation excludes shell execution and session reset until the move completes', async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const t = createTestVela({
    responses: [fauxText('reply')],
    extensions: [
      (vela) => {
        vela.on('session_before_tree', async () => {
          entered.resolve()
          await resume.promise
          return { summary: { summary: 'moved' } }
        })
      },
    ],
  })
  await t.run('question')
  const s = t.runtime.sessions
  const entry = (await s.branchInfo(t.sessionId)).entries[0]!
  const move = s.navigateTree(t.sessionId, entry.id, { summarize: true })
  await entered.promise
  try {
    await expect(s.execBash(t.sessionId, 'echo shell')).rejects.toThrow(
      'branch',
    )
    await expect(s.reset(t.sessionId)).rejects.toThrow('branch')
  } finally {
    resume.resolve()
    await move
  }
  expect((await s.execBash(t.sessionId, 'echo shell')).output.trim()).toBe(
    'shell',
  )
  expect((await s.reset(t.sessionId)).leafMessageId).toBeNull()
})

test.concurrent('branch info distinguishes message forks from other entries and pre-reset Pi turns', async () => {
  const t = createTestVela({ responses: [fauxText('reply')] })
  await t.run('question')
  const s = t.runtime.sessions
  const id = t.sessionId
  const user = (await s.branchInfo(id)).entries.find((e) => e.role === 'user')!
  expect(user.forkPosition).toBe('before')
  const db = openDatabase({ path: join(t.agentDir, 'vela.db') })
  try {
    for (const kind of [
      'bash_execution',
      'branch_summary',
      'compaction',
      'custom_message',
    ]) {
      db.run(
        "INSERT INTO vela_messages(session_id,id,seq,kind,role,label,content_json,created_at) SELECT ?,?,max(seq)+1,?,'user',?,'{}',CURRENT_TIMESTAMP FROM vela_messages WHERE session_id=?",
        id,
        kind,
        kind,
        kind,
        id,
      )
    }
    const info = await s.branchInfo(id)
    for (const entry of info.entries.filter((e) => e.label)) {
      expect(entry.role).toBe(entry.label!)
      expect(entry.forkPosition).toBeUndefined()
    }
    db.run(
      "UPDATE sessions SET driver='pi',external_session_id='old' WHERE id=?",
      id,
    )
    db.run(
      `UPDATE vela_messages SET details_json='{"piEntryId":"native-user"}' WHERE session_id=? AND id=?`,
      id,
      user.id,
    )
    expect(
      (await s.branchInfo(id)).entries.find((e) => e.id === user.id)
        ?.forkPosition,
    ).toBe('before')
    await s.reset(id)
    db.run("UPDATE sessions SET external_session_id='new' WHERE id=?", id)
    expect(
      (await s.branchInfo(id)).entries.find((e) => e.id === user.id)
        ?.forkPosition,
    ).toBeUndefined()
    await expect(s.fork(id, user.id)).rejects.toThrow('active')
  } finally {
    db.close()
  }
})

test.concurrent('branch info preserves a verified native assistant point and excludes non-message entries', async () => {
  const t = createTestVela()
  await t.ready()
  const id = t.sessionId
  const db = openDatabase({ path: join(t.agentDir, 'vela.db') })
  try {
    db.run(
      "UPDATE sessions SET driver='claude-code',external_session_id='native-session' WHERE id=?",
      id,
    )
    db.run(
      'INSERT INTO kv_meta(key,value_json,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)',
      `native-session:${id}`,
      JSON.stringify({
        nativeId: 'native-session',
        history: 'confirmed',
        fork: true,
      }),
    )
    const details = JSON.stringify({
      nativeFork: { nativeId: 'native-session', point: 'after:reply' },
    })
    db.run(
      `INSERT INTO vela_messages(session_id,id,seq,kind,role,content_json,details_json,created_at) VALUES
       (?,'reply',1,'message','assistant','{}',?,CURRENT_TIMESTAMP),
       (?,'shell',2,'bash_execution','user','{}',?,CURRENT_TIMESTAMP)`,
      id,
      details,
      id,
      details,
    )
    db.run(
      "UPDATE vela_messages SET parent_id='reply' WHERE session_id=? AND id='shell'",
      id,
    )
    db.run("UPDATE sessions SET leaf_message_id='shell' WHERE id=?", id)
    const { entries } = await t.runtime.sessions.branchInfo(id)
    expect(
      entries.map(({ id, role, forkPosition }) => [id, role, forkPosition]),
    ).toEqual([
      ['reply', 'assistant', 'at'],
      ['shell', 'bash_execution', undefined],
    ])
    // Without a matching native binding even an existing transcript stays read-only for forks.
    db.run('DELETE FROM kv_meta WHERE key=?', `native-session:${id}`)
    const legacy = await t.runtime.sessions.branchInfo(id)
    expect(legacy.canClone).toBe(false)
    expect(legacy.entries.map((row) => row.forkPosition)).toEqual([
      undefined,
      undefined,
    ])
    expect(legacy.entries.map((row) => row.id)).toEqual(['reply', 'shell'])
  } finally {
    db.close()
  }
})

test.concurrent('SDK fork and clone isolate the current checkout commit, plain sessions keep their cwd', async () => {
  const t = createTestVela({
    responses: [fauxText('source'), fauxText('main')],
  })
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim()
  git(t.cwd, 'init', '-q', '-b', 'main')
  git(t.cwd, 'commit', '--allow-empty', '-qm', 'main')
  await Bun.write(
    join(t.dataDir, 'config.json'),
    JSON.stringify({ worktreeBasePath: join(t.cwd, 'checkouts') }),
  )
  await t.ready()
  const project = await t.runtime.projects.getByCwd(t.cwd)
  const s = t.runtime.sessions
  const parent = await s.create({ projectId: project!.id, kind: 'work' })
  const cwd = parent.location!.cwd
  git(cwd, 'commit', '--allow-empty', '-qm', 'source-only')
  const attachment = await t.runtime.blobs.storeInbound({
    sessionId: parent.id,
    filename: 'note.txt',
    bytes: new TextEncoder().encode('only this attachment'),
  })
  await t.runtime.prompt(parent.id, {
    text: `source question [file: note.txt, saved at ${attachment.storagePath}]`,
  })
  await t.runtime.waitForIdle(parent.id)
  const entry = (await s.messages({ sessionId: parent.id })).messages.find(
    (m) => m.role === 'user',
  )!
  const preview = await s.forkPreview(parent.id)
  writeFileSync(join(cwd, 'original-only.txt'), 'dirty')
  await expect(
    s.clone(parent.id, { expectedCheckout: preview }),
  ).rejects.toThrow('changed')
  const db = openDatabase({ path: join(t.agentDir, 'vela.db') })
  try {
    const before = git(cwd, 'worktree', 'list', '--porcelain')
    const beforeRefs = git(cwd, 'for-each-ref', 'refs/heads')
    const blobRows = () =>
      db.all('SELECT id,session_id,storage_path FROM blobs ORDER BY id')
    const beforeBlobs = blobRows()
    db.run(
      "CREATE TRIGGER reject_child BEFORE INSERT ON sessions WHEN NEW.id='reject-publish' BEGIN SELECT RAISE(ABORT,'injected publish failure'); END",
    )
    const failure = await s
      .clone(parent.id, { sessionId: 'reject-publish' })
      .then(
        () => undefined,
        (error: Error) => error.message,
      )
    expect(failure).toContain('injected publish failure')
    expect(await s.get('reject-publish')).toBeUndefined()
    expect(blobRows()).toEqual(beforeBlobs)
    expect(await Bun.file(attachment.storagePath).text()).toBe(
      'only this attachment',
    )
    expect(git(cwd, 'worktree', 'list', '--porcelain')).toBe(before)
    expect(git(cwd, 'for-each-ref', 'refs/heads')).toBe(beforeRefs)
  } finally {
    db.close()
  }
  for (const fork of [
    await s.clone(parent.id),
    await s.fork(parent.id, entry.id),
  ]) {
    const child = await s.get(fork.sessionId!)
    expect(child!.worktreeId).toBeTruthy()
    expect(child!.worktreeId).not.toBe(parent.worktreeId)
    expect(git(child!.location!.cwd, 'rev-parse', 'HEAD')).toBe(
      git(cwd, 'rev-parse', 'HEAD'),
    )
    expect(
      await Bun.file(join(child!.location!.cwd, 'original-only.txt')).exists(),
    ).toBe(false)
  }
  expect(await Bun.file(join(cwd, 'original-only.txt')).text()).toBe('dirty')
  await t.run('plain')
  const plain = await s.get((await s.clone(t.sessionId)).sessionId!)
  expect(plain!.worktreeId).toBeNull()
  expect(plain!.location?.cwd).toBe(t.cwd)
}, 30000)
