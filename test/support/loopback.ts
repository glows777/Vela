import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function recordRequests(test: string, count: number) {
  const file = process.env.VELA_TEST_REQUESTS
  if (file) appendFileSync(file, `${JSON.stringify({ test, count })}\n`)
}

// Only local, explicitly configured providers. Reject any other HTTP destination.
export function clientEnv(home: string) {
  return {
    HOME: home,
    TMPDIR: home,
    PATH: process.env.PATH,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  }
}

export function messagesProvider() {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return Response.json({ data: [] })
      requests.push(await req.text())
      if (new URL(req.url).pathname !== '/v1/messages')
        return new Response(null, { status: 400 })
      const message = {
        type: 'message',
        id: `msg_${crypto.randomUUID()}`,
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 42, output_tokens: 0 },
      }
      const events = [
        { type: 'message_start', message },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'text_delta',
            text: `loopback reply ${requests.length}`,
          },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 6 },
        },
        { type: 'message_stop' },
      ]
      return new Response(
        events
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    },
  })
  return {
    requests,
    close: () => server.stop(true),
    configure(driver: 'pi' | 'claude', home: string) {
      const baseURL = `http://127.0.0.1:${server.port}`
      if (driver === 'claude')
        return {
          ...clientEnv(home),
          CLAUDE_CONFIG_DIR: join(home, '.claude'),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          ANTHROPIC_BASE_URL: baseURL,
          ANTHROPIC_AUTH_TOKEN: 'loopback',
          ANTHROPIC_MODEL: 'claude-sonnet-4-6',
        }
      const dir = join(home, '.pi')
      mkdirSync(dir)
      writeFileSync(
        join(dir, 'models.json'),
        JSON.stringify({
          providers: {
            local: {
              baseUrl: baseURL,
              api: 'anthropic-messages',
              apiKey: 'loopback',
              models: [{ id: 'mock', name: 'Mock' }],
            },
          },
        }),
      )
      writeFileSync(
        join(dir, 'settings.json'),
        JSON.stringify({
          defaultProvider: 'local',
          defaultModel: 'mock',
          retry: { enabled: false },
        }),
      )
      return {
        ...clientEnv(home),
        PI_CODING_AGENT_DIR: dir,
        PI_SKIP_VERSION_CHECK: '1',
      }
    },
  }
}
