import { expect, test } from 'bun:test'
import {
  type DiffLoad,
  selectVisibleDiff,
} from '../src/renderer/session/changes-view.tsx'

test('selectVisibleDiff keeps prior diff during background refresh and clears on target switch or error retry', () => {
  const targetA = JSON.stringify(['s1', 'working', 'src/a.ts'])
  const targetB = JSON.stringify(['s1', 'working', 'src/b.ts'])
  const key1 = JSON.stringify(['s1', 'working', '0:done:t1', 'src/a.ts'])
  const key2 = JSON.stringify(['s1', 'working', '0:done:t2', 'src/a.ts'])
  const loaded: DiffLoad = {
    target: targetA,
    key: key1,
    result: {
      files: [],
      patch: { path: 'src/a.ts', text: '+ok', binary: false, truncated: false },
    },
  }

  // Same target, new updatedAt revision: preserve prior result to avoid loading flicker.
  expect(selectVisibleDiff(loaded, targetA, key2, true)).toBe(loaded)
  // Different target (switched file or scope): clear so stale diff is never shown under new heading.
  expect(selectVisibleDiff(loaded, targetB, key2, true)).toBeUndefined()
  // Disabled (e.g. binary file): clear.
  expect(selectVisibleDiff(loaded, targetA, key1, false)).toBeUndefined()
  // Error stays visible for its own revision, then clears while retrying a new revision.
  const errored: DiffLoad = { target: targetA, key: key1, error: 'git failed' }
  expect(selectVisibleDiff(errored, targetA, key1, true)).toBe(errored)
  expect(selectVisibleDiff(errored, targetA, key2, true)).toBeUndefined()
})
