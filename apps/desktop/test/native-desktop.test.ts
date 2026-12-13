import { expect, test } from 'bun:test'
import type { VelaRuntime } from '@glows777/vela'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  resolveDesktopApproval,
  toPendingApproval,
} from '../src/main/runtime-approvals.ts'
import {
  DesktopClientIdTracker,
  stopDesktopTarget,
  submitDesktopMessage,
  toDesktopMessage,
} from '../src/main/runtime-bridge.ts'
import { mapStreamRuntimeEvent } from '../src/main/runtime-stream.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import { ApprovalCard } from '../src/renderer/components/approval-card.tsx'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { visibleMessages } from '../src/renderer/format.ts'
import { applyStreamEvent } from '../src/renderer/session/stream-state.ts'
import {
  applyLocalEventState,
  initialSnapshot,
  mergeSessionMessages,
  reconcileLocalMessages,
  type Snapshot,
  submitLocalFlow,
} from '../src/renderer/store-state.ts'
import type { LocalSubmit, Message, StreamEvent } from '../src/shared/bridge.ts'

const sessionId = 'native-session'
const runId = 'active'
const turn = { sessionId, runId }

for (const driver of ['codex', 'claude-code']) {
  test(`${driver} submits each input through one inbox request and stops only its run`, async () => {
    const session = {
      id: sessionId,
      driver,
      projectId: null,
      kind: 'work',
      name: 'Test',
    }
    let activeRunId: string | undefined
    const prompts: unknown[] = []
    const stopped: unknown[] = []
    const runtime = {
      sessions: {
        get: async () => session,
        list: async () => [session],
        status: async () => ({ activeRunId, session }),
      },
      bindings: { list: async () => [] },
      projects: { list: async () => [] },
      blobs: {
        storeInbound: async ({ filename }: { filename: string }) => ({
          id: 'image-id',
          filename,
        }),
      },
      prompt: async (id: string, input: LocalSubmit) => {
        expect(id).toBe(sessionId)
        prompts.push(input)
        if (input.clientMessageId === 'lost') throw Error('ECONNRESET')
        return { inserted: true, eventId: `event-${input.clientMessageId}` }
      },
      stop: async (...args: unknown[]) => {
        stopped.push(args)
        return true
      },
    } as unknown as VelaRuntime
    const tracker = new DesktopClientIdTracker()
    const send = (
      clientMessageId: string,
      input: LocalSubmit = { text: 'same' },
    ) =>
      submitDesktopMessage(runtime, false, tracker, {
        method: 'submit',
        channel: 'local',
        message: { sessionId, clientMessageId, ...input },
      })
    await send('one')
    activeRunId = runId
    expect(await send('two')).toMatchObject({ messageId: 'event-two' })
    await send('image', {
      text: '',
      images: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        },
      ],
    })
    await send('branch', { text: 'edit', expectedLeafId: 'leaf' })
    session.kind = 'hub'
    await send('queue')
    session.kind = 'work'
    await expect(send('lost')).rejects.toThrow('ECONNRESET')
    expect(prompts).toHaveLength(6)
    for (const [index, id] of [
      'one',
      'two',
      'image',
      'branch',
      'queue',
      'lost',
    ].entries()) {
      expect(prompts[index]).toMatchObject({
        clientMessageId: id,
        dedupeKey: id,
      })
      if (['two', 'image', 'lost'].includes(id))
        expect(prompts[index]).toMatchObject({ steerRunId: runId })
      else expect(prompts[index]).not.toHaveProperty('steerRunId')
    }
    expect(prompts[2]).toMatchObject({
      text: '',
      attachments: [{ blobId: 'image-id', inlineOnly: true }],
    })
    const stop = (id: string) =>
      stopDesktopTarget(runtime, {
        method: 'stop',
        channel: 'local',
        target: { sessionId },
        runId: id,
      })
    expect(await stop('stale')).toBe(false)
    expect(await stop(runId)).toBe(true)
    expect(stopped).toEqual([
      [sessionId, 'Stopped by user', { expectedRunId: runId }],
    ])
  })
}

test('equal inputs survive a lost acknowledgement and reconcile only by their own receipts', async () => {
  let messages: Message[] = []
  let refreshes = 0
  const send = (receiptFirst = false) =>
    submitLocalFlow({
      projectId: null,
      sessionId,
      text: 'same',
      getSnapshot: () => ({
        ...initialSnapshot,
        messages: { [sessionId]: messages },
      }),
      publish: (change) => {
        messages = change.messages![sessionId]!
      },
      mergeMessages: (_, rows) => {
        messages = mergeSessionMessages(messages, rows)
      },
      onUnknown: () => {
        refreshes++
      },
      submit: async () => {
        if (receiptFirst)
          messages = mergeSessionMessages(messages, [
            { ...messages.at(-1)!, id: 'confirmed' },
          ])
        throw Error('socket hang up')
      },
      report: () => {},
      formatError: String,
    })
  expect(await send()).toBe('unknown')
  expect(await send()).toBe('unknown')
  expect(refreshes).toBe(2)
  expect(messages).toHaveLength(2)
  const first = messages[0]!
  const second = messages[1]!
  expect(first.clientMessageId).not.toBe(second.clientMessageId)
  const other = { ...second, id: 'other', clientMessageId: undefined }
  const receipt = { ...second, id: 'second' }
  const partial = reconcileLocalMessages(
    messages,
    [other, receipt],
    undefined,
    'codex',
  )
  expect(partial).toContainEqual(first)
  expect(partial).toHaveLength(3)
  const final = mergeSessionMessages(partial, [
    { ...first, id: 'first' },
    receipt,
  ])
  messages = final
  expect(await send(true)).toBe('accepted')
  expect(refreshes).toBe(2)
  expect(messages.at(-1)?.id).toBe('confirmed')
  expect(final.map((row) => row.id).sort()).toEqual([
    'first',
    'other',
    'second',
  ])
})

test('native activity replays without fake summaries and ends at commit or stop', async () => {
  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  const apply = (event: StreamEvent) => {
    state = applyStreamEvent({ ...state, channel: 'local', event })
  }
  const html = () =>
    renderToStaticMarkup(
      createElement(LiveStreamTurn, {
        sessionId,
        stream: state.streams[sessionId],
      }),
    )
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => {
      if (event.type === 'stream') apply(event.value)
    },
  })
  apply({ ...turn, type: 'run_started' })
  expect(html()).toContain('Waiting for response')
  expect(html()).not.toContain('Thinking')
  const activity = {
    ...turn,
    type: 'reasoning_state' as const,
    seq: 1,
    active: true,
  }
  await dispatcher.hydrateSession(sessionId, runId, async () => [activity])
  expect(html()).toContain('Thinking…')
  expect(html()).not.toContain('aria-expanded')
  expect(state.streams[sessionId]?.thinking).toBe('')
  apply({ ...turn, type: 'run_finished', suspended: true })
  expect(html()).toBe('')
  apply(activity)
  expect(html()).toBe('')
  apply({ ...turn, type: 'run_started' })
  expect(html()).toContain('Waiting for response')
  apply(activity)
  expect(html()).toContain('Thinking…')
  dispatcher.enqueueDelta({ ...activity, seq: 2, active: false })
  await dispatcher.settle(sessionId)
  expect(html()).toContain('Waiting for response')
  dispatcher.enqueueDelta({
    ...turn,
    type: 'thinking_delta',
    contentIndex: 0,
    seq: 3,
    delta: 'Checking files',
  })
  const answer = {
    ...turn,
    type: 'text_delta' as const,
    contentIndex: 1,
    seq: 4,
    delta: 'Done',
  }
  dispatcher.enqueueDelta(answer)
  dispatcher.enqueueDelta(answer)
  await dispatcher.settle(sessionId)
  expect(html()).toContain('aria-expanded="false"')
  expect(state.streams[sessionId]).toMatchObject({
    text: 'Done',
    thinking: 'Checking files',
    thinkingActive: false,
  })
  apply({
    ...turn,
    type: 'message_committed',
    role: 'assistant',
    messageId: 'result-a',
    deltaSeq: 4,
  })
  apply(activity)
  apply(answer)
  expect(state.streams[sessionId]).toMatchObject({
    text: '',
    thinking: '',
    thinkingActive: false,
  })
  apply({ ...answer, seq: 5 })
  expect(state.streams[sessionId]?.text).toBe('Done')
  const retry = mapStreamRuntimeEvent({
    ...turn,
    type: 'auto_retry_start',
    attempt: 1,
    maxAttempts: 2,
    delayMs: 10,
    errorMessage: 'Interrupted',
    seq: 8,
    projectId: null,
    timestamp: new Date().toISOString(),
  })
  apply(retry!)
  expect(html()).toContain('Waiting for response')
  expect(html()).not.toContain('Done')
  apply({ ...activity, seq: 6 })
  expect(html()).toContain('Thinking…')
  expect(html()).not.toContain('aria-expanded')
  apply({ ...turn, type: 'run_finished' })
  expect(html()).toBe('')
  apply({ ...turn, type: 'run_started', reset: true })
  apply({ ...activity, seq: 6 })
  apply({ ...answer, seq: 7 })
  expect(html()).toBe('')
})

test('a tool already streaming at commit has one card through approval and resume', () => {
  let snapshot: Snapshot = initialSnapshot
  const apply = (event: StreamEvent) => {
    snapshot = {
      ...snapshot,
      ...applyStreamEvent({ ...snapshot, channel: 'local', event }),
    }
  }
  const tool = { ...turn, toolCallId: 'call', toolName: 'read' }
  apply({ ...turn, type: 'run_started' })
  apply({ ...tool, type: 'tool_started' })
  apply({ ...tool, type: 'tool_output_delta', delta: 'preview' })
  const row: Message = {
    id: 'result',
    sessionId,
    role: 'assistant',
    text: '',
    createdAt: new Date().toISOString(),
    tools: [{ id: 'call', name: 'read', status: 'pending' }],
  }
  applyLocalEventState({
    value: {
      ...turn,
      version: 1,
      type: 'message',
      id: 'evt',
      time: row.createdAt,
      data: row,
    },
    snapshot,
    attempts: new Map(),
    publish: () => {},
    mergeSessions: () => {},
    mergeMessages: (id, messages, streams) => {
      snapshot = {
        ...snapshot,
        messages: { [id]: messages },
        streams: streams!,
      }
    },
  })
  expect(snapshot.streams[sessionId]?.tools).toEqual([])
  expect(snapshot.messages[sessionId]?.[0]?.tools).toMatchObject([
    { status: 'running', output: 'preview' },
  ])
  apply({
    ...turn,
    type: 'message_committed',
    messageId: row.id,
    role: 'assistant',
  })
  apply({ ...turn, type: 'run_finished', suspended: true })
  expect(snapshot.streams[sessionId]).toBeUndefined()
  apply({ ...turn, type: 'run_started' })
  apply({ ...tool, type: 'tool_finished', isError: true, output: 'Denied' })
  const refreshed = reconcileLocalMessages(snapshot.messages[sessionId]!, [row])
  expect(refreshed[0]?.tools).toMatchObject([
    { status: 'error', output: 'Denied' },
  ])
  expect(snapshot.streams[sessionId]?.tools).toEqual([])
})

test('equal permission prompts bind only to the pending request and its explicit option', async () => {
  const request = {
    id: 'second',
    sessionId,
    runId,
    toolCallRowId: null,
    toolCallId: null,
    decidedBy: null,
    decisionReason: null,
    resolvedAt: null,
    toolName: 'wait_for_input',
    summary: 'Read file?',
    input: {
      native: { kind: 'permission', request: { private: 'hidden' } },
      question: 'Read file?',
      options: [
        { id: 'allow', label: 'Allow once' },
        { id: 'deny', label: 'Deny' },
      ],
    },
    status: 'pending' as const,
    createdAt: new Date().toISOString(),
  }
  const approval = toPendingApproval(request)
  expect(approval.input).toEqual({
    question: request.input.question,
    options: request.input.options,
  })
  const form = toPendingApproval({
    ...request,
    id: 'form',
    input: {
      ...request.input,
      reason: 'Provide a folder',
      native: { kind: 'form' },
    },
  })
  expect(form).toMatchObject({
    replyMode: 'answer',
    reason: 'Provide a folder',
    options: request.input.options,
  })
  expect(
    renderToStaticMarkup(
      createElement(ApprovalCard, {
        approval: form,
        onResolve: async () => true,
      }),
    ),
  ).toContain('Custom reply')
  const html = renderToStaticMarkup(
    createElement(ApprovalCard, {
      approval,
      duplicatePromptInMessages: true,
      onResolve: async () => true,
    }),
  )
  expect(html).toContain('data-approval-id="second"')
  expect(html).toContain('Read file?')
  expect(html).toContain('Deny')
  expect(html).not.toContain('Custom reply')
  const decisions: unknown[] = []
  const runtime = {
    settings: { get: async () => ({ lark: { enabled: false } }) },
    bindings: { list: async () => [] },
    projects: { list: async () => [] },
    sessions: {
      get: async () => ({ id: sessionId, kind: 'work', projectId: null }),
    },
    approvals: {
      list: async () => [request],
      resolve: async (input: unknown) => {
        decisions.push(input)
        return { approval: request }
      },
    },
  } as unknown as VelaRuntime
  const answer = (approvalId: string) =>
    resolveDesktopApproval(runtime, {
      approvalId,
      decision: 'approved',
      optionId: 'deny',
    })
  expect(await answer('first')).toBe(false)
  expect(await answer('second')).toBe(true)
  expect(decisions).toEqual([
    {
      approvalId: 'second',
      decision: 'approved',
      optionId: 'deny',
      decidedBy: 'Vela app',
    },
  ])
})

for (const results of [1, 2]) {
  test(`history replay preserves both equal inputs and ${results} distinct result rows`, () => {
    const user = (id: string): Message => ({
      sessionId,
      role: 'user',
      text: 'same',
      id: `pending:${id}`,
      clientMessageId: id,
      createdAt: '2026-12-01T00:00:00Z',
    })
    const pending = [user('a'), user('b')]
    const rows = [
      ...pending.map(
        (message, index) =>
          toDesktopMessage({
            ...message,
            id: `input-${index}`,
            runId,
            kind: 'message',
            content: message.text,
            clientMessageIds: [message.clientMessageId!],
          })!,
      ),
      ...Array.from(
        { length: results },
        (_, index) =>
          toDesktopMessage({
            ...turn,
            id: `result-${index}`,
            kind: 'message',
            role: 'assistant',
            details: { nativePart: { final: index === results - 1 } },
            text: 'same answer',
            content: [{ type: 'text', text: 'same answer' }],
            createdAt: `2026-12-01T00:00:0${index + 1}Z`,
          })!,
      ),
    ]
    const live = mergeSessionMessages(pending, rows)
    const shown = visibleMessages(
      { ...initialSnapshot, messages: { [sessionId]: live } },
      sessionId,
    )
    expect(shown).toHaveLength(3)
    expect(shown[2]?.text).toBe(Array(results).fill('same answer').join('\n\n'))
    expect(live).toEqual(rows)
    expect(mergeSessionMessages(live, rows)).toEqual(rows)
    expect(
      reconcileLocalMessages(live, rows, undefined, 'claude-code'),
    ).toEqual(rows)
  })
}
