import { expect, test } from 'bun:test'
import { findTextMatches } from '../src/renderer/components/session-find.tsx'

test('findTextMatches folds Turkish İ and i+U+0307 with exact UTF-16 highlight bounds (#965)', () => {
  const sample = 'Second question with İstanbul and İZMİR dotted capital'
  for (const query of [
    'istanbul',
    'İstanbul',
    'ISTANBUL',
    'i\u0307stanbul',
    'I\u0307stanbul',
  ]) {
    const spans = findTextMatches(sample, query)
    expect(spans).toEqual([{ start: 21, end: 29 }])
    expect(sample.slice(spans[0]!.start, spans[0]!.end)).toBe('İstanbul')
  }
  for (const query of ['izmir', 'İzmir', 'İZMİR', 'i\u0307zmir']) {
    const spans = findTextMatches(sample, query)
    expect(spans).toEqual([{ start: 34, end: 39 }])
    expect(sample.slice(spans[0]!.start, spans[0]!.end)).toBe('İZMİR')
  }
  expect(findTextMatches(sample, 'iz')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(sample, 'İZ')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(sample, 'mir')).toEqual([{ start: 36, end: 39 }])
  expect(findTextMatches(sample, 'dotted')).toEqual([{ start: 40, end: 46 }])
  expect(findTextMatches(sample, 'capital')).toEqual([{ start: 47, end: 54 }])

  expect(findTextMatches('i\u0307stanbul', 'istanbul')).toEqual([
    { start: 0, end: 9 },
  ])
  expect(findTextMatches('I\u0307stanbul', 'İstanbul')).toEqual([
    { start: 0, end: 9 },
  ])
  expect(findTextMatches('i\u0307tail', 'tail')).toEqual([{ start: 2, end: 6 }])
  expect(findTextMatches('i\u0307i\u0307', 'ii')).toEqual([
    { start: 0, end: 4 },
  ])
  expect(findTextMatches('İİ', 'i')).toEqual([
    { start: 0, end: 1 },
    { start: 1, end: 2 },
  ])
  expect(findTextMatches('a\u0307', '\u0307')).toEqual([{ start: 1, end: 2 }])

  expect(findTextMatches('ıI', 'ı')).toEqual([{ start: 0, end: 1 }])
  expect(findTextMatches('ıI', 'i')).toEqual([{ start: 1, end: 2 }])
  expect(findTextMatches('ıI', 'I')).toEqual([{ start: 1, end: 2 }])
  expect(findTextMatches('Straße', 'ß')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Straße', 'ẞ')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Äpfel äpfel', 'ä')).toEqual([
    { start: 0, end: 1 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('Äpfel äpfel', 'Ä')).toEqual([
    { start: 0, end: 1 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('😀İstanbul😀', 'istanbul')).toEqual([
    { start: 2, end: 10 },
  ])
  expect(findTextMatches('End İ', 'İ')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Final İ', 'İ')).toEqual([
    { start: 1, end: 2 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('istanbul', 'İstanbul')).toEqual([
    { start: 0, end: 8 },
  ])
  expect(findTextMatches('😀İ😀', 'i')).toEqual([{ start: 2, end: 3 }])
  expect(findTextMatches('😀İ😀', 'İ')).toEqual([{ start: 2, end: 3 }])
})
