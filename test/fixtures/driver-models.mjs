import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [protocol, log, ...args] = process.argv.slice(2)
appendFileSync(
  log,
  JSON.stringify({
    args,
    cwd: process.cwd(),
    localToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    bedrock: process.env.CLAUDE_CODE_USE_BEDROCK,
  }) + '\n',
)
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (protocol === 'auth-required') {
    console.log(
      JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32000,
          message: 'Authentication required: fixture-secret',
        },
      }),
    )
    continue
  }
  if (protocol === 'codex') {
    if (request.method === 'initialized') continue
    const { probe } = await import('./codex.mjs')
    console.log(
      JSON.stringify({ id: request.id, result: probe(request.method) }),
    )
    continue
  }
  if (protocol === 'pi') {
    const data =
      request.type === 'get_available_models'
        ? { models: [{ provider: 'fixture', id: 'p', name: 'Pi fixture' }] }
        : { levels: ['off', 'high'] }
    console.log(
      JSON.stringify({
        id: request.id,
        type: 'response',
        command: request.type,
        success: true,
        data,
      }),
    )
    continue
  }
  const result =
    request.method === 'initialize'
      ? {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { options: {}, resume: {} },
          },
          authMethods: [],
          _meta: { steering: { supported: true } },
        }
      : {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'a',
              options: [{ value: 'a', name: 'ACP fixture' }],
            },
            {
              id: 'reasoning_effort',
              category: 'thought_level',
              name: 'Thinking',
              type: 'select',
              currentValue: 'low',
              options: [{ value: 'low', name: 'Low' }],
            },
          ],
        }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
}
