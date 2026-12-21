import { afterEach, expect, test } from 'bun:test'
import { fauxText } from '@glows777/vela/testing'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

function seqsFor(
  deltas: readonly { sessionId: string; seq: number }[],
  sessionId: string,
): number[] {
  return deltas
    .filter((delta) => delta.sessionId === sessionId)
    .map((delta) => delta.seq)
}

test('a completed turn clearing its buffer does not reset the delta cursor for the next turn', async () => {
  const t = createTestVela({
    responses: [fauxText('first answer'), fauxText('second answer')],
  })
  await t.run('first turn')
  const firstTurn = seqsFor(t.deltas, t.sessionId)
  expect(firstTurn.length).toBeGreaterThan(0)
  expect(
    (await t.runtime.sessions.getLiveState(t.sessionId)).liveTurn,
  ).toBeNull()

  t.clearEvents()
  await t.run('second turn')
  const secondTurn = seqsFor(t.deltas, t.sessionId)
  expect(secondTurn.length).toBeGreaterThan(0)
  // The per-session cursor is independent of the step buffer: turn two starts above turn one.
  expect(Math.min(...secondTurn)).toBeGreaterThan(Math.max(...firstTurn))
  expect(secondTurn).toEqual([...secondTurn].sort((a, b) => a - b))
})
