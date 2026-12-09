import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import type {
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  SessionConfigOption,
  SessionNotification,
} from '@agentclientprotocol/sdk/unstable'
import type { ExternalPeer, ExternalPrompt } from './transport.ts'

export async function connectAcp(
  child: ChildProcessWithoutNullStreams,
  update?: (notification: SessionNotification) => void,
) {
  const { ClientApp, ndJsonStream } = await import(
    '@agentclientprotocol/sdk/unstable'
  )
  return new ClientApp()
    .onNotification('session/update', ({ params }) => update?.(params))
    .onRequest('session/request_permission', () => ({
      outcome: { outcome: 'cancelled' },
    }))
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
  control?: { url: string; token: string },
): Promise<ExternalPeer> {
  let id = previous
  let options: SessionConfigOption[] = []
  let active: Parameters<ExternalPeer['prompt']>[1] | undefined
  const connection = await connectAcp(child, ({ sessionId, update }) => {
    if (sessionId !== id) return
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
  })
  const agent = connection.agent
  const init = await agent.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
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
  }
  if (previous) {
    if (!init.agentCapabilities?.sessionCapabilities?.resume)
      throw Error(
        'Adapter does not support session/resume. Update the official ACP adapter.',
      )
    const resumed = await agent.request('session/resume', {
      ...params,
      sessionId: previous,
    })
    options = resumed.configOptions ?? []
  } else {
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
    async prompt(input, delta) {
      let replyText = ''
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
        return { status: 'completed', replyText }
      } finally {
        active = undefined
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
