import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  connectRuntime,
  createRuntime,
  type LocalVelaRuntime,
  type VelaRuntime,
} from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import { startDaemonServer } from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import { BackgroundJobManager } from '../../packages/vela/src/runtime/background-jobs.ts'
import { createDockerRunner } from '../../packages/vela/src/runtime/docker/container.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'
import { envInstanceId } from '../../packages/vela/src/shared/execution.ts'
import { buildDockerGuest } from '../../scripts/build-docker-guest.ts'

async function ownerRestart(mode: 'sdk' | 'daemon' | 'docker') {
  const realDocker = mode === 'docker'
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-restart-')))
  const selected = 'north'
  const other = 'south'
  const names = [selected, other]
  const image = realDocker ? process.env.VELA_TEST_DOCKER_IMAGE! : 'fixture'
  const definition = { image, network: 'off' as const }
  const definitions = Object.fromEntries(
    names.map((name) => [name, definition]),
  )
  const configPath = join(agentDir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ environments: definitions }))
  const initial = readFileSync(configPath, 'utf8')
  const ids = new Map<string, string>()
  let failRemoval = false
  const removing = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let inspecting:
    | {
        entered: ReturnType<typeof Promise.withResolvers<void>>
        proceed: ReturnType<typeof Promise.withResolvers<void>>
      }
    | undefined
  let removingOther: typeof inspecting
  const inspectAdmission = mode === 'daemon'
  const docker = createDockerRunner()
  async function instance(name: string) {
    if (!realDocker) return ids.get(name)
    const label = createHash('sha256')
      .update(JSON.stringify([agentDir, name]))
      .digest('hex')
    return (
      (await docker([
        'ps',
        '-aq',
        '--no-trunc',
        '--filter',
        `label=org.vela.environment=${label}`,
      ])) || undefined
    )
  }
  const close: (() => void | Promise<void>)[] = []
  try {
    let host!: LocalVelaRuntime
    let rpc!: VelaRuntime
    const opts = {
      agentDir,
      hostEnv: {},
      defaultModel: createFauxModel({
        responses: [fauxText('Ready'), fauxText('Still ready')],
      }),
    }
    let generation = 0
    const registry = () =>
      realDocker
        ? undefined
        : createEnvironmentRegistryForTest({
            dataDir: agentDir,
            environments: JSON.parse(readFileSync(configPath, 'utf8'))
              .environments,
            provider: {
              async findExisting({ name }) {
                if (name === other && inspecting) {
                  inspecting.entered.resolve()
                  await inspecting.proceed.promise
                }
                return ids.get(name)
              },
              async open(_spec, { name, cwd }) {
                const id = String(++generation)
                ids.set(name, id)
                const env = Object.assign(createLocalExecutionEnv({ cwd }), {
                  [envInstanceId]: id,
                })
                return {
                  env,
                  instanceId: id,
                  scopeToCwd: () => env,
                  status: async () => 'running' as const,
                  cleanup: async () => {},
                }
              },
              async remove({ name }) {
                if (name === other && removingOther) {
                  removingOther.entered.resolve()
                  await removingOther.proceed.promise
                }
                if (inspectAdmission && name === selected) {
                  removing.resolve()
                  await proceed.promise
                }
                if (failRemoval) {
                  failRemoval = false
                  throw Error('Fixture removal failed')
                }
                ids.delete(name)
              },
            },
          })
    if (realDocker)
      await buildDockerGuest(
        join(import.meta.dir, '../../packages/vela/dist/docker'),
      )
    let closeDaemon: (() => Promise<void>) | undefined
    async function openDaemon() {
      const server = await startDaemonServer({
        ...opts,
        environments: registry(),
        enableLark: false,
        enableWebhooks: false,
        registerSignalHandlers: false,
      })
      closeDaemon = () => server.close()
      host = server.runtime
      const client = await connectRuntime({
        agentDir,
        hostEnv: {},
        autoStart: false,
      })
      rpc = client
      closeDaemon = async () => {
        await client.dispose()
        await server.close()
      }
    }
    if (mode !== 'sdk') {
      close.push(() => closeDaemon?.())
      await openDaemon()
    } else {
      host = createRuntime({ ...opts, environments: registry() })
      rpc = host
      close.push(() => host.dispose())
    }
    const started = new Map(
      names.map((name) => [name, Promise.withResolvers<void>()]),
    )
    host.registerDriver({
      name: 'blocking-fixture',
      capabilities: {
        recovery: 'step',
        executionEnv: 'self',
        steer: false,
        approval: false,
      },
      async runTurn(request) {
        started.get(request.sessionId)!.resolve()
        await new Promise<void>((resolve) =>
          request.abortSignal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        )
        return { status: 'stopped' }
      },
    })
    const db = openDatabase({ path: join(agentDir, 'vela.db') })
    close.unshift(() => db.close())
    const jobs = new BackgroundJobManager(db)
    const aborted = new Set<string>()
    for (const name of names) {
      const cwd = realDocker ? '/workspace' : join(agentDir, name)
      if (!realDocker) mkdirSync(cwd)
      const location = { environment: name, cwd }
      await rpc.projects.create({
        id: `project-${name}`,
        name,
        defaultLocation: location,
      })
      const path = await rpc.projects.saveInstructions(`project-${name}`, name)
      expect(path.environment).toBe(name)
      expect(path.trusted).toBe(false)
      expect(await rpc.trust.check(location)).toBeUndefined()
      await rpc.sessions.create({
        id: name,
        driver: 'blocking-fixture',
        location,
      })
      await rpc.prompt(name, { text: 'Wait for the fixture to release' })
      await started.get(name)!.promise
      jobs.recordStart({
        id: name,
        sessionId: name,
        command: 'fixture',
        commandHead: 'fixture',
        location,
        abort: () => aborted.add(name),
      })
    }
    const selectedId = await instance(selected)
    const otherId = await instance(other)
    expect(selectedId).toBeTruthy()
    expect(otherId).toBeTruthy()
    const selectedRun = (await rpc.sessions.status(selected)).activeRunId
    const otherRun = (await rpc.sessions.status(other)).activeRunId
    const changed = { ...definition, env: { FIXTURE_REVISION: 'second' } }
    await expect(rpc.environments.restart(selected)).rejects.toThrow(
      /1 runs, 1 background jobs/,
    )
    await expect(rpc.environments.save(selected, changed)).rejects.toThrow(
      /force/,
    )
    expect(readFileSync(configPath, 'utf8')).toBe(initial)
    expect((await rpc.sessions.status(selected)).activeRunId).toBe(selectedRun)
    expect(jobs.get(selected)?.status).toBe('running')
    expect(aborted.size).toBe(0)
    expect(await instance(selected)).toBe(selectedId)
    // An unchanged open definition can be saved during a run.
    const editable = (await rpc.environments.list()).find(
      (entry) => entry.name === selected,
    )!.definition!
    await rpc.environments.save(selected, editable)
    expect(await instance(selected)).toBe(selectedId)
    const northHub = `hub-project-${selected}`
    if (inspectAdmission) {
      await rpc.prompt(northHub, { text: 'Record the current sandbox' })
      await rpc.waitForIdle(northHub)
    }
    const restart = rpc.environments.restart(selected, { force: true })
    if (inspectAdmission) {
      await removing.promise
      try {
        await rpc.prompt(northHub, {
          text: 'Resume when the new sandbox is ready',
        })
        const southHub = `hub-project-${other}`
        await rpc.prompt(southHub, {
          text: 'Run while the other sandbox is paused',
        })
        await rpc.waitForIdle(southHub)
        expect(
          (await rpc.sessions.messages({ sessionId: southHub })).messages.at(-1)
            ?.text,
        ).toBe('Still ready')
        expect(
          db.get<{ n: number }>(
            'SELECT count(*) AS n FROM runs WHERE session_id = ?',
            northHub,
          )?.n,
        ).toBe(1)
      } finally {
        proceed.resolve()
      }
    }
    await restart
    if (inspectAdmission) {
      await rpc.waitForIdle(northHub)
      const events = await rpc.events.list({ sessionId: northHub })
      expect(
        events.filter(
          (e) =>
            e.type === 'message_committed' &&
            e.customType === 'environment_reset',
        ),
      ).toHaveLength(1)
    } else expect(await instance(selected)).toBeUndefined()
    expect((await rpc.sessions.status(selected)).activeRunId).toBeNull()
    expect(
      db.get<{ status: string }>(
        'SELECT status FROM runs WHERE id = ?',
        selectedRun!,
      )?.status,
    ).toBe('stopped')
    expect(jobs.get(selected)?.status).toBe('interrupted')
    expect([...aborted]).toEqual([selected])
    expect((await rpc.sessions.status(other)).activeRunId).toBe(otherRun)
    expect(jobs.get(other)?.status).toBe('running')
    expect(await instance(other)).toBe(otherId)
    const reopened = await rpc.projects.getInstructions(`project-${selected}`)
    expect(reopened.content).toBe(selected)
    expect(await instance(selected)).not.toBe(selectedId)
    const beforeSave = await instance(selected)
    jobs.recordStart({
      id: 'save-job',
      sessionId: selected,
      command: 'fixture',
      commandHead: 'fixture',
      location: { environment: selected, cwd: '/workspace' },
    })
    await expect(rpc.environments.save(selected, changed)).rejects.toThrow(
      /background jobs/,
    )
    await rpc.environments.save(selected, changed, { force: true })
    expect(jobs.get('save-job')?.status).toBe('interrupted')
    expect(await instance(selected)).not.toBe(beforeSave)
    expect(
      JSON.parse(readFileSync(configPath, 'utf8')).environments[selected],
    ).toEqual(changed)
    await rpc.reloadConfig()
    expect(
      (await rpc.projects.getInstructions(`project-${selected}`)).content,
    ).toBe(selected)
    expect(await instance(other)).toBe(otherId)
    expect(jobs.get(other)?.status).toBe('running')
    expect((await rpc.sessions.status(other)).activeRunId).toBe(otherRun)
    if (mode === 'sdk') {
      failRemoval = true
      await expect(rpc.environments.save(selected, definition)).rejects.toThrow(
        'Fixture removal failed',
      )
      expect(
        JSON.parse(readFileSync(configPath, 'utf8')).environments[selected],
      ).toEqual(changed)
      const beforeRetry = await instance(selected)
      expect(
        (await rpc.projects.getInstructions(`project-${selected}`)).content,
      ).toBe(selected)
      expect(await instance(selected)).not.toBe(beforeRetry)
    }
    await rpc.stop(other)
    if (mode !== 'sdk') {
      await rpc.projects.remove(`project-${other}`, { deleteSessions: true })
      await rpc.sessions.delete(other)
      const oldId = await instance(selected)
      await closeDaemon!()
      await openDaemon()
      expect(await instance(selected)).toBe(oldId)
      expect(await instance(other)).toBe(otherId)
      jobs.recordStart({
        id: 'cold-save',
        sessionId: selected,
        command: 'fixture',
        commandHead: 'fixture',
        location: { environment: selected, cwd: '/workspace' },
      })
      await expect(rpc.environments.save(selected, definition)).rejects.toThrow(
        /background jobs/,
      )
      expect(await instance(selected)).toBe(oldId)
      await rpc.environments.save(selected, definition, { force: true })
      expect(jobs.get('cold-save')?.status).toBe('interrupted')
      expect(await instance(selected)).toBeTruthy()
      expect(await instance(selected)).not.toBe(oldId)
      expect(
        (await rpc.projects.getInstructions(`project-${selected}`)).content,
      ).toBe(selected)
      if (inspectAdmission) {
        inspecting = {
          entered: Promise.withResolvers<void>(),
          proceed: Promise.withResolvers<void>(),
        }
        const deletion = rpc.environments.delete(other)
        await inspecting.entered.promise
        try {
          await rpc.projects.create({
            id: 'concurrent-reference',
            name: 'Concurrent reference',
            hubSessionId: false,
            defaultLocation: { environment: other, cwd: '/workspace' },
          })
        } finally {
          inspecting.proceed.resolve()
        }
        await expect(deletion).rejects.toThrow(/rebind project/i)
        expect(await instance(other)).toBe(otherId)
        await rpc.projects.remove('concurrent-reference')
        inspecting = undefined
      }
      if (inspectAdmission) {
        removingOther = {
          entered: Promise.withResolvers<void>(),
          proceed: Promise.withResolvers<void>(),
        }
        const deletion = rpc.environments.delete(other)
        await removingOther.entered.promise
        try {
          const location = { environment: other, cwd: '/workspace' }
          await expect(
            rpc.projects.create({
              name: 'Late reference',
              defaultLocation: location,
            }),
          ).rejects.toThrow(/being deleted/)
          await expect(rpc.sessions.create({ location })).rejects.toThrow(
            /being deleted/,
          )
          await rpc.projects.create({
            name: 'Other work continues',
            defaultLocation: { ...location, environment: selected },
          })
        } finally {
          removingOther.proceed.resolve()
        }
        await deletion
      } else await rpc.environments.delete(other)
      expect(await instance(other)).toBeUndefined()
      expect(
        (await rpc.environments.list()).some(({ name }) => name === other),
      ).toBe(false)
    }
  } finally {
    proceed.resolve()
    try {
      for (const fn of close.reverse()) await fn()
    } finally {
      if (realDocker) {
        for (const name of names) {
          const id = await instance(name)
          if (id && /^[a-f0-9]{64}$/.test(id)) await docker(['rm', '-fv', id])
        }
      }
      rmSync(agentDir, { recursive: true, force: true })
    }
  }
}

test('owner restart and config save preserve active work unless forced, scoped to one environment', () =>
  ownerRestart('sdk'))
test('daemon restart and config save preserve active work unless forced', () =>
  ownerRestart('daemon'))
test.skipIf(!process.env.VELA_TEST_DOCKER_IMAGE)(
  'daemon replaces only the selected Docker instance and preserves its workspace',
  () => ownerRestart('docker'),
  360_000,
)
