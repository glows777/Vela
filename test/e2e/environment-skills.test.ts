import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import {
  createRuntime,
  EnvironmentRegistry,
} from '../../packages/vela/src/index.ts'
import { createDockerRunner } from '../../packages/vela/src/runtime/docker/container.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'

import { buildDockerGuest } from '../../scripts/build-docker-guest.ts'

const image = process.env.VELA_TEST_DOCKER_IMAGE
const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\nFollow ${description}\n`
for (const backend of ['fixture', 'Docker'] as const) {
  test.skipIf(backend === 'Docker' && !image)(
    `${backend} SDK skill listing, expansion and mount use the owner allowlist`,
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
                  const env = createLocalExecutionEnv({ cwd })
                  const read = env.readTextFile.bind(env)
                  env.readTextFile = (path, signal) =>
                    mounted.has(path)
                      ? Promise.resolve({ ok: true, value: mounted.get(path)! })
                      : read(path, signal)
                  return {
                    instanceId: 'fixture',
                    env,
                    scopeToCwd: () => env,
                    isAlive: async () => true,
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
          '.skills/blocked/SKILL.md',
          skill('blocked', 'workspace blocked'),
        )
        await put(
          '.vela/config.json',
          JSON.stringify({
            skills: [join(agentDir, 'skills/private')],
            environments: {
              dev: { ...dev, skills: ['private', 'blocked', 'sdk'] },
            },
          }),
        )
        await rt.sessions.create({
          id: target.sessionId,
          location: target.location,
        })
        const commands = ['review', 'shared', 'private', 'blocked', 'sdk']
        for (const name of commands) {
          await rt.prompt('work', { text: `/skill:${name} now` })
          await rt.waitForIdle('work')
        }
        expect(model.calls).toHaveLength(5)
        const prefix = model.calls[0]!.system
        expect(prefix).toContain('/vela/skills/review/SKILL.md')
        expect(prefix).toContain('workspace shared')
        for (const hidden of [
          agentDir,
          'owner shared',
          'owner private',
          'workspace blocked',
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
        for (let i = 2; i < commands.length; i++)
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
        if (backend === 'Docker')
          expect(await env.exists('/vela/skills/review')).toEqual({
            ok: true,
            value: false,
          })
        else expect(mounted.has('/vela/skills/review/SKILL.md')).toBe(false)
      } finally {
        await rt.dispose()
        if (backend === 'Docker') {
          const owner = createHash('sha256')
            .update(JSON.stringify([dataDir, 'dev']))
            .digest('hex')
          const docker = createDockerRunner(options.dockerHost)
          const id = await docker([
            'ps',
            '-aq',
            '--no-trunc',
            '--filter',
            `label=org.vela.environment=${owner}`,
          ])
          if (/^[a-f0-9]{64}$/.test(id)) await docker(['rm', '-fv', id])
        }
        dir.cleanup()
      }
    },
    120000,
  )
}
