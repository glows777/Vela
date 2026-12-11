import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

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
const entryFile = () => `${identity}.entries`
const piMessages = () =>
  existsSync(entryFile()) ? JSON.parse(readFileSync(entryFile(), 'utf8')) : []
let held
let decisionRequest
const countFile = (id) =>
  join(process.cwd(), `usage-${Buffer.from(id).toString('base64url')}.json`)
const loadCount = () =>
  existsSync(countFile(identity))
    ? Number(readFileSync(countFile(identity), 'utf8'))
    : 0
let completed = loadCount()
let control
let beforeAgentStart
const extensionIndex = args.indexOf('--extension')
if (pi && extensionIndex >= 0) {
  const { default: register } = await import(
    pathToFileURL(args[extensionIndex + 1]).href
  )
  register({
    registerMcpServer(_name, settings) {
      control = settings
    },
    on(event, handler) {
      if (event === 'before_agent_start') beforeAgentStart = handler
    },
  })
}
function acpControl(server) {
  return (
    server && {
      url: server.url,
      headers: Object.fromEntries(
        server.headers.map(({ name, value }) => [name, value]),
      ),
    }
  )
}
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
  completed++
  writeFileSync(countFile(identity), String(completed))
  if (!pi)
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: identity,
        update: {
          sessionUpdate: 'usage_update',
          used: 7000,
          size: 20000,
          cost: { amount: completed * 0.01, currency: 'USD' },
        },
      },
    })
  if (pi) send({ type: 'agent_settled', aborted })
  else
    acp(req.id, {
      stopReason: aborted ? 'cancelled' : 'end_turn',
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    })
  held = undefined
}
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  record({ req })
  const method = req.method ?? req.type
  if (
    decisionRequest &&
    req.id === 'dialog-1' &&
    (!method || method === 'extension_ui_response')
  ) {
    const { id, type, ...answer } = req
    record({ decision: pi ? answer : req.result })
    if (
      (
        decisionRequest.message ?? decisionRequest.params?.prompt?.[0]?.text
      )?.includes('hold acknowledgement')
    )
      continue
    update('text_delta', 'decision received')
    finish(decisionRequest)
    decisionRequest = undefined
  } else if (method === 'get_session_stats')
    response(req, {
      sessionFile: identity,
      tokens: {
        input: 12 * completed,
        output: 3 * completed,
        cacheRead: 0,
        cacheWrite: 0,
      },
      cost: 0.01 * completed,
    })
  else if (method === 'initialize')
    acp(req.id, {
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: {
          resume: {},
          options: {},
          systemPrompt: {},
          ...(driver === 'codex' && { fork: {} }),
        },
      },
      authMethods: [],
      _meta: { steering: { supported: true } },
    })
  else if (method === 'session/new') {
    control = acpControl(req.params.mcpServers[0])
    acp(req.id, { sessionId: identity, configOptions })
  } else if (method === 'session/resume') {
    control = acpControl(req.params.mcpServers[0])
    identity = req.params.sessionId
    completed = loadCount()
    acp(req.id, { configOptions })
  } else if (method === 'session/fork') {
    if (req.params.cursorId === 'reject-point')
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32602, message: 'Rejected fixture boundary' },
      })
    else acp(req.id, { sessionId: `child-${req.id}-${process.pid}` })
  } else if (method === 'get_fork_messages')
    response(req, { messages: piMessages() })
  else if (method === 'session/options') acp(req.id, { configOptions })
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
    writeFileSync(
      identity,
      JSON.stringify({ type: 'session', cwd: process.cwd(), id: identity }) +
        '\n',
    )
    response(req, { cancelled: false, text: 'selected' })
  } else if (method === 'session/prompt' || method === 'prompt') {
    const text = pi ? req.message : req.params.prompt[0].text
    const bridgeInput = text.startsWith('[Passive group message ')
      ? text.slice(text.indexOf('] ') + 2)
      : text
    if (beforeAgentStart) {
      const event = {
        type: 'before_agent_start',
        messageType: 'user',
        prompt: text,
        systemPromptOptions: { sections: {} },
      }
      await beforeAgentStart(event)
      record({ systemPromptSections: event.systemPromptOptions.sections })
    }
    if (pi && !existsSync(identity))
      writeFileSync(
        identity,
        JSON.stringify({ type: 'session', id: identity, cwd: process.cwd() }) +
          '\n',
      )
    if (pi)
      writeFileSync(
        entryFile(),
        JSON.stringify([
          ...piMessages(),
          {
            entryId: piMessages().some((m) => m.text === text)
              ? `native-${text}-${piMessages().length}`
              : `native-${text}`,
            text,
          },
        ]),
      )
    if (
      driver === 'codex' &&
      ['first', 'reject point', 'revoke first', 'bridge-silence'].includes(
        bridgeInput,
      )
    ) {
      const notify = (update) =>
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: identity, update },
        })
      if (text === 'revoke first')
        notify({
          sessionUpdate: 'cursor_update',
          cursorId: 'cursor-first',
          capabilities: null,
        })
      const mid = `message-${text}`
      const cursorId =
        text === 'reject point' ? 'reject-point' : `cursor-${text}`
      notify({
        sessionUpdate: 'user_message_chunk',
        messageId: mid,
        content: { type: 'text', text },
      })
      notify({
        sessionUpdate: 'cursor_update',
        cursorId,
        anchor: {
          type: 'user_message',
          messageId: mid,
          position: 'before',
        },
        capabilities: { fork: {} },
      })
    }
    if (text === 'exit') process.exit(7)
    if (pi) {
      response(req, { disposition: text === 'handled' ? 'handled' : 'started' })
      if (text === 'handled') continue
    }
    if (text.includes('native decision') && !text.includes('continuation')) {
      decisionRequest = req
      if (pi)
        send({
          type: 'extension_ui_request',
          id: 'dialog-1',
          method: 'select',
          title: 'Choose the route',
          options: ['once', 'other'],
        })
      else if (driver === 'codex')
        send({
          jsonrpc: '2.0',
          id: 'dialog-1',
          method: 'elicitation/create',
          params: {
            sessionId: identity,
            mode: 'form',
            message: 'Choose the route',
            requestedSchema: {
              type: 'object',
              properties: {
                choice: { type: 'string', enum: ['once', 'other'] },
                ...(text.includes('two fields') && {
                  quantity: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 5,
                    title: 'Quantity',
                  },
                }),
              },
              required: text.includes('two fields')
                ? ['choice', 'quantity']
                : ['choice'],
            },
          },
        })
      else
        send({
          jsonrpc: '2.0',
          id: 'dialog-1',
          method: 'session/request_permission',
          params: {
            sessionId: identity,
            toolCall: {
              toolCallId: 'call-1',
              title: 'Choose permission',
              rawInput: { path: 'fixture' },
            },
            options: [
              { optionId: 'once', name: 'Once', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
      continue
    }
    if (bridgeInput.startsWith('bridge-')) {
      try {
        const { exerciseBridge } = await import('./driver-bridge.mjs')
        record({
          bridge: await exerciseBridge(control, bridgeInput),
        })
      } catch (error) {
        record({ bridgeError: String(error) })
      }
    }
    if (text.startsWith('accounting')) {
      const details = { path: 'fixture.txt' }
      if (pi) {
        send({
          type: 'tool_execution_start',
          toolCallId: 'read-1',
          toolName: 'read',
          args: details,
        })
        send({
          type: 'tool_execution_end',
          toolCallId: 'read-1',
          toolName: 'read',
          result: { text: 'done' },
        })
      } else
        for (const [sessionUpdate, status] of [
          ['tool_call', 'in_progress'],
          ['tool_call_update', 'completed'],
        ])
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: identity,
              update: {
                sessionUpdate,
                toolCallId: 'read-1',
                title: 'read',
                status,
                rawInput: details,
                rawOutput: 'done',
              },
            },
          })
    }
    update('thinking_delta', 'thought')
    update(
      'text_delta',
      bridgeInput === 'bridge-silence' ? 'Internal acknowledgement' : '🌱',
    )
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
