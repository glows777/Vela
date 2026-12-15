import { expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/index.ts'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import {
  createRuntime,
  type RuntimeEvent,
} from '../../packages/vela/src/index.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'
import {
  envInstanceId,
  type InternalExecutionEnv,
  workspaceDiscovery,
} from '../../packages/vela/src/shared/execution.ts'

for (const timing of [
  'between turns',
  'during tool execution',
  'after reopening the database',
  'after an out-of-turn resolve',
  'after its background transport closes',
] as const) {
  test(`session observes a replacement sandbox ${timing}`, async () => {
    const dir = tempDir()
    const agentDir = join(dir.path, 'owner')
    const transportClosed = Promise.withResolvers<void>()
    let generation = 1,
      discoveries = 0
    const model = createFauxModel({
      cache: true,
      responses: [
        fauxToolCall('bash', {
          command: 'long fixture',
          run_in_background: true,
        }),
        fauxText('started'),
        () => {
          if (timing === 'during tool execution') generation++
          return fauxToolCall('bash', { command: 'report generation' })
        },
        fauxText('checked'),
        fauxText('done'),
      ],
    })
    const create = () =>
      createRuntime({
        agentDir,
        extensions: ['builtin:background'],
        defaultModel: model,
        mcp: false,
        trustOverride: () => true,
        environments: createEnvironmentRegistryForTest({
          dataDir: agentDir,
          environments: { box: { image: 'fixture' } },
          provider: {
            async open(_spec, { cwd }) {
              const id = String(generation)
              const env: InternalExecutionEnv = Object.assign(
                createLocalExecutionEnv({ cwd }),
                { id: 'box', [envInstanceId]: id },
              )
              env[workspaceDiscovery] = async () => {
                discoveries++
                return {
                  contextFiles: [],
                  promptTemplates: [],
                  skills: [],
                  diagnostics: [],
                }
              }
              env.exec = async (command, options, signal) => {
                if (command === 'long fixture') {
                  await new Promise<void>((resolve) => {
                    if (timing === 'after its background transport closes')
                      void transportClosed.promise.then(resolve)
                    if (signal?.aborted) resolve()
                    else
                      signal?.addEventListener('abort', () => resolve(), {
                        once: true,
                      })
                  })
                  if (generation !== Number(id) && !signal?.aborted)
                    return {
                      ok: false,
                      error: Object.assign(Error('Transport closed'), {
                        code: 'unavailable' as const,
                      }),
                    }
                } else
                  options?.onOutput?.(`generation ${id}`, signal, {
                    stream: 'stdout',
                  })
                return { ok: true, value: { exitCode: 0 } }
              }
              return {
                instanceId: id,
                env,
                scopeToCwd: () => env,
                status: async () =>
                  id === String(generation) ? 'running' : 'missing',
                cleanup: async () => {},
              }
            },
          },
        }),
      })
    let rt = create()
    const events: RuntimeEvent[] = []
    const prompt = async (text: string) => {
      await rt.prompt('build', { text })
      await rt.waitForIdle('build')
    }
    const notices = () =>
      events.filter(
        (e) =>
          e.type === 'message_committed' &&
          e.customType === 'environment_reset',
      )
    try {
      await rt.ready()
      rt.events.subscribe((e) => events.push(e))
      await rt.sessions.create({
        id: 'build',
        location: { environment: 'box', cwd: dir.path },
      })
      await prompt('start a background job')
      expect(notices()).toHaveLength(0)
      expect(await rt.jobs.list('build')).toHaveLength(1)
      const db = openDatabase({
        path: join(agentDir, 'vela.db'),
        readonly: true,
      })
      try {
        const identity = () =>
          JSON.parse(
            db.get<{ value_json: string }>(
              'SELECT value_json FROM kv_meta WHERE key = ?',
              'session_env_instance:build',
            )!.value_json,
          )
        expect(identity()).toEqual({ environment: 'box', instanceId: '1' })
        const before = discoveries
        if (timing !== 'during tool execution') generation++
        if (timing === 'after its background transport closes') {
          transportClosed.resolve()
          const status = () =>
            db.get<{ status: string }>('SELECT status FROM background_jobs')
              ?.status
          const deadline = Date.now() + 2000
          while (status() === 'running' && Date.now() < deadline)
            await Bun.sleep(5)
          expect(status()).toBe('interrupted')
          expect(
            db.get<{ n: number }>(
              "SELECT count(*) AS n FROM inbox_events WHERE source = 'job'",
            )?.n,
          ).toBe(0)
        }
        if (timing === 'after an out-of-turn resolve') {
          await rt.sessions.execBash('build', 'report generation')
          expect(identity().instanceId).toBe('2')
          expect(notices()).toHaveLength(0)
        }
        if (
          timing === 'after reopening the database' ||
          timing === 'after an out-of-turn resolve'
        ) {
          await rt.dispose()
          rt = create()
          await rt.ready()
          rt.events.subscribe((e) => events.push(e))
        }
        await prompt('check the current environment')
        expect(notices()).toHaveLength(1)
        expect(identity()).toEqual({ environment: 'box', instanceId: '2' })
        const next = model.calls[timing === 'during tool execution' ? 3 : 2]!
        const texts = JSON.stringify(
          next.prompt.filter((m) => m.role === 'user'),
        ).toLowerCase()
        for (const text of [
          '/workspace',
          '/tmp',
          '~/.vela/uploads/build',
          'spill',
          'packages',
          'background processes',
        ])
          expect(texts).toContain(text)
        if (timing === 'during tool execution')
          expect(next.prompt.slice(-2).map((m) => m.role)).toEqual([
            'tool',
            'user',
          ])
        expect(
          JSON.stringify(
            model.calls[3]!.prompt.filter((m) => m.role === 'tool'),
          ),
        ).toContain('generation 2')
        expect(await rt.jobs.list('build')).toHaveLength(0)
        const job = db.get<{ status: string }>(
          "SELECT status FROM background_jobs WHERE session_id = 'build'",
        )
        expect(job?.status).toBe(
          timing === 'after reopening the database' ? 'stopped' : 'interrupted',
        )
        await prompt('another warm turn')
        expect(notices()).toHaveLength(1)
        expect(discoveries).toBeGreaterThan(before)
        for (const req of model.calls)
          expect(req.system).toBe(model.calls[0]!.system)
        expect(
          db.get<{ n: number }>(
            "SELECT count(*) AS n FROM vela_messages WHERE kind='custom_message' AND json_extract(content_json,'$.customType')='environment_reset'",
          )?.n,
        ).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      await rt.dispose()
      dir.cleanup()
    }
  })
}
