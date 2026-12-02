import { expect, test } from 'bun:test'
import type { ProgramStatus, TuiAltScreen } from '@earendil-works/pi-tui'
import { TerminalProgramStatus } from '../../../src/cli/tui/program-status.ts'
import type { RuntimeEvent } from '../../../src/runtime/events.ts'
import type { VelaRuntime } from '../../../src/runtime-sdk-types.ts'

function fakeReporter() {
  const reports: ProgramStatus[] = []
  const terminal = {
    setProgramStatus(status: ProgramStatus) {
      reports.push(status)
    },
  }
  const sessionStatus = {
    pendingApprovals: 0,
    activeRunId: undefined as string | undefined,
    session: { state: 'idle' },
  }
  const runtime = {
    sessions: { status: async () => sessionStatus },
  }
  const reporter = new TerminalProgramStatus(
    { terminal } as unknown as TuiAltScreen,
    runtime as unknown as VelaRuntime,
  )
  return { reporter, reports, sessionStatus }
}

const event = (value: Record<string, unknown>) => value as RuntimeEvent

test('the displayed session seeds its state and follows run events', async () => {
  const fake = fakeReporter()
  fake.reporter.start()
  fake.reporter.showSession('session-a')
  await Bun.sleep(0)

  expect(fake.reports).toEqual([{ state: 'idle', app: 'vela' }])

  fake.reporter.handleEvent(
    event({ type: 'run_started', sessionId: 'session-a' }),
  )
  expect(fake.reports.at(-1)).toEqual({ state: 'working', app: 'vela' })

  fake.reporter.handleEvent(
    event({
      type: 'run_finished',
      sessionId: 'session-a',
      status: 'completed',
    }),
  )
  expect(fake.reports.at(-1)).toEqual({ state: 'done', app: 'vela' })

  fake.reporter.handleEvent(
    event({ type: 'run_started', sessionId: 'session-b' }),
  )
  expect(fake.reports.at(-1)).toEqual({ state: 'done', app: 'vela' })

  fake.reporter.stop()
  expect(fake.reports.at(-1)).toEqual({ state: 'clear' })
})

test('a waiting session seeds as blocked', async () => {
  const fake = fakeReporter()
  fake.reporter.start()
  fake.sessionStatus.pendingApprovals = 1
  fake.sessionStatus.session.state = 'waiting_human'
  fake.reporter.showSession('session-a')
  await Bun.sleep(0)

  expect(fake.reports).toEqual([{ state: 'blocked', app: 'vela' }])
  fake.reporter.stop()
})

test('exiting before reporting does not clear the pane', () => {
  const fake = fakeReporter()
  fake.reporter.start()
  fake.reporter.stop()
  expect(fake.reports).toEqual([])
})
