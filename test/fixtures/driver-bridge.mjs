import { writeFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export async function exerciseBridge(config, text) {
  const client = new Client({ name: 'external-driver-test', version: '1' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers },
      }),
    )
    const { tools } = await client.listTools()
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args })
      return result.isError
        ? { error: result.content[0].text }
        : JSON.parse(result.content[0].text)
    }
    const result = {
      tools: tools.map((t) => t.name).sort(),
      cwd: process.cwd(),
    }
    if (text === 'bridge-silence') {
      result.skip = await call('skip_reply', {})
    } else if (text.startsWith('bridge-worker ')) {
      const [hub, foreign] = text.slice('bridge-worker '.length).split(' ')
      result.message = await call('session_message', {
        target: 'hub',
        text: 'Worker sent a coordination note.',
      })
      result.sessions = await call('session_list', {})
      result.hub = await call('session_read', { session_id: hub })
      result.foreign = await call('session_read', { session_id: foreign })
      result.denied = await call('session_start', {
        title: 'Denied',
        brief: 'Denied',
      })
      result.skip = await call('skip_reply', {})
      result.subscription = await call('subscriptions', {
        action: 'create',
        source: 'sample',
        key: 'worker',
      })
      writeFileSync('worker-result.txt', 'native pi child')
      result.file = await call('send_file', { path: 'worker-result.txt' })
      result.wait = await call('wait_for_input', { question: 'Continue?' })
    } else {
      const [hub, foreign] = text.slice('bridge-hub '.length).split(' ')
      result.denied = await call('wait_for_input', { question: 'Denied?' })
      result.timers = await call('timers', { action: 'list' })
      result.subscriptions = await call('subscriptions', { action: 'list' })
      result.file = await call('send_file', { path: 'hub-result.txt' })
      result.extra = await call('session_list', { callerSessionId: foreign })
      result.foreign = await call('session_read', { session_id: foreign })
      result.unknown = await call('session_start', {
        title: 'Unknown driver',
        brief: 'Try an unregistered driver',
        driver: 'gemini',
        worktree: true,
      })
      result.child = await call('session_start', {
        title: 'Cross-engine work',
        brief: `bridge-worker ${hub} ${foreign}`,
        driver: 'pi',
        model: 'fixture/b',
        thinkingLevel: 'high',
        worktree: true,
      })
    }
    return result
  } finally {
    await client.close()
  }
}
