import { describe, expect, test } from 'bun:test'
import {
  ACTIVE_WORK_CONFIRMATION,
  confirmAndStopBeforeQuit,
  type DaemonWorkState,
  type QuitConfirmation,
  UNKNOWN_STATE_CONFIRMATION,
} from '../src/main/quit-decision.ts'

/** The closure `runtime-connection.ts` builds, with the effectful parts recorded instead of run. */
function harness(
  options: {
    stopDaemonOnQuit?: boolean
    state?: DaemonWorkState | Error
    daemonRunning?: boolean
    answers?: number[]
    stopFails?: Error
    disconnected?: boolean
  } = {},
) {
  const calls: string[] = []
  const asked: QuitConfirmation[] = []
  const queued = [...(options.answers ?? [])]
  const reported: unknown[] = []
  const state = options.state ?? 'idle'

  const result = confirmAndStopBeforeQuit({
    stopDaemonOnQuit: options.stopDaemonOnQuit ?? true,
    inspectWork: async () => {
      calls.push('inspectWork')
      if (state instanceof Error) throw state
      return state
    },
    daemonRunning: async () => {
      calls.push('daemonRunning')
      return options.daemonRunning ?? true
    },
    ask: async (confirmation) => {
      asked.push(confirmation)
      calls.push(`ask:${confirmation.message}`)
      const response = queued.shift()
      if (response === undefined) throw new Error('no scripted answer')
      return { response }
    },
    stopDaemon: async () => {
      calls.push('stopDaemon')
      if (options.stopFails) throw options.stopFails
    },
    dispose: async () => {
      calls.push('dispose')
    },
    reconnectAfterFailedStop: () => {
      calls.push('reconnectAfterFailedStop')
    },
    reportStopFailure: async (error) => {
      reported.push(error)
      calls.push('reportStopFailure')
    },
  })
  return { result, calls, asked, reported, disconnected: options.disconnected }
}

describe('quit decision', () => {
  test('with stopDaemonOnQuit off, the app quits without asking and leaves the daemon', async () => {
    const h = harness({ stopDaemonOnQuit: false })
    expect(await h.result).toBe(true)
    expect(h.asked).toHaveLength(0)
    expect(h.calls).toContain('dispose')
    expect(h.calls).not.toContain('stopDaemon')
  })

  test('with nothing running and the preference on, it stops the daemon without asking', async () => {
    const h = harness({ state: 'idle' })
    expect(await h.result).toBe(true)
    expect(h.asked).toHaveLength(0)
    expect(h.calls.indexOf('stopDaemon')).toBeLessThan(
      h.calls.indexOf('dispose'),
    )
  })

  test('active work asks with two buttons; Stop and quit stops and quits', async () => {
    const h = harness({ state: 'active-work', answers: [0] })
    expect(await h.result).toBe(true)
    expect(h.asked.map((c) => c.buttons)).toEqual([
      ACTIVE_WORK_CONFIRMATION.buttons,
    ])
    expect(h.calls).toContain('stopDaemon')
  })

  test('active work plus Cancel keeps the app and the daemon', async () => {
    const h = harness({ state: 'active-work', answers: [1] })
    expect(await h.result).toBe(false)
    expect(h.calls).not.toContain('stopDaemon')
    expect(h.calls).not.toContain('dispose')
  })

  test('an unknown state with no daemon running quits without a dialog', async () => {
    const h = harness({ state: 'unknown', daemonRunning: false })
    expect(await h.result).toBe(true)
    expect(h.asked).toHaveLength(0)
    expect(h.calls).not.toContain('stopDaemon')
  })

  test('an unknown state with a daemon running asks with three buttons', async () => {
    const h = harness({ state: 'unknown', answers: [0] })
    expect(await h.result).toBe(true)
    expect(h.asked.map((c) => c.buttons)).toEqual([
      UNKNOWN_STATE_CONFIRMATION.buttons,
    ])
    expect(h.calls).toContain('stopDaemon')
  })

  test('Leave running and quit quits without stopping the daemon', async () => {
    const h = harness({ state: 'unknown', answers: [1] })
    expect(await h.result).toBe(true)
    expect(h.calls).toContain('dispose')
    expect(h.calls).not.toContain('stopDaemon')
  })

  test('Cancel on the three-button confirmation keeps the app', async () => {
    const h = harness({ state: 'unknown', answers: [2] })
    expect(await h.result).toBe(false)
    expect(h.calls).not.toContain('dispose')
  })

  test('a status read that throws is the unknown state, not a crash', async () => {
    const h = harness({ state: new Error('daemon gone'), answers: [2] })
    expect(await h.result).toBe(false)
    expect(h.asked.map((c) => c.message)).toEqual([
      UNKNOWN_STATE_CONFIRMATION.message,
    ])
  })

  test('a status of unknown with an unreadable daemon assumes it is running', async () => {
    const h = harness({ state: 'unknown', answers: [2] })
    h.result.catch(() => {})
    expect(await h.result).toBe(false)
    expect(h.calls).toContain('daemonRunning')
  })

  test('a daemon that will not stop keeps the app open and says why', async () => {
    const failure = new Error('could not stop')
    const h = harness({ state: 'idle', stopFails: failure })
    expect(await h.result).toBe(false)
    expect(h.reported).toEqual([failure])
    expect(h.calls).toContain('reportStopFailure')
    expect(h.calls).not.toContain('dispose')
    expect(h.calls).toContain('reconnectAfterFailedStop')
  })
})
