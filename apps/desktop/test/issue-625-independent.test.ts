import { expect, test } from 'bun:test'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import type { Event } from '../src/shared/bridge.ts'

const sessionId = 'local-1'
const runId = 'shared-run'

function dispatcher(publish: (event: Event) => void) {
  return createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => true,
  })
}

test('cold attach delivers authoritative liveTurn snapshot without duplicating prior revision', async () => {
  const seen: Array<{ type: string; revision: number; text?: string }> = []
  const d = dispatcher((event) => {
    if (event.type !== 'stream') return
    if (event.value.type === 'live_turn_snapshot') {
      seen.push({
        type: 'snapshot',
        revision: event.value.revision,
        text: event.value.liveTurn?.text,
      })
    } else if (
      event.value.type === 'live_turn_patch' &&
      event.value.patch.kind === 'deltas'
    ) {
      seen.push({ type: 'patch', revision: event.value.revision })
    }
  })
  try {
    await d.hydrateFromLiveState(sessionId, {
      durableThroughSeq: 1,
      revision: 6,
      liveTurn: {
        sessionId,
        runId,
        revision: 6,
        durableThroughSeq: 1,
        status: 'streaming',
        text: 'Checking.',
        thinking: '',
        thinkingActive: false,
        blocks: [{ type: 'text', text: 'Checking.', index: 0 }],
        tools: [],
      },
    })
    // Stale patch <= 6 is ignored; 6 -> 7 applies cleanly.
    d.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 5,
        revision: 6,
        durableThroughSeq: 1,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Checking.' }],
        },
      },
      async () => undefined,
    )
    d.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 6,
        revision: 7,
        durableThroughSeq: 1,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: ' Done.' }],
        },
      },
      async () => undefined,
    )
    await d.settle(sessionId)
    expect(seen).toEqual([
      { type: 'snapshot', revision: 6, text: 'Checking.' },
      { type: 'patch', revision: 7 },
    ])
  } finally {
    d.dispose()
  }
})

test('gap in baseRevision triggers single getLiveState resync and drops covered patches', async () => {
  const seen: string[] = []
  let resyncCalls = 0
  const d = dispatcher((event) => {
    if (event.type !== 'stream') return
    if (event.value.type === 'live_turn_snapshot') {
      seen.push(
        `snapshot:${event.value.revision}:${event.value.liveTurn?.text ?? ''}`,
      )
    } else if (event.value.type === 'live_turn_patch') {
      seen.push(`patch:${event.value.revision}`)
    }
  })
  try {
    d.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 3,
        revision: 4,
        durableThroughSeq: 2,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Step B' }],
        },
      },
      async () => {
        resyncCalls += 1
        return {
          durableThroughSeq: 2,
          revision: 5,
          liveTurn: {
            sessionId,
            runId,
            revision: 5,
            durableThroughSeq: 2,
            status: 'streaming',
            text: 'Step B!',
            thinking: '',
            thinkingActive: false,
            blocks: [{ type: 'text', text: 'Step B!', index: 0 }],
            tools: [],
          },
        }
      },
    )
    d.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 4,
        revision: 5,
        durableThroughSeq: 2,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: '!' }],
        },
      },
      async () => undefined,
    )
    await d.settle(sessionId)
    expect(resyncCalls).toBe(1)
    expect(seen).toEqual(['snapshot:5:Step B!'])
  } finally {
    d.dispose()
  }
})
