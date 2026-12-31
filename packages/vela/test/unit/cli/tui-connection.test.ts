import { afterEach, expect, spyOn, test } from 'bun:test'
import { CliSessionClient } from '../../../src/cli/runtime-client.ts'
import { TuiConnection } from '../../../src/cli/tui-connection.ts'
import {
  createRuntime,
  type LocalVelaRuntime,
} from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxHang,
  fauxText,
} from '../../../src/testing/core/faux.ts'
import { createTestVela } from '../../../src/testing/core/test-vela.ts'

const id = 'reconnect'
const runtimes: LocalVelaRuntime[] = []
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.dispose()
})

async function socket() {
  const rt = createRuntime({
    ephemeral: true,
    defaultModel: createFauxModel({ responses: [fauxHang('working')] }),
  })
  runtimes.push(rt)
  await rt.ready()
  await rt.sessions.create({ id })
  return rt
}

async function terminal(
  initial: LocalVelaRuntime,
  open: NonNullable<ConstructorParameters<typeof TuiConnection>[1]['open']>,
) {
  const client = new CliSessionClient(initial, id)
  const ready = Promise.withResolvers<void>()
  const notices: string[] = []
  const connection = new TuiConnection(initial, {
    open,
    session: () => client,
    offline: () => client.markDisconnected(),
    restored: ready.resolve,
    event: () => {},
    delta: () => {},
    restoreDraft: () => {},
    notice: (message) => notices.push(message),
  })
  connection.subscribe()
  const show = await connection.prepareSession(id)
  show()
  return {
    client,
    connection,
    ready: ready.promise,
    notices,
    stop: () => {
      connection.stop()
      client.dispose()
    },
  }
}

test('reconnect checks the replacement session before restoring CLI overrides', async () => {
  const initial = await socket()
  const next = createRuntime({
    ephemeral: true,
    defaultModel: createFauxModel({ responses: [fauxHang('working')] }),
  })
  runtimes.push(next)
  await next.ready()
  const client = new CliSessionClient(initial, id)
  try {
    await client.configure({ model: 'mock' })
    next.registerDriver({
      name: 'custom-other',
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
    await next.sessions.create({ id, driver: 'custom-other' })
    const configure = spyOn(next.sessions, 'configure')
    await expect(client.reattach(next)).rejects.toThrow(
      'unavailable in the CLI',
    )
    expect(configure).not.toHaveBeenCalled()
    expect(client.runtime).toBe(initial)
  } finally {
    client.dispose()
  }
})

test('a CLI refresh begun by run_finished reports the completed turn as idle', async () => {
  const t = createTestVela({ sessionId: id, responses: [fauxText('answer')] })
  await t.ready()
  const rt = t.runtime
  const client = new CliSessionClient(rt, id)
  const finished = Promise.withResolvers<boolean>()
  const off = rt.events.subscribe((event) => {
    if (event.sessionId === id && event.type === 'run_finished') {
      void client
        .refresh()
        .then(
          (snapshot) => finished.resolve(snapshot.isRunning),
          finished.reject,
        )
    }
  })
  try {
    await rt.prompt(id, { text: 'question' })
    expect(await finished.promise).toBe(false)
    await rt.waitForIdle(id)
    expect(client.isRunning).toBe(false)
  } finally {
    off()
    client.dispose()
    await t.cleanup()
  }
})

for (const transition of ['start', 'finish']) {
  test(`a run can ${transition} while reconnect is reading the session snapshot`, async () => {
    const initial = await socket()
    const next = await socket()
    const view = await terminal(initial, async () => next)
    const captured = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const streaming = Promise.withResolvers<void>()
    const off = next.events.subscribeDeltas(() => streaming.resolve())
    const inspect = next.sessions.inspect
    try {
      if (transition === 'finish') {
        await next.prompt(id, { text: 'start before reconnect' })
        await streaming.promise
      }
      spyOn(next.sessions, 'inspect').mockImplementationOnce(
        async (sid, options) => {
          const snapshot = await inspect(sid, options)
          captured.resolve()
          await release.promise
          return snapshot
        },
      )
      view.connection.disconnected()
      await captured.promise
      if (transition === 'start') {
        await next.prompt(id, { text: 'start during inspect' })
        await streaming.promise
        await next.steer(id, 'queued while snapshot was in flight')
      } else {
        await next.stop(id)
        await next.waitForIdle(id)
      }
      release.resolve()
      await view.ready
      expect(view.client.isRunning).toBe(transition === 'start')
      expect(view.client.snapshot?.queuedSteering).toEqual(
        (await inspect(id)).queuedSteering,
      )
    } finally {
      release.resolve()
      off()
      view.stop()
      await next.stop(id)
    }
  })
}

test('a candidate socket lost during replay consumes one retry and releases its subscriptions', async () => {
  const initial = await socket()
  const broken = await socket()
  const next = await socket()
  const disposeOld = spyOn(initial, 'dispose')
  const disposeCandidate = spyOn(broken, 'dispose')
  const unsubscribed = new Set<string>()
  for (const method of ['subscribe', 'subscribeDeltas'] as const) {
    spyOn(broken.events, method).mockImplementation(() => () => {
      unsubscribed.add(method)
    })
  }
  let attempts = 0
  const view = await terminal(initial, async (_start, disconnected) => {
    if (++attempts > 1) return next
    spyOn(broken.events, 'list').mockImplementationOnce(async () => {
      const error = new Error('Socket dropped during replay')
      disconnected(error)
      throw error
    })
    return broken
  })
  try {
    view.connection.disconnected()
    await view.ready
    expect(
      view.notices.filter((text) => text.includes('Disconnected')),
    ).toHaveLength(1)
    expect(attempts).toBe(2)
    expect(disposeOld).toHaveBeenCalledTimes(1)
    expect(disposeCandidate).toHaveBeenCalledTimes(1)
    expect([...unsubscribed].sort()).toEqual(['subscribe', 'subscribeDeltas'])
    expect(view.client.runtime).toBe(next)
  } finally {
    view.stop()
  }
})
