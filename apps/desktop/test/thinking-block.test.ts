import { afterEach, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import { isUnclaimedFocus } from '../src/renderer/components/thinking-block.tsx'
import {
  claimThinkingFocus,
  clearThinkingHandoff,
  handOffThinkingOpen,
  LIVE_THINKING_BLOCK,
  releaseThinkingFocus,
  resetThinkingState,
  setThinkingOpen,
  takeThinkingFocus,
  takeThinkingHandoff,
  thinkingFocusClaim,
  thinkingHandoff,
  thinkingOpen,
} from '../src/renderer/components/thinking-state.ts'

afterEach(() => {
  resetThinkingState()
})

/** The reasoning toggle's `aria-expanded`, which is how a reader (and the driver) sees the state. */
function expandedAttribute(markup: string): string | undefined {
  return markup.match(/aria-expanded="(true|false)"/)?.[1]
}

const reasoning = 'Let me inspect the retry interval.'

function committed(sessionId: string, id: string) {
  return renderToStaticMarkup(
    createElement(MessageView, {
      message: {
        id,
        sessionId,
        role: 'assistant' as const,
        text: 'Answer body',
        createdAt: '2026-11-29T08:00:05.000Z',
        thinking: reasoning,
      },
    }),
  )
}

function live(sessionId: string) {
  return renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId,
      stream: {
        channel: 'local' as const,
        runId: 'run-1',
        text: 'Streaming the answer',
        thinking: reasoning,
        thinkingActive: true,
        tools: [],
      },
    }),
  )
}

test('opening one turn reasoning leaves the conversation other turns collapsed', () => {
  expect(expandedAttribute(committed('sess-1', 'm-turn-1'))).toBe('false')
  expect(expandedAttribute(committed('sess-1', 'm-turn-2'))).toBe('false')

  setThinkingOpen('sess-1', 'm-turn-1', true)
  expect(expandedAttribute(committed('sess-1', 'm-turn-1'))).toBe('true')
  expect(expandedAttribute(committed('sess-1', 'm-turn-2'))).toBe('false')
  expect(expandedAttribute(live('sess-1'))).toBe('false')

  // Collapsing the one the reader opened leaves the other one exactly as it was.
  setThinkingOpen('sess-1', 'm-turn-1', false)
  expect(expandedAttribute(committed('sess-1', 'm-turn-1'))).toBe('false')
  expect(expandedAttribute(committed('sess-1', 'm-turn-2'))).toBe('false')
})

test('an open reasoning block never leaks to another session', () => {
  setThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(thinkingOpen('sess-1', LIVE_THINKING_BLOCK)).toBe(true)
  expect(thinkingOpen('sess-2', LIVE_THINKING_BLOCK)).toBe(false)
  expect(expandedAttribute(live('sess-2'))).toBe('false')
  expect(expandedAttribute(committed('sess-2', 'm-other'))).toBe('false')
})

test('the turn that commits takes the reasoning the reader had open while it streamed', () => {
  const answer = 'm-answer'
  // What the live toggle does while the answer streams.
  setThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(expandedAttribute(live('sess-1'))).toBe('true')
  // The live turn goes away as its answer commits: it hands its state to the block that replaces it.
  handOffThinkingOpen(
    'sess-1',
    LIVE_THINKING_BLOCK,
    thinkingOpen('sess-1', LIVE_THINKING_BLOCK),
  )
  expect(thinkingHandoff('sess-1')).toBeGreaterThan(0)
  expect(takeThinkingHandoff('sess-1', answer)).toBe(true)
  expect(expandedAttribute(committed('sess-1', answer))).toBe('true')

  // Taken once, and the next run's reasoning starts collapsed instead of reopening itself.
  expect(thinkingHandoff('sess-1')).toBe(0)
  expect(thinkingOpen('sess-1', LIVE_THINKING_BLOCK)).toBe(false)
  expect(takeThinkingHandoff('sess-1', 'm-next-step')).toBe(false)
})

test('a collapsed live turn hands nothing over, and the reader can still close what it left', () => {
  handOffThinkingOpen('sess-1', LIVE_THINKING_BLOCK, false)
  expect(thinkingHandoff('sess-1')).toBe(0)
  expect(takeThinkingHandoff('sess-1', 'm-answer')).toBe(false)

  // A handoff the reader overrides is dropped, so nothing reopens behind their back.
  handOffThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(thinkingHandoff('sess-1')).toBeGreaterThan(0)
  setThinkingOpen('sess-1', 'm-later', true)
  expect(thinkingHandoff('sess-1')).toBe(0)
})

test('a handoff one run leaves unspent is dropped when the next live turn starts', () => {
  // A run that failed or was interrupted leaves the handoff behind, with nothing left to take it.
  setThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  handOffThinkingOpen('sess-1', LIVE_THINKING_BLOCK, true)
  expect(thinkingHandoff('sess-1')).toBeGreaterThan(0)

  // The next turn starts: its live block clears the leftover, so its own answer is not reopened by
  // a choice the reader made in the run that died.
  clearThinkingHandoff('sess-1')
  expect(thinkingHandoff('sess-1')).toBe(0)
  expect(takeThinkingHandoff('sess-1', 'm-next-answer')).toBe(false)
  expect(thinkingOpen('sess-1', 'm-next-answer')).toBe(false)
})

test('keyboard focus is handed from the live toggle to the committed one, once and only in its session', () => {
  expect(thinkingFocusClaim('sess-1')).toBe(0)
  // The reader focuses the live toggle; the block that replaces its turn will re-check on notify.
  claimThinkingFocus('sess-1')
  expect(thinkingFocusClaim('sess-1')).toBeGreaterThan(0)
  expect(takeThinkingFocus('sess-2')).toBe(false)
  expect(takeThinkingFocus('sess-1')).toBe(true)
  // Taken once: a second block in the same conversation does not steal the focus again.
  expect(takeThinkingFocus('sess-1')).toBe(false)
  expect(thinkingFocusClaim('sess-1')).toBe(0)

  // The reader moved on to another control before the turn committed: nothing is pending.
  claimThinkingFocus('sess-1')
  releaseThinkingFocus('sess-1')
  expect(thinkingFocusClaim('sess-1')).toBe(0)
  expect(takeThinkingFocus('sess-1')).toBe(false)
})

test('isUnclaimedFocus treats body and Radix dialog fallback containers as unclaimed while preserving focus on real controls', () => {
  const prevDoc = globalThis.document
  const makeEl = (attrs: Record<string, string>, classes: string[] = []) =>
    ({
      getAttribute: (name: string) => attrs[name] ?? null,
      classList: { contains: (cls: string) => classes.includes(cls) },
    }) as unknown as Element
  const fakeBody = makeEl({})
  const fakeRoot = makeEl({})
  ;(globalThis as { document?: unknown }).document = {
    body: fakeBody,
    documentElement: fakeRoot,
  }
  try {
    expect(isUnclaimedFocus(null)).toBe(true)
    expect(isUnclaimedFocus(fakeBody)).toBe(true)
    expect(isUnclaimedFocus(fakeRoot)).toBe(true)
    expect(isUnclaimedFocus(makeEl({ role: 'dialog' }))).toBe(true)
    expect(isUnclaimedFocus(makeEl({ 'data-overlay-layer': 'dialog' }))).toBe(
      true,
    )
    expect(isUnclaimedFocus(makeEl({}, ['vela-sheet-content']))).toBe(true)
    expect(isUnclaimedFocus(makeEl({}))).toBe(false)
    expect(isUnclaimedFocus(makeEl({ 'data-role': 'composer' }))).toBe(false)
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
})
