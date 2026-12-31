import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  createFauxModel,
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/index.ts'
import { tempDir } from '../support/vela.ts'

const CLI = resolve(import.meta.dir, '../../packages/vela/src/cli/main.ts')
const QUERY = '\x1b]7501;?\x1b\\'
const report = (state: string) =>
  `\x1b]7501;state=${state}${state === 'clear' ? '' : ':app=vela'}\x1b\\`

setDefaultTimeout(45_000)

let sandbox: ReturnType<typeof tempDir>
const closePanes: (() => Promise<void>)[] = []

beforeEach(() => {
  sandbox = tempDir('vela-program-status-')
})

afterEach(async () => {
  const panes = await Promise.allSettled(
    closePanes.splice(0).map((close) => close()),
  )
  const failed = panes.find((result) => result.status === 'rejected')
  if (failed) throw failed.reason
  sandbox.cleanup()
})

function enableQuestions() {
  mkdirSync(join(sandbox.path, 'data'), { recursive: true })
  return Bun.write(
    join(sandbox.path, 'data/config.json'),
    JSON.stringify({ extensions: ['builtin:collaboration'] }),
  )
}

function writeScenario(name: string, responses: unknown[]): string {
  const path = join(sandbox.path, `${name}.json`)
  writeFileSync(path, JSON.stringify({ responses }))
  return `faux:${path}`
}

function readDbEvents(sessionId: string) {
  const db = openDatabase({
    path: join(sandbox.path, 'data', 'vela.db'),
    readonly: true,
  })
  try {
    return db
      .all<{ type: string; payload_json: string }>(
        'SELECT type, payload_json FROM events WHERE session_id = ? ORDER BY seq ASC',
        sessionId,
      )
      .map((row) => ({ type: row.type, ...JSON.parse(row.payload_json) }))
  } finally {
    db.close()
  }
}

function readDbUserMessages(sessionId: string): string[] {
  const db = openDatabase({
    path: join(sandbox.path, 'data', 'vela.db'),
    readonly: true,
  })
  try {
    return db
      .all<{ content_json: string }>(
        "SELECT content_json FROM vela_messages WHERE session_id = ? AND role = 'user' ORDER BY seq ASC",
        sessionId,
      )
      .map((row) => {
        const parsed = JSON.parse(row.content_json) as { content: unknown }
        return typeof parsed.content === 'string'
          ? parsed.content
          : JSON.stringify(parsed.content)
      })
  } finally {
    db.close()
  }
}

function launch(args: string[], model = 'mock', preload?: string) {
  const changes = new EventEmitter()
  const decoder = new TextDecoder()
  let output = ''
  const child = Bun.spawn(
    [
      process.execPath,
      ...(preload ? ['--preload', preload] : []),
      CLI,
      ...args,
    ],
    {
      cwd: sandbox.path,
      env: {
        PATH: process.env.PATH,
        HOME: sandbox.path,
        VELA_TEST_ROOT: sandbox.path,
        TMPDIR: sandbox.path,
        VELA_DIR: join(sandbox.path, 'data'),
        VELA_MODEL: model,
        VELA_OFFLINE: '1',
        TERM: 'xterm-256color',
      },
      terminal: {
        cols: 100,
        rows: 30,
        data(_terminal, data) {
          output += decoder.decode(data, { stream: true })
          changes.emit('output')
        },
      },
    },
  )
  const terminal = child.terminal!
  closePanes.push(async () => {
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
    terminal.close()
  })
  return {
    write: (data: string) => terminal.write(data),
    output: () => output,
    terminate: () => child.kill('SIGTERM'),
    exited: child.exited,
    async waitFor(text: string, from = 0) {
      const signal = AbortSignal.timeout(15_000)
      try {
        while (!output.includes(text, from))
          await once(changes, 'output', { signal })
      } catch (cause) {
        throw new Error(
          `CLI did not write ${JSON.stringify(text)}: ${JSON.stringify(output.slice(-2800))}`,
          { cause },
        )
      }
    },
  }
}

async function openPane(id: string, model: string, preload?: string) {
  const pane = launch(['--session', id], model, preload)
  await pane.waitFor(QUERY)
  pane.write('\x1b]7501;?\x07')
  await pane.waitFor(report('idle'))
  return pane
}

async function resumePane(pane: ReturnType<typeof launch>, id: string) {
  const from = pane.output().length
  pane.write('/resume\r')
  await pane.waitFor(`${id} ·`, from)
  pane.write('\r')
  await pane.waitFor(` · session ${id}`, from)
  return from
}

test.skipIf(process.platform === 'win32')(
  'OSC 7501 replies split across PTY writes preserve keys on both sides of the reply',
  async () => {
    const model = writeScenario('bash', [
      fauxToolCall('bash', { command: 'echo Hello from bash!' }),
      fauxText('Hello from bash!'),
    ])
    const pane = launch(['--session', 'status-handshake'], model)
    await pane.waitFor(QUERY)
    // A late reply still enables reporting after the original one-second probe window.
    await Bun.sleep(1200)
    pane.write('test b\x1b]7501;?:states=idle,working,')
    // Give the PTY a chance to read the first fragment before writing the rest.
    await Bun.sleep(5)
    pane.write('done,blocked,error\x1b\\ash')
    await pane.waitFor(report('idle'))
    pane.write('\r')
    await pane.waitFor('Hello from bash!')
    await pane.waitFor(report('done'))
    pane.write('\x04')
    await pane.waitFor(report('clear'))
    expect(await pane.exited).toBe(0)
    const reports = pane
      .output()
      .split('\x1b]7501;state=')
      .slice(1)
      .map((frame) => frame.split('\x1b\\', 1)[0])
    expect(reports).toEqual([
      'idle:app=vela',
      'working:app=vela',
      'done:app=vela',
      'clear',
    ])
    expect(readDbUserMessages('status-handshake')).toEqual(['test bash'])
  },
)

test.skipIf(process.platform === 'win32')(
  'TUI new, clone and fork stay standalone with an external owner default',
  async () => {
    const agentDir = join(sandbox.path, 'data')
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(agentDir, 'config.json'),
      JSON.stringify({ defaultDriver: 'custom-ext' }),
    )
    const model = writeScenario('standalone', [fauxText('Standalone answer')])
    const pane = await openPane('first', model)
    pane.write('Hello\r')
    await pane.waitFor('Standalone answer')
    await pane.waitFor(report('done'))
    pane.write('/clone\r')
    await pane.waitFor('Cloned to a new session')
    pane.write('/fork\r')
    await pane.waitFor('Fork from before')
    pane.write('\r')
    await pane.waitFor('Forked to a new session')
    pane.write('\x03')
    const from = pane.output().length
    pane.write('/new\r')
    await pane.waitFor(' · session ', from)
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    const db = openDatabase({ path: join(agentDir, 'vela.db'), readonly: true })
    try {
      const sessions = db.all<{
        driver: string
        kind: string
        parent_session_id: string | null
      }>('SELECT driver, kind, parent_session_id FROM sessions')
      expect(sessions).toHaveLength(4)
      for (const session of sessions)
        expect(session).toMatchObject({ driver: 'vela', kind: 'chat' })
      expect(sessions.filter((s) => s.parent_session_id)).toHaveLength(2)
    } finally {
      db.close()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'TUI rejects blank channel and external sessions before configuration',
  async () => {
    const agentDir = join(sandbox.path, 'data')
    const runtime = createRuntime({
      agentDir,
      hostEnv: { VELA_OFFLINE: '1' },
      mcp: false,
      defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
    })
    runtime.registerDriver({
      name: 'custom-ext',
      capabilities: {
        approval: false,
        steer: false,
        recovery: 'turn',
        executionEnv: 'self',
      },
      runTurn: async () => ({ status: 'completed' }),
    })
    try {
      await runtime.ready()
      await runtime.sessions.create({ id: 'external', driver: 'custom-ext' })
      await runtime.sessions.create({ id: 'bound', driver: 'vela' })
      await runtime.bindings.upsert({
        sessionId: 'bound',
        channel: 'fixture',
        kind: 'direct',
        externalId: 'dm',
      })
    } finally {
      await runtime.dispose()
    }
    for (const id of ['external', 'bound']) {
      const pane = launch(['--session', id, 'hello'])
      await pane.waitFor(`Session ${id} is unavailable in the CLI`)
      expect(await pane.exited).toBe(1)
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'TUI reports blocked, working, done, idle, error and clear transitions, including a resumed wait',
  async () => {
    await enableQuestions()
    const agentDir = join(sandbox.path, 'data')
    const runtime = createRuntime({
      agentDir,
      hostEnv: { PATH: process.env.PATH, VELA_OFFLINE: '1' },
      mcp: false,
      defaultModel: createFauxModel({
        responses: [
          fauxToolCall('wait_for_input', { reason: 'Choose a color' }),
          fauxText('Which color?'),
        ],
      }),
    })
    try {
      await runtime.ready()
      for (const id of ['status-a', 'status-b']) {
        await runtime.sessions.create({
          id,
          location: { environment: 'local', cwd: sandbox.path },
        })
      }
      await runtime.prompt('status-b', { text: 'Ask for a color' })
      await runtime.waitForIdle('status-b')
    } finally {
      await runtime.dispose()
    }

    const model = writeScenario('status-transitions', [
      fauxText('Color saved'),
      fauxHang('Holding the run'),
      fauxError('400 Requested fixture failure'),
    ])
    const pane = await openPane('status-a', model)
    expect(pane.output()).not.toContain(report('working'))
    expect(pane.output()).not.toContain(report('blocked'))

    let from = await resumePane(pane, 'status-b')
    await pane.waitFor(report('blocked'), from)
    pane.write('Blue\r')
    await pane.waitFor('Color saved', from)
    await pane.waitFor(report('working'), from)
    await pane.waitFor(report('done'), from)

    from = pane.output().length
    pane.write('Start a long turn\r')
    await pane.waitFor('Holding the run', from)
    await pane.waitFor(report('working'), from)
    from = pane.output().length
    pane.write('\x1b')
    await pane.waitFor(report('idle'), from)
    pane.write('Fail the next turn\r')
    await pane.waitFor(report('error'), from)
    from = pane.output().length
    pane.write('/new\r')
    await pane.waitFor(report('idle'), from)
    pane.terminate()
    await pane.waitFor(report('clear'), from)
    expect(await pane.exited).toBe(0)
  },
)

test.skipIf(process.platform === 'win32')(
  'unsupported interactive, print and JSON terminals emit no status reports',
  async () => {
    const model = writeScenario('unsupported', [
      fauxToolCall('bash', { command: 'echo Hello from bash!' }),
      fauxText('Hello from bash!'),
    ])
    const pane = launch([], model)
    await pane.waitFor(QUERY)
    await pane.waitFor('faux/faux')
    pane.write('test bash\r')
    await pane.waitFor('Hello from bash!')
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    expect(pane.output()).not.toContain('\x1b]7501;state=')

    const printModel = writeScenario('unsupported-print', [
      fauxText('Hello from bash!'),
    ])
    const jsonModel = writeScenario('unsupported-json', [
      fauxText('Hello from bash!'),
    ])
    const print = launch(['-p', 'test bash'], printModel)
    const json = launch(['--mode', 'json', 'test bash'], jsonModel)
    await Promise.all([
      print.waitFor('Hello from bash!'),
      json.waitFor('"type":"run_finished"'),
    ])
    expect(await print.exited).toBe(0)
    expect(print.output()).not.toContain('\x1b]7501;')
    expect(await json.exited).toBe(0)
    expect(json.output()).not.toContain('\x1b]7501;')
  },
)

test.skipIf(process.platform === 'win32')(
  'CLI binds drafts to their question and accepts arrow keys, custom answers and open-ended numbers',
  async () => {
    await enableQuestions()
    const options = [
      { id: 'first', label: 'Early', recommended: true },
      { id: 'last', label: 'Late', description: 'After noon' },
    ]
    const model = writeScenario('slot-picker', [
      fauxToolCall('wait_for_input', { question: 'First slot?', options }),
      fauxText('First slot?'),
      fauxToolCall('wait_for_input', { question: 'Second slot?', options }),
      fauxText('Second slot?'),
      fauxToolCall('wait_for_input', { question: 'Third slot?', options }),
      fauxText('Third slot?'),
      fauxToolCall('wait_for_input', { question: 'Fourth slot?', options }),
      fauxText('Fourth slot?'),
      fauxToolCall('wait_for_input', { reason: 'How many?' }),
      fauxText('How many?'),
      fauxText('Slots saved'),
    ])
    const id = 'slot-picker'
    const pane = await openPane(id, model)
    pane.write('Pick slots\r')
    await pane.waitFor('1. Early (Recommended)')
    await pane.waitFor('2. Late')
    pane.write('9\r')
    await pane.waitFor('Enter a number from 1 to 2')
    const moveAt = pane.output().length
    pane.write('\x1b[B')
    await pane.waitFor('→ 2. Late', moveAt)
    await pane.waitFor('After noon', moveAt)
    pane.write('\r')
    await pane.waitFor('[Waiting for input] Second slot?')
    pane.write('\x1b[A')
    await pane.waitFor('→ Type another answer…')
    pane.write('\r')
    await pane.waitFor('Type your answer and press Enter.')
    pane.write('2\r')
    await pane.waitFor('[Waiting for input] Third slot?')
    pane.write('1\r')
    await pane.waitFor('[Waiting for input] Fourth slot?')
    pane.write('After lunch\r')
    await pane.waitFor('[Waiting for input] How many?')
    pane.write('17\r')
    await pane.waitFor('Slots saved')
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    const decisions = readDbEvents(id).filter(
      (e) => e.type === 'approval_resolved',
    )
    expect(decisions.map((e) => [e.reason, e.optionId])).toEqual([
      ['Late', 'last'],
      ['2', undefined],
      ['Early', 'first'],
      ['After lunch', undefined],
      ['17', undefined],
    ])
  },
)

test.skipIf(process.platform === 'win32')(
  'a resumed CLI session renders the persisted question picker and continues after selection',
  async () => {
    await enableQuestions()
    const agentDir = join(sandbox.path, 'data')
    const runtime = createRuntime({
      agentDir,
      hostEnv: {},
      mcp: false,
      defaultModel: createFauxModel({
        responses: [
          fauxToolCall('wait_for_input', {
            question: 'Pick a route?',
            options: [
              { id: 'n', label: 'North' },
              { id: 's', label: 'South' },
            ],
          }),
          fauxText('Pick a route?'),
        ],
      }),
    })
    let id = ''
    try {
      await runtime.ready()
      id = (
        await runtime.sessions.create({
          location: { environment: 'local', cwd: sandbox.path },
        })
      ).id
      await runtime.prompt(id, { text: 'Choose' })
      await runtime.waitForIdle(id)
    } finally {
      await runtime.dispose()
    }
    const model = writeScenario('resumed-route', [fauxText('Route saved')])
    const pane = launch(['--session', id], model)
    await pane.waitFor('→ 1. North')
    await pane.waitFor('2. South')
    const draftAt = pane.output().length
    pane.write('1')
    await pane.waitFor(' 1\x1b[7m \x1b[27m', draftAt)
    pane.write('\r')
    await pane.waitFor('Selected: North')
    await pane.waitFor('Route saved')
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    const events = readDbEvents(id)
    const decisions = events.filter((e) => e.type === 'approval_resolved')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.optionId).toBe('n')
    expect(events.filter((e) => e.type === 'run_started')).toHaveLength(2)
  },
)

test.skipIf(process.platform === 'win32').each(['kept', 'erased'] as const)(
  'Enter binds the correct answer when a numeric draft from before the picker is %s',
  async (draft) => {
    await enableQuestions()
    const gate = join(sandbox.path, `release-${draft}`)
    const question = 'Which route?'
    const model = writeScenario(`numeric-draft-${draft}`, [
      fauxToolCall('bash', {
        command: `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done`,
      }),
      fauxToolCall('wait_for_input', {
        question,
        options: [{ id: 'north', label: 'North' }],
      }),
      fauxText(question),
      fauxText('Route recorded'),
    ])
    const id = `numeric-draft-${draft}`
    const pane = await openPane(id, model)
    pane.write('Ask me\r')
    await pane.waitFor(report('working'))
    const from = pane.output().length
    pane.write('1')
    await pane.waitFor('1', from)
    if (draft === 'erased') pane.write('\x7f')
    writeFileSync(gate, 'go')
    await pane.waitFor('→ 1. North')
    pane.write('\r')
    await pane.waitFor('Route recorded')
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    const events = readDbEvents(id)
    expect(
      events
        .filter((e) => e.type === 'approval_resolved')
        .map((e) => [e.reason, e.optionId]),
    ).toEqual(draft === 'erased' ? [['North', 'north']] : [['1', undefined]])
  },
)

test.skipIf(process.platform === 'win32')(
  'a new numeric prompt is ordinary text after Esc closes the menu',
  async () => {
    await enableQuestions()
    const question = 'Which route?'
    const model = writeScenario('closed-menu', [
      fauxToolCall('wait_for_input', {
        question,
        options: [{ id: 'north', label: 'North' }],
      }),
      fauxText(question),
      fauxText('New numeric prompt received'),
    ])
    const id = 'closed-menu'
    const pane = await openPane(id, model)
    pane.write('Ask me\r')
    await pane.waitFor('1. North')
    pane.write('\x1b')
    await pane.waitFor('Interrupted')
    pane.write('99\r')
    await pane.waitFor('New numeric prompt received')
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    expect(readDbUserMessages(id).at(-1)).toBe('99')
  },
)
