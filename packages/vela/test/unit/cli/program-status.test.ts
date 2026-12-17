import { expect, test } from 'bun:test'
import type { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { ProgramStatus, TuiAltScreen } from '@earendil-works/pi-tui'
import { TerminalProgramStatus } from '../../../src/cli/tui/program-status.ts'
import type { VelaLogger } from '../../../src/driver/index.ts'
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

test('writes vela.session label via hc when HC_TERMINAL_ID is set and logs failures', () => {
  const prev = process.env.HC_TERMINAL_ID
  const calls: { cmd: string; args: string[] }[] = []
  const warnings: string[] = []
  const children: EventEmitter[] = []
  const fakeSpawn = ((cmd: string, args: string[]) => {
    calls.push({ cmd, args })
    const child = new EventEmitter()
    children.push(child)
    return child as unknown as ChildProcess
  }) as unknown as typeof spawn
  const logger: VelaLogger = {
    debug: () => {},
    info: () => {},
    warn: (message) => warnings.push(message),
    error: () => {},
  }
  const runtime = {
    sessions: {
      status: async () => ({
        pendingApprovals: 0,
        activeRunId: undefined,
        session: { state: 'idle' },
      }),
    },
  }
  const tui = { terminal: { setProgramStatus: () => {} } }

  try {
    delete process.env.HC_TERMINAL_ID
    const withoutEnv = new TerminalProgramStatus(
      tui as unknown as TuiAltScreen,
      runtime as unknown as VelaRuntime,
      logger,
      fakeSpawn,
    )
    withoutEnv.showSession('sess-none')
    expect(calls).toEqual([])

    process.env.HC_TERMINAL_ID = 't42'
    const withEnv = new TerminalProgramStatus(
      tui as unknown as TuiAltScreen,
      runtime as unknown as VelaRuntime,
      logger,
      fakeSpawn,
    )
    withEnv.showSession('sess-1')
    withEnv.showSession('sess-1')
    withEnv.showSession('sess-2')
    expect(calls).toEqual([
      { cmd: 'hc', args: ['label', 't42', 'vela.session=vela:id:sess-1'] },
      { cmd: 'hc', args: ['label', 't42', 'vela.session=vela:id:sess-2'] },
    ])

    children[0]!.emit('error', new Error('ENOENT'))
    children[1]!.emit('close', 1)
    expect(warnings).toEqual([
      'Failed to label Herdr terminal: ENOENT',
      'hc label exited with code 1',
    ])
  } finally {
    if (prev === undefined) delete process.env.HC_TERMINAL_ID
    else process.env.HC_TERMINAL_ID = prev
  }
})
