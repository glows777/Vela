import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type VelaDatabase } from '../../../../src/db/index.ts'
import { createLocalExecutionEnv } from '../../../../src/driver/execution/local.ts'
import type { ExecutionEnv } from '../../../../src/driver/execution/types.ts'
import {
  createRuntimeBackgroundController,
  type RuntimeBackgroundController,
} from '../../../../src/driver/runtime-background.ts'
import { SessionStore } from '../../../../src/driver/session/index.ts'
import {
  backgroundBash,
  environmentBash,
} from '../../../../src/driver/tools/environment-bash.ts'
import {
  OUTPUT_MAX_BYTES as MAX_BYTES,
  OUTPUT_MAX_LINES as MAX_LINES,
  OutputTail,
} from '../../../../src/driver/tools/output-tail.ts'
import { ToolExecutionResult } from '../../../../src/driver/tools/types.ts'
import { fauxText, fauxToolCall } from '../../../../src/testing/core/faux.ts'
import {
  cleanupTestVelas,
  createTestVela,
} from '../../../../src/testing/core/test-vela.ts'

afterEach(cleanupTestVelas)

const roots: string[] = []
const dbs: VelaDatabase[] = []
const controllers: RuntimeBackgroundController[] = []
afterEach(async () => {
  for (const ctrl of controllers.splice(0)) {
    await ctrl.stopAll().catch(() => {})
  }
  for (const db of dbs.splice(0)) {
    if (db.open) db.close()
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

async function until(check: () => boolean, what = 'condition') {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

function directory() {
  const path = mkdtempSync(join(tmpdir(), 'vela-background-'))
  roots.push(path)
  return path
}

/** Creates a RuntimeBackgroundController backed by an in-memory SQLite DB, returning delivered job messages. */
function makeJobs(cwd: string) {
  const db = openDatabase({ path: ':memory:' })
  dbs.push(db)
  new SessionStore('stub', db).ensureSessionRow()
  const wakes: string[] = []
  const jobs = createRuntimeBackgroundController({
    db,
    sessionId: 'stub',
    runId: 'run-1',
    wakeSession: (sid) => wakes.push(sid),
    location: { environment: 'local', cwd },
  })
  controllers.push(jobs)
  const delivered = (): string[] =>
    db
      .all<{ payload_json: string }>(
        `SELECT payload_json FROM inbox_events WHERE session_id = 'stub' AND source = 'job' ORDER BY created_at ASC`,
      )
      .map((row) =>
        String((JSON.parse(row.payload_json) as { text?: string }).text ?? ''),
      )
  return { jobs, cwd, delivered, wakes, db }
}

/** Starts a command the way the bash tool does: the job owns its signal and output sink. */
async function startJob(
  jobs: RuntimeBackgroundController,
  env: ExecutionEnv,
  command: string,
): Promise<string> {
  const { id } = await jobs.adopt({
    command,
    start: ({ onOutput, signal }) => env.exec(command, { onOutput }, signal),
  })
  return id
}

test('the output tail keeps the last 2000 lines and 50KB, and says when it cut', () => {
  const tail = new OutputTail()
  for (let line = 1; line <= MAX_LINES + 10; line++)
    tail.append(`line ${line}\n`)
  const read = tail.read()
  expect(read.truncated).toBe(true)
  const lines = read.text.trimEnd().split('\n')
  expect(lines).toHaveLength(MAX_LINES)
  expect(lines[0]).toBe('line 11')
  expect(lines.at(-1)).toBe(`line ${MAX_LINES + 10}`)

  const bytes = new OutputTail()
  bytes.append('x'.repeat(MAX_BYTES + 100))
  const cut = bytes.read()
  expect(cut.truncated).toBe(true)
  expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(MAX_BYTES)
})

test('a single huge line keeps the tail of its cut end instead of reporting no output', () => {
  const tail = new OutputTail()
  const huge = 'x'.repeat(MAX_BYTES + 100)
  tail.append(`${huge}\n`)
  const read = tail.read()
  expect(read.truncated).toBe(true)
  expect(read.text).toContain('x')
  expect(Buffer.byteLength(read.text)).toBeLessThanOrEqual(MAX_BYTES)
})

test('backgroundBash uses configured shellPath for local sessions and leaves remote environments alone', async () => {
  const root = directory()
  const { jobs } = makeJobs(root)

  const localRes = await backgroundBash(
    'echo "$0"',
    undefined,
    root,
    '/bin/sh',
    { spillDir: join(root, 'results') },
    jobs,
  )
  expect(localRes.execution.backgroundTaskId).toBe('bg-1')
  await until(
    () => jobs.snapshot('bg-1').state === 'exited',
    'local shell job exit',
  )
  expect(jobs.snapshot('bg-1').output.trim()).toBe('/bin/sh')

  const argvs: (string | readonly string[])[] = []
  const remote = {
    ...createLocalExecutionEnv({ cwd: root }),
    id: 'test:remote',
  } as ExecutionEnv
  remote.exec = async (command) => {
    argvs.push(command)
    return { ok: true, value: { exitCode: 0 } }
  }
  await backgroundBash(
    'echo hi',
    undefined,
    root,
    '/opt/bash',
    { execution: remote, spillDir: join(root, 'results') },
    jobs,
  )
  await until(() => argvs.length === 1, 'remote exec call')
  expect(argvs).toEqual(['echo hi'])
})

test('detaching a foreground command carries the tail it already produced and delivers exit', async () => {
  const root = directory()
  const env = createLocalExecutionEnv({ cwd: root })
  let finishExec!: () => void
  env.exec = (_command, options) => {
    options?.onOutput?.('READY_AT_ADMISSION\n', undefined, { stream: 'stdout' })
    return new Promise((resolve) => {
      finishExec = () => resolve({ ok: true, value: { exitCode: 0 } })
    })
  }
  const { jobs, delivered } = makeJobs(root)
  const pending = environmentBash(
    'start the server',
    undefined,
    root,
    undefined,
    {
      execution: env,
      spillDir: join(root, 'results'),
      background: jobs,
      toolCallId: 'tc-1',
    },
  )
  await Bun.sleep(5)
  const detachedIds = await jobs.detach('tc-1')
  expect(detachedIds).toEqual(['bg-1'])
  const result = await pending
  if (!(result instanceof ToolExecutionResult)) {
    throw new Error('Expected inline ToolExecutionResult')
  }
  expect(result.text).toStartWith('READY_AT_ADMISSION\n\n')
  expect(result.text).toContain(
    'Command was manually moved to the background with ID: bg-1.',
  )
  expect(result.execution.backgroundTaskId).toBe('bg-1')
  finishExec()
  await until(() => delivered().length === 1, 'the exit delivery')
})

test('a background command runs to completion and its delivery carries the exit code and tail', async () => {
  const { jobs, cwd, delivered } = makeJobs(directory())
  const id = await startJob(
    jobs,
    createLocalExecutionEnv({ cwd }),
    'echo READY; exit 3',
  )
  expect(id).toBe('bg-1')
  await until(() => delivered().length === 1, 'the exit delivery')
  expect(delivered()[0]!).toContain(
    'Background command bg-1 finished with exit code 3.',
  )
  expect(delivered()[0]!).toContain('Command: echo READY; exit 3')
  expect(delivered()[0]!).toContain('READY')
  expect(jobs.snapshot('bg-1')).toMatchObject({
    id: 'bg-1',
    state: 'exited',
    exitCode: 3,
  })
})

test('stopping a job ends its process group and returns the tail without another delivery', async () => {
  const { jobs, cwd, delivered } = makeJobs(directory())
  await startJob(
    jobs,
    createLocalExecutionEnv({ cwd }),
    'echo STARTED; sleep 30; echo NEVER',
  )
  await until(
    () => jobs.snapshot('bg-1').output.includes('STARTED'),
    'the first output',
  )
  const stopped = await jobs.stop('bg-1')
  expect(stopped.state).toBe('exited')
  expect(stopped.stopped).toBe(true)
  expect(stopped.output).toContain('STARTED')
  expect(stopped.output).not.toContain('NEVER')
  // The tool result carries the tail, so a stop must not also start a delivery turn.
  await Bun.sleep(50)
  expect(delivered()).toEqual([])
  expect(() => jobs.snapshot('bg-1')).toThrow('Unknown background command bg-1')
})

test('stopping gives the process tree a graceful SIGTERM phase before SIGKILL', async () => {
  const root = directory()
  await Bun.write(
    join(root, 'graceful.cjs'),
    `process.on('SIGTERM', () => {
  setTimeout(() => {
    require('node:fs').writeFileSync('shutdown-complete', 'yes')
    process.exit(0)
  }, 100)
})
console.log('READY')
setInterval(() => {}, 1000)
`,
  )
  const { jobs, cwd } = makeJobs(root)
  await startJob(
    jobs,
    createLocalExecutionEnv({ cwd }),
    'node graceful.cjs & wait',
  )
  await until(
    () => jobs.snapshot('bg-1').output.includes('READY'),
    'the descendant to register its SIGTERM handler',
  )
  const t0 = Date.now()
  const stopped = await jobs.stop('bg-1')
  expect(stopped.stopped).toBe(true)
  expect(existsSync(join(root, 'shutdown-complete'))).toBe(true)
  expect(Date.now() - t0).toBeLessThan(1000)
})

test('a descendant that ignores SIGTERM is killed after the shell exits', async () => {
  const root = directory()
  const { jobs, cwd, delivered } = makeJobs(root)
  // The shell exits on SIGTERM; its child ignores SIGTERM and would outlive the stop.
  await startJob(
    jobs,
    createLocalExecutionEnv({ cwd }),
    `bash -c 'trap "" TERM; echo $$ > child.pid; echo READY; sleep 30' & wait`,
  )
  await until(
    () => jobs.snapshot('bg-1').output.includes('READY'),
    'the first output',
  )
  const child = Number((await Bun.file(join(root, 'child.pid')).text()).trim())
  expect(() => process.kill(child, 0)).not.toThrow()
  await jobs.stop('bg-1')
  await Bun.sleep(200)
  expect(() => process.kill(child, 0)).toThrow()
  // A stop never delivers: the tool result carries the tail.
  expect(delivered()).toEqual([])
})

test('an unknown id throws Unknown background command', () => {
  const { jobs } = makeJobs(directory())
  expect(() => jobs.snapshot('bg-9')).toThrow('Unknown background command bg-9')
})

test('stopAll ends every running job without starting a delivery run', async () => {
  const { jobs, cwd, delivered } = makeJobs(directory())
  await startJob(jobs, createLocalExecutionEnv({ cwd }), 'sleep 30')
  await startJob(jobs, createLocalExecutionEnv({ cwd }), 'sleep 30')
  await jobs.stopAll()
  for (const id of ['bg-1', 'bg-2'])
    expect(jobs.snapshot(id)).toMatchObject({
      id,
      state: 'exited',
      stopped: true,
    })
  await Bun.sleep(50)
  expect(delivered()).toEqual([])
})

test('outside channels the exit enqueues a job wake message that starts a turn', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', {
        command: 'sleep 0.2; echo READY',
        run_in_background: true,
      }),
      fauxText('started'),
      (request) => {
        expect(request.lastUserText).toContain(
          'Background command bg-1 finished with exit code 0.',
        )
        expect(request.lastUserText).toContain('READY')
        return fauxText('the command finished')
      },
    ],
    session: { tools: ['bash', 'background_output', 'background_stop'] },
  })
  await t.run('start the check')
  await until(() => t.model.calls.length === 3, 'the delivery turn')
  expect(t.model.calls[1]!.toolResults[0]!.output).toContain(
    'Command running in background with ID: bg-1.',
  )
  expect(t.model.calls[2]!.toolResults).toEqual([])
  await t.runtime.waitForIdle(t.sessionId)
  const messages = await t.refreshMessages()
  expect(
    messages.some((message) =>
      JSON.stringify(message.content).includes(
        'Background command bg-1 finished',
      ),
    ),
  ).toBe(true)
})
