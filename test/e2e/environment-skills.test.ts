import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import {
  createRuntime,
  EnvironmentRegistry,
  type ExecutionEnv,
} from '../../packages/vela/src/index.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'
import { buildDockerGuest } from '../../scripts/build-docker-guest.ts'
import { releaseDocker, trackDocker } from '../support/docker-owner.ts'

const image = process.env.VELA_TEST_DOCKER_IMAGE
const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\nFollow ${description}\n`

test('local sessions discover owner skills before applying trusted workspace overrides', async () => {
  const dir = tempDir()
  const agentDir = join(dir.path, 'owner')
  const home = join(dir.path, 'home')
  const cwd = join(home, 'work')
  const config = join(agentDir, 'config.json')
  const put = async (root: string, name: string, description: string) => {
    const path = join(root, name)
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'SKILL.md'), skill(name, description))
  }
  try {
    const configured = join(agentDir, 'extra')
    const owner = join(agentDir, 'skills')
    const agents = join(home, '.agents/skills')
    await put(configured, 'configured', 'from settings')
    await put(owner, 'owner', 'from owner')
    await put(agents, 'home', 'from home')
    await put(agents, 'owner', 'shadowed home')
    for (const [root, label] of [
      [configured, 'settings'],
      [owner, 'owner'],
      [agents, 'home'],
      [join(cwd, '.vela/skills'), 'project'],
    ] as const)
      await put(root, 'shared', `shared ${label}`)
    await put(join(cwd, '.agents/skills'), 'workspace', 'project only')
    await writeFile(config, JSON.stringify({ skills: ['extra'] }))
    const model = createFauxModel({
      responses: Array.from({ length: 4 }, () => fauxText('done')),
    })
    const rt = createRuntime({
      agentDir,
      hostEnv: { HOME: home },
      defaultModel: model,
      mcp: false,
    })
    try {
      const location = { environment: 'local', cwd }
      await rt.sessions.create({ id: 'work', location })
      const prompt = async (text: string) => {
        await rt.prompt('work', { text })
        await rt.waitForIdle('work')
        return model.calls.at(-1)!
      }
      const first = await prompt('/skill:shared')
      const descriptions = (system: string) =>
        [...system.matchAll(/<description>(.*?)<\/description>/g)]
          .map((match) => match[1])
          .sort()
      const common = ['from home', 'from owner', 'from settings']
      expect(descriptions(first.system)).toEqual([...common, 'shared settings'])
      expect(first.lastUserText).toContain('Follow shared settings')
      const second = await prompt('/skill:home')
      expect(second.lastUserText).toContain('Follow from home')
      expect(second.system).toBe(first.system)
      await rt.trust.approve(location, true)
      const trusted = await prompt('/skill:shared')
      expect(descriptions(trusted.system)).toEqual([
        ...common,
        'project only',
        'shared project',
      ])
      expect(trusted.lastUserText).toContain('Follow shared project')
      await writeFile(config, '{}')
      await rt.reloadConfig()
      expect((await prompt('/skill:configured')).lastUserText).toBe(
        '/skill:configured',
      )
    } finally {
      await rt.dispose()
    }
  } finally {
    dir.cleanup()
  }
})

test('explicit local skills replace owner discovery even when empty', async () => {
  const dir = tempDir()
  const agentDir = join(dir.path, 'owner')
  const home = join(dir.path, 'home')
  const cwd = join(home, 'work')
  try {
    await mkdir(cwd, { recursive: true })
    const baseDir = join(home, '.agents/skills/example')
    const filePath = join(baseDir, 'SKILL.md')
    await mkdir(baseDir, { recursive: true })
    await writeFile(filePath, skill('example', 'from home'))
    const supplied = {
      name: 'custom',
      description: 'supplied',
      baseDir,
      filePath,
      disableModelInvocation: false,
    }
    for (const skills of [[], [supplied]]) {
      const rt = createRuntime({
        agentDir,
        hostEnv: { HOME: home },
        skills,
        mcp: false,
        trustOverride: () => true,
      })
      try {
        const id = `work-${skills.length}`
        await rt.sessions.create({
          id,
          location: { environment: 'local', cwd },
        })
        const snap = await rt.sessions.inspect(id)
        expect(snap.resources.skills.map((s) => s.name)).toEqual(
          skills.map((s) => s.name),
        )
      } finally {
        await rt.dispose()
      }
    }
  } finally {
    dir.cleanup()
  }
})

// The fixture exposes only its fresh workspace and the materialized file map.
function fixtureEnv(cwd: string, mounted: Map<string, string>): ExecutionEnv {
  const local = createLocalExecutionEnv({ cwd })
  const missing = async () => ({
    ok: false as const,
    error: Object.assign(Error('Missing guest path'), {
      code: 'not_found' as const,
    }),
  })
  function inWorkspace<A extends unknown[], R>(
    operation: (path: string, ...args: A) => Promise<R>,
  ) {
    return (path: string, ...args: A) => {
      const absolute = resolve(cwd, path)
      return absolute === cwd || absolute.startsWith(cwd + sep)
        ? operation(absolute, ...args)
        : missing()
    }
  }
  const read = inWorkspace(local.readTextFile.bind(local))
  return {
    id: 'fixture',
    cwd,
    joinPath: local.joinPath.bind(local),
    absolutePath: local.absolutePath.bind(local),
    canonicalPath: inWorkspace(local.canonicalPath.bind(local)),
    fileInfo: inWorkspace(local.fileInfo.bind(local)),
    listDir: inWorkspace(local.listDir.bind(local)),
    exists: async (path, signal) => {
      if (mounted.has(path)) return { ok: true, value: true }
      const result = await inWorkspace(local.exists.bind(local))(path, signal)
      return !result.ok && result.error.code === 'not_found'
        ? { ok: true, value: false }
        : result
    },
    readTextFile: (path, signal) =>
      mounted.has(path)
        ? Promise.resolve({ ok: true, value: mounted.get(path)! })
        : read(path, signal),
    createDir: inWorkspace(local.createDir.bind(local)),
    writeFile: inWorkspace(local.writeFile.bind(local)),
    readBinaryFile: missing,
    openBinaryReader: missing,
    renameFile: missing,
    remove: missing,
    createTempFile: missing,
    exec: async () => {
      throw Error('Unexpected command in skill fixture')
    },
    cleanup: async () => {},
  }
}

for (const backend of ['fixture', 'Docker'] as const) {
  test.skipIf(backend === 'Docker' && !image)(
    `${backend} SDK lists and expands trusted workspace skills alongside allowlisted owner bundles`,
    async () => {
      const dir = tempDir()
      const agentDir = join(dir.path, 'owner')
      const dataDir = join(dir.path, 'docker-data')
      const workspace = join(dir.path, 'workspace')
      const cwd = backend === 'Docker' ? '/workspace' : workspace
      await mkdir(workspace)
      for (const name of ['review', 'shared', 'private']) {
        const path = join(agentDir, 'skills', name)
        await mkdir(path, { recursive: true })
        await writeFile(join(path, 'SKILL.md'), skill(name, `owner ${name}`))
      }
      const dev = {
        image: image ?? 'fixture',
        network: 'off',
        skills: ['shared', 'review'],
      }
      if (backend === 'Docker') await buildDockerGuest(dir.path)
      const owner =
        backend === 'Docker' ? trackDocker(dataDir, 'dev') : undefined
      const options = {
        guestPath: join(dir.path, 'guest.cjs'),
        dataDir,
        environments: { dev },
        dockerHost: process.env.DOCKER_HOST,
      }
      const mounted = new Map<string, string>()
      const registry =
        backend === 'Docker'
          ? new EnvironmentRegistry(options)
          : createEnvironmentRegistryForTest({
              ...options,
              provider: {
                async open() {
                  const env = fixtureEnv(cwd, mounted)
                  return {
                    instanceId: 'fixture',
                    env,
                    scopeToCwd: () => env,
                    status: async () => 'running',
                    cleanup: async () => {},
                    async materializeSkills(bundles) {
                      mounted.clear()
                      return bundles.map((b) => {
                        const baseDir = `/vela/skills/${b.name}`
                        for (const file of b.files)
                          mounted.set(
                            `${baseDir}/${file.path}`,
                            file.contents.toString(),
                          )
                        return {
                          name: b.name,
                          baseDir,
                          filePath: `${baseDir}/SKILL.md`,
                        }
                      })
                    },
                  }
                },
              },
            })
      const model = createFauxModel({
        cache: true,
        responses: Array.from({ length: 5 }, () => fauxText('done')),
      })
      const rt = createRuntime({
        agentDir,
        environments: registry,
        defaultModel: model,
        mcp: false,
        trustOverride: () => true,
        skills: [
          {
            name: 'sdk',
            filePath: join(agentDir, 'skills/private/SKILL.md'),
            baseDir: agentDir,
            description: 'SDK private',
            disableModelInvocation: false,
          },
        ],
      })
      const target = {
        sessionId: 'work',
        location: { environment: 'dev', cwd },
      }
      try {
        await rt.ready()
        const env = (await registry.resolve(target))!
        const put = async (path: string, contents: string) => {
          expect(
            (await env.createDir(dirname(path), { recursive: true })).ok,
          ).toBe(true)
          expect((await env.writeFile(path, contents)).ok).toBe(true)
        }
        await put(
          '.skills/shared/SKILL.md',
          skill('shared', 'workspace shared'),
        )
        await put(
          '.skills/workspace-only/SKILL.md',
          skill('workspace-only', 'workspace release checklist'),
        )
        await put(
          '.vela/config.json',
          JSON.stringify({
            skills: [join(agentDir, 'skills/private')],
            environments: {
              dev: { ...dev, skills: ['private', 'sdk'] },
            },
          }),
        )
        await rt.sessions.create({
          id: target.sessionId,
          location: target.location,
        })
        const commands = [
          'review',
          'shared',
          'workspace-only',
          'private',
          'sdk',
        ]
        for (const name of commands) {
          await rt.prompt('work', { text: `/skill:${name} now` })
          await rt.waitForIdle('work')
        }
        expect(model.calls).toHaveLength(5)
        const prefix = model.calls[0]!.system
        expect(prefix).toContain('/vela/skills/review/SKILL.md')
        expect(prefix).toContain('workspace shared')
        expect(
          prefix.match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0],
        ).toContain('workspace release checklist')
        for (const hidden of [
          agentDir,
          'owner shared',
          'owner private',
          'SDK private',
        ])
          expect(prefix).not.toContain(hidden)
        expect(model.calls[0]!.lastUserText).toContain(
          'References are relative to /vela/skills/review.',
        )
        expect(model.calls[0]!.lastUserText).toContain('Follow owner review')
        expect(model.calls[1]!.lastUserText).toContain(
          'Follow workspace shared',
        )
        expect(model.calls[2]!.lastUserText).toContain(
          'Follow workspace release checklist',
        )
        for (let i = 3; i < commands.length; i++)
          expect(model.calls[i]!.lastUserText).toBe(`/skill:${commands[i]} now`)
        const review = join(agentDir, 'skills', 'review')
        await writeFile(
          join(review, 'SKILL.md'),
          `${skill('review', 'owner review')}\nUpdated body`,
        )
        await rt.reloadConfig()
        model.push(fauxText('updated'))
        await rt.prompt('work', { text: '/skill:review' })
        await rt.waitForIdle('work')
        expect(model.calls[5]?.lastUserText).toContain('Updated body')
        for (const call of model.calls) expect(call.system).toBe(prefix)
        if (backend === 'Docker') {
          const entries = await env.listDir('/vela/skills')
          expect(entries.ok && entries.value.map((e) => e.name).sort()).toEqual(
            ['review', 'shared'],
          )
          expect(
            (await env.writeFile('/vela/skills/review/readonly', 'blocked')).ok,
          ).toBe(false)
          const hash = createHash('sha256')
            .update(JSON.stringify([dataDir, 'dev']))
            .digest('hex')
          expect(
            await readdir(join(dataDir, 'environments', hash, 'skills-tmp')),
          ).toEqual([])
        } else
          expect([...mounted.keys()].sort()).toEqual([
            '/vela/skills/review/SKILL.md',
            '/vela/skills/shared/SKILL.md',
          ])
        await rm(review, { recursive: true })
        await rt.reloadConfig()
        model.push(fauxText('removed'))
        await rt.prompt('work', { text: '/skill:review' })
        await rt.waitForIdle('work')
        expect(model.calls[6]?.lastUserText).toBe('/skill:review')
        expect(model.calls[6]?.system).not.toContain('/vela/skills/review')
        if (backend === 'Docker') {
          const entries = await env.listDir('/vela/skills')
          expect(
            entries.ok && entries.value.map((entry) => entry.name),
          ).toEqual(['shared'])
          // macOS Docker can cache a path lookup briefly after the bind directory lists the removal.
          const deadline = Date.now() + 5000
          let exists = await env.exists('/vela/skills/review')
          while (exists.ok && exists.value && Date.now() < deadline) {
            await Bun.sleep(50)
            exists = await env.exists('/vela/skills/review')
          }
          expect(exists).toEqual({ ok: true, value: false })
        } else expect(mounted.has('/vela/skills/review/SKILL.md')).toBe(false)
      } finally {
        await rt.dispose()
        if (owner) await releaseDocker(owner)
        dir.cleanup()
      }
    },
    120000,
  )
}
