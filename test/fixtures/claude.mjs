import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export const account = { apiProvider: 'bedrock' }
export const models = [
  { value: 'a', displayName: 'Claude fixture', supportedEffortLevels: ['low'] },
]

export async function streamJson(args, record, send) {
  const flag = (name) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined
  const sessionId = flag('--resume') ?? flag('--session-id')
  const cwd = process.cwd()
  const project = join(
    process.env.CLAUDE_CONFIG_DIR,
    'projects',
    cwd.replace(/[^a-zA-Z0-9]/g, '-'),
  )
  mkdirSync(project, { recursive: true })
  const file = join(project, `${sessionId}.jsonl`)
  let parentUuid = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)).uuid
    : null
  function save(uuid, message) {
    appendFileSync(
      file,
      `${JSON.stringify({
        sessionId,
        cwd,
        parentUuid,
        uuid,
        message,
        type: message.role,
        isSidechain: false,
        timestamp: new Date().toISOString(),
      })}\n`,
    )
    parentUuid = uuid
  }
  let server, held, decision
  let completed = 0
  const frame = (value) => send({ ...value, session_id: sessionId })
  const lifecycle = (command_uuid, state) =>
    frame({ type: 'command_lifecycle', command_uuid, state })
  function finish(ids, text = '🌱') {
    const uuid = randomUUID()
    const message = {
      role: 'assistant',
      model: 'a',
      content: [{ type: 'text', text }],
    }
    save(uuid, message)
    frame({ type: 'assistant', uuid, message })
    for (const id of ids) lifecycle(id, 'completed')
    frame({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      user_message_uuids: ids,
      result: text,
      usage: { input_tokens: 12, output_tokens: 3 },
      model_usage_since_last_result: { a: { costUSD: 0.01 } },
      total_cost_usd: ++completed * 0.01,
    })
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line)
    record({ req })
    if (req.type === 'control_request') {
      const request = req.request
      let response = {}
      switch (request.subtype) {
        case 'initialize':
          response = {
            account,
            models,
            current_permission_mode: flag('--permission-mode') ?? 'default',
          }
          break
        case 'mcp_set_servers':
          server = request.servers.vela_runtime
          response = { added: ['vela_runtime'], errors: {} }
          break
        case 'set_permission_mode':
          if (process.env.TEST_MODE_GATE && request.mode === 'dontAsk') {
            const gate = process.env.TEST_MODE_GATE
            const deadline = Date.now() + 5000
            while (!existsSync(gate)) {
              if (Date.now() >= deadline) throw Error('Mode gate timed out')
              await new Promise((resolve) => setTimeout(resolve, 10))
            }
            response = { mode: 'default' }
          } else response = { mode: request.mode }
          break
        case 'interrupt':
          if (!request.cancel_queued) throw Error('Expected queue cancellation')
          response = { still_queued: [], cancelled: held ? [held.id] : [] }
          if (held) lifecycle(held.id, 'cancelled')
          held = undefined
          break
        case 'set_model':
        case 'apply_flag_settings':
          break
        default:
          throw Error('Unexpected Claude control request')
      }
      send({
        type: 'control_response',
        response: { request_id: req.request_id, subtype: 'success', response },
      })
      continue
    }
    if (req.type === 'control_response') {
      if (!decision || req.response.request_id !== 'dialog-1')
        throw Error('Unexpected Claude decision')
      record({ decision: req.response.response })
      if (!decision.text.includes('hold acknowledgement'))
        finish([decision.id], 'decision received')
      decision = undefined
      continue
    }
    if (req.type !== 'user' || req.session_id !== sessionId)
      throw Error('Invalid Claude prompt')
    const id = req.uuid
    const text = req.message.content[0].text
    lifecycle(id, 'started')
    save(id, req.message)
    if (text === 'exit') process.exit(7)
    if (held) {
      if (held.text === 'idle-race') {
        finish([held.id])
        finish([id])
      } else finish([held.id, id])
      held = undefined
      continue
    }
    if (text.includes('native decision') && !text.includes('continuation')) {
      decision = { id, text }
      send({
        type: 'control_request',
        request_id: 'dialog-1',
        request: text.includes('two fields')
          ? {
              subtype: 'elicitation',
              mcp_server_name: 'test',
              mode: 'form',
              message: 'Choose the route',
              requested_schema: {
                type: 'object',
                properties: {
                  choice: { type: 'string', enum: ['once', 'other'] },
                  quantity: {
                    title: 'Quantity',
                    type: 'integer',
                    minimum: 1,
                    maximum: 5,
                  },
                },
                required: ['choice', 'quantity'],
              },
            }
          : {
              subtype: 'can_use_tool',
              tool_name: 'Read',
              input: { path: 'fixture' },
              tool_use_id: 'tool-1',
            },
      })
      continue
    }
    const bridgeInput = text.startsWith('[Passive group message ')
      ? text.slice(text.indexOf('] ') + 2)
      : text
    if (bridgeInput.startsWith('bridge-')) {
      const { exerciseBridge } = await import('./driver-bridge.mjs')
      record({ bridge: await exerciseBridge(server, bridgeInput) })
    }
    if (text.startsWith('accounting')) {
      frame({
        type: 'assistant',
        uuid: randomUUID(),
        message: {
          content: [
            {
              type: 'tool_use',
              name: 'read',
              id: 'read-1',
              input: { path: 'fixture.txt' },
            },
          ],
        },
      })
      frame({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'read-1', content: 'done' },
          ],
        },
      })
    }
    const reply =
      bridgeInput === 'bridge-silence' ? 'Internal acknowledgement' : '🌱'
    frame({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'thought' },
      },
    })
    frame({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: reply },
      },
    })
    if (text === 'hold' || text === 'idle-race') held = { id, text }
    else finish([id], reply)
  }
}
