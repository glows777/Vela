import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@glows777/vela'
import { LiveTurnProjector } from '../../../packages/vela/src/runtime/live-turn-projector.ts'
import {
  createSessionStreamDispatcher,
  type SessionStreamDispatcher,
} from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import { readLarkGroupHistory } from '../src/renderer/store-history.ts'
import {
  initialSnapshot,
  reconcileLarkMessagesSnapshot,
  type Snapshot,
} from '../src/renderer/store-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

// The #625 event orders, driven through the real LiveTurnProjector, session stream dispatcher,
// and renderer reducer.

const answer = 'Status: all checks passed.'

function row(sessionId: string, id: string, text: string): Message {
  return {
    sessionId,
    id,
    role: 'assistant',
    text,
    createdAt: '2026-12-07T00:00:00Z',
  }
}

function makeProjectorHarness(
  channel: 'local' | 'lark',
  sessionId: string,
  initialMessages: Message[] = [],
) {
  let state: Snapshot = {
    ...initialSnapshot,
    messages:
      initialMessages.length > 0 ? { [sessionId]: initialMessages } : {},
  }
  const published: Event[] = []
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    published.push(event)
    state = {
      ...state,
      ...applyStreamEvent({
        streams: state.streams,
        messages: state.messages,
        finishedRuns: state.finishedRuns,
        channel,
        event: event.value,
      }),
    }
  }
  const projector = new LiveTurnProjector(undefined, { coalesceMs: 0 })
  const dispatcher: SessionStreamDispatcher = createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => channel,
    isLarkAuthorized: async () => channel === 'lark',
  })
  const unsub = projector.subscribe((patchEvent) => {
    dispatcher.applyLiveStatePatch(patchEvent, async () =>
      projector.getLiveState(patchEvent.sessionId),
    )
  })
  let seq = 1
  const durable = (
    payload: Omit<
      RuntimeEvent,
      'seq' | 'sessionId' | 'projectId' | 'timestamp'
    >,
  ) => {
    projector.onDurableEvent({
      ...payload,
      seq: seq++,
      sessionId,
      projectId: null,
      timestamp: '2026-12-07T00:00:00.000Z',
    } as RuntimeEvent)
  }
  return {
    projector,
    dispatcher,
    durable,
    delta: (runId: string, delta: string, contentIndex = 0) =>
      projector.onDelta({
        type: 'text_delta',
        sessionId,
        runId,
        contentIndex,
        delta,
      }),
    commit: (runId: string, messageId: string, text = answer) =>
      durable({
        type: 'message_committed',
        runId,
        messageId,
        message: { role: 'assistant', content: text },
      }),
    history: (messages: Message[]) => {
      state =
        channel === 'lark'
          ? {
              ...state,
              ...reconcileLarkMessagesSnapshot(state, sessionId, messages),
            }
          : { ...state, messages: { [sessionId]: messages } }
    },
    visible: () =>
      visibleStream(state.streams, sessionId, state.messages[sessionId] ?? [])
        ?.text,
    page: () => state.messages[sessionId] ?? [],
    published,
    dispose: () => {
      unsub()
      projector.dispose()
      dispatcher.dispose()
    },
  }
}

test('(e) Local: hydrateFromLiveState replays a fresh projected step even when it repeats a committed answer', async () => {
  const sessionId = 'local-e'
  const runId = 'run-e'
  const h = makeProjectorHarness('local', sessionId, [
    row(sessionId, 'local-a1', answer),
  ])
  const window2 = createSessionStreamDispatcher({
    publish: () => {},
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
  })
  const w2Events: Event[] = []
  const w2 = createSessionStreamDispatcher({
    publish: (e) => w2Events.push(e),
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
  })
  try {
    h.durable({ type: 'run_started', runId, trigger: 'user' })
    h.delta(runId, answer)
    h.commit(runId, 'm-1')
    h.delta(runId, answer)
    await h.dispatcher.settle(sessionId)

    await w2.hydrateFromLiveState(
      sessionId,
      h.projector.getLiveState(sessionId),
    )
    await w2.settle(sessionId)
    const snap = w2Events.at(-1)
    expect(
      snap?.type === 'stream' && snap.value.type === 'live_turn_snapshot'
        ? snap.value.liveTurn?.text
        : undefined,
    ).toBe(answer)
    expect(h.visible()).toBe(answer)
  } finally {
    window2.dispose()
    w2.dispose()
    h.dispose()
  }
})

test('(f) Local: hydrateFromLiveState after commit does not replay the committed step', async () => {
  const sessionId = 'local-f'
  const runId = 'run-f'
  const h = makeProjectorHarness('local', sessionId, [
    row(sessionId, 'local-a1', answer),
  ])
  const w2Events: Event[] = []
  const w2 = createSessionStreamDispatcher({
    publish: (e) => w2Events.push(e),
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
  })
  try {
    h.durable({ type: 'run_started', runId, trigger: 'user' })
    h.delta(runId, answer)
    h.commit(runId, 'm-1')
    await h.dispatcher.settle(sessionId)

    await w2.hydrateFromLiveState(
      sessionId,
      h.projector.getLiveState(sessionId),
    )
    await w2.settle(sessionId)
    const snap = w2Events.at(-1)
    expect(
      snap?.type === 'stream' && snap.value.type === 'live_turn_snapshot'
        ? snap.value.liveTurn
        : 'missing',
    ).toMatchObject({ text: '', lastCommittedMessageId: 'm-1' })
    expect(h.visible()).toBe('')
  } finally {
    w2.dispose()
    h.dispose()
  }
})

test('(g) Local reconnect: empty liveTurn replays nothing and a fresh step repeating committed text is visible', async () => {
  const sessionId = 'local-g'
  const runId = 'run-g'
  const h = makeProjectorHarness('local', sessionId, [
    row(sessionId, 'local-a1', answer),
  ])
  try {
    await h.dispatcher.hydrateFromLiveState(
      sessionId,
      h.projector.getLiveState(sessionId),
    )
    expect(h.visible() ?? '').toBe('')

    h.durable({ type: 'run_started', runId, trigger: 'user' })
    h.delta(runId, answer)
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe(answer)
  } finally {
    h.dispose()
  }
})

test('Local: a fresh step repeating a committed answer is visible immediately', async () => {
  const sessionId = 'local-repeat'
  const runId = 'run-repeat'
  const h = makeProjectorHarness('local', sessionId, [
    row(sessionId, 'local-a1', answer),
  ])
  try {
    h.durable({ type: 'run_started', runId, trigger: 'user' })
    h.delta(runId, answer)
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe(answer)
    h.commit(runId, 'm-9')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('')
    h.delta(runId, answer)
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe(answer)
  } finally {
    h.dispose()
  }
})

test('(a) Lark: delta, commit, full row retires the preview; the next identical delta is visible', async () => {
  const sessionId = 'lark-a'
  const runId = 'run-a'
  const h = makeProjectorHarness('lark', sessionId)
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, 'Status:')
    h.commit(runId, 'internal-a1', 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('Status:')

    h.history([
      {
        id: 'external-user',
        sessionId,
        role: 'user',
        text: 'run checks',
        createdAt: '2026-12-07T00:00:00Z',
      },
      {
        id: 'external-a1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-a1',
      },
    ])
    expect(h.visible()).toBe('')

    h.delta(runId, answer)
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe(answer)
  } finally {
    h.dispose()
  }
})

test('(b) Lark: a commit before the step delta keeps the fresh delta through a later row', async () => {
  const sessionId = 'lark-b'
  const runId = 'run-b'
  const h = makeProjectorHarness('lark', sessionId)
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.commit(runId, 'internal-b1', answer)
    h.delta(runId, 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('Status:')

    h.history([
      {
        id: 'external-b1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-b1',
      },
    ])
    expect(h.visible()).toBe('Status:')
  } finally {
    h.dispose()
  }
})

test('(c) Lark: history first, then commit, then duplicate revision patch is a no-op', async () => {
  const sessionId = 'lark-c'
  const runId = 'run-c'
  const h = makeProjectorHarness('lark', sessionId, [
    {
      id: 'external-user',
      sessionId,
      role: 'user',
      text: 'run checks',
      createdAt: '2026-12-07T00:00:00Z',
    },
    {
      id: 'external-c1',
      sessionId,
      role: 'assistant',
      text: answer,
      createdAt: '2026-12-07T00:00:01Z',
      sourceMessageId: 'internal-c1',
    },
  ])
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, 'Status:')
    h.commit(runId, 'internal-c1', 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('')

    // Replayed patch with stale revision <= current is dropped.
    h.dispatcher.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 1,
        revision: 2,
        durableThroughSeq: 1,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Status:' }],
        },
      },
      async () => undefined,
    )
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('')
  } finally {
    h.dispose()
  }
})

test('(d) Lark: consecutive commits in one run retire their own spans', async () => {
  const sessionId = 'lark-d'
  const runId = 'run-d'
  const h = makeProjectorHarness('lark', sessionId)
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, 'Status:')
    h.commit(runId, 'internal-d1', 'Status:')
    await h.dispatcher.settle(sessionId)
    h.history([
      {
        id: 'external-d1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d1',
      },
    ])
    expect(h.visible()).toBe('')

    h.delta(runId, 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('Status:')

    h.commit(runId, 'internal-d2', 'Status:')
    await h.dispatcher.settle(sessionId)
    h.history([
      {
        id: 'external-d1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d1',
      },
      {
        id: 'external-d2',
        sessionId,
        role: 'assistant',
        text: 'Status:',
        createdAt: '2026-12-07T00:00:02Z',
        sourceMessageId: 'internal-d2',
      },
    ])
    expect(h.visible()).toBe('')

    h.delta(runId, 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('Status:')
  } finally {
    h.dispose()
  }
})

test('(d) Lark: a late row for an earlier step keeps the next step addressable', async () => {
  const sessionId = 'lark-d2'
  const runId = 'run-d2'
  const h = makeProjectorHarness('lark', sessionId)
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, 'Status:')
    h.commit(runId, 'internal-d2a', 'Status:')
    h.delta(runId, 'Status:')
    await h.dispatcher.settle(sessionId)

    h.history([
      {
        id: 'external-d2a',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d2a',
      },
    ])
    expect(h.visible()).toBe('Status:')

    h.commit(runId, 'internal-d2b', 'Status:')
    await h.dispatcher.settle(sessionId)
    h.history([
      {
        id: 'external-d2a',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d2a',
      },
      {
        id: 'external-d2b',
        sessionId,
        role: 'assistant',
        text: 'Status:',
        createdAt: '2026-12-07T00:00:02Z',
        sourceMessageId: 'internal-d2b',
      },
    ])
    expect(h.visible()).toBe('')
  } finally {
    h.dispose()
  }
})

test('(g) Lark reconnect: empty liveTurn replays nothing and a fresh step is visible', async () => {
  const sessionId = 'lark-g'
  const runId = 'run-g'
  const h = makeProjectorHarness('lark', sessionId, [
    {
      id: 'external-g1',
      sessionId,
      role: 'assistant',
      text: answer,
      createdAt: '2026-12-07T00:00:01Z',
      sourceMessageId: 'internal-g1',
    },
  ])
  try {
    await h.dispatcher.hydrateFromLiveState(
      sessionId,
      h.projector.getLiveState(sessionId),
    )
    expect(h.visible() ?? '').toBe('')

    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, answer)
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe(answer)
  } finally {
    h.dispose()
  }
})

test.each([
  'older run',
  'missing run ID',
  'already visible',
  'no receipt',
  'pending commit',
])(
  'a trailing human row preserves the live preview for %s',
  async (control) => {
    const sessionId = `lark-trailing-human-${control}`
    const runId = 'current'
    const candidate: Message = {
      ...row(sessionId, 'candidate', 'Status: complete'),
      createdAt: '2026-12-07T00:00:01Z',
      sourceRunId:
        control === 'older run'
          ? 'prior'
          : control === 'missing run ID'
            ? undefined
            : runId,
      sourceMessageId:
        control === 'no receipt' ? undefined : 'candidate-receipt',
    }
    const h = makeProjectorHarness(
      'lark',
      sessionId,
      control === 'already visible' ? [candidate] : [],
    )
    try {
      h.durable({ type: 'run_started', runId, trigger: 'channel' })
      if (control === 'pending commit') {
        h.commit(runId, 'candidate-receipt', 'Status: complete')
      }
      h.delta(runId, 'Status:')
      await h.dispatcher.settle(sessionId)
      expect(h.visible()).toBe('Status:')

      const earlier = {
        ...row(sessionId, 'earlier', 'Earlier reply'),
        sourceRunId: runId,
        sourceMessageId: 'earlier-receipt',
      }
      const human: Message = {
        ...row(sessionId, 'later', 'Next question'),
        role: 'user',
        createdAt: '2026-12-07T00:00:02Z',
      }
      const previews: (string | undefined)[] = []
      expect(
        await readLarkGroupHistory({
          project: { channel: 'lark', id: 'trailing-human', sessionId },
          shown: h.page,
          fetchMessages: async () => ({
            messages: [human, candidate, earlier],
          }),
          onPage: (_id, messages) => {
            h.history(messages)
            previews.push(h.visible())
          },
        }),
      ).toBeUndefined()
      expect(h.page()).toEqual([earlier, candidate, human])
      for (const preview of previews) expect(preview).toBe('Status:')
    } finally {
      h.dispose()
    }
  },
)

test('(a) Lark: an already-visible older row never clears a fresh preview that repeats it', async () => {
  const sessionId = 'lark-old-a'
  const runId = 'run-old-a'
  const older: Message = {
    id: 'external-old-a',
    sessionId,
    role: 'assistant',
    text: 'Status:',
    createdAt: '2026-12-07T00:00:00Z',
    sourceMessageId: 'internal-old-a',
  }
  const h = makeProjectorHarness('lark', sessionId, [older])
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('Status:')

    h.history([older])
    expect(h.visible()).toBe('Status:')
  } finally {
    h.dispose()
  }
})

test('early receipt for the second step retires only the matching pending preview in the same run', async () => {
  const sessionId = 'lark-pending-and-open'
  const runId = 'shared-run'
  const h = makeProjectorHarness('lark', sessionId)
  try {
    h.durable({ type: 'run_started', runId, trigger: 'channel' })
    h.delta(runId, 'Waiting for delivery')
    h.commit(runId, 'internal-first', 'Waiting for delivery')
    h.delta(runId, 'Status:')
    await h.dispatcher.settle(sessionId)
    expect(h.visible()).toBe('Waiting for delivery\n\nStatus:')

    const second = {
      ...row(sessionId, 'external-second', 'Status: complete'),
      sourceMessageId: 'internal-second',
      sourceRunId: runId,
    }
    h.commit(runId, 'internal-second', 'Status:')
    await h.dispatcher.settle(sessionId)
    h.history([second])
    expect(h.visible()).toBe('Waiting for delivery')

    h.history([
      {
        ...row(sessionId, 'external-first', 'Waiting for delivery'),
        sourceMessageId: 'internal-first',
        sourceRunId: runId,
      },
      second,
    ])
    expect(h.visible()).toBe('')
  } finally {
    h.dispose()
  }
})
