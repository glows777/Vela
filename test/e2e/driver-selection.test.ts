import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectRuntime, createRuntime, loadConfig } from '@glows777/vela'
import { startDaemonServer } from '../../packages/vela/src/daemon/index.ts'

test('creation uses the live SDK driver registry for owner and project defaults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-driver-default-'))
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ defaultDriver: 'team-runner' }),
  )
  const rt = createRuntime({ agentDir: dir })
  try {
    const unknown = /team-runner.*cannot run turns.*vela/i
    await expect(rt.sessions.create()).rejects.toThrow(unknown)
    await expect(
      rt.projects.create({ name: 'invalid', hubSessionId: false }),
    ).rejects.toThrow(unknown)
    expect(await rt.sessions.list()).toEqual([])
    expect(await rt.projects.list()).toEqual([])

    rt.registerDriver({
      name: 'team-runner',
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
    const project = await rt.projects.create({ name: 'registered' })
    expect(project.defaultDriver).toBe('team-runner')
    expect((await rt.sessions.get(project.hubSessionId!))?.driver).toBe(
      'team-runner',
    )
    expect((await rt.sessions.create()).driver).toBe('team-runner')
    const typo = /typo.*cannot run turns.*team-runner/i
    await expect(
      rt.sessions.create({ projectId: project.id, driver: 'typo' }),
    ).rejects.toThrow(typo)
    await expect(
      rt.projects.update(project.id, { defaultDriver: 'typo' }),
    ).rejects.toThrow(typo)
    expect((await rt.projects.get(project.id))?.defaultDriver).toBe(
      'team-runner',
    )
    await expect(
      rt.projects.create({
        name: 'invalid worker',
        config: { threadDriver: 'typo' },
      }),
    ).rejects.toThrow(typo)
    expect(await rt.projects.list()).toHaveLength(1)
    expect(await rt.sessions.list()).toHaveLength(2)
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const mode of ['sdk', 'socket']) {
  test(`${mode} discovers owner drivers and persists selection on new sessions`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-drivers-'))
    const file = join(dir, 'config.json')
    const hostEnv = {
      HOME: dir,
      PATH: dir,
      CLAUDE_CODE_OAUTH_TOKEN: 'fixture-local',
      CLAUDE_CODE_USE_BEDROCK: '1',
    }
    const log = join(dir, 'launches.jsonl')
    const fixture = join(import.meta.dir, '../fixtures/driver-models.mjs')
    const drivers = Object.fromEntries(
      ['claude-code', 'codex', 'pi'].map((id) => [
        id,
        { command: process.execPath, args: [fixture, id, log] },
      ]),
    )
    writeFileSync(file, JSON.stringify({ defaultDriver: 'pi', drivers }))
    const server =
      mode === 'socket'
        ? await startDaemonServer({
            agentDir: dir,
            hostEnv,
            enableWebhooks: false,
            enableLark: false,
            registerSignalHandlers: false,
          })
        : undefined
    const rt = server
      ? await connectRuntime({ agentDir: dir, hostEnv, autoStart: false })
      : createRuntime({ agentDir: dir, hostEnv })
    try {
      expect(await rt.drivers.list()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'pi',
            available: true,
            registered: true,
            protocol: 'pi-rpc',
          }),
          expect.objectContaining({
            id: 'claude-code',
            available: true,
            registered: true,
            protocol: 'claude-stream-json',
          }),
          expect.objectContaining({
            id: 'codex',
            available: true,
            registered: true,
            protocol: 'codex-app-server',
          }),
        ]),
      )
      const project = await rt.projects.create({ name: 'one', cwd: dir })
      expect(project.defaultDriver).toBe('pi')
      expect((await rt.sessions.get(project.hubSessionId!))?.driver).toBe('pi')
      expect((await rt.sessions.create()).driver).toBe('pi')
      expect(existsSync(log)).toBe(false)
      const opts = { sessionId: project.hubSessionId! }
      for (const id of ['pi', 'claude-code', 'codex']) {
        const result = await rt.drivers.models(id, opts)
        expect(result.models[0]?.id).toBe(id === 'pi' ? 'fixture/p' : 'a')
        expect(result.thinkingLevels).toEqual(
          id === 'pi' ? ['off', 'high'] : ['low'],
        )
        expect((await rt.drivers.models(id, opts)).source).toBe('cache')
      }
      await rt.bindings.upsert({
        channel: 'fixture',
        externalId: 'group',
        kind: 'group',
        projectId: project.id,
      })
      expect((await rt.drivers.models('claude-code', opts)).source).toBe('live')
      const launches = () =>
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      expect(launches()).toMatchObject([
        { args: ['--mode', 'rpc', '--no-session'] },
        {
          args: expect.arrayContaining([
            '--no-session-persistence',
            'stream-json',
          ]),
          localToken: 'fixture-local',
          cwd: realpathSync(dir),
        },
        { args: ['app-server', '--listen', 'stdio://'] },
        {
          args: expect.arrayContaining([
            '--no-session-persistence',
            'stream-json',
          ]),
          bedrock: '1',
        },
      ])
      expect(launches()[3]).not.toHaveProperty('localToken')
      await rt.projects.update(project.id, {
        defaultLocation: { environment: 'container', cwd: '/workspace' },
      })
      await expect(rt.drivers.models('pi', opts)).rejects.toThrow(/docker/i)
      await expect(
        rt.sessions.create({
          projectId: project.id,
          kind: 'work',
          driver: 'codex',
          location: { environment: 'local', cwd: dir },
        }),
      ).rejects.toThrow(/docker/i)
      expect(launches()).toHaveLength(4)
      await rt.projects.update(project.id, { defaultLocation: null })
      const workspace = join(dir, 'repo')
      mkdirSync(join(workspace, '.vela'), { recursive: true })
      writeFileSync(
        join(workspace, '.vela', 'config.json'),
        JSON.stringify({ drivers: 'invalid', defaultDriver: 'codex' }),
      )
      expect(
        loadConfig({
          agentDir: dir,
          cwd: workspace,
          trusted: true,
          env: hostEnv,
        }).settings.defaultDriver,
      ).toBe('pi')
      writeFileSync(file, '{}')
      await rt.reloadConfig()
      expect((await rt.sessions.create()).driver).toBe('vela')
      expect((await rt.sessions.create({ projectId: project.id })).driver).toBe(
        'pi',
      )
    } finally {
      await rt.dispose()
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('failed probes keep their diagnosis on exit and retry after an external repair', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-probe-'))
  const command = join(dir, 'launcher')
  const fixture = join(import.meta.dir, '../fixtures/driver-models.mjs')
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      drivers: { codex: { command }, pi: { command } },
    }),
  )
  writeFileSync(command, '#!/bin/sh\necho sensitive-output >&2\nexit 2\n', {
    mode: 0o755,
  })
  const rt = createRuntime({
    agentDir: dir,
    hostEnv: { HOME: dir, PATH: '/usr/bin:/bin' },
  })
  try {
    await expect(rt.drivers.models('pi')).rejects.toThrow(
      /^Could not load pi models\..*retry\.$/,
    )
    const launcher = (mode: string) =>
      `#!/bin/sh\nexec "${process.execPath}" "${fixture}" ${mode} "${dir}/launch.log"\n`
    writeFileSync(command, launcher('auth-required'))
    await expect(rt.drivers.models('codex')).rejects.toThrow(
      /^Authentication required\. Check codex credentials.*retry\.$/,
    )
    writeFileSync(command, launcher('codex'))
    expect((await rt.drivers.models('codex')).models[0]?.id).toBe('a')
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
