import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [driver, log, ...args] = process.argv.slice(2)
const pi = driver === 'pi'
const record = (data) =>
  appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...data })}\n`)
record({
  launch: true,
  args,
  token: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  cwd: process.cwd(),
})
const send = (value) => {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`)
  const emoji = bytes.indexOf('🌱')
  const split = emoji === -1 ? 5 : emoji + 1
  process.stdout.write(bytes.subarray(0, split))
  process.stdout.write(bytes.subarray(split))
}
const acp = (id, result) => send({ jsonrpc: '2.0', id, result })
const response = (req, data) =>
  send({ type: 'response', id: req.id, command: req.type, success: true, data })
let identity = args.includes('--session')
  ? args[args.indexOf('--session') + 1]
  : pi
    ? join(process.cwd(), `pi-${process.pid}.jsonl`)
    : `acp-${process.pid}`
let held
let control
const configOptions = ['model', 'thought_level', 'mode'].map((category, i) => ({
  category,
  id: `choice-${i}`,
  name: category,
  type: 'select',
  currentValue: ['a', 'low', 'default'][i],
  options: [
    ['a', 'b'],
    ['low', 'high'],
    ['default', 'plan'],
  ][i].map((value) => ({ name: value, value })),
}))
function update(type, text) {
  if (pi)
    send({
      type: 'message_update',
      assistantMessageEvent: { type, delta: text, contentIndex: 0 },
    })
  else
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: identity,
        update: {
          sessionUpdate:
            type === 'text_delta'
              ? 'agent_message_chunk'
              : 'agent_thought_chunk',
          content: { type: 'text', text },
        },
      },
    })
}
function finish(req, aborted = false) {
  if (pi) send({ type: 'agent_settled', aborted })
  else acp(req.id, { stopReason: aborted ? 'cancelled' : 'end_turn' })
  held = undefined
}
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  record({ req })
  const method = req.method ?? req.type
  if (method === 'initialize')
    acp(req.id, {
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { resume: {}, options: {} },
      },
      authMethods: [],
      _meta: { steering: { supported: true } },
    })
  else if (method === 'session/new') {
    control = req.params.mcpServers[0]
    acp(req.id, { sessionId: identity, configOptions })
  } else if (method === 'session/resume') {
    control = req.params.mcpServers[0]
    identity = req.params.sessionId
    acp(req.id, { configOptions })
  } else if (method === 'session/options') acp(req.id, { configOptions })
  else if (method === 'session/set_config_option') {
    const item = configOptions.find((opt) => opt.id === req.params.configId)
    item.currentValue = req.params.value
    acp(req.id, { configOptions })
  } else if (method === 'get_state') response(req, { sessionFile: identity })
  else if (method === 'get_available_thinking_levels')
    response(req, { levels: ['low', 'high'] })
  else if (method === 'set_thinking_level' || method === 'set_model')
    response(req, {})
  else if (method === 'fork' || method === 'clone') {
    identity = join(process.cwd(), `child-${process.pid}-${method}.jsonl`)
    response(req, { cancelled: false, text: 'selected' })
  } else if (method === 'session/prompt' || method === 'prompt') {
    const text = pi ? req.message : req.params.prompt[0].text
    if (text === 'exit') process.exit(7)
    if (pi) {
      response(req, { disposition: text === 'handled' ? 'handled' : 'started' })
      if (text === 'handled') continue
    }
    if (text.startsWith('bridge-')) {
      try {
        const { exerciseBridge } = await import('./driver-bridge.mjs')
        record({ bridge: await exerciseBridge(driver, args, control, text) })
      } catch (error) {
        record({ bridgeError: String(error) })
      }
    }
    update('thinking_delta', 'thought')
    update('text_delta', '🌱')
    if (text === 'hold' || text === 'idle-race') {
      held = req
      continue
    }
    if (pi) {
      send({ type: 'agent_end', willRetry: true })
      update('text_delta', 'retry')
    }
    finish(req)
  } else if (method === '_session/steering' || method === 'steer') {
    const idle =
      (held?.message ?? held?.params?.prompt?.[0]?.text) === 'idle-race'
    if (pi && idle) {
      finish(held)
      send({ type: 'queue_update', steering: [req.message], followUp: [] })
    }
    if (pi) response(req, { disposition: 'queued' })
    else
      acp(req.id, {
        outcome: idle ? 'promptRequired' : 'injected',
        ...(idle && { reason: 'noRunningTurn' }),
      })
    if (held) finish(held)
  } else if (method === 'clear_queue') {
    send({ type: 'queue_update', steering: [], followUp: [] })
    response(req, { steering: ['next turn'], followUp: [] })
  } else if (method === 'session/cancel' || method === 'abort') {
    if (held) finish(held, true)
    if (pi) response(req, {})
  } else throw Error(`Unexpected method ${method}`)
}
