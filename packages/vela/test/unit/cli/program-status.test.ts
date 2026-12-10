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
  return { reporter, reports, sessionStatus, runtime }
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

test('a held attach snapshot cannot overwrite a newer run outcome', async () => {
  const { reporter, reports, runtime, sessionStatus } = fakeReporter()
  const snapshot = Promise.withResolvers<typeof sessionStatus>()
  runtime.sessions.status = () => snapshot.promise
  reporter.showSession('current')
  reporter.handleEvent(
    event({ type: 'run_finished', sessionId: 'current', status: 'completed' }),
  )
  snapshot.resolve(sessionStatus)
  await snapshot.promise
  expect(reports).toEqual([{ state: 'done', app: 'vela' }])
})

test('a displayed session reports each transition once and ignores other sessions', async () => {
  const { reporter, reports, sessionStatus } = fakeReporter()
  const handle = (type: string, status?: string, sessionId = 'current') =>
    reporter.handleEvent(event({ type, status, sessionId }))
  reporter.showSession('current')
  await Promise.resolve()
  handle('run_started', undefined, 'other')
  handle('approval_requested', undefined, 'other')
  handle('run_started')
  handle('approval_requested')
  handle('run_finished', 'waiting_human')
  handle('approval_resolved')
  handle('run_started')
  handle('run_finished', 'completed')
  reporter.showSession('new')
  await Promise.resolve()
  sessionStatus.activeRunId = 'in-flight'
  reporter.showSession('current')
  await Promise.resolve()
  handle('run_finished', 'stopped')
  handle('run_finished', 'failed')
  reporter.stop()
  expect(reports.map(({ state }) => state)).toEqual([
    'idle',
    'working',
    'blocked',
    'working',
    'done',
    'idle',
    'working',
    'idle',
    'error',
    'clear',
  ])
})

test('exiting before reporting does not clear the pane', () => {
  const fake = fakeReporter()
  fake.reporter.start()
  fake.reporter.stop()
  expect(fake.reports).toEqual([])
})
