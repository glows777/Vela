import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  createLocalExecutionEnv,
  createRuntime,
  type ExecutionEnv,
} from '@glows777/vela'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'
import {
  createFauxModel,
  fauxHang,
  fauxSummary,
  fauxText,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test('dispose aborts an admitted user shell still preparing its environment without starting a process', async () => {
  const dir = tempDir('vela-drain-shell-')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const environments = createEnvironmentRegistryForTest({
    dataDir: dir.path,
    environments: { box: { image: 'alpine:3', network: 'off' } },
    openDocker: async () => {
      entered.resolve()
      await release.promise
      const env: ExecutionEnv = Object.assign(
        createLocalExecutionEnv({ cwd: dir.path }),
        {
          id: 'docker:box',
          cwd: '/workspace',
          canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
          cleanup: async () => {},
        },
      )
      return env
    },
    probeAlive: async () => true,
  })
  const runtime = createRuntime({
    agentDir: join(dir.path, '.vela-data'),
    hostEnv: {},
    mcp: false,
    defaultModel: createFauxModel({ responses: [] }),
    environments,
    trustOverride: () => false,
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'shell-drain',
      location: { environment: 'box', cwd: '/workspace' },
    })
    const command = runtime.sessions
      .execBash('shell-drain', 'printf forbidden > forbidden.txt')
      .then(
        (res) => ({ cancelled: res.cancelled, output: res.output }),
        (error: unknown) => ({
          cancelled: true,
          output: error instanceof Error ? error.message : String(error),
        }),
      )
    await entered.promise
    const disposing = runtime.dispose()
    await Bun.sleep(10)
    release.resolve()
    const settled = await command
    expect(settled.cancelled).toBe(true)
    await disposing
    expect(existsSync(join(dir.path, 'forbidden.txt'))).toBe(false)
  } finally {
    release.resolve()
    await runtime.dispose()
    dir.cleanup()
  }
})

for (const operation of ['compact', 'summarized tree'] as const) {
  test(`running turn and disposed runtime reject ${operation} without a summary model request or branch change`, async () => {
    const t = createTestVela({
      responses: [
        ...Array.from({ length: 4 }, (_, i) => fauxText(`answer ${i}`)),
        fauxHang('busy'),
      ],
      generate: [fauxSummary()],
      allowPendingResponses: true,
    })
    for (let i = 0; i < 4; i++) await t.run(`question ${i}`)
    const treeBefore = await t.runtime.sessions.tree(t.sessionId)
    const target = treeBefore.entries.find(
      (entry) => entry.type === 'message' && entry.message.role === 'user',
    )!

    t.clearEvents()
    const running = t.run('hold session')
    while (!t.streamedText()) await Bun.sleep(1)
    const callsWhileBusy = t.model.calls.length
    const leafWhileBusy = (await t.runtime.sessions.tree(t.sessionId)).leafId

    await expect(
      operation === 'compact'
        ? t.runtime.sessions.compact(t.sessionId)
        : t.runtime.sessions.navigateTree(t.sessionId, target.id, {
            summarize: true,
          }),
    ).rejects.toThrow(/running/i)
    expect(t.model.calls).toHaveLength(callsWhileBusy)
    expect((await t.runtime.sessions.tree(t.sessionId)).leafId).toBe(
      leafWhileBusy,
    )

    await t.runtime.stop(t.sessionId)
    await running
    const leafAfterStop = (await t.runtime.sessions.tree(t.sessionId)).leafId

    await t.runtime.dispose()
    await expect(
      operation === 'compact'
        ? t.runtime.sessions.compact(t.sessionId)
        : t.runtime.sessions.navigateTree(t.sessionId, target.id, {
            summarize: true,
          }),
    ).rejects.toThrow()
    expect(t.model.calls).toHaveLength(callsWhileBusy)
    expect(leafAfterStop).toBeDefined()
  })
}
