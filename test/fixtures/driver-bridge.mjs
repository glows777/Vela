import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export async function exerciseBridge(driver, args, server, text) {
  let config
  if (driver === 'pi') {
    const { default: register } = await import(
      pathToFileURL(args[args.indexOf('--extension') + 1]).href
    )
    register({
      registerMcpServer(_name, settings) {
        config = settings
      },
    })
  } else {
    config = {
      url: server.url,
      headers: Object.fromEntries(
        server.headers.map((header) => [header.name, header.value]),
      ),
    }
  }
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
    if (driver === 'pi') {
      result.denied = await call('session_list', {})
      result.subscription = await call('subscriptions', {
        action: 'create',
        source: 'sample',
        key: 'worker',
      })
      writeFileSync('worker-result.txt', 'native pi child')
      result.file = await call('send_file', { path: 'worker-result.txt' })
      result.wait = await call('wait_for_input', { question: 'Continue?' })
    } else {
      const foreign = text.slice('bridge-hub '.length)
      result.denied = await call('timers', { action: 'list' })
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
        brief: 'bridge-worker',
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
