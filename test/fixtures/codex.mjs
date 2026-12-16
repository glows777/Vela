import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { exerciseBridge } from './driver-bridge.mjs'

export function probe(method, levels = ['low']) {
  switch (method) {
    case 'initialize':
      return {
        userAgent: 'fixture',
        codexHome: process.env.CODEX_HOME ?? process.env.HOME ?? process.cwd(),
      }
    case 'config/read':
      return { config: {} }
    case 'configRequirements/read':
      return { requirements: null }
    case 'permissionProfile/list':
      return {
        data: [
          { id: ':read-only', allowed: true },
          { id: ':workspace', allowed: true },
          { id: ':danger-full-access', allowed: true },
        ],
        nextCursor: null,
      }
    case 'model/list':
      return {
        data: Object.entries(
          process.env.TEST_CODEX_MODEL_MATRIX === 'disjoint'
            ? { a: ['xhigh'], b: ['medium', 'high'] }
            : { a: levels, b: levels },
        ).map(([model, supported]) => ({
          model,
          isDefault: model === 'a',
          hidden: false,
          displayName: model,
          supportedReasoningEfforts: supported.map((reasoningEffort) => ({
            reasoningEffort,
          })),
        })),
        nextCursor: null,
      }
  }
}
export async function appServer(log, record, send) {
  let threadId, turnId, text, control
  let model = 'a',
    effort
  let cwd = process.cwd()
  const file = (id) => `${log}.${id}`
  const read = (id) =>
    existsSync(file(id)) ? JSON.parse(readFileSync(file(id), 'utf8')) : []
  const write = (rows) => writeFileSync(file(threadId), JSON.stringify(rows))
  const emit = (method, params, id) =>
    send({ method, id, params: { threadId, turnId, ...params } })
  const item = (type, id, extra) =>
    emit('item/completed', { item: { type, id, ...extra } })
  const user = (clientId) => item('userMessage', clientId, { clientId })
  let sandbox = {
    type: 'workspaceWrite',
    networkAccess: false,
    writableRoots: [],
    excludeSlashTmp: true,
    excludeTmpdirEnvVar: true,
  }
  let profile = null
  const settings = () => ({
    cwd,
    model,
    activePermissionProfile: profile,
    runtimeWorkspaceRoots: [cwd],
    environments: [{ cwd, runtimeWorkspaceRoots: [cwd] }],
    approvalPolicy:
      sandbox.type === 'dangerFullAccess' ? 'never' : 'on-request',
    approvalsReviewer: 'user',
    sandbox,
  })
  function finish(status = 'completed') {
    const turns = read(threadId)
    turns.at(-1).status = status
    write(turns)
    const last = {
      inputTokens: 12,
      outputTokens: 3,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 15,
    }
    emit('thread/tokenUsage/updated', {
      tokenUsage: { last, total: { ...last, totalTokens: turns.length * 15 } },
    })
    emit('turn/completed', { turn: { id: turnId, status } })
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line)
    const { id, method, params: p } = req
    const reply = (result) => send({ id, result })
    const fail = (message) => send({ id, error: { code: -32600, message } })
    record({
      req: p?.config ? { ...req, params: { ...p, config: undefined } } : req,
    })
    const result = probe(method, ['low', 'high'])
    if (result) {
      reply(result)
      continue
    }
    if (method === 'initialized') continue
    if (!method && id === 'dialog-1') {
      record({ decision: req.result })
      if (!text.includes('hold acknowledgement')) {
        item('agentMessage', 'decision', { text: 'decision received' })
        finish()
      }
    } else if (method === 'thread/turns/list') {
      reply({ data: read(p.threadId), nextCursor: null })
    } else if (
      ['thread/start', 'thread/resume', 'thread/fork'].includes(method)
    ) {
      threadId = method === 'thread/resume' ? p.threadId : crypto.randomUUID()
      cwd = p.cwd ?? process.cwd()
      if (p.permissions) profile = { id: p.permissions, extends: null }
      if (p.permissions === ':danger-full-access')
        sandbox = { type: 'dangerFullAccess' }
      if (p.permissions === ':read-only')
        sandbox = { type: 'readOnly', networkAccess: false }
      if (p.sandbox === 'workspace-write' && process.env.TEST_MODE_GATE) {
        while (!existsSync(process.env.TEST_MODE_GATE))
          await new Promise((done) => setTimeout(done, 10))
        fail('managed policy')
        continue
      }
      model = p.model ?? model
      effort = method === 'thread/resume' ? 'high' : 'low'
      if (method === 'thread/fork') {
        const source = read(p.threadId)
        const index = source.findIndex((t) => t.id === p.lastTurnId)
        if (index < 0 || p.lastTurnId === 'reject point') {
          fail('Invalid cut')
          continue
        }
        write(source.slice(0, index + 1))
      }
      const server = p.config?.mcp_servers?.vela_runtime
      if (server) {
        control = { url: server.url, headers: server.http_headers }
        const client = new Client({ name: 'fixture', version: '1' })
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(server.url), {
              requestInit: { headers: control.headers },
            }),
          )
          record({ instructions: client.getInstructions() })
        } finally {
          await client.close()
        }
      }
      reply({
        ...settings(),
        reasoningEffort: effort,
        modelProvider: p.modelProvider,

        thread: {
          id: threadId,
          cwd,
          ephemeral: !!p.ephemeral,
          environments: [
            { environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] },
          ],
          path: null,
          turns: [],
          forkedFromId: method === 'thread/fork' ? p.threadId : null,
        },
      })
    } else if (method === 'thread/settings/update') {
      if (p.effort === effort && !p.model && !p.sandboxPolicy) {
        reply({})
        continue
      }
      model = p.model ?? model
      effort = p.effort ?? effort
      sandbox = p.sandboxPolicy ?? sandbox
      emit('thread/settings/updated', {
        threadSettings: { ...settings(), effort, sandboxPolicy: sandbox },
      })
      reply({})
    } else if (method === 'turn/start') {
      text = p.input[0].text
      turnId = text === 'reject point' ? text : crypto.randomUUID()
      const turns = read(threadId)
      if (text === 'revoke first') turns.shift()
      write([...turns, { id: turnId, status: 'interrupted' }])
      reply({ turn: { id: turnId } })
      user(p.clientUserMessageId)
      // Simulate losing the writer after accepting input but before a terminal result.
      if (text === 'exit') process.exit(7)
      if (text.includes('native decision') && !text.includes('continuation')) {
        const extra = text.includes('two fields')
        emit(
          'mcpServer/elicitation/request',
          {
            mode: 'form',
            message: 'Choose the route',
            requestedSchema: {
              type: 'object',
              properties: {
                choice: { type: 'string', enum: ['once', 'other'] },
                ...(extra && {
                  quantity: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 5,
                    title: 'Quantity',
                  },
                }),
              },
              required: extra ? ['choice', 'quantity'] : ['choice'],
            },
          },
          'dialog-1',
        )
        continue
      }
      if (text.includes('bridge-silence'))
        record({ bridge: await exerciseBridge(control, 'bridge-silence') })
      if (text.startsWith('accounting'))
        item('mcpToolCall', 'read-1', {
          tool: 'read',
          status: 'completed',
          result: 'done',
        })
      item('reasoning', 'summary', { summary: ['thought'] })
      item('agentMessage', 'message', { text: '🌱' })
      if (text !== 'hold' && text !== 'idle-race') finish()
    } else if (method === 'turn/steer') {
      if (text === 'idle-race') fail('no active turn to steer')
      else {
        user(p.clientUserMessageId)
        item('agentMessage', 'adjustment', { text: 'adjusted' })
        reply({ turnId })
      }
      finish()
    } else if (method === 'turn/interrupt') {
      reply({})
      finish('interrupted')
    } else throw Error(`Unexpected Codex method ${method}`)
  }
}
