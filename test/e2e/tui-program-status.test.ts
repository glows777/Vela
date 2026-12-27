import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from 'bun:test'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  connectRuntime,
  DAEMON_PROTOCOL_VERSION,
  getDaemonStatus,
  startDaemonServer,
  stopDaemon,
} from '../../packages/vela/src/daemon/index.ts'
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
  await stopDaemon({
    agentDir: join(sandbox.path, 'data'),
    hostEnv: {},
    timeoutMs: 3000,
  })
  const failed = panes.find((result) => result.status === 'rejected')
  if (failed) throw failed.reason
  sandbox.cleanup()
})

function enableQuestions() {
  return Bun.write(
    join(sandbox.path, 'data/config.json'),
    JSON.stringify({ extensions: ['builtin:collaboration'] }),
  )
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

test.skipIf(process.platform === 'win32')(
  'OSC 7501 replies split across PTY writes preserve keys on both sides of the reply',
  async () => {
    const model = await startBashFixture()
    const pane = launch(['--session', 'status-handshake'], '')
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
    expect(model.calls[0]?.lastUserText).toBe('test bash')
  },
)

async function startBashFixture() {
  const model = createFauxModel({
    responses: [
      fauxToolCall('bash', { command: 'echo Hello from bash!' }),
      (request) => fauxText(String(request.toolResults[0]?.output)),
    ],
  })
  const daemon = await startDaemonServer({
    agentDir: join(sandbox.path, 'data'),
    hostEnv: { PATH: process.env.PATH },
    registerSignalHandlers: false,
    defaultModel: model,
  })
  closePanes.push(() => daemon.close())
  return model
}

async function openPane(id: string, model = '', preload?: string) {
  const pane = launch(['--session', id], model, preload)
  await pane.waitFor(QUERY)
  pane.write('\x1b]7501;?\x07')
  await pane.waitFor(report('idle'))
  return pane
}

async function startExternalDefault() {
  const agentDir = join(sandbox.path, 'data')
  const marker = join(sandbox.path, 'launched')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      defaultDriver: 'custom-ext',
    }),
  )
  const daemon = await startDaemonServer({
    agentDir,
    hostEnv: { VELA_OFFLINE: '1' },
    registerSignalHandlers: false,
    defaultModel: createFauxModel({
      responses: [fauxText('Standalone answer')],
    }),
  })
  daemon.runtime.registerDriver({
    name: 'custom-ext',
    capabilities: {
      approval: false,
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
    },
    runTurn: async () => {
      writeFileSync(marker, 'launched')
      return { status: 'completed' }
    },
  })
  closePanes.push(() => daemon.close())
  return { runtime: daemon.runtime, marker }
}

test.skipIf(process.platform === 'win32')(
  'TUI new, clone and fork stay standalone with an external owner default',
  async () => {
    const { runtime, marker } = await startExternalDefault()
    const pane = await openPane('first')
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
    const sessions = await runtime.sessions.list()
    expect(sessions).toHaveLength(4)
    for (const session of sessions)
      expect(session).toMatchObject({
        driver: 'vela',
        projectId: null,
        kind: 'chat',
      })
    expect(sessions.filter((s) => s.parentSessionId)).toHaveLength(2)
    expect(existsSync(marker)).toBe(false)
  },
)

test.skipIf(process.platform === 'win32')(
  'TUI rejects blank channel and external sessions before configuration',
  async () => {
    const { runtime, marker } = await startExternalDefault()
    await runtime.sessions.create({ id: 'external' })
    await runtime.sessions.create({ id: 'bound', driver: 'vela' })
    await runtime.bindings.upsert({
      sessionId: 'bound',
      channel: 'fixture',
      kind: 'direct',
      externalId: 'dm',
    })
    const configure = spyOn(runtime.sessions, 'configure')
    for (const id of ['external', 'bound']) {
      const pane = launch(['--session', id, 'hello'])
      await pane.waitFor(`Session ${id} is unavailable in the CLI`)
      expect(await pane.exited).toBe(1)
    }
    expect(configure).not.toHaveBeenCalled()
    expect(existsSync(marker)).toBe(false)
  },
)

test.skipIf(process.platform === 'win32')(
  'an SDK driver change while editing or admitting a CLI prompt cannot launch an agent',
  async () => {
    const { runtime, marker } = await startExternalDefault()
    const id = 'changed'
    const pane = await openPane(id)
    await runtime.sessions.setDriver(id, 'custom-ext')
    pane.write('!echo should-not-run\r')
    await pane.waitFor('is unavailable in the CLI')
    expect((await runtime.sessions.get(id))?.hasStoredEntries).toBe(false)
    await runtime.sessions.setDriver(id, 'vela')
    const prompt = runtime.prompt
    const submitted = spyOn(runtime, 'prompt').mockImplementationOnce(
      async (target, input) => {
        await runtime.sessions.setDriver(target, 'custom-ext')
        return prompt(target, input)
      },
    )
    const from = pane.output().length
    pane.write('Do not send to custom-ext\r')
    await pane.waitFor('is unavailable in the CLI', from)
    expect(submitted).toHaveBeenCalledTimes(1)
    expect((await runtime.sessions.get(id))?.hasStoredEntries).toBe(false)
    expect(
      (await runtime.events.list({ sessionId: id })).some(
        (e) => e.type === 'run_started',
      ),
    ).toBe(false)
    expect(existsSync(marker)).toBe(false)
  },
)

async function resumePane(pane: ReturnType<typeof launch>, id: string) {
  const from = pane.output().length
  pane.write('/resume\r')
  await pane.waitFor(`${id} ·`, from)
  pane.write('\r')
  await pane.waitFor(` · session ${id}`, from)
  return from
}

test.skipIf(process.platform === 'win32')(
  'each pane reports its displayed session, including a resumed wait and its outcome',
  async () => {
    await enableQuestions()
    const daemon = await startDaemonServer({
      agentDir: join(sandbox.path, 'data'),
      hostEnv: { PATH: process.env.PATH, VELA_OFFLINE: '1' },
      registerSignalHandlers: false,
      defaultModel: createFauxModel({
        responses: [
          fauxToolCall('wait_for_input', { reason: 'Choose a color' }),
          fauxText('Which color?'),
          fauxText('Color saved'),
          fauxHang('Holding the run'),
          fauxError('400 Requested fixture failure'),
        ],
      }),
    })
    try {
      for (const id of ['status-a', 'status-b']) {
        await daemon.runtime.sessions.create({
          id,
          location: { environment: 'local', cwd: sandbox.path },
        })
      }
      const paneA = await openPane('status-a')
      const paneB = await openPane('status-b')
      paneB.write('Ask for a color\r')
      await paneB.waitFor('[Waiting for input] Choose a color')
      await paneB.waitFor(report('blocked'))
      expect(paneB.output().split(report('blocked'))).toHaveLength(2)
      expect(paneA.output()).not.toContain(report('working'))
      expect(paneA.output()).not.toContain(report('blocked'))

      let from = await resumePane(paneA, 'status-b')
      await paneA.waitFor(report('blocked'), from)
      paneB.write('Blue\r')
      await paneA.waitFor(report('working'), from)
      await paneA.waitFor(report('done'), from)

      from = paneA.output().length
      paneA.write('/new\r')
      await paneA.waitFor(report('idle'), from)
      paneB.write('Start a long turn\r')
      await paneB.waitFor('Holding the run')
      from = await resumePane(paneA, 'status-b')
      await paneA.waitFor(report('working'), from)
      from = paneA.output().length
      paneB.write('\x1b')
      await paneA.waitFor(report('idle'), from)
      paneB.write('Fail the next turn\r')
      await paneA.waitFor(report('error'), from)
      paneA.terminate()
      await paneA.waitFor(report('clear'), from)
      expect(await paneA.exited).toBe(0)
    } finally {
      await daemon.close()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'unsupported interactive, print and JSON terminals emit no status reports',
  async () => {
    const model = await startBashFixture()
    const pane = launch([], '')
    await pane.waitFor(QUERY)
    await pane.waitFor('faux/faux')
    pane.write('test bash\r')
    await pane.waitFor('Hello from bash!')
    pane.write('\x04')
    expect(await pane.exited).toBe(0)
    expect(pane.output()).not.toContain('\x1b]7501;state=')

    model.push(fauxText('Hello from bash!'), fauxText('Hello from bash!'))
    const print = launch(['-p', 'test bash'], '')
    const json = launch(['--mode', 'json', 'test bash'], '')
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
  'a restarted daemon restores the same TUI, its draft and its model override',
  async () => {
    const options = {
      agentDir: join(sandbox.path, 'data'),
      hostEnv: { PATH: process.env.PATH },
      registerSignalHandlers: false,
    }
    const first = await startDaemonServer(options)
    const pane = launch(
      ['--session', 'restart-draft', '--thinking', 'low', '--tools', 'read'],
      `faux:${resolve(import.meta.dir, '../fixtures/scenarios/read-file.json')}`,
    )
    await pane.waitFor('faux/faux')
    pane.write('/thinking high\r')
    await pane.waitFor('faux/faux · high')
    pane.write('read notes.txt')
    await pane.waitFor('read notes.txt')
    await first.close()
    await pane.waitFor('Disconnected from Vela daemon')
    pane.write('\r')
    const second = await startDaemonServer({ ...options, appVersion: '0.12.1' })
    try {
      await pane.waitFor('Reconnected to Vela daemon')
      const restored = await second.runtime.sessions.inspect('restart-draft')
      expect(restored.modelInfo?.id).toBe('faux')
      expect(restored.thinkingLevel).toBe('high')
      expect(restored.activeTools).toEqual(['read'])
      expect(
        (
          await second.runtime.events.list({ sessionId: 'restart-draft' })
        ).filter((e) => e.type === 'run_started'),
      ).toHaveLength(0)
      pane.write('\r')
      await pane.waitFor('read 1 file')
      const history = await second.runtime.sessions.messages({
        sessionId: 'restart-draft',
      })
      expect(
        history.messages
          .filter((message) => message.role === 'user')
          .map((message) => message.text),
      ).toEqual(['read notes.txt'])
    } finally {
      await second.close()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'a pane catches up a completed reply and can stop the current run',
  async () => {
    const id = 'active-reconnect'
    const options = {
      agentDir: join(sandbox.path, 'data'),
      hostEnv: {},
      registerSignalHandlers: false,
      defaultModel: createFauxModel({
        responses: [
          fauxText('Reply committed offline'),
          fauxHang('Waiting for interrupt'),
        ],
      }),
    }
    const first = await startDaemonServer(options)
    // Advance only the abortable backoff in this PTY. All socket attempts and replay use the real daemon.
    const preload = join(sandbox.path, 'short-reconnect.ts')
    await Bun.write(
      preload,
      `
      import { mock } from 'bun:test'
      import * as timers from 'node:timers/promises'
      const delay = timers.setTimeout
      mock.module('node:timers/promises', () => ({ ...timers,
        setTimeout: (ms, value, options) => delay(options?.signal ? 0 : ms, value, options),
      }))
    `,
    )
    const pane = await openPane(id, '', preload)
    await first.close()
    await pane.waitFor('Could not reconnect:')
    const second = await startDaemonServer({ ...options, appVersion: '99.0.0' })
    try {
      await second.runtime.prompt(id, { text: 'Finish while offline' })
      await second.runtime.waitForIdle(id)
      const streaming = Promise.withResolvers<void>()
      const off = second.runtime.events.subscribeDeltas(() =>
        streaming.resolve(),
      )
      await second.runtime.prompt(id, { text: 'Keep running' })
      await streaming.promise
      off()
      const from = pane.output().length
      pane.write('/reconnect\r')
      await pane.waitFor('Reconnected to Vela daemon', from)
      await pane.waitFor('Reply committed offline', from)
      await pane.waitFor(report('working'), from)
      pane.write('\x1b')
      await pane.waitFor(report('idle'), from)
      await second.runtime.waitForIdle(id)
      expect((await second.runtime.sessions.status(id)).activeRunId).toBeNull()
    } finally {
      await second.close()
    }
  },
)

for (const scenario of ['unaccepted', 'accepted', 'unaccepted attachment']) {
  const accepted = scenario === 'accepted'
  const withImage = scenario === 'unaccepted attachment'
  test.skipIf(process.platform === 'win32')(
    `lost submit reply: ${scenario}`,
    async () => {
      const options = {
        agentDir: join(sandbox.path, 'data'),
        hostEnv: {},
        registerSignalHandlers: false,
        defaultModel: createFauxModel({
          responses: [fauxText('Recovered reply'), fauxText('New draft reply')],
        }),
      }
      const first = await startDaemonServer(options)
      const id = 'lost-submit'
      const received =
        Promise.withResolvers<Parameters<typeof first.runtime.prompt>[1]>()
      const release = Promise.withResolvers<void>()
      const prompt = first.runtime.prompt
      // Hold the acknowledgement at the daemon boundary. A queued input can exist before any transcript entry.
      spyOn(first.runtime, 'prompt').mockImplementationOnce(
        async (sid, input) => {
          const result = accepted
            ? await prompt(sid, { ...input, wake: false })
            : undefined
          received.resolve(input)
          await release.promise
          if (!result) throw new Error('Stopped before accepting input')
          return result
        },
      )
      try {
        const pane = withImage
          ? launch(
              [
                '--session',
                id,
                `@${resolve(import.meta.dir, '../fixtures/images/blue.png')}`,
                'Original submission',
              ],
              '',
            )
          : await openPane(id)
        if (!withImage) pane.write('Original submission\r')
        const input = await received.promise
        if (withImage)
          expect(input.attachments?.[0]?.mimeType).toBe('image/png')
        expect(
          await first.runtime.sessions.messages({ sessionId: id }),
        ).toMatchObject({ messages: [] })
        await first.close()
        await pane.waitFor('Disconnected from Vela daemon')
        if (accepted) pane.write('A newer draft')
        const second = await startDaemonServer(options)
        try {
          await pane.waitFor('Reconnected to Vela daemon')
          if (accepted) await pane.waitFor('Steering: Original submission')
          else await pane.waitFor('Restored it to the editor')
          if (withImage) {
            await pane.waitFor('Reattach the original image')
            expect(
              (await second.runtime.sessions.messages({ sessionId: id }))
                .messages,
            ).toHaveLength(0)
            return
          }
          await second.runtime.waitForIdle(id)
          pane.write('\r')
          await pane.waitFor('Recovered reply')
          await second.runtime.waitForIdle(id)
          const messages = (
            await second.runtime.sessions.messages({ sessionId: id })
          ).messages
          const userText = messages
            .filter((m) => m.role === 'user')
            .map((m) => m.text)
            .join('\n')
          expect(userText.match(/Original submission/g)).toHaveLength(1)
          if (accepted) expect(userText.match(/A newer draft/g)).toHaveLength(1)
        } finally {
          await second.close()
        }
      } finally {
        release.resolve()
        await first.close()
      }
    },
  )
}

test.skipIf(process.platform === 'win32')(
  'an incompatible daemon survives automatic and manual reconnect',
  async () => {
    const options = {
      agentDir: join(sandbox.path, 'data'),
      hostEnv: {},
      registerSignalHandlers: false,
    }
    const first = await startDaemonServer(options)
    const pane = launch(['--session', 'version-check'])
    await pane.waitFor('mock/mock-model')
    await first.close()
    const second = await startDaemonServer({
      ...options,
      protocolVersion: DAEMON_PROTOCOL_VERSION + 1,
    })
    try {
      await pane.waitFor('vela --session version-check')
      const from = pane.output().length
      pane.write('/reconnect\r')
      await pane.waitFor('version mismatch', from)
      expect((await getDaemonStatus(options)).protocolVersion).toBe(
        second.hello.protocolVersion,
      )
    } finally {
      await second.close()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'daemon disconnect reports error and permits the /quit already in the editor',
  async () => {
    const daemon = await startDaemonServer({
      agentDir: join(sandbox.path, 'data'),
      hostEnv: { PATH: process.env.PATH, VELA_OFFLINE: '1' },
      registerSignalHandlers: false,
      defaultModel: createFauxModel({
        responses: [fauxHang('Holding before disconnect')],
      }),
    })
    let closed = false
    try {
      const pane = await openPane('status-disconnect')
      pane.write('Start before disconnect\r')
      await pane.waitFor(report('working'))
      await pane.waitFor('Holding before disconnect')
      pane.write('/quit')
      await pane.waitFor('/quit')
      const from = pane.output().length
      await daemon.close()
      closed = true
      await pane.waitFor('Disconnected from Vela daemon', from)
      await pane.waitFor(report('error'), from)
      pane.write('\r')
      await pane.waitFor(report('clear'), from)
      expect(await pane.exited).toBe(0)
    } finally {
      if (!closed) await daemon.close()
    }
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
    const model = createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', { question: 'First slot?', options }),
        fauxText('First slot?'),
        fauxToolCall('wait_for_input', { question: 'Second slot?', options }),
        fauxText('Second slot?'),
        fauxToolCall('wait_for_input', { question: 'Third slot?', options }),
        fauxText('Third slot?'),
        fauxToolCall('wait_for_input', { question: 'Fourth slot?', options }),
        fauxText('Fourth slot?'),
        fauxToolCall('wait_for_input', { question: 'Last slot?', options }),
        fauxText('Last slot?'),
        fauxToolCall('wait_for_input', { reason: 'How many?' }),
        fauxText('How many?'),
        fauxText('Slots saved'),
      ],
    })
    const daemon = await startDaemonServer({
      agentDir: join(sandbox.path, 'data'),
      hostEnv: { PATH: process.env.PATH, VELA_OFFLINE: '1' },
      registerSignalHandlers: false,
      defaultModel: model,
      enableLark: false,
      enableWebhooks: false,
    })
    try {
      const id = 'slot-picker'
      await daemon.runtime.sessions.create({
        id,
        location: { environment: 'local', cwd: sandbox.path },
      })
      const pane = await openPane(id)
      pane.write('Pick slots\r')
      await pane.waitFor('1. Early (Recommended)')
      await pane.waitFor('2. Late')
      pane.write('9\r')
      await pane.waitFor('Enter a number from 1 to 2')
      const [first] = await daemon.runtime.approvals.list(id)
      expect(first?.summary).toBe('First slot?')
      pane.write('\x1b[B')
      await pane.waitFor('→ 2. Late')
      await pane.waitFor('After noon')
      await daemon.runtime.approvals.resolve({
        approvalId: first!.id,
        decision: 'approved',
        optionId: 'last',
        reason: '  Late afternoon  ',
      })
      await pane.waitFor('[Waiting for input] Second slot?')
      pane.write('\r')
      await pane.waitFor('Check the current question before replying.')
      const [second] = await daemon.runtime.approvals.list(id)
      expect(second?.summary).toBe('Second slot?')
      const moveAt = pane.output().length
      pane.write('\x1b[B')
      await pane.waitFor('→ 2. Late', moveAt)
      pane.write('\r')
      await pane.waitFor('[Waiting for input] Third slot?')
      pane.write('\x1b[A')
      await pane.waitFor('→ Type another answer…')
      pane.write('\r')
      await pane.waitFor('Type your answer and press Enter.')
      pane.write('2\r')
      await pane.waitFor('[Waiting for input] Fourth slot?')
      pane.write('1\r')
      await pane.waitFor('[Waiting for input] Last slot?')
      pane.write('After lunch\r')
      await pane.waitFor('[Waiting for input] How many?')
      const [open] = await daemon.runtime.approvals.list(id)
      await expect(
        daemon.runtime.approvals.resolve({
          approvalId: open!.id,
          decision: 'approved',
          optionId: 'first',
        }),
      ).rejects.toThrow(/option/i)
      pane.write('17\r')
      await pane.waitFor('Slots saved')
      await daemon.runtime.waitForIdle(id)
      const decisions = (
        await daemon.runtime.events.list({ sessionId: id })
      ).filter((e) => e.type === 'approval_resolved')
      expect(decisions.map((e) => [e.reason, e.optionId])).toEqual([
        ['Late afternoon', 'last'],
        ['Late', 'last'],
        ['2', undefined],
        ['Early', 'first'],
        ['After lunch', undefined],
        ['17', undefined],
      ])
    } finally {
      await daemon.close()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'a resumed CLI menu and another daemon client racing to answer produce one continuation',
  async () => {
    await enableQuestions()
    const agentDir = join(sandbox.path, 'data')
    const model = createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', {
          question: 'Pick a route?',
          options: [
            { id: 'n', label: 'North' },
            { id: 's', label: 'South' },
          ],
        }),
        fauxText('Pick a route?'),
        fauxText('Route saved'),
      ],
    })
    const daemon = await startDaemonServer({
      agentDir,
      hostEnv: {},
      defaultModel: model,
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    })
    const client = await connectRuntime({
      agentDir,
      hostEnv: {},
      autoStart: false,
    })
    try {
      const { id } = await client.sessions.create({
        location: { environment: 'local', cwd: sandbox.path },
      })
      await client.prompt(id, { text: 'Choose' })
      await client.waitForIdle(id)
      const [wait] = await client.approvals.list(id)
      const pane = launch(['--session', id], '')
      await pane.waitFor('→ 1. North')
      await pane.waitFor('2. South')
      const draftAt = pane.output().length
      pane.write('1')
      // A trailing cursor move or token count can contain 1. Wait for the
      // typed digit followed by pi-tui's inverse-video editor cursor.
      await pane.waitFor(' 1\x1b[7m \x1b[27m', draftAt)
      pane.write('\r')
      const [rpc] = await Promise.allSettled([
        client.approvals.resolve({
          approvalId: wait!.id,
          decision: 'approved',
          optionId: 's',
        }),
      ])
      await pane.waitFor(
        rpc!.status === 'fulfilled'
          ? 'Check the current question before replying.'
          : 'Selected: North',
      )
      await pane.waitFor('Route saved')
      await client.waitForIdle(id)
      const events = await client.events.list({ sessionId: id })
      const decisions = events.filter((e) => e.type === 'approval_resolved')
      expect(decisions).toHaveLength(1)
      expect(decisions[0]?.optionId).toBe(
        rpc!.status === 'fulfilled' ? 's' : 'n',
      )
      expect(events.filter((e) => e.type === 'run_started')).toHaveLength(2)
      expect(model.calls).toHaveLength(3)
    } finally {
      await client.dispose()
      await daemon.close()
    }
  },
)

test.skipIf(process.platform === 'win32').each(['kept', 'erased'] as const)(
  'Enter binds the correct answer when a numeric draft from before the picker is %s',
  async (draft) => {
    await enableQuestions()
    const question = 'Which route?'
    const ask = fauxToolCall('wait_for_input', {
      question,
      options: [{ id: 'north', label: 'North' }],
    })
    const model = createFauxModel({
      responses: [ask, fauxText(question), fauxText('Route recorded')],
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stream = model.doStream.bind(model)
    model.doStream = async (request) => {
      entered.resolve()
      await release.promise
      return stream(request)
    }
    const daemon = await startDaemonServer({
      agentDir: join(sandbox.path, 'data'),
      hostEnv: {},
      defaultModel: model,
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    })
    try {
      const id = 'numeric-draft'
      const pane = await openPane(id)
      pane.write('Ask me\r')
      await entered.promise
      const from = pane.output().length
      pane.write('1')
      await pane.waitFor('1', from)
      if (draft === 'erased') pane.write('\x7f')
      release.resolve()
      await pane.waitFor('→ 1. North')
      pane.write('\r')
      await pane.waitFor('Route recorded')
      const events = await daemon.runtime.events.list({ sessionId: id })
      expect(
        events
          .filter((e) => e.type === 'approval_resolved')
          .map((e) => [e.reason, e.optionId]),
      ).toEqual(draft === 'erased' ? [['North', 'north']] : [['1', undefined]])
      const ordinaryNumber = model.calls.some(
        (call) => call.lastUserText === '1',
      )
      expect(ordinaryNumber).toBe(draft === 'kept')
      expect(await daemon.runtime.approvals.list(id)).toEqual([])
    } finally {
      release.resolve()
      await daemon.close()
    }
  },
)

test
  .skipIf(process.platform === 'win32')
  .each(['Esc', 'another client'] as const)(
  'a new numeric prompt is ordinary text after %s closes the menu',
  async (closer) => {
    await enableQuestions()
    const question = 'Which route?'
    const model = createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', {
          question,
          options: [{ id: 'north', label: 'North' }],
        }),
        fauxText(question),
        ...(closer === 'another client'
          ? [fauxText('External decision received')]
          : []),
        fauxText('New numeric prompt received'),
      ],
    })
    const daemon = await startDaemonServer({
      agentDir: join(sandbox.path, 'data'),
      hostEnv: {},
      defaultModel: model,
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    })
    try {
      const id = 'closed-menu'
      const pane = await openPane(id)
      pane.write('Ask me\r')
      await pane.waitFor('1. North')
      if (closer === 'Esc') {
        pane.write('\x1b')
        await pane.waitFor('Interrupted')
      } else {
        const [wait] = await daemon.runtime.approvals.list(id)
        await daemon.runtime.approvals.resolve({
          approvalId: wait!.id,
          decision: 'approved',
          optionId: 'north',
        })
        await pane.waitFor('External decision received')
      }
      const text = closer === 'Esc' ? '99' : '1'
      pane.write(`${text}\r`)
      await pane.waitFor('New numeric prompt received')
      expect(model.calls.at(-1)?.lastUserText).toBe(text)
      expect(await daemon.runtime.approvals.list(id)).toEqual([])
    } finally {
      await daemon.close()
    }
  },
)
