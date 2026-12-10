import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanupTestVelas,
  createTestVela,
  fauxText,
} from '@glows777/vela/testing'

afterEach(cleanupTestVelas)

test('editing the first turn restores the original leaf from null, then switches root siblings', async () => {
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

test('SDK fork and clone isolate the current checkout commit, plain sessions keep their cwd', async () => {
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
  await t.runtime.prompt(parent.id, { text: 'source question' })
  await t.runtime.waitForIdle(parent.id)
  const entry = (await s.messages({ sessionId: parent.id })).messages.find(
    (m) => m.role === 'user',
  )!
  const preview = await s.forkPreview(parent.id)
  writeFileSync(join(cwd, 'original-only.txt'), 'dirty')
  await expect(
    s.clone(parent.id, { expectedCheckout: preview }),
  ).rejects.toThrow('changed')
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
