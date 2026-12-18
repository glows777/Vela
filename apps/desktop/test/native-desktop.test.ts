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
import {
  fetchActiveToolFinishes,
  resolveStreamHydrationTarget,
} from '../src/main/runtime-session-history.ts'
import { mapStreamRuntimeEvent } from '../src/main/runtime-stream.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import { ApprovalCard } from '../src/renderer/components/approval-card.tsx'
import {
  hasLiveTurnIndicator,
  LiveStreamTurn,
} from '../src/renderer/components/live-turn.tsx'
import { StateMark } from '../src/renderer/components/state-mark.tsx'
import { ThinkingBlock } from '../src/renderer/components/thinking-block.tsx'
import { visibleMessages } from '../src/renderer/format.ts'
import {
  applyStreamEvent,
  commitLiveStep,
  retireCommittedLarkSpans,
} from '../src/renderer/session/stream-state.ts'
import {
  applyLocalEventState,
  initialSnapshot,
  mergeSessionMessages,
  reconcileLocalMessages,
  type Snapshot,
  submitLocalFlow,
} from '../src/renderer/store-state.ts'
import type {
  Event,
  LocalSubmit,
  Message,
  StreamEvent,
} from '../src/shared/bridge.ts'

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
  expect(html()).toContain('data-thinking-mark="active"')
  expect(html()).not.toContain('Thinking')
  const activity = {
    ...turn,
    type: 'reasoning_state' as const,
    seq: 1,
    active: true,
  }
  await dispatcher.hydrateSession(sessionId, runId, async () => [activity])
  expect(html()).toContain('Thinking…')
  expect(html()).toContain('data-thinking-mark="active"')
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
  expect(approval.kind).toBe('tool_approval')
  expect(approval.replyMode).toBe('choice')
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
  expect(html).toContain('data-approval-kind="tool_approval"')
  expect(html).toContain('aria-label="Tool approval request"')
  expect(html).toContain('Needs you · Tool approval')
  expect(html).not.toContain('Needs you · Question')
  expect(html).not.toContain('wait_for_input')
  expect(html).not.toContain('<pre')
  expect(html).toContain('Read file?')
  expect(html).toContain('Allow once')
  expect(html).toContain('Deny')
  expect(html).toContain('Cancel')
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

test('Codex approval pause keeps reply text and completed shell row through reattach, resume, and terminal cleanup (#931)', async () => {
  type StreamStore = ReturnType<typeof applyStreamEvent>
  const makeView = () => {
    let state: StreamStore = { streams: {}, messages: {}, finishedRuns: {} }
    return {
      get state() {
        return state
      },
      apply(event: StreamEvent) {
        state = applyStreamEvent({
          ...state,
          channel: 'local',
          driver: 'codex',
          event,
        })
      },
      html() {
        return renderToStaticMarkup(
          createElement(LiveStreamTurn, {
            sessionId,
            stream: state.streams[sessionId],
          }),
        )
      },
    }
  }
  const count = (haystack: string, needle: string) =>
    haystack.split(needle).length - 1

  const now = '2026-12-16T16:00:00.000Z'
  const durableEvents: Array<Record<string, unknown>> = [
    {
      seq: 1,
      sessionId,
      projectId: null,
      timestamp: now,
      type: 'run_started',
      runId,
      trigger: 'user',
      inboxEventIds: [],
    },
    {
      seq: 2,
      sessionId,
      projectId: null,
      timestamp: now,
      type: 'tool_finished',
      runId,
      toolCallId: 'cmd-ls',
      toolName: 'commandExecution',
      isError: false,
      durationMs: 3600,
      result: 'status.json',
    },
    {
      seq: 3,
      sessionId,
      projectId: null,
      timestamp: now,
      type: 'run_finished',
      runId,
      status: 'waiting_human',
    },
  ]
  const fakeRt = {
    events: {
      list: async (opts?: { afterSeq?: number }) =>
        durableEvents.filter(
          (e) =>
            opts?.afterSeq === undefined || (e.seq as number) > opts.afterSeq,
        ),
    },
  } as unknown as VelaRuntime
  const sessionMeta = { id: sessionId, createdAt: now }

  const live = makeView()
  live.apply({ ...turn, type: 'run_started' })
  live.apply({
    ...turn,
    type: 'text_delta',
    contentIndex: 0,
    seq: 1,
    delta: 'First answer: I will list the files.',
  })
  live.apply({
    ...turn,
    type: 'toolcall_end',
    contentIndex: 1,
    seq: 2,
    toolCallId: 'cmd-ls',
    toolName: 'commandExecution',
    input: 'ls -la && cat status.json',
  })
  live.apply({
    ...turn,
    type: 'tool_started',
    toolCallId: 'cmd-ls',
    toolName: 'commandExecution',
    input: 'ls -la && cat status.json',
  })
  live.apply({
    ...turn,
    type: 'tool_finished',
    toolCallId: 'cmd-ls',
    toolName: 'commandExecution',
    isError: false,
    durationMs: 3600,
    output: 'status.json',
  })
  live.apply({
    ...turn,
    type: 'text_delta',
    contentIndex: 2,
    seq: 3,
    delta: 'Second answer: listing done, still thinking.',
  })
  live.apply({ ...turn, type: 'reasoning_state', seq: 4, active: true })
  live.apply({
    ...turn,
    type: 'toolcall_end',
    contentIndex: 3,
    seq: 5,
    toolCallId: 'cmd-rm',
    toolName: 'commandExecution',
    input: 'rm -rf build-cache',
  })
  live.apply({
    ...turn,
    type: 'tool_started',
    toolCallId: 'cmd-rm',
    toolName: 'commandExecution',
    input: 'rm -rf build-cache',
  })

  // Pause on approval: keep reply and command rows, stop thinking/running indicators.
  live.apply({ ...turn, type: 'run_finished', suspended: true })
  const pausedStream = live.state.streams[sessionId]
  expect(pausedStream).toBeDefined()
  expect(pausedStream?.thinkingActive).toBe(false)
  expect(pausedStream?.suspended).toBe(true)
  expect(pausedStream?.tools.find((t) => t.id === 'cmd-ls')?.status).toBe(
    'done',
  )
  expect(pausedStream?.tools.find((t) => t.id === 'cmd-rm')?.status).toBe(
    'pending',
  )
  expect(live.state.finishedRuns[sessionId]).toBeUndefined()

  // Stray reasoning_state cannot reopen thinking while suspended.
  live.apply({ ...turn, type: 'reasoning_state', seq: 6, active: true })
  expect(live.state.streams[sessionId]?.thinkingActive).toBe(false)

  const pausedHtml = live.html()
  expect(count(pausedHtml, 'First answer: I will list the files.')).toBe(1)
  expect(
    count(pausedHtml, 'Second answer: listing done, still thinking.'),
  ).toBe(1)
  expect(pausedHtml).toContain('ls -la')
  expect(pausedHtml).toContain('data-tool-status="done"')
  expect(pausedHtml).not.toContain('Thinking…')
  expect(pausedHtml).not.toContain('Waiting for response')
  expect(pausedHtml).not.toContain('data-thinking-mark="active"')
  expect(pausedHtml).not.toContain('data-typing="true"')
  expect(pausedHtml).not.toContain('Worked for')

  // fetchActiveToolFinishes preserves completed command rows during waiting_human and after same-run resume.
  const finishesWhileWaiting = await fetchActiveToolFinishes(
    fakeRt,
    sessionMeta,
    runId,
  )
  expect(finishesWhileWaiting?.has('cmd-ls')).toBe(true)

  // Resume with same runId (e.g. after Allow once or Deny) keeps earlier content and clears suspended.
  durableEvents.push({
    seq: 4,
    sessionId,
    projectId: null,
    timestamp: now,
    type: 'run_started',
    runId,
    trigger: 'approval',
    inboxEventIds: [],
  })
  const finishesAfterResume = await fetchActiveToolFinishes(
    fakeRt,
    sessionMeta,
    runId,
  )
  expect(finishesAfterResume?.has('cmd-ls')).toBe(true)

  live.apply({ ...turn, type: 'run_started' })
  expect(live.state.streams[sessionId]?.suspended).toBeUndefined()
  live.apply({
    ...turn,
    type: 'text_delta',
    contentIndex: 4,
    seq: 7,
    delta: 'Fourth answer: after approval resumed.',
  })
  const resumedHtml = live.html()
  expect(count(resumedHtml, 'First answer: I will list the files.')).toBe(1)
  expect(
    count(resumedHtml, 'Second answer: listing done, still thinking.'),
  ).toBe(1)
  expect(count(resumedHtml, 'Fourth answer: after approval resumed.')).toBe(1)
  expect(count(resumedHtml, 'status.json')).toBe(1)

  // Terminal completion retires stream and toolFinishes; replacement run also clears.
  live.apply({ ...turn, type: 'run_finished' })
  expect(live.state.streams[sessionId]).toBeUndefined()
  expect(live.state.finishedRuns[sessionId]).toEqual([runId])

  durableEvents.push({
    seq: 5,
    sessionId,
    projectId: null,
    timestamp: now,
    type: 'run_finished',
    runId,
    status: 'completed',
  })
  expect(
    await fetchActiveToolFinishes(fakeRt, sessionMeta, runId),
  ).toBeUndefined()
})

test('resolveStreamHydrationTarget and suspended hydrateSession reattach without duplication (#931)', async () => {
  const now = '2026-12-16T16:10:00.000Z'
  const sid = 's-reattach'
  const rid = 'r-reattach'
  const makeRt = (opts: {
    activeRunId: string | null
    state: 'running' | 'waiting_human' | 'idle'
    approvals?: Array<{ runId: string }>
    latestEvents?: Array<Record<string, unknown>>
  }) =>
    ({
      sessions: {
        status: async () => ({
          activeRunId: opts.activeRunId,
          session: { id: sid, state: opts.state },
        }),
      },
      approvals: { list: async () => opts.approvals ?? [] },
      events: { list: async () => opts.latestEvents ?? [] },
    }) as unknown as VelaRuntime

  expect(
    await resolveStreamHydrationTarget(
      makeRt({ activeRunId: rid, state: 'running' }),
      { id: sid, state: 'running' },
    ),
  ).toEqual({ runId: rid, suspended: false })
  expect(
    await resolveStreamHydrationTarget(
      makeRt({
        activeRunId: null,
        state: 'waiting_human',
        approvals: [{ runId: rid }],
      }),
      { id: sid, state: 'waiting_human' },
    ),
  ).toEqual({ runId: rid, suspended: true })
  // Post-resolution / pre-claim window where approval list is empty but session is still waiting_human.
  expect(
    await resolveStreamHydrationTarget(
      makeRt({
        activeRunId: null,
        state: 'waiting_human',
        approvals: [],
        latestEvents: [
          { seq: 3, type: 'run_finished', runId: rid, status: 'waiting_human' },
        ],
      }),
      { id: sid, state: 'waiting_human' },
    ),
  ).toEqual({ runId: rid, suspended: true })
  expect(
    await resolveStreamHydrationTarget(
      makeRt({
        activeRunId: null,
        state: 'waiting_human',
        approvals: [],
        latestEvents: [{ seq: 4, type: 'run_started', runId: rid }],
      }),
      { id: sid, state: 'waiting_human' },
    ),
  ).toEqual({ runId: rid, suspended: false })
  expect(
    await resolveStreamHydrationTarget(
      makeRt({ activeRunId: null, state: 'idle' }),
      { id: sid, state: 'waiting_human' },
    ),
  ).toBeUndefined()

  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: () => {},
  })

  // Built-in wait_for_input (empty buffer) and reasoning_state-only emit nothing on suspended reattach.
  const emptyEvents: Event[] = []
  await dispatcher.hydrateSession(
    sid,
    rid,
    async () => [],
    { target: (e) => emptyEvents.push(e) },
    undefined,
    { suspended: true },
  )
  await dispatcher.hydrateSession(
    sid,
    rid,
    async () => [
      {
        type: 'reasoning_state',
        sessionId: sid,
        runId: rid,
        active: true,
        seq: 1,
      },
    ],
    { target: (e) => emptyEvents.push(e) },
    undefined,
    { suspended: true },
  )
  expect(emptyEvents).toEqual([])

  // Reattaching a fresh window while waiting_human replays earlier text and completed shell row once, suspended.
  const buffered = [
    {
      type: 'text_delta' as const,
      sessionId: sid,
      runId: rid,
      contentIndex: 0,
      seq: 2,
      delta: 'First answer',
    },
    {
      type: 'toolcall_end' as const,
      sessionId: sid,
      runId: rid,
      contentIndex: 1,
      seq: 3,
      toolCall: {
        toolCallId: 'c1',
        toolName: 'commandExecution',
        input: 'ls -la',
      },
    },
    {
      type: 'text_delta' as const,
      sessionId: sid,
      runId: rid,
      contentIndex: 2,
      seq: 4,
      delta: 'Second answer',
    },
  ]
  const toolFinish = new Map([
    [
      'c1',
      {
        seq: 10,
        sessionId: sid,
        projectId: null,
        timestamp: now,
        type: 'tool_finished' as const,
        runId: rid,
        toolCallId: 'c1',
        toolName: 'commandExecution',
        isError: false,
        output: 'ok',
        result: 'ok',
      },
    ],
  ])
  const win2Events: StreamEvent[] = []
  const othersEvents: Event[] = []
  await dispatcher.hydrateSession(
    sid,
    rid,
    async () => buffered,
    {
      target: (e) => {
        if (e.type === 'stream') win2Events.push(e.value)
      },
      others: (e) => othersEvents.push(e),
    },
    async () => toolFinish,
    { suspended: true },
  )
  expect(othersEvents).toEqual([])
  expect(win2Events.at(-1)).toEqual({
    type: 'run_finished',
    sessionId: sid,
    runId: rid,
    suspended: true,
  })

  let win2: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  for (const ev of win2Events) {
    win2 = applyStreamEvent({
      ...win2,
      channel: 'local',
      driver: 'codex',
      event: ev,
    })
  }
  expect(win2.streams[sid]?.suspended).toBe(true)
  expect(win2.streams[sid]?.thinkingActive).toBe(false)
  expect(win2.streams[sid]?.tools).toMatchObject([{ id: 'c1', status: 'done' }])
  expect('durationMs' in win2.streams[sid]!.tools[0]!).toBe(false)
  expect(win2.streams[sid]?.text).toBe('First answerSecond answer')

  // Group Live badge is hidden while suspended.
  const groupPausedHtml = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId: sid,
      stream: win2.streams[sid],
      group: true,
    }),
  )
  expect(groupPausedHtml).not.toContain('>Live<')

  // Resume + reattach after resume (win3) keeps earlier text + new text once; output wakes pending tool.
  win2 = applyStreamEvent({
    ...win2,
    channel: 'local',
    driver: 'codex',
    event: { type: 'run_started', sessionId: sid, runId: rid },
  })
  win2 = applyStreamEvent({
    ...win2,
    channel: 'local',
    driver: 'codex',
    event: {
      type: 'text_delta',
      sessionId: sid,
      runId: rid,
      contentIndex: 3,
      seq: 5,
      delta: 'Fourth answer',
    },
  })
  win2 = applyStreamEvent({
    ...win2,
    channel: 'local',
    driver: 'codex',
    event: {
      type: 'toolcall_end',
      sessionId: sid,
      runId: rid,
      contentIndex: 4,
      seq: 6,
      toolCallId: 'c2',
      toolName: 'commandExecution',
      input: 'rm -rf build-cache',
    },
  })
  win2 = applyStreamEvent({
    ...win2,
    channel: 'local',
    driver: 'codex',
    event: {
      type: 'tool_output_delta',
      sessionId: sid,
      runId: rid,
      toolCallId: 'c2',
      toolName: 'commandExecution',
      delta: 'removed',
      seq: 7,
    },
    nowMs: 500,
  })
  expect(win2.streams[sid]?.tools.find((t) => t.id === 'c2')).toMatchObject({
    status: 'running',
    output: 'removed',
  })

  const win3Events: StreamEvent[] = []
  await dispatcher.hydrateSession(
    sid,
    rid,
    async () => [
      ...buffered,
      {
        type: 'text_delta',
        sessionId: sid,
        runId: rid,
        contentIndex: 3,
        seq: 5,
        delta: 'Fourth answer',
      },
    ],
    {
      target: (e) => {
        if (e.type === 'stream') win3Events.push(e.value)
      },
    },
    async () => toolFinish,
  )
  let win3: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  for (const ev of win3Events) {
    win3 = applyStreamEvent({
      ...win3,
      channel: 'local',
      driver: 'codex',
      event: ev,
    })
  }
  expect(win3.streams[sid]?.suspended).toBeUndefined()
  expect(win3.streams[sid]?.text).toBe('First answerSecond answerFourth answer')
  expect(win3.streams[sid]?.tools).toMatchObject([{ id: 'c1', status: 'done' }])

  // Delivered commit boundary withholds already-committed deltas on suspended reattach.
  dispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: sid,
    runId: rid,
    contentIndex: 3,
    seq: 5,
    delta: 'Fourth answer',
  })
  dispatcher.noteCommitIngress(sid, rid, 20, 'm-final')
  dispatcher.noteCommitDelivered(sid, rid, 20)
  const afterCommitEvents: Event[] = []
  await dispatcher.hydrateSession(
    sid,
    rid,
    async () => buffered,
    { target: (e) => afterCommitEvents.push(e) },
    undefined,
    { suspended: true },
  )
  expect(afterCommitEvents).toEqual([])

  // commitLiveStep and retireCommittedLarkSpans drop emptied suspended streams instead of leaving them blank.
  const suspendedLocal = {
    [sid]: {
      channel: 'local' as const,
      runId: rid,
      text: 'Partial',
      thinking: '',
      thinkingActive: false,
      suspended: true,
      tools: [],
    },
  }
  const handed = commitLiveStep(
    suspendedLocal,
    {
      id: 'm1',
      sessionId: sid,
      role: 'assistant',
      text: 'Partial',
      createdAt: now,
    },
    rid,
  )
  expect(handed?.[sid]).toBeUndefined()

  const suspendedLark = {
    [sid]: {
      channel: 'lark' as const,
      runId: rid,
      text: 'Sent',
      thinking: '',
      thinkingActive: false,
      suspended: true,
      tools: [],
      pendingCommits: [{ messageId: 'lm1', text: 'Sent', thinking: '' }],
    },
  }
  expect(
    retireCommittedLarkSpans(suspendedLark, sid, [
      {
        id: 'row1',
        sessionId: sid,
        role: 'assistant',
        text: 'Sent',
        sourceMessageId: 'lm1',
        createdAt: now,
      },
    ])[sid],
  ).toBeUndefined()

  // Replacement run clears suspended stream; fetchActiveToolFinishes clears on replacement run too.
  const replaced = applyStreamEvent({
    streams: suspendedLocal,
    messages: {},
    channel: 'local',
    event: { type: 'run_started', sessionId: sid, runId: 'r-other' },
  })
  expect(replaced.streams[sid]?.runId).toBe('r-other')
  expect(replaced.streams[sid]?.text).toBe('')
  expect(replaced.streams[sid]?.suspended).toBeUndefined()

  const historyEvents = [
    {
      seq: 1,
      sessionId: sid,
      projectId: null,
      timestamp: now,
      type: 'run_started',
      runId: rid,
    },
    {
      seq: 2,
      sessionId: sid,
      projectId: null,
      timestamp: now,
      type: 'tool_finished',
      runId: rid,
      toolCallId: 'c1',
      toolName: 'commandExecution',
      isError: false,
    },
    {
      seq: 3,
      sessionId: sid,
      projectId: null,
      timestamp: now,
      type: 'run_finished',
      runId: rid,
      status: 'waiting_human',
    },
    {
      seq: 4,
      sessionId: sid,
      projectId: null,
      timestamp: now,
      type: 'run_started',
      runId: 'r-other',
    },
  ]
  const histRt = {
    events: { list: async () => historyEvents },
  } as unknown as VelaRuntime
  expect(
    await fetchActiveToolFinishes(
      histRt,
      { id: sid, createdAt: now },
      'r-other',
    ),
  ).toEqual(new Map())
  expect(
    await fetchActiveToolFinishes(histRt, { id: sid, createdAt: now }, rid),
  ).toBeUndefined()
})

test('Lark suspended run_finished drops already-committed wait_for_input previews while keeping uncommitted work (#931)', () => {
  const now = '2026-12-16T17:00:00.000Z'
  const sid = 'lark-topic-wfi'
  const rid = 'r-lark-wfi'
  const apply = (
    state: ReturnType<typeof applyStreamEvent>,
    event: StreamEvent,
  ) => applyStreamEvent({ ...state, channel: 'lark', event })

  // 1. Unopened Lark topic running built-in wait_for_input followed by the matching text prompt.
  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  state = apply(state, { type: 'run_started', sessionId: sid, runId: rid })
  state = apply(state, {
    type: 'toolcall_end',
    sessionId: sid,
    runId: rid,
    contentIndex: 0,
    seq: 1,
    toolCallId: 'tc-wfi',
    toolName: 'wait_for_input',
    input: { reason: 'Which colour should I use?' },
  })
  state = apply(state, {
    type: 'tool_started',
    sessionId: sid,
    runId: rid,
    toolCallId: 'tc-wfi',
    toolName: 'wait_for_input',
    input: { reason: 'Which colour should I use?' },
  })
  state = apply(state, {
    type: 'tool_finished',
    sessionId: sid,
    runId: rid,
    toolCallId: 'tc-wfi',
    toolName: 'wait_for_input',
    isError: false,
    output: 'waiting',
  })
  state = apply(state, {
    type: 'message_committed',
    sessionId: sid,
    runId: rid,
    messageId: 'm1',
    role: 'assistant',
  })
  state = apply(state, {
    type: 'text_delta',
    sessionId: sid,
    runId: rid,
    contentIndex: 0,
    seq: 2,
    delta: 'Which colour should I use?',
  })
  state = apply(state, {
    type: 'message_committed',
    sessionId: sid,
    runId: rid,
    messageId: 'm2',
    role: 'assistant',
  })
  expect(state.streams[sid]?.pendingCommits?.length).toBe(2)
  state = apply(state, {
    type: 'run_finished',
    sessionId: sid,
    runId: rid,
    suspended: true,
  })
  expect(state.streams[sid]).toBeUndefined()
  expect(state.finishedRuns[sid]).toBeUndefined()

  // 2. Lark turn with an intermediate committed step followed by uncommitted text + tool:
  //    keeps only the uncommitted tail and records the dropped commit ID as retired so its
  //    later Lark receipt cannot erase the open tail.
  const midSid = 'lark-topic-mid'
  const midRid = 'r-lark-mid'
  let mid: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  mid = apply(mid, { type: 'run_started', sessionId: midSid, runId: midRid })
  mid = apply(mid, {
    type: 'text_delta',
    sessionId: midSid,
    runId: midRid,
    contentIndex: 0,
    seq: 1,
    delta: 'Committed intro',
  })
  mid = apply(mid, {
    type: 'toolcall_end',
    sessionId: midSid,
    runId: midRid,
    contentIndex: 1,
    seq: 2,
    toolCallId: 'c-old',
    toolName: 'commandExecution',
    input: 'pwd',
  })
  mid = apply(mid, {
    type: 'tool_finished',
    sessionId: midSid,
    runId: midRid,
    toolCallId: 'c-old',
    toolName: 'commandExecution',
    isError: false,
  })
  mid = apply(mid, {
    type: 'message_committed',
    sessionId: midSid,
    runId: midRid,
    messageId: 'm-intro',
    role: 'assistant',
  })
  mid = apply(mid, {
    type: 'toolcall_end',
    sessionId: midSid,
    runId: midRid,
    contentIndex: 0,
    seq: 3,
    toolCallId: 'c-open',
    toolName: 'commandExecution',
    input: 'ls',
  })
  mid = apply(mid, {
    type: 'tool_finished',
    sessionId: midSid,
    runId: midRid,
    toolCallId: 'c-open',
    toolName: 'commandExecution',
    isError: false,
  })
  mid = apply(mid, {
    type: 'text_delta',
    sessionId: midSid,
    runId: midRid,
    contentIndex: 1,
    seq: 4,
    delta: 'Still working',
  })
  mid = apply(mid, {
    type: 'run_finished',
    sessionId: midSid,
    runId: midRid,
    suspended: true,
  })
  expect(mid.streams[midSid]).toMatchObject({
    text: 'Still working',
    suspended: true,
    thinkingActive: false,
    pendingCommits: undefined,
  })
  expect(mid.streams[midSid]?.tools.map((t) => t.id)).toEqual(['c-open'])
  expect(mid.streams[midSid]?.retiredCommits).toContain('m-intro')
  const afterReceipt = retireCommittedLarkSpans(mid.streams, midSid, [
    {
      id: 'lark-row-1',
      sessionId: midSid,
      role: 'assistant',
      text: 'Committed intro',
      sourceMessageId: 'm-intro',
      sourceRunId: midRid,
      createdAt: now,
    },
  ])
  expect(afterReceipt[midSid]?.text).toBe('Still working')
  expect(afterReceipt[midSid]?.tools.map((t) => t.id)).toEqual(['c-open'])

  // 3. Lark Codex turn with no prior commit keeps its uncommitted reply and completed tool.
  const openSid = 'lark-topic-open'
  const openRid = 'r-lark-open'
  let open: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  open = apply(open, {
    type: 'run_started',
    sessionId: openSid,
    runId: openRid,
  })
  open = apply(open, {
    type: 'text_delta',
    sessionId: openSid,
    runId: openRid,
    contentIndex: 0,
    seq: 1,
    delta: 'Before approval',
  })
  open = apply(open, {
    type: 'toolcall_end',
    sessionId: openSid,
    runId: openRid,
    contentIndex: 1,
    seq: 2,
    toolCallId: 'c1',
    toolName: 'commandExecution',
    input: 'ls',
  })
  open = apply(open, {
    type: 'tool_finished',
    sessionId: openSid,
    runId: openRid,
    toolCallId: 'c1',
    toolName: 'commandExecution',
    isError: false,
  })
  open = apply(open, {
    type: 'run_finished',
    sessionId: openSid,
    runId: openRid,
    suspended: true,
  })
  expect(open.streams[openSid]).toMatchObject({
    text: 'Before approval',
    suspended: true,
    thinkingActive: false,
  })
  expect(open.streams[openSid]?.tools.map((t) => t.id)).toEqual(['c1'])
})

test('hasLiveTurnIndicator suppresses composer-top thinking during active text/thinking/tools and triggers only on inter-step gaps', () => {
  expect(hasLiveTurnIndicator(undefined)).toBe(false)
  expect(
    hasLiveTurnIndicator({
      runId: 'r1',
      thinking: '',
      thinkingActive: false,
      text: '',
      tools: [],
      suspended: true,
    }),
  ).toBe(false)
  // Initial waiting stream is already rendered by LiveStreamTurn.
  expect(
    hasLiveTurnIndicator({
      runId: 'r1',
      thinking: '',
      thinkingActive: false,
      text: '',
      tools: [],
    }),
  ).toBe(true)
  // Active text_delta stream has its own typing indicator (no duplicate composer-top Thinking…).
  expect(
    hasLiveTurnIndicator({
      runId: 'r1',
      thinking: '',
      thinkingActive: false,
      text: 'Streaming answer',
      tools: [],
      blocks: [{ type: 'text', text: 'Streaming answer', index: 0 }],
    }),
  ).toBe(true)
  // Completed tool with no trailing text/thinking is an inter-step gap -> composer-top Thinking… should show.
  expect(
    hasLiveTurnIndicator({
      runId: 'r1',
      thinking: '',
      thinkingActive: false,
      text: 'Checking tests…',
      tools: [
        {
          id: 't1',
          name: 'shell',
          status: 'done',
          input: 'bun test',
        },
      ],
      blocks: [
        { type: 'text', text: 'Checking tests…', index: 0 },
        { type: 'tool', id: 't1' },
      ],
    }),
  ).toBe(false)
  // Active running tool already renders its own live indicator.
  expect(
    hasLiveTurnIndicator({
      runId: 'r1',
      thinking: '',
      thinkingActive: false,
      text: '',
      tools: [
        {
          id: 't1',
          name: 'shell',
          status: 'running',
          input: 'bun test',
        },
      ],
      blocks: [{ type: 'tool', id: 't1' }],
    }),
  ).toBe(true)
  // StateMark running renders working arc (NOT 3x3 ThinkingMark) and collapsed ThinkingBlock renders static thought spark.
  const runningMarkHtml = renderToStaticMarkup(
    createElement(StateMark, { state: 'running' }),
  )
  expect(runningMarkHtml).toContain('data-status-mark="working"')
  expect(runningMarkHtml).not.toContain('data-thinking-mark')

  const settledThoughtHtml = renderToStaticMarkup(
    createElement(ThinkingBlock, {
      text: 'Completed reasoning',
      active: false,
      sessionId: 's-settled',
      blockId: 'm-settled',
    }),
  )
  expect(settledThoughtHtml).toContain('data-status-mark="thought"')
  expect(settledThoughtHtml).not.toContain('data-thinking-mark')
  expect(settledThoughtHtml).not.toContain('vela-thinking-mark')
})
