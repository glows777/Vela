import { describe, expect, test } from 'bun:test'
import {
  createShutdownController,
  type PreventableEvent,
  type ShutdownPhase,
} from '../src/main/shutdown.ts'

type Answer = boolean | Error

/**
 * A controller wired to recording stand-ins: `calls` keeps the order of effects, `scheduled`
 * holds the work the controller asked to run later, so a test decides when time moves instead
 * of sleeping.
 */
function harness(answers: Answer[] = [true]) {
  const calls: string[] = []
  const scheduled: Array<() => void> = []
  const queue = [...answers]

  const controller = createShutdownController({
    beforeQuit: () => {
      calls.push('beforeQuit')
      const next = queue.shift() ?? true
      // Always asynchronous: the real decision awaits the daemon, and a decision that settled
      // synchronously would hide the dispatch the fix is about.
      return new Promise<boolean>((accept, reject) => {
        queueMicrotask(() =>
          next instanceof Error ? reject(next) : accept(next),
        )
      })
    },
    quit: () => calls.push('quit'),
    schedule: (task) => {
      scheduled.push(task)
      return scheduled.length
    },
    log: (message) => calls.push(`log:${message}`),
  })

  const preventable = () => {
    let prevented = 0
    const event: PreventableEvent & { readonly prevented: number } = {
      get prevented() {
        return prevented
      },
      preventDefault() {
        prevented += 1
      },
    }
    return event
  }
  /** Lets every queued microtask of the decision run. */
  const settle = async () => {
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
    await Bun.sleep(0)
  }
  const runScheduled = () => {
    while (scheduled.length) scheduled.shift()!()
  }
  const count = (call: string) => calls.filter((entry) => entry === call).length

  return {
    controller,
    calls,
    preventable,
    settle,
    runScheduled,
    count,
    phase: (): ShutdownPhase => controller.phase,
  }
}

describe('desktop shutdown', () => {
  test('one request is prevented, then the app ends on a later turn', async () => {
    const h = harness()
    const request = h.preventable()
    h.controller.handleBeforeQuit(request)
    expect(request.prevented).toBe(1)
    expect(h.phase()).toBe('pending')
    await h.settle()
    expect(h.phase()).toBe('allowed')
    // Ending the app inside the dispatch whose before-quit was prevented is the #651 hang.
    expect(h.count('quit')).toBe(0)
    h.runScheduled()
    expect(h.count('quit')).toBe(1)
  })

  test('an allowed quit is let through instead of prevented', async () => {
    const h = harness()
    h.controller.handleBeforeQuit(h.preventable())
    await h.settle()
    h.runScheduled()
    const after = h.preventable()
    h.controller.handleBeforeQuit(after)
    expect(after.prevented).toBe(0)
    expect(h.count('quit')).toBe(1)
  })

  test('requests arriving while the decision is pending cannot decide it', async () => {
    const h = harness()
    h.controller.handleBeforeQuit(h.preventable())
    const windowClose = h.preventable()
    const menuQuit = h.preventable()
    h.controller.handleBeforeQuit(windowClose)
    h.controller.handleBeforeQuit(menuQuit)
    // A second ⌘Q, a window close or a signal during the confirmation must not end the app
    // before the answer, and must not consume the one decision.
    expect(windowClose.prevented).toBe(1)
    expect(menuQuit.prevented).toBe(1)
    expect(h.count('beforeQuit')).toBe(1)
    await h.settle()
    h.runScheduled()
    expect(h.count('quit')).toBe(1)
  })

  test('a declined quit returns to idle so the next request decides again', async () => {
    const h = harness([false, true])
    h.controller.handleBeforeQuit(h.preventable())
    await h.settle()
    expect(h.phase()).toBe('idle')
    expect(h.count('quit')).toBe(0)
    h.controller.handleBeforeQuit(h.preventable())
    await h.settle()
    h.runScheduled()
    expect(h.phase()).toBe('allowed')
    expect(h.count('quit')).toBe(1)
  })

  test('a decision that fails cancels the quit instead of ending the app uncleanly', async () => {
    const h = harness([new Error('daemon stop failed')])
    h.controller.handleBeforeQuit(h.preventable())
    await h.settle()
    expect(h.phase()).toBe('idle')
    expect(h.count('quit')).toBe(0)
  })

  test('the trace keeps the lines the verification scripts read', async () => {
    const h = harness()
    h.controller.handleBeforeQuit(h.preventable())
    h.controller.handleBeforeQuit(h.preventable())
    await h.settle()
    expect(h.calls).toContain('log:Desktop shutdown: before-quit')
    expect(h.calls).toContain('log:Desktop shutdown: quit already pending')
    expect(h.calls).toContain('log:Desktop shutdown: disposal settled')
    h.runScheduled()
    h.controller.handleBeforeQuit(h.preventable())
    expect(h.calls).toContain('log:Desktop shutdown: quit allowed')
  })
})
