import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tempDir } from '@glows777/vela/testing'
import { openDockerEnvironment } from '../../../src/runtime/docker/adapter.ts'
import { createDockerProvider } from '../../../src/runtime/docker/provider.ts'
import { parseEnvironmentSpec } from '../../../src/runtime/environment-types.ts'
import {
  envInstanceId,
  type InternalExecutionEnv,
} from '../../../src/shared/execution.ts'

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
          expect(values('--mount')).toEqual([
            `type=bind,src=${workspace},dst=/workspace`,
          ])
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
      const env = {
        REGION: '$OWNER_REGION',
        TEXT: 'a=b $HOME',
        EMPTY: '$EMPTY',
      }
      const fields = { env, skills: ['s'], mcp: ['m'], prompts: ['p'] }
      const first = await open(fields)
      expect(createdEnv).toEqual([
        'HOME=/tmp/vela-home',
        'TMPDIR=/tmp',
        'EMPTY=',
        'REGION=west',
        'TEXT=a=b $HOME',
      ])
      expect(first.instanceId).toBe(id)
      expect(await first.isAlive()).toBe(true)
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
