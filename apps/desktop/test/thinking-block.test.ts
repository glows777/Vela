import { afterEach, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import {
  claimThinkingFocus,
  releaseThinkingFocus,
  resetThinkingState,
  setThinkingOpen,
  takeThinkingFocus,
  thinkingFocusClaim,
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

test('a reasoning block opened while streaming stays open when the turn commits as a message', () => {
  expect(expandedAttribute(live('sess-1'))).toBe('false')
  // What the toggle does: the live turn and the message it becomes share the conversation's state.
  setThinkingOpen('sess-1', true)
  expect(expandedAttribute(live('sess-1'))).toBe('true')
  expect(expandedAttribute(committed('sess-1', 'm-answer'))).toBe('true')
  // Remounting the committed block (a history read, or paging) keeps it open instead of resetting.
  expect(expandedAttribute(committed('sess-1', 'm-answer'))).toBe('true')

  setThinkingOpen('sess-1', false)
  expect(expandedAttribute(committed('sess-1', 'm-answer'))).toBe('false')
})

test('an open reasoning block never leaks to another session', () => {
  setThinkingOpen('sess-1', true)
  expect(thinkingOpen('sess-1')).toBe(true)
  expect(thinkingOpen('sess-2')).toBe(false)
  expect(expandedAttribute(live('sess-2'))).toBe('false')
  expect(expandedAttribute(committed('sess-2', 'm-other'))).toBe('false')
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
