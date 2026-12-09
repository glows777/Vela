import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { connectRuntime } from '../../../src/daemon/client.ts'
import { startDaemonServer } from '../../../src/daemon/server.ts'

for (const mode of ['local', 'socket'] as const)
  test(`${mode} worktrees support creation, focused status and the full checkout lifecycle`, async () => {
    const dir = tempDir('vela-rpc-')
    const root = realpathSync(dir.path)
    const repo = join(root, 'repo')
    mkdirSync(repo)
    const owner = join(root, 'owner')
    mkdirSync(owner)
    writeFileSync(
      join(owner, 'config.json'),
      JSON.stringify({ worktreeBasePath: join(root, 'trees') }),
    )
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'initial',
    ])
    const server = await startDaemonServer({
      agentDir: owner,
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    })
    const remote = await connectRuntime({ agentDir: owner })
    const rt = mode === 'local' ? server.runtime : remote
    try {
      const project = await rt.projects.create({ name: 'repo', cwd: repo })
      const tree = await rt.worktrees.create({
        projectId: project.id,
        branch: 'topic',
        title: 'Topic',
      })
      expect(tree).toMatchObject({
        projectId: project.id,
        repoRoot: repo,
        status: 'active',
        branch: 'topic',
        sessionId: null,
      })
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-C',
            tree.path,
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            ...args,
          ],
          { encoding: 'utf8' },
        ).trim()
      expect(tree.head).toBe(git('rev-parse', 'HEAD'))
      git('commit', '--allow-empty', '-qm', 'updated')
      git('pack-refs', '--all')
      const expected = git('rev-parse', 'HEAD')
      const until = Date.now() + 2000
      while (
        (await rt.worktrees.get(tree.id))?.head !== expected &&
        Date.now() < until
      )
        await Bun.sleep(15)
      expect((await rt.worktrees.get(tree.id))?.head).toBe(expected)
      expect((await rt.worktrees.get(tree.id))?.path).toBe(tree.path)
      expect(
        (await rt.worktrees.list({ projectId: project.id })).map(
          (row) => row.id,
        ),
      ).toEqual([tree.id])
      writeFileSync(join(tree.path, 'edit'), 'new')
      const trace = join(root, 'git-trace.jsonl')
      const prior = process.env.GIT_TRACE2_EVENT
      writeFileSync(trace, '')
      process.env.GIT_TRACE2_EVENT = trace
      try {
        await Bun.sleep(350)
        await rt.worktrees.list()
        await rt.worktrees.get(tree.id)
        expect(readFileSync(trace, 'utf8')).toBe('')
        expect((await rt.worktrees.status(tree.id)).changedPaths).toEqual([
          'edit',
        ])
        expect(readFileSync(trace, 'utf8')).toContain('"status"')
      } finally {
        if (prior === undefined) delete process.env.GIT_TRACE2_EVENT
        else process.env.GIT_TRACE2_EVENT = prior
      }
      await expect(rt.worktrees.archive(tree.id)).rejects.toThrow('Git changes')
      unlinkSync(join(tree.path, 'edit'))
      expect((await rt.worktrees.archive(tree.id)).status).toBe('archived')
      const fresh = await rt.worktrees.restore(tree.id)
      expect(fresh.path).not.toBe(tree.path)
      expect(fresh.branch).toBe('topic')
      expect(existsSync(fresh.path)).toBe(true)
      expect(await rt.worktrees.remove(fresh.id)).toBe(true)
      expect(await rt.worktrees.get(fresh.id)).toBeUndefined()
      expect(existsSync(fresh.path)).toBe(false)
      const child = await rt.sessions.create({
        kind: 'work',
        projectId: project.id,
      })
      const managed = child.worktreeId!
      expect((await rt.worktrees.get(managed))?.sessionId).toBe(child.id)
      await rt.worktrees.archive(managed)
      expect((await rt.sessions.get(child.id))?.archived).toBe(true)
      const restored = await rt.worktrees.restore(managed)
      expect((await rt.sessions.get(child.id))?.worktreeId).toBe(restored.id)
      writeFileSync(join(restored.path, 'dirty'), 'keep')
      await expect(
        rt.worktrees.remove(restored.id, {
          force: 'true' as unknown as boolean,
        }),
      ).rejects.toThrow()
      expect(existsSync(restored.path)).toBe(true)
      await rt.worktrees.remove(restored.id, { force: true })
      expect(await rt.sessions.get(child.id)).toMatchObject({
        archived: true,
        worktreeId: null,
        location: { cwd: repo },
      })
      if (mode === 'socket')
        await expect(
          connectRuntime({
            agentDir: owner,
            autoStart: false,
            protocolVersion: 5,
          }),
        ).rejects.toThrow('expected 5, got 6')
    } finally {
      await remote.dispose()
      await server.close()
      dir.cleanup()
    }
  }, 20000)
