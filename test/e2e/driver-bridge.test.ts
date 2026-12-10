import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'

test('hub session_start refuses an external child in a Docker project', async () => {
  const model = createFauxModel({
    responses: [
      fauxToolCall('session_start', {
        title: 'Worker',
        brief: 'Run a turn',
        driver: 'pi',
      }),
      fauxText('Done'),
    ],
  })
  const rt = createRuntime({ ephemeral: true, defaultModel: model })
  try {
    const project = await rt.projects.create({
      name: 'Docker guard',
      cwd: rt.agentDir,
    })
    const hub = project.hubSessionId!
    await rt.projects.update(project.id, {
      defaultLocation: { environment: 'container', cwd: '/workspace' },
    })
    await rt.prompt(hub, { text: 'Start a worker' })
    await rt.waitForIdle(hub)
    expect(model.calls.at(-1)?.toolResults).toContainEqual(
      expect.objectContaining({
        toolName: 'session_start',
        output: expect.stringMatching(/pi cannot run in Docker/),
      }),
    )
    const options = { projectId: project.id, includeArchived: true }
    expect((await rt.sessions.list(options)).map((s) => s.id)).toEqual([hub])
    expect(await rt.worktrees.list(options)).toEqual([])
  } finally {
    await rt.dispose()
  }
})

test('an ACP hub delegates over MCP to a pi worker in its own checkout', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-bridge-')))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) =>
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ])
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-qm', 'initial')
  const log = join(dir, 'adapter.jsonl')
  const drivers = Object.fromEntries(
    ['claude-code', 'pi'].map((id) => [
      id,
      {
        command: process.execPath,
        args: [join(import.meta.dir, '../fixtures/driver-turns.mjs'), id, log],
      },
    ]),
  )
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ drivers, worktreeBasePath: join(dir, 'trees') }),
  )
  const rt = createRuntime({ agentDir: dir, hostEnv: { HOME: dir } })
  const records = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  try {
    const project = await rt.projects.create({
      name: 'bridge',
      cwd: repo,
      defaultDriver: 'claude-code',
    })
    const foreign = await rt.projects.create({ name: 'other' })
    const hub = project.hubSessionId!
    await rt.prompt(hub, { text: `bridge-hub ${foreign.hubSessionId}` })
    await rt.waitForIdle(hub)
    expect(records().filter((r) => r.bridgeError)).toEqual([])
    const report = records().find((r) => r.bridge?.child)?.bridge
    expect(report?.tools).toEqual([
      'session_forward',
      'session_list',
      'session_message',
      'session_read',
      'session_start',
    ])
    expect(report.denied.error).toContain('unavailable')
    expect(report.extra.error).toContain('callerSessionId')
    expect(report.foreign.error).toBeTruthy()
    expect(report.unknown).toEqual({
      error: expect.stringMatching(/gemini.*cannot run turns.*vela/i),
    })
    const options = { projectId: project.id, includeArchived: true }
    expect((await rt.sessions.list(options)).map((s) => s.id).sort()).toEqual(
      [hub, report.child.sessionId].sort(),
    )
    expect(await rt.worktrees.list(options)).toHaveLength(1)
    const id = report.child.sessionId
    await rt.waitForIdle(id)
    expect(records().filter((r) => r.bridgeError)).toEqual([])
    const child = await rt.sessions.get(id)
    expect(child).toMatchObject({
      driver: 'pi',
      model: 'fixture/b',
      thinkingLevel: 'high',
      parentSessionId: hub,
      state: 'waiting_human',
    })
    expect(child?.worktreeId).toBeTruthy()
    const worker = records().find((r) => r.bridge?.subscription)?.bridge
    expect(worker.tools).toEqual([
      'send_file',
      'subscriptions',
      'timers',
      'wait_for_input',
    ])
    expect(worker.denied.error).toContain('unavailable')
    expect(worker.cwd).toBe(child?.location?.cwd)
    expect(worker.cwd).not.toBe(repo)
    expect(worker.file.sizeBytes).toBe(15)
    expect(
      (await rt.approvals.list(id)).some(
        (a) => a.id === worker.wait.approvalId,
      ),
    ).toBe(true)
    const endpoint = records().find((r) => r.req?.method === 'session/new').req
      .params.mcpServers[0]
    expect(new URL(endpoint.url).hostname).toBe('127.0.0.1')
    const authorization = endpoint.headers[0].value
    const rpc = (credential: string, method: string, params: object = {}) =>
      fetch(endpoint.url, {
        method: 'POST',
        headers: {
          Authorization: credential,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    expect((await rpc('Bearer unknown', 'tools/list')).status).toBe(401)
    const idle = await (
      await rpc(authorization, 'tools/call', {
        name: 'session_start',
        arguments: { title: 'idle', brief: 'idle' },
      })
    ).json()
    expect(idle).toMatchObject({ result: { isError: true } })
    await rt.sessions.reset(hub)
    expect((await rpc(authorization, 'tools/list')).status).toBe(401)
    await rt.prompt(hub, { text: 'first' })
    await rt.waitForIdle(hub)
    const next = records()
      .filter((r) => r.req?.method === 'session/new')
      .at(-1).req.params.mcpServers[0]
    expect(next.headers[0].value === authorization).toBe(false)
    expect((await rpc(next.headers[0].value, 'tools/list')).status).toBe(200)
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}, 20000)
