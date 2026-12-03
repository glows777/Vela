import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tempDir } from '@glows777/vela/testing'
import { openDockerEnvironment } from '../../../src/runtime/docker/adapter.ts'
import { createDockerProvider } from '../../../src/runtime/docker/provider.ts'
import { publishDockerSkills } from '../../../src/runtime/docker/skills.ts'
import { parseEnvironmentSpec } from '../../../src/runtime/environment-types.ts'
import { resolveSkillBundles } from '../../../src/runtime/skill-materializer.ts'
import {
  envInstanceId,
  type InternalExecutionEnv,
} from '../../../src/shared/execution.ts'

test('Node fallback replaces a complete bundle and restores the previous copy on installation failure', async () => {
  const dir = tempDir()
  const directory = join(dir.path, 'environment')
  const source = join(dir.path, 'skills', 's')
  const mount = join(directory, 'skills')
  const published = join(mount, 's', 'SKILL.md')
  try {
    await mkdir(mount, { recursive: true })
    await mkdir(source, { recursive: true })
    const bundles = async (text: string) => {
      await writeFile(join(source, 'SKILL.md'), text)
      return resolveSkillBundles(dir.path, ['s'])
    }
    await publishDockerSkills(directory, ['s'], await bundles('first'))
    let attempts = 0
    const unavailable = async () => {
      attempts++
      throw Error('No native exchange')
    }
    await publishDockerSkills(
      directory,
      ['s'],
      await bundles('second'),
      undefined,
      unavailable,
    )
    expect(attempts).toBe(1)
    expect(await readFile(published, 'utf8')).toBe('second')
    await expect(
      publishDockerSkills(
        directory,
        ['s'],
        await bundles('third'),
        undefined,
        async (staged: string) => {
          await rm(staged, { recursive: true })
          throw Error('No native exchange')
        },
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(published, 'utf8')).toBe('second')
    expect(await readdir(mount)).toEqual(['s'])
    expect(await readdir(join(directory, 'skills-tmp'))).toEqual([])
  } finally {
    dir.cleanup()
  }
})

const ownerTest = test.skipIf(
  !['linux', 'darwin'].includes(process.platform) ||
    !process.getuid?.() ||
    !process.getgid?.(),
)

ownerTest(
  'Docker provider reopens only the configured env, policy and exact mount set',
  async () => {
    const dir = tempDir()
    const id = '1'.repeat(64)
    const ctx = {
      name: 'dev',
      cwd: '/workspace',
      dataDir: dir.path,
      hostEnv: { OWNER_REGION: 'west', EMPTY: '', UNUSED: 'private' },
    }
    const workspace = join(
      dir.path,
      'environments',
      createHash('sha256')
        .update(JSON.stringify([dir.path, 'dev']))
        .digest('hex'),
      'workspace',
    )
    const mount = {
      Type: 'bind',
      Source: workspace,
      Destination: '/workspace',
      RW: true,
    }
    const state = {
      Id: id,
      Config: {
        Labels: {} as Record<string, string>,
        User: `${process.getuid!()}:${process.getgid!()}`,
        Image: 'fixture',
      },
      HostConfig: { NetworkMode: 'none', Privileged: false },
      State: { Running: true },
      Mounts: [mount],
    }
    const skillsMount = {
      Type: 'bind',
      Source: join(dirname(workspace), 'skills'),
      Destination: '/vela/skills',
      RW: false,
    }
    let exists = false
    let createdEnv: string[] = []
    const calls: string[] = []
    const run = async (args: string[]) => {
      calls.push(args[0]!)
      const values = (flag: string) =>
        args.flatMap((arg, idx) => (arg === flag ? [args[idx + 1]!] : []))
      switch (args[0]) {
        case 'ps':
          return exists ? id : ''
        case 'create':
          exists = true
          state.Config.Labels = Object.fromEntries(
            values('--label').map((label) => label.split('=')),
          )
          expect(values('--mount')).toEqual(
            state.Mounts.map(
              (m) =>
                `type=bind,src=${m.Source},dst=${m.Destination}${m.RW ? '' : ',readonly'}`,
            ),
          )
          createdEnv = values('--env')
          return id
        case 'inspect':
          return JSON.stringify([state])
        case 'exec':
          return ''
        default:
          throw Error(`Unexpected Docker operation ${args[0]}`)
      }
    }
    const provider = createDockerProvider({
      guestPath: import.meta.filename, // The fake engine records argv and never executes the guest.
      openDocker: (options, cwd) =>
        openDockerEnvironment({ ...options, run }, cwd),
      probeAlive: async (containerId) => containerId === id,
    })
    const open = (fields: Record<string, unknown>) =>
      provider.open(
        parseEnvironmentSpec('dev', {
          image: 'fixture',
          network: 'off',
          ...fields,
        }),
        ctx,
      )
    try {
      const legacy = await open({})
      expect(state.Config.Labels['org.vela.configuration']).toBe(
        createHash('sha256')
          .update(
            JSON.stringify([workspace, 'fixture', state.Config.User, 'none']),
          )
          .digest('hex'),
      )
      await legacy.cleanup()
      exists = false
      const empty = await open({ skills: [] })
      expect(empty.materializeSkills).toBeUndefined()
      expect(state.Config.Labels['org.vela.configuration']).toBe(
        createHash('sha256')
          .update(
            JSON.stringify([
              workspace,
              'fixture',
              state.Config.User,
              'none',
              { skills: [] },
            ]),
          )
          .digest('hex'),
      )
      await empty.cleanup()
      exists = false
      const env = {
        REGION: '$OWNER_REGION',
        TEXT: 'a=b $HOME',
        EMPTY: '$EMPTY',
      }
      const fields = { env, skills: ['s'], mcp: ['m'], prompts: ['p'] }
      state.Mounts.push(skillsMount)
      const first = await open(fields)
      const source = join(dir.path, 'skills', 's')
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'SKILL.md'), 'first')
      const publish = async () =>
        first.materializeSkills!(await resolveSkillBundles(dir.path, ['s']))
      expect(await publish()).toEqual([
        {
          name: 's',
          baseDir: '/vela/skills/s',
          filePath: '/vela/skills/s/SKILL.md',
        },
      ])
      const published = join(skillsMount.Source, 's', 'SKILL.md')
      const before = await stat(published)
      await publish()
      expect((await stat(published)).ino).toBe(before.ino)
      await writeFile(join(source, 'SKILL.md'), 'second')
      const update = publish()
      for (let i = 0; i < 32; i++) {
        try {
          expect(['first', 'second']).toContain(
            await readFile(published, 'utf8'),
          )
        } catch (error) {
          // The Node fallback briefly moves the old directory outside the mount.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        expect(
          (await readdir(skillsMount.Source)).filter((name) => name !== 's'),
        ).toEqual([])
      }
      await update
      expect(await readFile(published, 'utf8')).toBe('second')
      await rm(published)
      await writeFile(join(skillsMount.Source, 's', 'obsolete'), 'damaged copy')
      await publish()
      expect(await readFile(published, 'utf8')).toBe('second')
      expect(await readdir(dirname(published))).toEqual(['SKILL.md'])
      await first.materializeSkills!([])
      expect(await readdir(skillsMount.Source)).toEqual([])
      expect(createdEnv).toEqual([
        'HOME=/tmp/vela-home',
        'TMPDIR=/tmp',
        'EMPTY=',
        'REGION=west',
        'TEXT=a=b $HOME',
      ])
      expect(first.instanceId).toBe(id)
      expect(await first.status()).toBe('running')
      const view = first.scopeToCwd('/workspace/sub') as InternalExecutionEnv
      expect(view.cwd).toBe('/workspace/sub')
      expect(view[envInstanceId]).toBe(id)
      await first.cleanup()
      const reopened = await open({
        ...fields,
        env: { EMPTY: '$EMPTY', TEXT: 'a=b $HOME', REGION: '$OWNER_REGION' },
      })
      await reopened.cleanup()
      for (const change of [
        { env: { ...env, REGION: 'west' } },
        { skills: [] },
        { mcp: ['other'] },
        { prompts: [] },
      ]) {
        calls.length = 0
        await expect(open({ ...fields, ...change })).rejects.toThrow(
          'explicit owner restart required',
        )
        expect(calls).toEqual(['ps', 'inspect'])
      }
      ctx.hostEnv.OWNER_REGION = 'east'
      await expect(open(fields)).rejects.toThrow(
        'explicit owner restart required',
      )
      ctx.hostEnv.OWNER_REGION = 'west'
      for (const mounts of [
        [],
        [mount],
        [mount, { ...skillsMount, RW: true }],
        [mount, mount],
        [mount, { ...mount, Destination: '/extra' }],
        [{ ...mount, Type: 'volume' }],
        [{ ...mount, RW: false }],
        [{ ...mount, Source: '/different' }],
      ]) {
        state.Mounts = mounts
        calls.length = 0
        await expect(open(fields)).rejects.toThrow(
          'explicit owner restart required',
        )
        expect(calls).toEqual(['ps', 'inspect'])
      }
    } finally {
      dir.cleanup()
    }
  },
)
