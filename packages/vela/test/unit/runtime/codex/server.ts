import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

let threadId = 'source'
let turnId = 'active'
const scenario = process.env.SCENARIO
const runtimeRefusal = scenario === 'runtime-refusal'
interface RefusalState {
  nextThread: number
  nextTurn: number
  turnsByThread: Record<string, Array<{ id: string; status: string }>>
  startedTurn?: string
}
function loadState(): RefusalState {
  const file = process.env.STATE_FILE
  if (!file || !existsSync(file))
    return { nextThread: 1, nextTurn: 1, turnsByThread: {} }
  return JSON.parse(readFileSync(file, 'utf8')) as RefusalState
}
function saveState(state: RefusalState) {
  const file = process.env.STATE_FILE
  if (file) writeFileSync(file, JSON.stringify(state))
}
let controlToken = ''
const send = (frame: unknown) =>
  process.stdout.write(`${JSON.stringify(frame)}\n`)
const emit = (method: string, params: object, id?: number) =>
  send({ id, method, params: { threadId, turnId, ...params } })
function item(
  type: string,
  id: string,
  props: object = {},
  method = 'item/completed',
) {
  emit(method, { item: { type, id, ...props } })
}
function finish(status = 'completed', error?: unknown) {
  emit('turn/completed', {
    turn: { id: turnId, status, ...(error !== undefined && { error }) },
  })
}
function usage(totalTokens: number) {
  const last = {
    inputTokens: 20,
    cachedInputTokens: 5,
    cacheWriteInputTokens: 2,
    outputTokens: 8,
    reasoningOutputTokens: 1,
    totalTokens: 28,
  }
  emit('thread/tokenUsage/updated', {
    tokenUsage: { last, total: { ...last, totalTokens } },
  })
}
let full = false
function thread(id: string, cwd: string) {
  return {
    thread: {
      id,
      cwd,
      sessionId: 'wrong-id',
      forkedFromId: id === 'child' ? threadId : null,
      ephemeral: false,
      environments: [
        { environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] },
      ],
    },
    cwd,
    model: 'fast',
    runtimeWorkspaceRoots: [cwd],
    activePermissionProfile: {
      id: full ? ':danger-full-access' : ':read-only',
    },
    approvalPolicy: full ? 'never' : 'untrusted',
    approvalsReviewer: 'user',
    sandbox: full
      ? { type: 'dangerFullAccess' }
      : { type: 'readOnly', networkAccess: false },
  }
}
function prompt(text: string) {
  if (text === 'exit') process.exit(1)
  if (text === 'fail') return finish('failed')
  if (text === 'fail-detail')
    return finish('failed', {
      message: 'Quota exceeded for sk-proj-secret123456\nretry later',
      additionalDetails: 'token=tok-secret-99',
    })
  if (text === 'bad-turn') {
    emit('turn/completed', {
      turn: { id: turnId, status: 'bogus', detail: 'private-body' },
    })
    return
  }
  if (text === 'approval' || text === 'stop') {
    emit(
      'mcpServer/elicitation/request',
      {
        mode: 'form',
        serverName: 'vela_runtime',
        message: 'Allow task?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      },
      45,
    )
    return
  }
  emit('turn/completed', {
    threadId: 'another',
    turn: { id: turnId, status: 'failed' },
  })
  emit('turn/completed', { turn: { id: 'previous', status: 'failed' } })
  item('agentMessage', 'progress', { text: 'checking', phase: 'commentary' })
  item('reasoning', 'reason', {}, 'item/started')
  emit('item/reasoning/textDelta', { itemId: 'reason', delta: 'private' })
  emit('item/reasoning/summaryTextDelta', {
    itemId: 'reason',
    delta: 'summary',
  })
  item('reasoning', 'reason', { summary: ['summary'] })
  item(
    'mcpToolCall',
    'tool',
    { tool: 'session_list', arguments: {} },
    'item/started',
  )
  emit('item/mcpToolCall/progress', { itemId: 'tool', message: 'working' })
  item('mcpToolCall', 'tool', { tool: 'session_list', result: 'tool output' })
  usage(280)
  usage(280)
}
assert(!process.argv.join(' ').includes('fake-token'))
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line)
  const reply = (value: unknown) => send({ id, result: value })
  if (!method) {
    assert.equal(id, 45)
    item('agentMessage', 'answer', { text: result.action })
    finish()
    continue
  }
  switch (method) {
    case 'initialize':
      reply({ userAgent: 'fixture', codexHome: process.env.CODEX_HOME })
      break
    case 'initialized':
      break
    case 'configRequirements/read':
      reply({
        requirements: {
          modelProvider: scenario === 'forced-provider' ? 'managed' : null,
          allowedModelProviders:
            scenario === 'provider-list' ? ['managed'] : null,
          allowedSandboxModes:
            scenario === 'blocked'
              ? ['read-only']
              : ['read-only', 'danger-full-access'],
          allowedApprovalPolicies:
            scenario === 'blocked-approval' ? ['on-request'] : null,
        },
      })
      break
    case 'permissionProfile/list':
      reply({
        data: [
          { id: ':read-only', allowed: true },
          { id: ':danger-full-access', allowed: scenario !== 'profile-denied' },
        ],
        nextCursor: null,
      })
      break
    case 'config/read':
      reply({ config: { mcp_servers: { other: { enabled: true } } } })
      break
    case 'model/list': {
      const model = p.cursor ? 'slow' : 'fast'
      reply({
        data: [
          {
            model,
            displayName: model,
            hidden: false,
            isDefault: !!p.cursor,
            supportedReasoningEfforts: [
              { reasoningEffort: p.cursor ? 'high' : 'none' },
              { reasoningEffort: 'ultra' },
            ],
          },
        ],
        nextCursor: p.cursor && scenario !== 'repeat' ? null : 'next',
      })
      break
    }
    case 'thread/start':
    case 'thread/resume': {
      const cwd = process.cwd()
      if (method === 'thread/start') assert.equal(p.cwd, undefined)
      if (p.ephemeral) {
        assert.equal(p.environments, undefined)
        assert.equal(p.runtimeWorkspaceRoots, undefined)
        assert(
          !p.approvalPolicy &&
            !p.permissions &&
            !p.sandbox &&
            !p.approvalsReviewer,
        )
        assert.deepEqual(p.config.mcp_servers, { other: { enabled: false } })
        assert.equal(
          p.config.model_providers[p.modelProvider].supports_websockets,
          false,
        )
        const base = thread('lookup', cwd)
        reply({
          ...base,
          modelProvider: p.modelProvider,
          thread: {
            ...base.thread,
            ephemeral: scenario !== 'bad-lookup',
            ...(scenario === 'remote-lookup' && {
              environments: [
                { environmentId: 'remote', cwd, runtimeWorkspaceRoots: [cwd] },
              ],
            }),
            turns: [],
            path: null,
          },
        })
        break
      }
      if (runtimeRefusal) {
        const auth = p.config?.mcp_servers?.vela_runtime?.http_headers
          ?.Authorization as string | undefined
        if (auth?.startsWith('Bearer ')) {
          controlToken = auth.slice('Bearer '.length)
          if (process.env.TOKEN_FILE)
            writeFileSync(process.env.TOKEN_FILE, controlToken)
        }
        full = p.permissions === ':danger-full-access'
        const state = loadState()
        if (method === 'thread/resume') {
          const prior = state.turnsByThread[p.threadId] ?? []
          if (!prior.length) {
            send({
              id,
              error: {
                code: -32600,
                message: `no rollout found for thread id ${p.threadId}`,
              },
            })
            break
          }
          threadId = p.threadId
        } else {
          threadId = `source-${state.nextThread++}`
          saveState(state)
        }
        reply(thread(threadId, cwd))
        break
      }
      if (method === 'thread/resume') {
        assert.equal(p.threadId, threadId)
        assert.equal(p.permissions, ':read-only')
        assert.equal(p.approvalPolicy, 'untrusted')
        assert.equal(p.approvalsReviewer, 'user')
        assert.deepEqual(p.runtimeWorkspaceRoots, [cwd])
      } else if (p.permissions) {
        assert.equal(p.permissions, ':danger-full-access')
        assert.equal(p.approvalPolicy, 'never')
        full = true
      }
      if (p.config)
        assert.equal(
          p.config.mcp_servers.vela_runtime.http_headers.Authorization,
          'Bearer fake-token',
        )
      const actual = thread(threadId, cwd)
      reply({
        ...actual,
        ...(scenario === 'wrong-profile' && {
          activePermissionProfile: { id: 'work' },
        }),
        ...(scenario === 'wrong-roots' && {
          runtimeWorkspaceRoots: [cwd, '/stale'],
        }),
        ...(scenario === 'wrong-sandbox' && {
          sandbox: { type: 'readOnly', networkAccess: false },
        }),
        ...(scenario === 'missing-policy' && { sandbox: undefined }),
        ...(scenario === 'wrong-reviewer' && {
          approvalsReviewer: 'auto_review',
        }),
        ...(scenario === 'wrong-approval' && { approvalPolicy: 'on-request' }),
      })
      break
    }
    case 'thread/turns/list': {
      if (runtimeRefusal) {
        const state = loadState()
        reply({ data: state.turnsByThread[p.threadId] ?? [], nextCursor: null })
        break
      }
      const more = !p.cursor && (p.threadId === 'source' || scenario === 'tip')
      reply({
        data: [{ id: p.cursor ? 'two' : 'one', status: 'completed' }],
        nextCursor: more ? 'more' : null,
      })
      break
    }
    case 'thread/fork':
      assert.equal(p.lastTurnId, 'one')
      assert.equal(p.permissions, ':danger-full-access')
      assert.equal(p.approvalPolicy, 'never')
      full = true
      reply(thread('child', p.cwd))
      break
    case 'thread/settings/update': {
      assert.equal(p.effort, 'none')
      const initial = thread(threadId, process.cwd())
      emit('thread/settings/updated', {
        threadSettings: {
          ...initial,
          sandboxPolicy: initial.sandbox,
          environments: [
            { cwd: initial.cwd, runtimeWorkspaceRoots: [initial.cwd] },
          ],
          effort: p.effort,
        },
      })
      reply({})
      break
    }
    case 'turn/start': {
      assert.equal(p.threadId, threadId)
      assert(!p.sandboxPolicy && !p.approvalPolicy && !p.approvalsReviewer)
      if (runtimeRefusal) {
        const text = p.input[0].text as string
        if (text === 'refuse-first') {
          send({
            id,
            error: {
              code: -32000,
              message: 'stream disconnected: upstream returned 503 overloaded',
            },
          })
          break
        }
        if (text === 'refuse-secret') {
          send({
            id,
            error: {
              code: -32600,
              message: `lock busy; credential=CCC666 aws_secret_access_key=WWW777 secret_key=abc123secret token 'QQQ888' Authorization: Bearer ${controlToken}`,
            },
          })
          break
        }
        if (text === 'refuse-and-exit') {
          process.stdout.write(
            `${JSON.stringify({ id, error: { code: -32000, message: 'capacity exhausted' } })}\n`,
            () => process.exit(1),
          )
          break
        }
        if (text === 'drop-mid-start') process.exit(1)
        const state = loadState()
        turnId = `turn-${state.nextTurn++}`
        item('userMessage', `u-${turnId}`, { clientId: p.clientUserMessageId })
        if (text === 'hold-for-steer') {
          state.startedTurn = turnId
          saveState(state)
          reply({ turn: { id: turnId } })
          break
        }
        item('agentMessage', `a-${turnId}`, {
          text: `reply:${text}`,
          phase: 'final_answer',
        })
        finish()
        const turns = state.turnsByThread[threadId] ?? []
        turns.push({ id: turnId, status: 'completed' })
        state.turnsByThread[threadId] = turns
        saveState(state)
        reply({ turn: { id: turnId } })
        break
      }
      item('userMessage', 'first', { clientId: p.clientUserMessageId })
      prompt(p.input[0].text)
      reply({ turn: { id: turnId } })
      break
    }
    case 'turn/steer':
      assert.equal(p.expectedTurnId, turnId)
      if (runtimeRefusal) {
        send({
          id,
          error: { code: -32602, message: 'invalid turn state' },
        })
        break
      }
      if (scenario === 'inactive' || scenario === 'uncertain') {
        send({
          id,
          error:
            scenario === 'inactive'
              ? { code: -32600, message: 'no active turn to steer' }
              : {
                  code: -32602,
                  message:
                    'invalid turn state (Authorization: Bearer secret-failure)',
                },
        })
        finish()
        break
      }
      if (scenario !== 'missing')
        item('userMessage', 'second', { clientId: p.clientUserMessageId })
      usage(308)
      item('agentMessage', 'answer', { text: 'final', phase: 'final_answer' })
      finish()
      reply({ turnId })
      break
    case 'turn/interrupt':
      assert.equal(p.turnId, turnId)
      reply({})
      finish('interrupted')
      break
    default:
      throw Error(`Unexpected method ${method}`)
  }
}
