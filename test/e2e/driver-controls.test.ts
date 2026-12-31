import { expect, test } from 'bun:test'
import { createRuntime } from '@glows777/vela'

test('session controls select the registered driver for a persisted session', async () => {
  const closed: string[] = []
  const rt = createRuntime({
    ephemeral: true,
    drivers: [
      {
        name: 'fixture',
        capabilities: {
          approval: true,
          steer: true,
          recovery: 'turn',
          executionEnv: 'self',
        },
        async runTurn() {
          return { status: 'completed' }
        },
        control: {
          async setModel(_id, ref) {
            return { id: ref, ref, provider: 'fixture' }
          },
          async setThinkingLevel(_id, level) {
            return level
          },
          async fork() {
            return { cancelled: true }
          },
          async clone() {
            return { cancelled: true }
          },
          async closeSession(id) {
            closed.push(id)
          },
        },
      },
    ],
  })
  try {
    const { id } = await rt.sessions.create({ driver: 'fixture' })
    expect((await rt.sessions.setModel(id, 'custom')).ref).toBe('custom')
    expect(await rt.sessions.setThinkingLevel(id, 'max')).toBe('max')
    expect(await rt.sessions.fork(id, 'entry')).toEqual({ cancelled: true })
    expect(await rt.sessions.clone(id)).toEqual({ cancelled: true })
    await rt.sessions.reset(id)
    expect(closed).toEqual([id])
    let runs = 0
    rt.registerDriver({
      name: 'codex',
      capabilities: {
        approval: true,
        steer: true,
        recovery: 'turn',
        executionEnv: 'self',
      },
      async runTurn() {
        runs++
        return { status: 'completed' }
      },
    })
    await expect(
      rt.sessions.create({
        name: 'local',
        kind: 'hub',
        driver: 'codex',
        location: { environment: 'docker-project', cwd: '/workspace' },
      }),
    ).rejects.toThrow(
      'Driver codex cannot run in non-local environment docker-project',
    )
    expect(runs).toBe(0)
  } finally {
    await rt.dispose()
  }
})
