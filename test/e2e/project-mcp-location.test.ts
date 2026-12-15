import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function stopped(pid: number) {
  for (let n = 0; n < 200 && alive(pid); n++) await Bun.sleep(10)
  expect(alive(pid)).toBe(false)
}

for (const scope of ['user', 'project']) {
  test(`createRuntime discovers and calls ${scope} SSE tools with authenticated GET and POST`, async () => {
    const dir = tempDir()
    const cwd = join(dir.path, 'project')
    const agentDir = join(dir.path, 'user')
    const projectDir = join(cwd, '.vela')
    mkdirSync(agentDir)
    mkdirSync(projectDir, { recursive: true })
    let stream: ReadableStreamDefaultController<Uint8Array>
    const seen: string[] = []
    const emit = (event: string, data: string) =>
      stream.enqueue(
        new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`),
      )
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (req.headers.get('authorization') !== 'Bearer test-token')
          return new Response(null, { status: 401 })
        if (path === '/sse' && req.method === 'GET') {
          seen.push('GET /sse')
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller
                emit('endpoint', '/messages')
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          )
        }
        if (path !== '/messages' || req.method !== 'POST')
          return new Response(null, { status: 405 })
        const { id, method, params } = (await req.json()) as {
          id: number
          method: string
          params: { protocolVersion: string; name: string }
        }
        seen.push(method)
        const reply = (result: unknown) =>
          emit('message', JSON.stringify({ jsonrpc: '2.0', id, result }))
        if (method === 'initialize')
          reply({
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'legacy', version: '1' },
          })
        if (method === 'tools/list')
          reply({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] })
        if (method === 'tools/call')
          reply({
            content: [{ type: 'text', text: `pong from ${params.name}` }],
          })
        return new Response(null, { status: 202 })
      },
    })
    const legacy = {
      ...(scope === 'user' ? { type: 'sse' } : { transport: 'sse' }),
      url: `http://127.0.0.1:${server.port}/sse`,
      headers: { Authorization: 'Bearer $TOKEN' },
      exposure: 'direct',
    }
    writeFileSync(
      join(scope === 'user' ? agentDir : projectDir, 'config.json'),
      JSON.stringify({
        mcpServers: { legacy, off: { ...legacy, enabled: false } },
      }),
    )
    const model = createFauxModel({
      responses: [fauxToolCall('mcp__legacy__ping', {}), fauxText('done')],
    })
    const runtime = createRuntime({
      agentDir,
      defaultModel: model,
      hostEnv: { TOKEN: 'test-token' },
    })
    try {
      await runtime.ready()
      await runtime.trust.approve(cwd, true)
      const session = await runtime.sessions.create({
        location: { environment: 'local', cwd },
      })
      await runtime.prompt(session.id, { text: 'ping' })
      await runtime.waitForIdle(session.id)
      expect(model.calls[0]!.tools).toContain('mcp__legacy__ping')
      expect(model.calls[1]!.toolResults[0]!.output).toContain('pong from ping')
      expect(seen).toEqual([
        'GET /sse',
        'initialize',
        'notifications/initialized',
        'tools/list',
        'tools/call',
      ])
    } finally {
      await runtime.dispose()
      await server.stop(true)
      dir.cleanup()
    }
  }, 15000)
}

test('createRuntime project MCP assembly isolates same-named stdio servers and stops on dispose', async () => {
  const dir = tempDir(),
    a = join(dir.path, 'A'),
    b = join(dir.path, 'B'),
    agentDir = join(dir.path, 'user')
  mkdirSync(agentDir)
  const server = new URL('../fixtures/mcp-echo-server.ts', import.meta.url)
    .pathname
  for (const [cwd, prefix] of [
    [a, 'A:'],
    [b, 'B:'],
  ]) {
    mkdirSync(join(cwd!, '.vela'), { recursive: true })
    writeFileSync(
      join(cwd!, '.vela/config.json'),
      JSON.stringify({
        mcpServers: {
          local: {
            command: process.execPath,
            args: [server],
            env: { ECHO_PREFIX: prefix, PID_FILE: join(cwd!, 'server.pid') },
            exposure: 'direct',
          },
        },
      }),
    )
  }
  const model = createFauxModel({
    responses: Array.from({ length: 3 }, () => [
      fauxToolCall('mcp__local__echo', { text: 'hello' }),
      fauxText('done'),
    ]).flat(),
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    hostEnv: {},
  })
  try {
    await runtime.ready()
    await runtime.trust.approve(a, true)
    await runtime.trust.approve(b, true)
    const a1 = await runtime.sessions.create({
      location: { environment: 'local', cwd: a },
    })
    const bs = await runtime.sessions.create({
      location: { environment: 'local', cwd: b },
    })
    const a2 = await runtime.sessions.create({
      location: { environment: 'local', cwd: a },
    })

    await runtime.prompt(a1.id, { text: 'echo hello' })
    await runtime.waitForIdle(a1.id)
    expect(existsSync(join(a, 'server.pid'))).toBe(true)
    const apid = Number(readFileSync(join(a, 'server.pid'), 'utf8'))
    expect(alive(apid)).toBe(true)

    await runtime.prompt(bs.id, { text: 'echo hello' })
    await runtime.waitForIdle(bs.id)
    const bpid = Number(readFileSync(join(b, 'server.pid'), 'utf8'))
    expect(bpid).not.toBe(apid)
    expect(alive(bpid)).toBe(true)

    await runtime.prompt(a2.id, { text: 'echo hello' })
    await runtime.waitForIdle(a2.id)
    expect(Number(readFileSync(join(a, 'server.pid'), 'utf8'))).toBe(apid)

    expect(
      model.calls[1]!.toolResults.map((r) => r.output).join(' '),
    ).toContain('A:hello')
    expect(
      model.calls[3]!.toolResults.map((r) => r.output).join(' '),
    ).toContain('B:hello')
    expect(
      model.calls[5]!.toolResults.map((r) => r.output).join(' '),
    ).toContain('A:hello')
    expect(model.calls[4]!.tools).toEqual(model.calls[0]!.tools)

    await runtime.dispose()
    await stopped(apid)
    await stopped(bpid)
  } finally {
    await runtime.dispose()
    for (const cwd of [a, b])
      if (existsSync(join(cwd, 'server.pid'))) {
        const pid = Number(readFileSync(join(cwd, 'server.pid'), 'utf8'))
        if (alive(pid)) process.kill(pid, 'SIGKILL')
      }
    dir.cleanup()
  }
}, 30000)
