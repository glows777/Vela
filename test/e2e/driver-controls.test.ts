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
    const project = await rt.projects.create({
      name: 'local',
      defaultDriver: 'codex',
    })
    const hub = project.hubSessionId!
    await rt.projects.update(project.id, {
      defaultLocation: { environment: 'docker-project', cwd: '/workspace' },
    })
    await rt.prompt(hub, { text: 'continue' })
    await rt.waitForIdle(hub)
    expect(runs).toBe(0)
    expect(JSON.stringify(await rt.events.list({ sessionId: hub }))).toContain(
      'Docker environment docker-project',
    )
  } finally {
    await rt.dispose()
  }
})
