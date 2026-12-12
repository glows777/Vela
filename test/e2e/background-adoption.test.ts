import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

setDefaultTimeout(30_000)
afterAll(cleanupTestVelas, 30_000)

type TestVela = ReturnType<typeof createTestVela>

// A real shell can exit only after the test observes its foreground or background state.
const waitForRelease = 'while [ ! -f release-job ]; do sleep 0.02; done'
const releaseJob = (t: TestVela) => t.writeFile('release-job', '')

async function until(
  check: () => boolean | Promise<boolean>,
  what = 'condition',
) {
  const deadline = performance.now() + 10_000
  while (!(await check())) {
    if (performance.now() > deadline)
      throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/** What a user's keypress does while a run is in progress: promote foreground once the call has output. */
async function detachWhenRunning(t: TestVela, toolCallId?: string) {
  await until(
    () =>
      t.deltas.some(
        (delta) =>
          delta.type === 'tool_output_delta' &&
          (toolCallId === undefined || delta.toolCallId === toolCallId),
      ),
    'the running call to produce output',
  )
  return t.runtime.jobs.promoteForeground(t.sessionId, toolCallId)
}

test.concurrent('a running bash call moves to the background: the call returns at once, a later turn works, and the exit is its own turn', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', {
        command: `seq 1 20000; echo TAIL_READY; ${waitForRelease}; echo END`,
      }),
      () => fauxText('Kept working while it runs.'),
      (request) => {
        expect(request.lastUserText).toStartWith(
          'Background command bg-1 finished with exit code 0.',
        )
        return fauxText('The command finished.')
      },
    ],
  })
  const running = t.run('count the lines')
  await until(
    () =>
      t.deltas.some(
        (d) => d.type === 'tool_output_delta' && d.delta.includes('TAIL_READY'),
      ),
    'the command to finish printing its tail',
  )
  expect(await detachWhenRunning(t, 'faux-call-1-1')).toEqual(['bg-1'])
  await running
  // The call settled with the synthetic result: the id, the tail so far, no promised log path.
  const moved = t.model.calls[1]!.toolResults[0]!.output
  expect(moved).toContain(
    'Command was manually moved to the background with ID: bg-1.',
  )
  expect(moved).toContain(
    'You will be notified when it completes; do not poll the file or start a second copy.',
  )
  expect(moved).toContain('20000')
  expect(moved).not.toContain('Full output')
  expect(t.model.calls[0]!.tools).toContain('bash')
  // The turn continued while the command ran, and the history says it is still owed.
  expect(t.model.calls[1]!.toolResults[0]!.output).not.toContain('END')
  const { openDatabase } = await import('../../packages/vela/src/db/index.ts')
  const db = openDatabase({
    path: `${t.dataDir}/vela.db`,
    readonly: true,
  })
  try {
    const row = db.get<{ status: string; details_json: string | null }>(
      'SELECT status, details_json FROM vela_tool_calls ORDER BY created_at DESC LIMIT 1',
    )
    expect(row?.status).toBe('completed')
    expect(row?.details_json).toContain('bg-1')
  } finally {
    db.close()
  }
  // The exit is its own turn, carrying the output and the environment's spill file.
  releaseJob(t)
  await until(() => t.model.calls.length === 3, 'the exit turn')
  await t.runtime.waitForIdle(t.sessionId)
  const delivery = t.model.calls[2]!.lastUserText
  expect(delivery).toContain('\n19000\n')
  expect(delivery).not.toContain('\n2\n')
  const full = /Full output: (\S+)/.exec(delivery)![1]!
  expect(full).toStartWith(
    join(t.dataDir, 'sessions', t.sessionId, 'tool-results'),
  )
  const log = await Bun.file(full).text()
  expect(log).toStartWith('1\n')
  expect(log).toEndWith('END\n')
})

test.concurrent('moving one call by its tool-call id leaves the other running; moving all takes both', async () => {
  const t = createTestVela({
    responses: [
      [
        fauxToolCall('bash', { command: `echo FIRST; ${waitForRelease}` }),
        fauxToolCall('bash', { command: `echo SECOND; ${waitForRelease}` }),
      ],
      fauxText('Moved one.'),
      (request) => fauxText(request.lastUserText),
      (request) => fauxText(request.lastUserText),
    ],
    allowPendingResponses: true,
  })
  const running = t.run('start two checks')
  await until(
    () =>
      new Set(
        t.deltas.flatMap((d) =>
          d.type === 'tool_output_delta' ? [d.toolCallId] : [],
        ),
      ).size === 2,
    'both calls to produce output',
  )
  expect(
    await t.runtime.jobs.promoteForeground(t.sessionId, 'faux-call-1-1'),
  ).toEqual(['bg-1'])
  // The second call stays in the foreground until it too is moved.
  expect(t.model.calls).toHaveLength(1)
  expect(await t.runtime.jobs.promoteForeground(t.sessionId)).toEqual(['bg-2'])
  await running
  releaseJob(t)
  await until(
    () =>
      t.messages.some(
        (message) =>
          typeof message.content === 'string' &&
          message.content.includes('Background command bg-1'),
      ) &&
      t.messages.some(
        (message) =>
          typeof message.content === 'string' &&
          message.content.includes('Background command bg-2'),
      ),
    'both exits to arrive',
  )
  await t.runtime.waitForIdle(t.sessionId)
  const results = t.model.calls[1]!.toolResults
  expect(
    results.find((result) => result.toolCallId === 'faux-call-1-1')!.output,
  ).toContain('manually moved to the background with ID: bg-1')
  // The second one was moved by the call without an id; its output came along.
  expect(
    results.find((result) => result.toolCallId === 'faux-call-1-2')!.output,
  ).toContain('manually moved to the background with ID: bg-2')
  expect(
    results.find((result) => result.toolCallId === 'faux-call-1-2')!.output,
  ).toContain('SECOND')
})

test.concurrent('an unknown tool-call id names the calls that are running', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: `echo STARTED; ${waitForRelease}` }),
      fauxText('Done.'),
    ],
    allowPendingResponses: true,
  })
  const running = t.run('start the check')
  await until(
    () => t.deltas.some((d) => d.type === 'tool_output_delta'),
    'the call to produce output',
  )
  // An unknown id is an error that names what is running, and changes nothing.
  await expect(
    t.runtime.jobs.promoteForeground(t.sessionId, 'faux-call-9-9'),
  ).rejects.toThrow(
    'No running bash call with tool call ID faux-call-9-9. Running: faux-call-1-1',
  )
  expect(
    await t.runtime.jobs.promoteForeground(t.sessionId, 'faux-call-1-1'),
  ).toEqual(['bg-1'])
  await running
  releaseJob(t)
})

test.concurrent('an aborted run keeps a moved job; closing the session stops it without delivering', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', {
        command: `echo STARTED; ${waitForRelease}; echo LATE > late.txt`,
      }),
      fauxText('It keeps running.'),
      fauxHang('Thinking...'),
      fauxText('Delivered.'),
      fauxToolCall('bash', {
        command: 'sleep 10; echo NEVER > never.txt',
        run_in_background: true,
      }),
      fauxText('Started second.'),
    ],
    allowPendingResponses: true,
  })
  const running = t.run('start the check')
  expect(await detachWhenRunning(t)).toEqual(['bg-1'])
  await running
  // Stopping a subsequent run by expectedRunId preserves jobs owned by earlier runs.
  const hung = t.run('follow-up that hangs')
  await until(
    () => t.streamedText().includes('Thinking...'),
    'the follow-up run to stream',
  )
  const secondRunId = t.eventsOf('run_started').at(-1)!.runId
  await t.runtime.stop(t.sessionId, 'interrupt', { expectedRunId: secondRunId })
  await hung
  releaseJob(t)
  await until(() => existsSync(t.path('late.txt')), 'the job to reach its end')
  await until(
    () => JSON.stringify(t.messages).includes('late.txt'),
    'the exit delivery',
  )
  await t.runtime.waitForIdle(t.sessionId)
  await t.run('start second job')
  // Deleting/closing the session stops what is left, and that exit is not delivered.
  const calls = t.model.calls.length
  await t.runtime.sessions.delete(t.sessionId)
  await Bun.sleep(100)
  expect(calls).toBe(t.model.calls.length)
  expect(existsSync(t.path('never.txt'))).toBe(false)
})

test.concurrent('a moved job and a declared job answer background_output the same way and stop without delivering', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: `echo MOVED; ${waitForRelease}` }),
      fauxText('Moved it.'),
      fauxToolCall('bash', {
        command: 'echo DECLARED; sleep 30',
        run_in_background: true,
      }),
      fauxText('Declared it.'),
      fauxToolCall('background_output', { id: 'bg-1' }),
      fauxText('Read it.'),
      fauxToolCall('background_output', { id: 'bg-2' }),
      fauxText('Read the declared one.'),
      fauxToolCall('background_stop', { id: 'bg-1' }),
      fauxText('Stopped the moved one.'),
    ],
    allowPendingResponses: true,
  })
  const running = t.run('start the moved check')
  expect(await detachWhenRunning(t)).toEqual(['bg-1'])
  await running
  await t.run('start a declared check')
  // The declared job's first output needs the shell to start, which is real here.
  await until(async () => {
    const tasks = await t.runtime.jobs.list(t.sessionId)
    return Boolean(
      tasks
        .find((task) => task.snapshot.id === 'bg-2')
        ?.snapshot.output.includes('DECLARED'),
    )
  }, 'the declared job to print')
  await t.run('read the moved job')
  const moved = t.model.calls.at(-1)!.toolResults[0]!.output
  expect(moved).toStartWith('bg-1 (')
  expect(moved).toContain('MOVED')
  await t.run('read the declared job')
  const declared = t.model.calls.at(-1)!.toolResults[0]!.output
  expect(declared).toStartWith('bg-2 (')
  expect(declared).toContain('DECLARED')
  await t.run('stop the moved job')
  const stopped = t.model.calls.at(-1)!.toolResults[0]!.output
  expect(stopped).toContain('bg-1 (stopped)')
  // A stop hands the tail to the caller, so it never starts a delivery turn of its own.
  await Bun.sleep(100)
  expect(
    t.model.calls.some((call) =>
      call.lastUserText.startsWith('Background command bg-1'),
    ),
  ).toBe(false)
})

test.concurrent('a detached shell command records the current session location after a background controller is reused', async () => {
  const t = createTestVela({
    responses: [fauxText('finished')],
    allowPendingResponses: true,
  })
  await t.ready()
  const sessions = t.runtime.sessions
  await sessions.runCommand(t.sessionId, '/tasks')
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    const location = { environment: 'local', cwd: t.agentDir }
    db.run(
      'UPDATE sessions SET location_json=? WHERE id=?',
      JSON.stringify(location),
      t.sessionId,
    )
    const command = sessions.execBash(
      t.sessionId,
      `echo STARTED; ${waitForRelease}`,
    )
    await until(() =>
      t.deltas.some(
        (d) => d.type === 'bash_output_delta' && d.delta.includes('STARTED'),
      ),
    )
    await t.runtime.jobs.promoteForeground(t.sessionId)
    expect((await command).backgroundTaskId).toBe('bg-1')
    const job = db.get<{ location_json: string }>(
      'SELECT location_json FROM background_jobs WHERE session_id=?',
      t.sessionId,
    )
    expect(JSON.parse(job!.location_json)).toEqual(location)
    await Bun.write(join(location.cwd, 'release-job'), '')
  } finally {
    db.close()
  }
})

test.concurrent('moving your own `!` command records it as a background command, not a finished one', async () => {
  const t = createTestVela({
    responses: [
      (request) => fauxText(request.lastUserText),
      (request) => fauxText(request.lastUserText),
    ],
    allowPendingResponses: true,
  })
  await t.ready()
  const entries = async () =>
    (await t.runtime.sessions.tree(t.sessionId)).entries
  const script = `echo BASH_STARTED; ${waitForRelease}; echo BASH_DONE`
  const command = t.runtime.sessions.execBash(t.sessionId, script)
  await until(
    async () =>
      (await t.runtime.sessions.inspect(t.sessionId, { includeEntries: false }))
        .isBashRunning,
    'the command to start',
  )
  await until(() =>
    t.deltas.some(
      (d) => d.type === 'bash_output_delta' && d.delta.includes('BASH_STARTED'),
    ),
  )
  expect(await t.runtime.jobs.promoteForeground(t.sessionId)).toEqual(['bg-1'])
  const result = await command
  expect(result.backgroundTaskId).toBe('bg-1')
  expect(result.cancelled).toBe(false)
  expect(result.output).toContain('BASH_STARTED')
  // The session records the move once, and does not also claim a finished command.
  await until(async () =>
    (await entries()).some((entry) => entry.type === 'bash_execution'),
  )
  const saved = (await entries()).filter(
    (entry) => entry.type === 'bash_execution',
  )
  expect(saved).toEqual([
    expect.objectContaining({
      command: script,
      backgroundTaskId: 'bg-1',
      cancelled: false,
    }),
  ])
  expect(saved[0]!.exitCode).toBeUndefined()
  expect(JSON.stringify(saved)).not.toContain('BASH_DONE\n')
  // The model reads it as a background command whose result is still owed.
  await t.run('what happened?')
  expect(JSON.stringify(t.model.calls[0]!.prompt)).toContain(
    'Command moved to the background with ID bg-1; its result will be reported when it exits.',
  )
  // Its exit is delivered like any other job.
  releaseJob(t)
  await until(
    () =>
      t.messages.some(
        (message) =>
          typeof message.content === 'string' &&
          message.content.startsWith('Background command bg-1 finished'),
      ),
    'the exit delivery',
  )
  await t.runtime.waitForIdle(t.sessionId)
})

test.concurrent('an interrupted run keeps a declared job too, and its exit still arrives', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', {
        command: `${waitForRelease}; echo LATE > late.txt`,
        run_in_background: true,
      }),
      fauxText('started'),
      fauxHang('Waiting...'),
      fauxText('The command finished.'),
    ],
    allowPendingResponses: true,
  })
  await t.run('start the check')
  await until(
    async () =>
      (await t.runtime.jobs.list(t.sessionId)).some(
        (j) => j.snapshot.state === 'running',
      ),
    'the job to be tracked',
  )
  const hung = t.run('follow-up')
  await until(
    () => t.streamedText().includes('Waiting...'),
    'the follow-up run to stream',
  )
  const secondRunId = t.eventsOf('run_started').at(-1)!.runId
  await t.runtime.stop(t.sessionId, 'interrupt', { expectedRunId: secondRunId })
  await hung
  // Stopping that follow-up run does not cancel the earlier background job; only close and shutdown stop it.
  releaseJob(t)
  await until(() => existsSync(t.path('late.txt')), 'the job to reach its end')
  await until(
    () => t.model.calls.length === 4,
    'the exit turn the abort did not cancel',
  )
  await t.runtime.waitForIdle(t.sessionId)
  expect(t.model.calls[3]!.lastUserText).toStartWith(
    'Background command bg-1 finished with exit code 0.',
  )
})

test.concurrent('two overlapping requests never move the same call twice', async () => {
  const t = createTestVela({
    responses: [
      [
        fauxToolCall('bash', { command: `echo FIRST; ${waitForRelease}` }),
        fauxToolCall('bash', { command: `echo SECOND; ${waitForRelease}` }),
      ],
      (request) => fauxText(request.lastUserText),
      (request) => fauxText(request.lastUserText),
      (request) => fauxText(request.lastUserText),
    ],
    allowPendingResponses: true,
  })
  const running = t.run('start two checks')
  await until(
    () =>
      new Set(
        t.deltas.flatMap((d) =>
          d.type === 'tool_output_delta' ? [d.toolCallId] : [],
        ),
      ).size === 2,
    'both calls to produce output',
  )
  const all = t.runtime.jobs.promoteForeground(t.sessionId)
  const targeted = t.runtime.jobs.promoteForeground(
    t.sessionId,
    'faux-call-1-2',
  )
  const results = await Promise.allSettled([targeted, all])
  const ids = results.flatMap((result) =>
    result.status === 'fulfilled' ? result.value : [],
  )
  // Two processes, so two jobs: a second claim on the same call would make a third id.
  expect(ids.slice().sort()).toEqual(['bg-1', 'bg-2'])
  expect(new Set(ids).size).toBe(2)
  await running
  releaseJob(t)
  await until(
    () =>
      ['bg-1', 'bg-2'].every((id) =>
        t.messages.some(
          (message) =>
            typeof message.content === 'string' &&
            message.content.includes(`Background command ${id}`),
        ),
      ),
    'one exit per job',
  )
  await t.runtime.waitForIdle(t.sessionId)
  await t.refreshMessages()
  // Each job delivered once, so no process was handed over twice.
  expect(
    t.messages.filter(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('Background command bg-1'),
    ),
  ).toHaveLength(1)
  expect(
    t.messages.filter(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('Background command bg-2'),
    ),
  ).toHaveLength(1)
})

test.concurrent('a `!!` command stays in the foreground, so its output never reaches the model', async () => {
  const t = createTestVela({
    responses: [(request) => fauxText(request.lastUserText)],
  })
  await t.ready()
  const command = t.runtime.sessions.execBash(
    t.sessionId,
    `echo SECRET; ${waitForRelease}`,
    { excludeFromContext: true },
  )
  await until(
    async () =>
      (await t.runtime.sessions.inspect(t.sessionId, { includeEntries: false }))
        .isBashRunning,
    'the command to start',
  )
  await until(() =>
    t.deltas.some(
      (d) => d.type === 'bash_output_delta' && d.delta.includes('SECRET'),
    ),
  )
  // Moving everything skips it: a job's exit is delivered to the model, which `!!` promised not to do.
  expect(await t.runtime.jobs.promoteForeground(t.sessionId)).toEqual([])
  releaseJob(t)
  expect(await command).toMatchObject({ cancelled: false, exitCode: 0 })
  await t.run('hello')
  // No job was created, so no exit turn; the exclusion keeps the output out of the context.
  expect(t.model.calls).toHaveLength(1)
  expect(JSON.stringify(t.messages)).not.toContain('SECRET')
})

test.concurrent('moving everything leaves a `!!` behind and takes the model call beside it', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: `echo CALL; ${waitForRelease}` }),
      fauxText('moved'),
      fauxText('finished'),
    ],
    allowPendingResponses: true,
  })
  await t.ready()
  const own = t.runtime.sessions.execBash(
    t.sessionId,
    `echo SECRET; ${waitForRelease}`,
    { excludeFromContext: true },
  )
  await until(() =>
    t.deltas.some(
      (d) => d.type === 'bash_output_delta' && d.delta.includes('SECRET'),
    ),
  )
  const running = t.run('start the check')
  await until(
    () => t.deltas.some((d) => d.type === 'tool_output_delta'),
    'the tool call to produce output',
  )
  // Only the model-issued call moves; the user's excluded command keeps its own result.
  expect(await t.runtime.jobs.promoteForeground(t.sessionId)).toEqual(['bg-1'])
  await running
  releaseJob(t)
  expect(await own).toMatchObject({ cancelled: false, exitCode: 0 })
  await until(
    () => JSON.stringify(t.messages).includes('Background command bg-1'),
    'the moved job exit',
  )
  await t.runtime.waitForIdle(t.sessionId)
  expect(t.model.calls[1]!.toolResults[0]!.output).toContain(
    'Command was manually moved to the background with ID: bg-1.',
  )
  expect(JSON.stringify(t.messages)).not.toContain('SECRET')
})

test.concurrent('cancelling a `!` command while `session_start` is suspended returns at once', async () => {
  // The hook holds the command inside the startup it is waiting on; only the hook entering is not
  // enough, so it signals that and stays suspended like a slow extension would.
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const t = createTestVela({
    responses: [(request) => fauxText(request.lastUserText)],
    extensions: [
      function slowStart(api) {
        api.on('session_start', async () => {
          entered.resolve()
          await release.promise
        })
      },
    ],
    allowPendingResponses: true,
  })
  await t.ready()
  const command = t.runtime.sessions.execBash(
    t.sessionId,
    'echo LATE > late.txt',
  )
  await entered.promise
  await Bun.sleep(20)
  await t.runtime.sessions.abortBash(t.sessionId)
  // The hook is still suspended; cancelling must not wait for it.
  const result = await Promise.race([
    command,
    Bun.sleep(1000).then(() => 'hung' as const),
  ])
  expect(result).toMatchObject({ cancelled: true, exitCode: undefined })
  expect(
    (await t.runtime.sessions.inspect(t.sessionId, { includeEntries: false }))
      .isBashRunning,
  ).toBe(false)
  expect(existsSync(t.path('late.txt'))).toBe(false)
  release.resolve()
  // The session's own startup still finishes, so the next command runs normally.
  await t.runtime.jobs.promoteForeground(t.sessionId).catch(() => {})
  expect(
    await t.runtime.sessions.execBash(t.sessionId, 'echo AFTER'),
  ).toMatchObject({
    output: 'AFTER',
    cancelled: false,
  })
})
