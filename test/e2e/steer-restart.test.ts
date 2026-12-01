import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

const roots: string[] = []
const fixture = new URL(
  '../fixtures/recovery/steer-restart.ts',
  import.meta.url,
).pathname

afterEach(() => {
  for (const cwd of roots.splice(0)) {
    rmSync(cwd, { recursive: true, force: true })
  }
})

type StartMode =
  | 'start-ack-kill'
  | 'start-consumed-kill'
  | 'start-stop-kill'
  | 'start-image-unacked-kill'

async function runFixture(
  cwd: string,
  mode: StartMode | 'resume' | 'resume-prompt',
) {
  const child = Bun.spawn([process.execPath, fixture, cwd, mode], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    if (mode === 'resume' || mode === 'resume-prompt') {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      expect(stdout).toContain('RECOVERED')
      return
    }
    let output = ''
    for await (const chunk of child.stdout) {
      output += new TextDecoder().decode(chunk)
      if (output.includes('CRASH_READY')) break
    }
    expect(output).toContain('CRASH_READY')
  } finally {
    clearTimeout(timer)
    child.kill('SIGKILL')
    await child.exited
  }
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

test('SIGKILL between steer() ack and step consumption: restart delivers the steer once to the model', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-steer-ack-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-ack-kill')
  await runFixture(cwd, 'resume')

  const requests = readJsonl<{ prompt: unknown }>(
    join(cwd, 'resume-requests.jsonl'),
  )
  const result = readJson<{
    queuedSteering: string[]
    messages: Array<{ role: string; content: unknown }>
    callCount: number
  }>(join(cwd, 'resume-result.json'))

  expect(result.callCount).toBe(2)
  expect(result.queuedSteering).toEqual([])
  expect(JSON.stringify(requests[0]!.prompt)).not.toContain('STEER_BEFORE_KILL')
  expect(
    countOccurrences(JSON.stringify(requests[1]!.prompt), 'STEER_BEFORE_KILL'),
  ).toBe(1)
  const steerMsgs = result.messages.filter(
    (m) =>
      m.role === 'user' &&
      JSON.stringify(m.content).includes('STEER_BEFORE_KILL'),
  )
  expect(steerMsgs).toHaveLength(1)
}, 40000)

test('SIGKILL after steer() consumption: restart does not inject the steer twice', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-steer-consumed-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-consumed-kill')
  await runFixture(cwd, 'resume')

  const requests = readJsonl<{ prompt: unknown }>(
    join(cwd, 'resume-requests.jsonl'),
  )
  const result = readJson<{
    queuedSteering: string[]
    messages: Array<{ role: string; content: unknown }>
    callCount: number
  }>(join(cwd, 'resume-result.json'))

  expect(result.callCount).toBe(1)
  expect(result.queuedSteering).toEqual([])
  expect(
    countOccurrences(JSON.stringify(requests[0]!.prompt), 'STEER_CONSUMED'),
  ).toBe(1)
  const steerMsgs = result.messages.filter(
    (m) =>
      m.role === 'user' && JSON.stringify(m.content).includes('STEER_CONSUMED'),
  )
  expect(steerMsgs).toHaveLength(1)
}, 40000)

test('steer() followed by stop() and SIGKILL: restart does not run the stopped steer and keeps it queued', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-steer-stop-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-stop-kill')
  await runFixture(cwd, 'resume')

  const requests = readJsonl<{ prompt: unknown }>(
    join(cwd, 'resume-requests.jsonl'),
  )
  const result = readJson<{
    queuedSteering: string[]
    callCount: number
  }>(join(cwd, 'resume-result.json'))

  expect(requests).toHaveLength(0)
  expect(result.callCount).toBe(0)
  expect(result.queuedSteering).toEqual(['STEER_AFTER_STOP'])
}, 40000)

test('SIGKILL during image steer blob attach before steer() acks: recovery drops incomplete row and never runs text-only', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-steer-img-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-image-unacked-kill')
  await runFixture(cwd, 'resume')

  const requests = readJsonl<{ prompt: unknown }>(
    join(cwd, 'resume-requests.jsonl'),
  )
  const result = readJson<{
    queuedSteering: string[]
    callCount: number
  }>(join(cwd, 'resume-result.json'))

  expect(result.queuedSteering).toEqual([])
  for (const req of requests) {
    expect(JSON.stringify(req.prompt)).not.toContain('IMAGE_UNACKED')
  }
  const db = openDatabase({
    path: join(cwd, 'agent', 'vela.db'),
    readonly: true,
  })
  try {
    const rows = db.all<{ status: string; payload_json: string }>(
      "SELECT status, payload_json FROM inbox_events WHERE session_id = 'steer-restart' AND payload_json LIKE '%IMAGE_UNACKED%'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('dropped')
  } finally {
    db.close()
  }
}, 40000)

test('SIGKILL during image steer blob attach before steer() acks: ordinary prompt() without recover() never batches the incomplete steer', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-steer-img-ord-')))
  roots.push(cwd)
  await runFixture(cwd, 'start-image-unacked-kill')
  await runFixture(cwd, 'resume-prompt')

  const requests = readJsonl<{ prompt: unknown }>(
    join(cwd, 'resume-requests.jsonl'),
  )
  const result = readJson<{
    queuedSteering: string[]
    callCount: number
  }>(join(cwd, 'resume-result.json'))

  expect(result.queuedSteering).toEqual([])
  expect(requests.length).toBeGreaterThanOrEqual(1)
  const allPrompts = JSON.stringify(requests.map((r) => r.prompt))
  expect(allPrompts).toContain('New prompt after unacked crash')
  expect(allPrompts).not.toContain('IMAGE_UNACKED')
  const db = openDatabase({
    path: join(cwd, 'agent', 'vela.db'),
    readonly: true,
  })
  try {
    const rows = db.all<{ status: string }>(
      "SELECT status FROM inbox_events WHERE session_id = 'steer-restart' AND payload_json LIKE '%IMAGE_UNACKED%'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('dropped')
  } finally {
    db.close()
  }
}, 40000)
