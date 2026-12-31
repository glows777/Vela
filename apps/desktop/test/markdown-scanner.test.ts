import { describe, expect, test } from 'bun:test'
import {
  collectContainerFencedLineIndices,
  collectInlineCodeRanges,
  collectLineRefLabels,
  createContainerFenceState,
  findDoubleDollarClose,
  findSafeInlineMathClose,
  holdbackIncompleteFenceTail,
  isEscaped,
  parseRefDefLine,
  replaceInlineCodeSpans,
  scanBacktickSpanEnd,
  skipAutolink,
  skipLinkDestination,
  skipStreamingCodeSpan,
  stepContainerFenceLine,
  stripContainerFencedLines,
} from '../src/shared/markdown-scanner.ts'

describe('shared/markdown-scanner unified CommonMark primitives', () => {
  test('isEscaped counts consecutive backslashes accurately', () => {
    expect(isEscaped('a\\*b', 2)).toBe(true)
    expect(isEscaped('a\\\\*b', 3)).toBe(false)
    expect(isEscaped('a\\\\\\*b', 4)).toBe(true)
    expect(isEscaped('*b', 0)).toBe(false)
  })

  test('scanBacktickSpanEnd, skipStreamingCodeSpan, collectInlineCodeRanges, and replaceInlineCodeSpans handle multi-backtick and adversarial lines in linear time', () => {
    expect(scanBacktickSpanEnd('`a` rest', 0)).toBe(3)
    expect(scanBacktickSpanEnd('``a `b` c`` rest', 0)).toBe(11)
    expect(scanBacktickSpanEnd('`unclosed', 0)).toBe(-1)
    expect(skipStreamingCodeSpan('`a\n\nb`', 0)).toBe(2)
    expect(skipStreamingCodeSpan('`a\nb`', 0)).toBe(5)

    expect(collectInlineCodeRanges('pre `a` and ``b`c`` end')).toEqual([
      [4, 7],
      [12, 19],
    ])
    expect(replaceInlineCodeSpans('x `abc` y', 'strip')).toBe('x  y')
    expect(replaceInlineCodeSpans('x `abc` y', 'space')).toBe('x       y')

    // Adversarial unclosed backtick storm stays strictly linear.
    const hostile = '`a '.repeat(2000) + '``b '.repeat(1000)
    const started = performance.now()
    const ranges = collectInlineCodeRanges(hostile)
    expect(performance.now() - started).toBeLessThan(100)
    expect(ranges.length).toBeGreaterThan(0)
  })

  test('container fence state handles 4-column tabs, blockquotes, lists, stripping, and holdback fast-path', () => {
    const doc = [
      'Intro',
      '- item',
      '\t```ts',
      '\tconst x = 1',
      '\t```',
      '> ```py',
      '> print(1)',
      '> ```',
      'After',
    ].join('\n')

    expect(collectContainerFencedLineIndices(doc)).toEqual(
      new Set([2, 3, 4, 5, 6, 7]),
    )
    const stripped = stripContainerFencedLines(doc).split('\n')
    expect(stripped[0]).toBe('Intro')
    expect(stripped[1]).toBe('- item')
    expect(stripped[3]).toBe('')
    expect(stripped[6]).toBe('')
    expect(stripped[8]).toBe('After')

    const state = createContainerFenceState()
    expect(stepContainerFenceLine(state, '> ```ts').kind).toBe('fence-open')
    expect(stepContainerFenceLine(state, '> code').kind).toBe('fence-body')
    expect(stepContainerFenceLine(state, 'Outside').closedPriorFence).toBe(true)

    expect(holdbackIncompleteFenceTail('Hello\nplain prose')).toBe(
      'Hello\nplain prose',
    )
    expect(holdbackIncompleteFenceTail('Hello\n> ```ts')).toBe('Hello\n')
    expect(holdbackIncompleteFenceTail('```ts\ncode\n``')).toBe('```ts\ncode\n')
  })

  test('currency-safe math, links, autolinks, and reference-link labels scan accurately', () => {
    expect(findDoubleDollarClose('$$a + b$$ rest', 0)).toBe(9)
    expect(findSafeInlineMathClose('value $x + y$ ok', 6)).toBe(12)
    expect(findSafeInlineMathClose('costs $5 to $10', 6)).toBe(-1)
    expect(findSafeInlineMathClose('check $HOME/$PATH', 6)).toBe(-1)

    expect(
      skipLinkDestination('[a](https://example.com "Save $5")', 3, true),
    ).toBe(23)
    expect(
      skipLinkDestination('[a](https://example.com/a_(b))', 3, false),
    ).toBe(30)
    expect(skipAutolink('<https://velab.si>', 0, true)).toBe(18)
    expect(skipAutolink('<mailto:a@b.c>', 0, true)).toBe(-1)
    expect(skipAutolink('<mailto:a@b.c>', 0, false)).toBe(14)

    expect(parseRefDefLine('  [Vela  Docs]: https://velab.si')).toEqual({
      key: 'vela docs',
    })
    expect(parseRefDefLine('[^note]: footnote')).toBeNull()

    const labels = new Set<string>()
    collectLineRefLabels(
      'See [the docs][Docs] and [`code`][] and [Shortcut] not [inline](url)',
      labels,
    )
    expect(labels).toEqual(new Set(['docs', '`code`', 'shortcut']))
  })
})
