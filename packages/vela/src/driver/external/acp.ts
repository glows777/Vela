import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import type {
  CursorUpdate,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  SessionConfigOption,
  SessionNotification,
} from '@agentclientprotocol/sdk/unstable'
import type { AskExternal } from './decisions.ts'
import { elicit, permission } from './questions.ts'
import type { RuntimeControlConnection } from './role-guidance.ts'
import type { ExternalPeer, ExternalPrompt } from './transport.ts'

export async function connectAcp(
  child: ChildProcessWithoutNullStreams,
  update?: (notification: SessionNotification) => void,
  askFor?: (session: unknown) => AskExternal | undefined,
) {
  const { ClientApp, ndJsonStream } = await import(
    '@agentclientprotocol/sdk/unstable'
  )
  return new ClientApp()
    .onNotification('session/update', ({ params }) => update?.(params))
    .onRequest('session/request_permission', ({ params, signal }) =>
      permission(params, askFor?.(params.sessionId), signal),
    )
    .onRequest('elicitation/create', ({ params, signal }) =>
      elicit(
        params,
        askFor?.('sessionId' in params ? params.sessionId : undefined),
        signal,
      ),
    )
    .connect(
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ),
    )
}

function blocks({ text, images }: ExternalPrompt) {
  return [...(text ? [{ type: 'text' as const, text }] : []), ...images]
}

export async function openAcp(
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  previous: string | null,
  control?: RuntimeControlConnection,
  ask?: AskExternal,
  observer?: {
    cursor: (id: string, update: CursorUpdate) => void
    chunk: (role: 'assistant' | 'user', id: string | null | undefined) => void
  },
  forkOnly = false,
): Promise<ExternalPeer> {
  let id = previous
  let options: SessionConfigOption[] = []
  let active: Parameters<ExternalPeer['prompt']>[1] | undefined
  let onTool: Parameters<ExternalPeer['prompt']>[2]
  let cost: { currency: string; amount: number } | undefined
  let model: string | undefined
  let lastCost: typeof cost
  let costBefore: typeof cost
  const connection = await connectAcp(
    child,
    ({ sessionId, update }) => {
      if (sessionId !== id) return
      if (update.sessionUpdate === 'cursor_update')
        observer?.cursor(sessionId, update)
      if (
        active &&
        (update.sessionUpdate === 'user_message_chunk' ||
          update.sessionUpdate === 'agent_message_chunk')
      )
        observer?.chunk(
          update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant',
          update.messageId,
        )
      if (
        update.sessionUpdate === 'tool_call' ||
        update.sessionUpdate === 'tool_call_update'
      )
        onTool?.({
          id: update.toolCallId,
          name: update.title ?? '',
          status: update.status ?? undefined,
          input: update.rawInput,
          output: update.rawOutput,
          content: update.content,
        })
      if (update.sessionUpdate === 'usage_update' && update.cost) {
        cost = lastCost = update.cost
        const reported = update._meta?.['_claude/model']
        if (typeof reported === 'string') model = reported
      }
      if (update.sessionUpdate === 'config_option_update')
        options = update.configOptions
      if (
        (update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk') &&
        update.content.type === 'text'
      ) {
        active?.(
          update.sessionUpdate === 'agent_message_chunk'
            ? 'text_delta'
            : 'thinking_delta',
          update.content.text,
          0,
        )
      }
    },
    (sid) => (id && sid === id ? ask : undefined),
  )
  const agent = connection.agent
  const init = await agent.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: {} }, session: { cursors: {} } },
  })
  if (init.protocolVersion !== 1)
    throw Error(`Expected ACP v1, received ${init.protocolVersion}`)
  if (control && !init.agentCapabilities?.mcpCapabilities?.http)
    throw Error(
      'This project session requires an ACP adapter with HTTP MCP support',
    )
  const params: NewSessionRequest = {
    cwd,
    mcpServers: control
      ? [
          {
            name: 'vela_runtime',
            type: 'http',
            url: control.url,
            headers: [
              { name: 'Authorization', value: `Bearer ${control.token}` },
            ],
          },
        ]
      : [],
    ...(control?.guidance &&
      init.agentCapabilities?.sessionCapabilities?.systemPrompt && {
        systemPrompt: {
          mode: 'append',
          content: [{ type: 'text', text: control.guidance }],
        },
      }),
  }
  if (previous && !forkOnly) {
    if (!init.agentCapabilities?.sessionCapabilities?.resume)
      throw Error(
        'Adapter does not support session/resume. Update the official ACP adapter.',
      )
    const resumed = await agent.request('session/resume', {
      ...params,
      sessionId: previous,
    })
    options = resumed.configOptions ?? []
  } else if (!previous) {
    const created = await agent.request<NewSessionResponse, NewSessionRequest>(
      'session/new',
      params,
    )
    id = created.sessionId
    options = created.configOptions ?? []
  }
  const sessionId = id!
  const steering = init._meta?.steering as { supported?: boolean } | undefined
  return {
    id: sessionId,
    ...(init.agentCapabilities?.sessionCapabilities?.fork && {
      branch: async (cursorId?: string, destination = cwd) => {
        const result = await agent.request('session/fork', {
          sessionId,
          cwd: destination,
          mcpServers: [],
          ...(cursorId === undefined ? {} : { cursorId }),
        })
        if (!result.sessionId || result.sessionId === sessionId)
          throw Error('ACP fork did not return a distinct child session ID')
        return { cancelled: false, file: result.sessionId }
      },
    }),
    async prompt(input, delta, tool) {
      onTool = tool
      let replyText = ''
      costBefore = lastCost
      cost = undefined
      const selected = options.find(
        (o) => o.category === 'model' && o.type === 'select',
      )
      if (selected?.type === 'select') model = selected.currentValue
      active = (kind, text, index) => {
        if (kind === 'text_delta') replyText += text
        delta(kind, text, index)
      }
      try {
        const result = await agent.request<PromptResponse, PromptRequest>(
          'session/prompt',
          { sessionId, prompt: blocks(input) },
        )
        if (result.stopReason === 'cancelled') return { status: 'stopped' }
        return {
          status: 'completed',
          replyText,
          report: {
            model,
            usage: result.usage ?? undefined,
            cost,
            // Claude Code's result.total_cost_usd restarts with its SDK query, including on resume.
            ...(init.agentInfo?.name ===
              '@agentclientprotocol/claude-agent-acp' && {
              costBefore: costBefore ?? { currency: 'USD', amount: 0 },
            }),
          },
        }
      } finally {
        active = undefined
        onTool = undefined
      }
    },
    async steer(input) {
      if (!active || steering?.supported !== true) return false
      const result = await agent.request<{ outcome: string }>(
        '_session/steering',
        {
          sessionId,
          prompt: blocks(input),
          _meta: { steering: { idleBehavior: 'promptRequired' } },
        },
      )
      if (result.outcome === 'promptRequired') return false
      if (result.outcome !== 'injected')
        throw Error(`Unexpected ACP steer outcome: ${result.outcome}`)
      return true
    },
    cancel: () => agent.notify('session/cancel', { sessionId }),
    async set(category, value) {
      const option = options.find(
        (item) => item.category === category && item.type === 'select',
      )
      if (option?.type !== 'select')
        throw Error(`Adapter does not advertise a ${category} selection`)
      if (option.currentValue === value) return
      const updated = await agent.request('session/set_config_option', {
        sessionId,
        configId: option.id,
        value,
      })
      options = updated.configOptions
      if (
        !options.some(
          (item) =>
            item.id === option.id &&
            item.type === 'select' &&
            item.currentValue === value,
        )
      )
        throw Error(`Adapter did not select ${category} ${value}`)
    },
  }
}
