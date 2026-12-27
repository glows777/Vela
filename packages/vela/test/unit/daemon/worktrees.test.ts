import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { connectRuntime } from '../../../src/daemon/client.ts'
import { DAEMON_PROTOCOL_VERSION } from '../../../src/daemon/protocol.ts'
import { startDaemonServer } from '../../../src/daemon/server.ts'

async function withWorktrees(
  mode: 'local' | 'socket',
  run: (fixture: {
    rt: Awaited<ReturnType<typeof connectRuntime>>
    root: string
    repo: string
    owner: string
  }) => Promise<void>,
  sharedDirectories: string[] = [],
) {
  const dir = tempDir('vela-rpc-')
  const root = dir.path
  const repo = join(root, 'repo')
  const owner = join(root, 'owner')
  let server: Awaited<ReturnType<typeof startDaemonServer>> | undefined
  let remote: Awaited<ReturnType<typeof connectRuntime>> | undefined
  try {
    mkdirSync(repo)
    mkdirSync(owner)
    writeFileSync(
      join(owner, 'config.json'),
      JSON.stringify({
        worktreeBasePath: join(root, 'trees'),
        sharedDirectories,
      }),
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
    server = await startDaemonServer({
      agentDir: owner,
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    })
    server.runtime.registerDriver({
      name: 'custom-self',
      capabilities: {
        approval: false,
        steer: false,
        recovery: 'turn',
        executionEnv: 'self',
      },
      async runTurn() {
        return { status: 'completed' }
      },
    })
    if (mode === 'socket')
      remote = await connectRuntime({ agentDir: owner, autoStart: false })
    await run({ rt: remote ?? server.runtime, root, repo, owner })
  } finally {
    try {
      await remote?.dispose()
    } finally {
      try {
        await server?.close()
      } finally {
        dir.cleanup()
      }
    }
  }
}

for (const mode of ['local', 'socket'] as const) {
  test.concurrent(`${mode} reads net branch and working diffs with bounded selected patches`, async () => {
    await withWorktrees(
      mode,
      async ({ rt, repo }) => {
        const git = (cwd: string, ...args: string[]) =>
          execFileSync('git', [
            '-C',
            cwd,
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            ...args,
          ])
        writeFileSync(join(repo, 'edit'), 'base\n')
        git(repo, 'add', 'edit')
        git(repo, 'commit', '-qm', 'tracked base')
        writeFileSync(join(repo, '.git/info/exclude'), 'node_modules/\n')
        mkdirSync(join(repo, 'node_modules'))
        const location = { environment: 'local', cwd: repo }
        const plain = await rt.sessions.create({ location })
        await expect(
          rt.sessions.diff(plain.id, { scope: 'branch' }),
        ).rejects.toThrow('managed worktree')
        const project = await rt.projects.create({ name: 'diff', cwd: repo })
        const child = await rt.sessions.create({
          projectId: project.id,
          kind: 'work',
        })
        const cwd = child.location!.cwd
        const diff = (scope: 'working' | 'branch', path?: string) =>
          rt.sessions.diff(child.id, { scope, path })
        writeFileSync(join(repo, 'upstream'), 'only on main\n')
        git(repo, 'add', 'upstream')
        git(repo, 'commit', '-qm', 'advance main')
        writeFileSync(join(cwd, 'edit'), 'committed\n')
        git(cwd, 'commit', '-qam', 'branch change')
        writeFileSync(join(cwd, 'edit'), 'staged\n')
        git(cwd, 'add', 'edit')
        writeFileSync(join(cwd, 'edit'), 'working\n')
        const odd = ':(glob)odd\tfile\nname'
        writeFileSync(join(cwd, odd), 'draft\n')
        writeFileSync(join(cwd, 'binary'), Buffer.from([0, 255, 10]))
        writeFileSync(join(cwd, 'lines'), 'x\n'.repeat(1500))
        writeFileSync(join(cwd, 'bytes'), '文'.repeat(30000))
        writeFileSync(join(cwd, '.gitignore'), 'ignored\n')
        writeFileSync(join(cwd, 'ignored'), 'local')
        const files = (await diff('branch')).files
        expect(files.map((f) => f.path).sort()).toEqual(
          ['.gitignore', odd, 'binary', 'bytes', 'edit', 'lines'].sort(),
        )
        expect(files.find((f) => f.path === 'edit')).toMatchObject({
          additions: 1,
          deletions: 1,
          untracked: false,
        })
        expect((await diff('branch', 'edit')).patch?.text).toContain(
          '-base\n+working',
        )
        expect((await diff('working', 'edit')).patch?.text).toContain(
          '-committed\n+working',
        )
        expect((await diff('branch', odd)).patch?.text).toContain('+draft')
        expect((await diff('working', 'binary')).patch).toMatchObject({
          binary: true,
          text: '',
        })
        const lines = (await diff('working', 'lines')).patch!
        expect(lines.truncated).toBe(true)
        expect(lines.text.trimEnd().split('\n')).toHaveLength(1000)
        const bytes = (await diff('working', 'bytes')).patch!
        expect(bytes.truncated).toBe(true)
        expect(Buffer.byteLength(bytes.text)).toBeLessThanOrEqual(65536)
        expect(bytes.text).not.toContain('\uFFFD')
        unlinkSync(join(cwd, 'node_modules'))
        symlinkSync(join(repo, 'edit'), join(cwd, 'node_modules'))
        expect((await diff('working', 'node_modules')).patch?.text).toContain(
          repo,
        )
        await expect(diff('working', '../edit')).rejects.toThrow(
          'repository-relative',
        )
        writeFileSync(join(repo, 'untracked'), 'standalone\n')
        expect(
          (
            await rt.sessions.diff(plain.id, {
              scope: 'working',
              path: 'untracked',
            })
          ).patch?.text,
        ).toContain('+standalone')
        git(repo, 'rm', '--cached', 'edit')
        writeFileSync(join(repo, 'edit'), 'replacement\n')
        const replaced = await rt.sessions.diff(plain.id, {
          scope: 'working',
          path: 'edit',
        })
        expect(replaced.files).toHaveLength(1)
        expect(replaced.patch?.text).toContain('-base\n+replacement')
        const unborn = join(repo, 'new-repo')
        mkdirSync(unborn)
        git(unborn, 'init', '-qb', 'main')
        writeFileSync(join(unborn, 'first'), 'staged\n')
        git(unborn, 'add', 'first')
        const fresh = await rt.sessions.create({
          location: { ...location, cwd: unborn },
        })
        expect(
          (
            await rt.sessions.diff(fresh.id, {
              scope: 'working',
              path: 'first',
            })
          ).patch?.text,
        ).toContain('+staged')
        writeFileSync(join(cwd, 'edit'), Buffer.from([0, 42]))
        expect((await diff('branch', 'edit')).patch).toMatchObject({
          binary: true,
          text: '',
        })
      },
      ['node_modules'],
    )
  }, 60000)

  test.concurrent(`${mode} can immediately reuse an archived branch`, async () => {
    await withWorktrees(mode, async ({ rt, root, repo }) => {
      const project = await rt.projects.create({ name: 'repo', cwd: repo })
      const input = { projectId: project.id, branch: 'topic' }
      // Private files are rechecked during background cleanup of the archived checkout.
      writeFileSync(join(repo, '.git/info/exclude'), 'private/\n')
      writeFileSync(join(repo, '.worktreeinclude'), 'private/\n')
      mkdirSync(join(repo, 'private'))
      for (let i = 0; i < 32; i++)
        writeFileSync(join(repo, 'private', String(i)), 'local')
      let checkout = await rt.worktrees.create(input)
      for (let i = 0; i < 5; i++) {
        const archived = await rt.worktrees.archive(checkout.id)
        expect(archived.status).toBe('archived')
        checkout = await rt.worktrees.create(input)
        expect(checkout.id).not.toBe(archived.id)
        expect(checkout).toMatchObject({
          status: 'active',
          currentBranch: 'topic',
        })
      }
      // Simulate a registered checkout that this owner has no removal intent for.
      const held = join(root, '.vela-trash-held')
      execFileSync('git', [
        '-C',
        repo,
        'worktree',
        'add',
        '-q',
        '-b',
        'held',
        held,
      ])
      const conflict = rt.worktrees.create({ ...input, branch: 'held' })
      await expect(conflict).rejects.toThrow('check out branch held')
      await expect(conflict).rejects.not.toThrow('.vela-trash-')
    })
  }, 60_000)

  // This case temporarily sets the process-wide Git trace destination.
  test.serial(
    `${mode} worktrees support creation, focused status and the full checkout lifecycle`,
    async () => {
      await withWorktrees(mode, async ({ rt, root, repo, owner }) => {
        const project = await rt.projects.create({ name: 'repo', cwd: repo })
        const blank = await rt.sessions.create({
          kind: 'work',
          location: { environment: 'local', cwd: repo },
          model: 'vela-old',
          thinkingLevel: 'low',
        })
        expect(
          await rt.sessions.setDriver(blank.id, 'custom-self'),
        ).toMatchObject({
          driver: 'custom-self',
          model: null,
          thinkingLevel: null,
        })
        expect(
          await rt.sessions.setDriver(blank.id, 'vela', { model: 'chosen' }),
        ).toMatchObject({ model: 'chosen' })
        await expect(rt.sessions.setDriver(blank.id, 'codex')).rejects.toThrow(
          /retired/i,
        )
        const native = await rt.sessions.create({
          externalSessionId: 'native-history',
        })
        await expect(
          rt.sessions.setDriver(native.id, 'custom-self'),
        ).rejects.toThrow('blank')
        const docker = await rt.projects.create({
          name: 'docker',
          defaultLocation: { environment: 'docker', cwd: '/workspace' },
          config: { threadDriver: 'custom-self' },
        })
        await expect(
          rt.sessions.setDriver(docker.hubSessionId!, 'custom-self'),
        ).rejects.toThrow('Docker')
        await expect(
          rt.sessions.create({ projectId: docker.id, kind: 'work' }),
        ).rejects.toThrow('Driver custom-self cannot run in Docker')
        expect(await rt.worktrees.list()).toEqual([])
        const first = {
          text: 'first',
          worktree: true,
          dedupeKey: 'first',
          wake: false,
        }
        const submissions = await Promise.all([
          rt.prompt(blank.id, first),
          rt.prompt(blank.id, first),
        ])
        expect(submissions.map((entry) => entry.inserted).sort()).toEqual([
          false,
          true,
        ])
        expect(new Set(submissions.map((entry) => entry.eventId)).size).toBe(1)
        expect(await rt.worktrees.list()).toHaveLength(1)
        const attached = await rt.sessions.get(blank.id)
        const firstTree = await rt.worktrees.get(attached!.worktreeId!)
        expect(firstTree?.sessionId).toBe(blank.id)
        expect(attached?.location?.cwd).toBe(firstTree?.path)
        expect((await rt.prompt(blank.id, first)).inserted).toBe(false)
        await expect(
          rt.sessions.setDriver(blank.id, 'custom-self'),
        ).rejects.toThrow('blank')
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
        expect((await rt.worktrees.status(tree.id)).mergeState).toBe('merged')
        writeFileSync(join(tree.path, '.gitignore'), '.env.local\n')
        git('add', '.gitignore')
        git('commit', '-qm', 'ignore local configuration')
        writeFileSync(join(tree.path, '.env.local'), 'local value\n')
        git('pack-refs', '--all')
        const expected = git('rev-parse', 'HEAD')
        const deadline = performance.now() + 5000
        while (
          (await rt.worktrees.get(tree.id))?.head !== expected &&
          performance.now() < deadline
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
        const traceCommands = () => {
          const events = readFileSync(trace, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as {
                  sid: string
                  event: string
                  name?: string
                  worktree?: string
                },
            )
          const ownCommands = new Set(
            events
              .filter(
                (event) =>
                  event.event === 'def_repo' && event.worktree === tree.path,
              )
              .map((event) => event.sid),
          )
          return events
            .filter(
              (event) =>
                event.event === 'cmd_name' && ownCommands.has(event.sid),
            )
            .map((event) => event.name)
        }
        const prior = process.env.GIT_TRACE2_EVENT
        writeFileSync(trace, '')
        process.env.GIT_TRACE2_EVENT = trace
        try {
          await Bun.sleep(350)
          await rt.worktrees.list()
          await rt.worktrees.get(tree.id)
          expect(traceCommands()).toEqual([])
          expect(await rt.worktrees.status(tree.id)).toMatchObject({
            changedPaths: ['edit'],
            atRiskLocalFiles: ['.env.local'],
            mergeState: 'unmerged',
          })
          expect(traceCommands()).toContain('status')
        } finally {
          if (prior === undefined) delete process.env.GIT_TRACE2_EVENT
          else process.env.GIT_TRACE2_EVENT = prior
        }
        await expect(rt.worktrees.archive(tree.id)).rejects.toThrow(
          'Git changes',
        )
        unlinkSync(join(tree.path, 'edit'))
        await expect(rt.worktrees.archive(tree.id)).rejects.toThrow(
          'private file changes',
        )
        unlinkSync(join(tree.path, '.env.local'))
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
        await rt.worktrees.archive(restored.id)
        const reopened = await rt.sessions.setArchived(child.id, false)
        expect(reopened.archived).toBe(false)
        expect(reopened.worktreeId).not.toBe(restored.id)
        const active = (await rt.worktrees.get(reopened.worktreeId!))!
        expect(active.branch).toBe(restored.branch)
        writeFileSync(join(active.path, 'dirty'), 'keep')
        await expect(
          rt.worktrees.remove(active.id, {
            force: 'true' as unknown as boolean,
          }),
        ).rejects.toThrow()
        expect(existsSync(active.path)).toBe(true)
        await rt.worktrees.remove(active.id, { force: true })
        expect(await rt.sessions.get(child.id)).toMatchObject({
          archived: true,
          worktreeId: null,
          location: { cwd: repo },
        })
        if (mode === 'socket') {
          const previousProtocol = DAEMON_PROTOCOL_VERSION - 1
          await expect(
            connectRuntime({
              agentDir: owner,
              autoStart: false,
              protocolVersion: previousProtocol,
            }),
          ).rejects.toThrow(
            `expected ${previousProtocol}, got ${DAEMON_PROTOCOL_VERSION}`,
          )
        }
      })
    },
    60_000,
  )
}
