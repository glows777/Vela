import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { tryHandleLocalRequest } from '../src/main/desktop-maintenance.ts'
import { stripDangerousHtmlToText } from '../src/renderer/components/markdown-alerts.tsx'
import {
  extractTableMarkdown,
  extractTableRowsFromHast,
} from '../src/renderer/components/markdown-table-toolbar.tsx'
import {
  advanceStreamingInkState,
  createStreamingInkState,
  ReplyText,
} from '../src/renderer/components/streaming-markdown.tsx'
import { createTranslator } from '../src/shared/i18n/index.ts'
import {
  advanceIncrementalMarkdownSplit,
  createIncrementalMarkdownSplitState,
  escapeCsvCell,
  healStreamingMarkdownTail,
  parseInlineCodeUrl,
  rowsToRfc4180Csv,
} from '../src/shared/streaming-markdown-heal.ts'

function renderReply(text: string, live: boolean): string {
  return renderToStaticMarkup(createElement(ReplyText, { text, live }))
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
}

describe('Slice A3: GFM single-tilde trap fix', () => {
  test('keeps two ~/path references on the same line intact without strikethrough', () => {
    const paths = 'Compare ~/a/config.json and ~/b/config.json plus ~200 ms.'
    for (const live of [false, true]) {
      const html = renderReply(paths, live)
      expect(html).not.toContain('<del>')
      expect(visibleText(html)).toBe(paths)
    }
  })

  test('preserves ~~double-tilde~~ strikethrough alongside ~/path tokens', () => {
    const mixed = 'Move ~/old/file ~~deprecated~~ to ~/new/file.'
    const html = renderReply(mixed, false)
    expect(html).toContain('<del>deprecated</del>')
    expect(visibleText(html)).toContain('~/old/file')
    expect(visibleText(html)).toContain('~/new/file')
  })
})

describe('Slice A3: Plain ReplyText streaming holdback & inline healing', () => {
  test('holds trailing |-prefixed table header lines while live until delimiter row completes', () => {
    for (const partial of [
      '| Col A | Col B |',
      '| Col A | Col B |\n',
      '| Col A | Col B |\n|',
      '| Col A | Col B |\n| --- |',
      'Intro\n\n| Col A | Col B |',
      'Intro\n\n| Col A | Col B |\n| --- |',
    ]) {
      const html = renderReply(partial, true)
      expect(visibleText(html)).not.toContain('|')
      expect(html).not.toContain('<table')
    }
  })

  test('releases table immediately once matching delimiter row arrives and streams body rows', () => {
    const completeHeader = 'Intro\n\n| Col A | Col B |\n| --- | --- |'
    const liveTable = renderReply(completeHeader, true)
    expect(liveTable).toContain('<table')
    expect(liveTable).toContain('<th>Col A</th>')
    expect(liveTable).toContain('<th>Col B</th>')

    const withBody = 'Intro\n\n| Col A | Col B |\n| --- | --- |\n| val1 | val2'
    const liveBody = renderReply(withBody, true)
    expect(liveBody).toContain('<table')
    expect(liveBody).toContain('<td>val1</td>')
  })

  test('1-char incremental streaming of a GFM table never flashes raw pipe characters', () => {
    const fullTable = [
      'Results:',
      '',
      '| Name | Latency | Status |',
      '| --- | ---: | --- |',
      '| api | 12ms | ok |',
      '| db | 4ms | ok |',
    ].join('\n')
    const pipeFlashes: string[] = []
    for (let end = 1; end <= fullTable.length; end++) {
      const html = renderReply(fullTable.slice(0, end), true)
      if (visibleText(html).includes('|')) {
        pipeFlashes.push(
          `end=${end}: ${JSON.stringify(fullTable.slice(0, end))}`,
        )
      }
    }
    expect(pipeFlashes).toEqual([])
    expect(visibleText(renderReply('| standalone pipe line', false))).toContain(
      '| standalone pipe line',
    )
  })

  test('holds trailing 1-3 - / = / * chars under a paragraph while live', () => {
    for (const suffix of [
      '-',
      '--',
      '---',
      '=',
      '==',
      '===',
      '*',
      '**',
      '***',
    ]) {
      const html = renderReply(`Summary line\n${suffix}`, true)
      expect(html).not.toContain('<h1>')
      expect(html).not.toContain('<h2>')
      expect(visibleText(html)).toBe('Summary line')
    }
  })

  test('ExtDashRules renders --- under text as <hr> instead of Setext <h2> while preserving === as <h1>', () => {
    const dashDoc = 'Summary line\n---\nNext section'
    for (const live of [true, false]) {
      const html = renderReply(dashDoc, live)
      expect(html).not.toContain('<h2>')
      expect(html).toContain('<p>Summary line</p>')
      expect(html).toContain('<hr')
      expect(html).toContain('<p>Next section</p>')
    }
    for (let end = 1; end <= dashDoc.length; end++) {
      expect(renderReply(dashDoc.slice(0, end), true)).not.toContain('<h2>')
    }
    expect(renderReply('Main title\n===\nBody', false)).toContain(
      '<h1>Main title</h1>',
    )
    expect(renderReply('## Real H2\nBody', false)).toContain('<h2>Real H2</h2>')
    const quotedHtml = renderReply('> Quoted text\n> ---\n> After', false)
    expect(quotedHtml).not.toContain('<h2>')
    expect(quotedHtml).toContain('<hr')

    // Regression: ExtDashRules preserves data-source on both converted <p> and <hr> for scroll anchoring.
    const anchored = renderToStaticMarkup(
      createElement(ReplyText, {
        text: 'Paragraph\n---\nNext',
        live: false,
        index: 0,
      }),
    )
    expect(anchored).toContain('<p data-source="0:0">Paragraph</p>')
    expect(anchored).toContain('<hr data-source="0:10"/>')
    expect(anchored).toContain('<p data-source="0:14">Next</p>')
  })

  test('heals unclosed **, _, __, and ~~ markers while live and leaves settled unhealed', () => {
    expect(renderReply('Hello **world', true)).toContain(
      '<strong>world</strong>',
    )
    expect(renderReply('Hello **world ', true)).toContain(
      '<strong>world</strong>',
    )
    expect(renderReply('Hello **world*', true)).toContain(
      '<strong>world</strong>',
    )
    expect(visibleText(renderReply('Hello **world', false))).toBe(
      'Hello **world',
    )

    expect(renderReply('Hello _italic', true)).toContain('<em>italic</em>')
    expect(renderReply('Hello __strong', true)).toContain(
      '<strong>strong</strong>',
    )
    expect(visibleText(renderReply('Hello _italic', false))).toBe(
      'Hello _italic',
    )

    expect(renderReply('Hello ~~struck', true)).toContain('<del>struck</del>')
    expect(renderReply('Hello ~~struck~', true)).toContain('<del>struck</del>')
    expect(visibleText(renderReply('Hello ~~struck', false))).toBe(
      'Hello ~~struck',
    )
  })

  test('heals unclosed single and multi-backtick inline code spans and nested emphasis', () => {
    expect(renderReply('Run `bun test', true)).toContain(
      '<code>bun test</code>',
    )
    expect(renderReply('Run ``a `b` c`', true)).toContain(
      '<code>a `b` c</code>',
    )
    expect(visibleText(renderReply('Run `bun test', false))).toBe(
      'Run `bun test',
    )

    const nested = renderReply('Check **bold and `code', true)
    expect(nested).toContain('<strong>bold and <code>code</code></strong>')

    const nestedEm = renderReply('Check **bold and _italic', true)
    expect(nestedEm).toContain('<strong>bold and <em>italic</em></strong>')
  })

  test('heals pending inline links including nested parens, angle brackets, and underscored URLs', () => {
    const plain = renderReply('See [the docs](https://velab.si/guide', true)
    expect(plain).toContain('<a href="https://velab.si/guide">the docs</a>')
    expect(visibleText(plain)).toBe('See the docs')

    const parens = renderReply(
      'Read [wiki](https://en.wikipedia.org/wiki/Foo_(bar',
      true,
    )
    expect(parens).toContain(
      '<a href="https://en.wikipedia.org/wiki/Foo_(bar)">wiki</a>',
    )

    const angle = renderReply('Open [site](<https://example.com/a', true)
    expect(angle).toContain('<a href="https://example.com/a">site</a>')

    const underscored = renderReply(
      'See [spec](https://example.com/a_b_c',
      true,
    )
    expect(underscored).not.toContain('<em>')
    expect(underscored).toContain(
      '<a href="https://example.com/a_b_c">spec</a>',
    )

    // Settled partial link stays unhealed.
    expect(
      visibleText(renderReply('See [the docs](https://velab.si/g', false)),
    ).toContain('[the docs](https://velab.si/g')
  })

  test('trims trailing naked openers (**, _, ~~, `, [, ![, \\) cleanly without flashing punctuation', () => {
    for (const raw of [
      'Hello **',
      'Hello _',
      'Hello ~~',
      'Hello `',
      'Hello [',
      'Hello ![',
      'Hello \\',
    ]) {
      expect(visibleText(renderReply(raw, true)).trim()).toBe('Hello')
    }
  })

  test('skips intra-word 2*3, snake_case, ~200, list bullets, and open fenced code/math blocks', () => {
    const intra = renderReply(
      'Compute 2*3 and foo_bar_baz in ~200 ms **now',
      true,
    )
    expect(intra).toContain('<strong>now</strong>')
    expect(intra).not.toContain('<em>')
    expect(intra).not.toContain('<del>')
    expect(visibleText(intra)).toContain('2*3')
    expect(visibleText(intra)).toContain('foo_bar_baz')
    expect(visibleText(intra)).toContain('~200 ms')

    const listItem = renderReply('* bullet with **bold', true)
    expect(listItem).toContain('<li>')
    expect(listItem).toContain('<strong>bold</strong>')

    const openFence = '```ts\nconst x = **not_bold\nconst y = `unclosed'
    expect(healStreamingMarkdownTail(openFence).healedText).toBe(openFence)

    const openDisplayMath = '$$\na_1 + b_2 * c_3'
    expect(healStreamingMarkdownTail(openDisplayMath).healedText).toBe(
      openDisplayMath,
    )

    // Regression: pluralized italics like `*item*s` close cleanly without appending a stray `*`,
    // while true intra-word single `*` (including `2*3`, `foo*bar`, and `**bold 2*3`) stays untouched.
    const pluralItalic = renderReply('Check *item*s today', true)
    expect(pluralItalic).toContain('<em>item</em>s')
    expect(visibleText(pluralItalic)).toBe('Check items today')
    expect(visibleText(renderReply('Value foo*bar ok', true))).toBe(
      'Value foo*bar ok',
    )
    const boldWithMul = renderReply('Check **bold 2*3', true)
    expect(boldWithMul).toContain('<strong>bold 2*3</strong>')
  })

  test('respects A5 KaTeX $...$ math spans while healing adjacent emphasis and keeping currency safe', () => {
    const katexThenBold = renderReply('Given $a_1 + b_2$ we get **result', true)
    expect(katexThenBold).toContain('class="katex"')
    expect(katexThenBold).toContain('<strong>result</strong>')
    expect(katexThenBold).not.toContain('<em>')

    const unclosedMath = healStreamingMarkdownTail('Compute $\\frac{a*b}{c_1')
    expect(unclosedMath.healedText).toBe('Compute $\\frac{a*b}{c_1')

    expect(renderReply('Costs $5 for **pro', true)).toContain(
      '<strong>pro</strong>',
    )
    expect(renderReply('Check $HOME for **config', true)).toContain(
      '<strong>config</strong>',
    )
  })

  test('keeps sourceLen anchored to real held-back characters so advanceStreamingInkState never drifts', () => {
    const ink = createStreamingInkState(0, 0, 0, true, false)
    const step = (text: string, now: number) => {
      const healed = healStreamingMarkdownTail(text)
      advanceStreamingInkState(ink, {
        text,
        tailText: healed.sourceText,
        tailOffset: 0,
        visibleLen: healed.sourceLen,
        isMdx: false,
        live: true,
        reduced: false,
        now,
      })
      return healed
    }

    const r1 = step('Hello **wor', 10)
    expect(r1.sourceLen).toBe(11)
    expect(r1.healedText).toBe('Hello **wor**')
    expect(ink.paintedLen).toBe(11)

    const r2 = step('Hello **world', 20)
    expect(r2.sourceLen).toBe(13)
    expect(ink.paintedLen).toBe(13)
    const newest = ink.slices[ink.slices.length - 1]!
    expect(newest.start).toBe(11)
    expect(newest.end).toBe(13)
  })
})

describe('Slice A3: O(delta) cached lastStableOffset prefix scan & REF_LINK_DEF_RE targeted invalidation', () => {
  test('appends to a 60-paragraph message scan strictly O(delta) from cached cursor', () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) => `Paragraph ${i}: ${'word '.repeat(30).trim()}.`,
    )
    let state = createIncrementalMarkdownSplitState()
    let doc = paragraphs.slice(0, 59).join('\n\n')
    state = advanceIncrementalMarkdownSplit(state, doc)
    expect(state.stableBlocks.length).toBe(58)
    expect(state.lastStableOffset).toBeGreaterThan(8000)

    doc += '\n\nFinal streaming line:'
    state = advanceIncrementalMarkdownSplit(state, doc)
    const settledOffset = state.lastStableOffset
    expect(state.stableBlocks.length).toBe(59)
    expect(settledOffset).toBeGreaterThan(8500)

    const delta = ' delta chunk'
    doc += delta
    const afterDelta = advanceIncrementalMarkdownSplit(state, doc)
    expect(afterDelta.lastScanStartOffset).toBeGreaterThanOrEqual(settledOffset)
    expect(afterDelta.lastScannedChars).toBeLessThan(100)
    expect(afterDelta.stableBlocks).toBe(state.stableBlocks)
  })

  test('streaming lines inside a long open code fence scans O(delta) per appended line', () => {
    let doc = 'Intro\n\n```ts\n'
    let state = advanceIncrementalMarkdownSplit(null, doc)
    for (let i = 0; i < 120; i++) {
      doc += `const line${i} = ${i}\n`
      state = advanceIncrementalMarkdownSplit(state, doc)
    }
    const lineAppend = 'const lastLine = 999\n'
    doc += lineAppend
    const after = advanceIncrementalMarkdownSplit(state, doc)
    expect(after.lastScannedChars).toBe(lineAppend.length)
  })

  test('resolves backward [ref]: url via targeted invalidation without re-creating unrelated stableBlocks', () => {
    const base = [
      'Read [the docs][docs] first.',
      'Unrelated paragraph one.',
      'Unrelated paragraph two.',
      'Also check [shortcut].',
    ].join('\n\n')

    const s1 = advanceIncrementalMarkdownSplit(null, base)
    expect(s1.stableBlocks.length).toBe(3)
    const [b0, b1, b2] = s1.stableBlocks

    const withDef = `${base}\n\n[docs]: https://velab.si/docs`
    const s2 = advanceIncrementalMarkdownSplit(s1, withDef)
    expect(s2.stableBlocks.length).toBe(4)
    expect(s2.stableBlocks[0]!.renderText).toContain(
      '[docs]: https://velab.si/docs',
    )
    expect(s2.stableBlocks[0]).not.toBe(b0)
    expect(s2.stableBlocks[1]).toBe(b1)
    expect(s2.stableBlocks[2]).toBe(b2)

    expect(renderReply(withDef, true)).toContain(
      '<a href="https://velab.si/docs">the docs</a>',
    )
  })

  test('resolves forward [ref]: url definitions and case-insensitive whitespace-normalized labels', () => {
    const forwardDoc =
      '[Vela  Home]: https://velab.si\n\nMiddle block.\n\nVisit [Vela][vela home] now.'
    expect(renderReply(forwardDoc, true)).toContain(
      '<a href="https://velab.si/">Vela</a>',
    )

    // Regression: split/unsplit parity for code-formatted link text, mid-line `[ref]:`, and collapsed `[`foo`][]`.
    const codeRefDoc =
      'See [`foo`][md-file]: details.\n\nSecond.\n\n[md-file]: https://example.com/md'
    for (const live of [true, false]) {
      expect(renderReply(codeRefDoc, live)).toContain(
        '<a href="https://example.com/md"><code>foo</code></a>',
      )
    }

    const midLineColonShortcut =
      'See [docs]: details.\n\nSecond.\n\n[docs]: https://example.com/docs'
    for (const live of [true, false]) {
      expect(renderReply(midLineColonShortcut, live)).toContain(
        '<a href="https://example.com/docs">docs</a>',
      )
    }

    const collapsedCodeRef =
      'See [`foo`][].\n\nSecond.\n\n[`foo`]: https://example.com/foo'
    for (const live of [true, false]) {
      expect(renderReply(collapsedCodeRef, live)).toContain(
        '<a href="https://example.com/foo"><code>foo</code></a>',
      )
    }
  })

  test('ignores [ref]: lines inside fenced code blocks and keeps multi-paragraph <details> intact', () => {
    const fencedRef = '```md\n[fake]: https://evil.test\n```\n\nCheck [fake].'
    const state = advanceIncrementalMarkdownSplit(null, fencedRef)
    expect(state.effectiveRefDefs.size).toBe(0)

    const detailsDoc = [
      'Before details.',
      '',
      '<details>',
      '<summary>More</summary>',
      '',
      'Inner paragraph 1.',
      '',
      'Inner paragraph 2.',
      '</details>',
      '',
      'After details.',
    ].join('\n')
    const split = advanceIncrementalMarkdownSplit(null, detailsDoc)
    expect(split.stableBlocks.length).toBe(2)
    expect(split.stableBlocks[1]!.text).toContain('<details>')
    expect(split.stableBlocks[1]!.text).toContain('</details>')
    expect(split.tail.text).toBe('After details.')
  })
})

describe('Slice A3: GFM table hover toolbar & RFC 4180 CSV export', () => {
  test('escapes CSV cells strictly per RFC 4180 (commas, quotes, newlines, CRLF, Unicode)', () => {
    expect(escapeCsvCell('plain')).toBe('plain')
    expect(escapeCsvCell('a,b')).toBe('"a,b"')
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""')
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"')
    expect(escapeCsvCell('line1\r\nline2')).toBe('"line1\r\nline2"')

    const csv = rowsToRfc4180Csv([
      ['Name', 'Notes', 'Value'],
      ['Vela, Desktop', 'Quoted "cell"', '中文'],
      ['Multi\nLine', '', '42'],
    ])
    expect(csv).toBe(
      'Name,Notes,Value\r\n"Vela, Desktop","Quoted ""cell""",中文\r\n"Multi\nLine",,42\r\n',
    )
  })

  test('extractTableRowsFromHast extracts clean TeX annotation from KaTeX cells and preserves raw Markdown', () => {
    const rawMd = '| Formula | Price |\n| --- | --- |\n| $E = mc^2$ | $5 |'
    const katexTableHast = {
      type: 'element' as const,
      tagName: 'table',
      properties: {},
      position: {
        start: { offset: 0, line: 1, column: 1 },
        end: { offset: rawMd.length, line: 3, column: 20 },
      },
      children: [
        {
          type: 'element' as const,
          tagName: 'thead',
          properties: {},
          children: [
            {
              type: 'element' as const,
              tagName: 'tr',
              properties: {},
              children: [
                {
                  type: 'element' as const,
                  tagName: 'th',
                  properties: {},
                  children: [{ type: 'text' as const, value: 'Formula' }],
                },
                {
                  type: 'element' as const,
                  tagName: 'th',
                  properties: {},
                  children: [{ type: 'text' as const, value: 'Price' }],
                },
              ],
            },
          ],
        },
        {
          type: 'element' as const,
          tagName: 'tbody',
          properties: {},
          children: [
            {
              type: 'element' as const,
              tagName: 'tr',
              properties: {},
              children: [
                {
                  type: 'element' as const,
                  tagName: 'td',
                  properties: {},
                  children: [
                    {
                      type: 'element' as const,
                      tagName: 'span',
                      properties: { className: ['katex'] },
                      children: [
                        {
                          type: 'element' as const,
                          tagName: 'annotation',
                          properties: { encoding: 'application/x-tex' },
                          children: [
                            { type: 'text' as const, value: 'E = mc^2' },
                          ],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: 'element' as const,
                  tagName: 'td',
                  properties: {},
                  children: [{ type: 'text' as const, value: '$5' }],
                },
              ],
            },
          ],
        },
      ],
    }
    const rows = extractTableRowsFromHast(katexTableHast)
    expect(rows).toEqual([
      ['Formula', 'Price'],
      ['E = mc^2', '$5'],
    ])
    expect(extractTableMarkdown(katexTableHast, rawMd, rows)).toBe(rawMd)
    // Fallback serialization when blockSource is empty still produces valid GFM.
    expect(extractTableMarkdown(katexTableHast, '', rows)).toBe(
      '| Formula | Price |\n| --- | --- |\n| E = mc^2 | $5 |',
    )
  })

  test('renders hover Copy Markdown + Download CSV toolbar on settled tables and hides on live tail', () => {
    const tableMd = '| Metric | Value |\n| --- | --- |\n| Latency | 12ms |'
    const settled = renderReply(tableMd, false)
    expect(settled).toContain('data-table-toolbar="true"')
    expect(settled).toContain('data-table-action="copy-markdown"')
    expect(settled).toContain('data-table-action="download-csv"')

    const liveTail = renderReply(tableMd, true)
    expect(liveTail).toContain('<table')
    expect(liveTail).not.toContain('data-table-toolbar="true"')

    const settledAboveLive = renderReply(`${tableMd}\n\nStreaming prose`, true)
    expect(settledAboveLive).toContain('data-table-toolbar="true"')
  })

  test('desktop-maintenance validates and sanitizes saveMessageTableCsv IPC requests', async () => {
    const savedCalls: Array<{ csv: string; suggestedName: string }> = []
    const deps = {
      disconnected: false,
      agentDir: '/tmp/vela-test',
      userDataDir: '/tmp/vela-user',
      appInfo: {
        name: 'Vela',
        version: '0.0.0',
        electron: '0.0.0',
        chrome: '0.0.0',
        node: '0.0.0',
        platform: process.platform,
        arch: process.arch,
      },
      getSystemLanguages: () => ['en-US'],
      lastRuntimeSettings: null,
      cachedLocalProjectRoots: [],
      copyText: () => {},
      saveCsvFile: async (csv: string, suggestedName: string) => {
        savedCalls.push({ csv, suggestedName })
        return { saved: true, path: `/tmp/${suggestedName}` }
      },
      openExternalUrl: async () => {},
      chooseFolder: async () => undefined,
      chooseFiles: async () => [],
      revealFile: () => {},
      onPreferencesSaved: () => {},
    }

    const ok = await tryHandleLocalRequest(
      {
        method: 'saveMessageTableCsv',
        input: { csv: 'a,b\r\n1,2\r\n', suggestedName: '../../evil:name.exe' },
      },
      deps,
    )
    expect(ok).toEqual({
      handled: true,
      value: { saved: true, path: '/tmp/evil-name.exe.csv' },
    })
    expect(savedCalls).toEqual([
      { csv: 'a,b\r\n1,2\r\n', suggestedName: 'evil-name.exe.csv' },
    ])

    await expect(
      tryHandleLocalRequest(
        { method: 'saveMessageTableCsv', input: { csv: '' } },
        deps,
      ),
    ).rejects.toThrow(/must not be empty/)
  })
})

describe('Slice A3: GitHub Alerts (> [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION])', () => {
  test('renders all 5 GitHub alert kinds with semantic data-alert, icon, header, and formatted body', () => {
    const kinds = [
      ['NOTE', 'note', 'Note'],
      ['TIP', 'tip', 'Tip'],
      ['IMPORTANT', 'important', 'Important'],
      ['WARNING', 'warning', 'Warning'],
      ['CAUTION', 'caution', 'Caution'],
    ] as const

    for (const [marker, kind, title] of kinds) {
      const md = `> [!${marker}]\n> Body with **bold** for ${kind}.`
      const html = renderReply(md, false)
      expect(html).toContain('class="vela-alert"')
      expect(html).toContain(`data-alert="${kind}"`)
      expect(html).toContain(`<span>${title}</span>`)
      expect(html).toContain('<strong>bold</strong>')
      expect(visibleText(html)).not.toContain(`[!${marker}]`)
    }
  })

  test('supports case-insensitive markers, multi-block alert bodies, and zh-Hans catalog translations', () => {
    const multi = '> [!tip]\n>\n> First para.\n>\n> - item 1'
    const multiHtml = renderReply(multi, false)
    expect(multiHtml).toContain('data-alert="tip"')
    expect(multiHtml).toContain('<li>item 1</li>')

    const zh = createTranslator('zh-Hans')
    expect(zh('chat.markdown.alertNote')).toBe('说明')
    expect(zh('chat.markdown.alertTip')).toBe('提示')
    expect(zh('chat.markdown.alertImportant')).toBe('重要')
    expect(zh('chat.markdown.alertWarning')).toBe('警告')
    expect(zh('chat.markdown.alertCaution')).toBe('警示')
  })

  test('handles streaming alert markers cleanly and keeps same-line text as plain blockquote', () => {
    expect(visibleText(renderReply('> [!NOT', true)).trim()).toBe('')
    // Regression: holds back partial `> [!WAR` inside `<details>` / after a blank line in a multi-paragraph tail.
    const alertInDetails = renderReply(
      '<details open>\n<summary>Notes</summary>\n\n> [!WAR',
      true,
    )
    expect(visibleText(alertInDetails)).not.toContain('[!WAR')
    // Mid-blockquote lines stay untouched.
    const midQuote = renderReply('> Line 1\n> [!WAR', true)
    expect(visibleText(midQuote)).toContain('[!WAR')

    const streamingHeader = renderReply('> [!WARNING]', true)
    expect(streamingHeader).toContain('data-alert="warning"')
    expect(visibleText(streamingHeader)).toBe('Warning')

    const notAlert = renderReply('> [!NOTE] inline text on same line', false)
    expect(notAlert).not.toContain('vela-alert')
    expect(notAlert).toContain('<blockquote>')
  })
})

describe('Slice A3: CodeLink clickable inline-code URLs', () => {
  test('parseInlineCodeUrl accepts strictly valid http:// and https:// URLs only', () => {
    expect(parseInlineCodeUrl('http://localhost:3000')).toBe(
      'http://localhost:3000/',
    )
    expect(parseInlineCodeUrl('https://github.com/glows777/Vela?a=1#h')).toBe(
      'https://github.com/glows777/Vela?a=1#h',
    )
    expect(parseInlineCodeUrl('http://10.0.0.111:8788/')).toBe(
      'http://10.0.0.111:8788/',
    )
  })

  test('parseInlineCodeUrl rejects non-URLs, whitespace, control chars, and non-http(s) schemes', () => {
    for (const rejected of [
      '',
      'localhost:3000',
      'curl http://localhost:3000',
      'http://a.com http://b.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'ftp://example.com',
      'http://',
      'https://bad\nurl',
    ]) {
      expect(parseInlineCodeUrl(rejected), rejected).toBeNull()
    }
  })

  test('renders clickable CodeLink preserving monospace code styling', () => {
    const html = renderReply(
      'Open `http://localhost:3000` or `https://velab.si/docs` now.',
      false,
    )
    expect(html).toContain('class="vela-code-link"')
    expect(html).toContain('data-code-link="true"')
    expect(html).toContain('href="http://localhost:3000/"')
    expect(html).toContain('<code>http://localhost:3000</code>')
    expect(html).toContain('href="https://velab.si/docs"')
  })

  test('leaves unsafe inline code, fenced code blocks, and code inside existing links untouched', () => {
    const unsafe = renderReply(
      'Try `curl http://localhost:3000` and `javascript:alert(1)`.',
      false,
    )
    expect(unsafe).not.toContain('vela-code-link')
    expect(unsafe).not.toContain('<a ')

    const fenced = renderReply('```\nhttp://localhost:3000\n```', false)
    expect(fenced).not.toContain('vela-code-link')

    const nested = renderReply(
      'See [`https://example.com`](https://velab.si).',
      false,
    )
    expect(nested).not.toContain('vela-code-link')
    expect((nested.match(/<a\b/g) ?? []).length).toBe(1)
  })
})

describe('Slice A3: Safe <details>/<summary> disclosures & strict XSS rejection', () => {
  test('renders safe <details>/<summary> with Markdown bodies, open attr, blank-line summary, and fallback', () => {
    const md = [
      '<details>',
      '<summary>Build log</summary>',
      '',
      'Finished with **0 errors** and `bun test`.',
      '',
      '- Check 1',
      '</details>',
    ].join('\n')
    const html = renderReply(md, false)
    expect(html).toContain('<details class="vela-details"')
    expect(html).toContain('Build log')
    expect(html).toContain('<strong>0 errors</strong>')
    expect(html).toContain('<code>bun test</code>')
    expect(html).toContain('<li>Check 1</li>')
    expect(html).not.toContain(' open=""')

    const opened = renderReply(
      '<details open><summary>Expanded</summary>Inline body text</details>',
      false,
    )
    expect(opened).toContain('open=""')
    expect(opened).toContain('Expanded')
    expect(opened).toContain('Inline body text')

    const blankLineSummary = renderReply(
      '<details>\n\n<summary>Separated</summary>\n\nContent\n</details>',
      false,
    )
    expect(blankLineSummary).toContain('Separated')
    expect(blankLineSummary).toContain('Content')

    const noSummary = renderReply('<details>\n\nHidden note\n</details>', false)
    expect(noSummary).toContain('Details')
    expect(noSummary).toContain('Hidden note')
  })

  test('supports nested <details> and holds back partial <details / <summary tags while streaming', () => {
    const nested = [
      '<details open>',
      '<summary>Outer</summary>',
      '',
      '<details>',
      '<summary>Inner</summary>',
      '',
      'Deep note.',
      '</details>',
      '</details>',
    ].join('\n')
    const html = renderReply(nested, false)
    expect((html.match(/<details class="vela-details"/g) ?? []).length).toBe(2)
    expect(html).toContain('Outer')
    expect(html).toContain('Inner')
    expect(html).toContain('Deep note.')

    for (const partial of [
      'Intro\n\n<det',
      'Intro\n\n<details op',
      'Intro\n\n</det',
      'Intro\n\n<sum',
    ]) {
      expect(visibleText(renderReply(partial, true))).toBe('Intro')
    }

    // Regression: trailing text after `</details>` and consecutive `<details>` without blank lines are preserved.
    const trailingNoBlank = renderReply(
      '<details>\n<summary>Title</summary>\n\nParagraph 1\n</details>\nAfter without blank line',
      false,
    )
    expect(trailingNoBlank).toContain('Title')
    expect(trailingNoBlank).toContain('Paragraph 1')
    expect(trailingNoBlank).toContain('After without blank line')

    const consecutive = renderReply(
      '<details><summary>A</summary>Body</details>Between<details><summary>B</summary>Body2</details>',
      false,
    )
    expect(
      (consecutive.match(/<details class="vela-details"/g) ?? []).length,
    ).toBe(2)
    expect(consecutive).toContain('Body')
    expect(consecutive).toContain('Between')
    expect(consecutive).toContain('Body2')
  })

  test('strictly strips standalone dangerous HTML tags without weakening skipHtml', () => {
    const payloads = [
      '<script>alert(1)</script>',
      '<style>body{display:none}</style>',
      '<iframe src="https://evil.com"></iframe>',
      '<object data="evil.swf"></object>',
      '<embed src="evil.swf">',
      '<svg onload="alert(1)"><circle r="5"/></svg>',
      '<form action="https://evil.com"><input name="x"/></form>',
    ]
    for (const payload of payloads) {
      const lower = renderReply(payload, false).toLowerCase()
      expect(lower, payload).not.toContain('<script')
      expect(lower, payload).not.toContain('<style')
      expect(lower, payload).not.toContain('<iframe')
      expect(lower, payload).not.toContain('<object')
      expect(lower, payload).not.toContain('<embed')
      expect(lower, payload).not.toContain('<svg')
      expect(lower, payload).not.toContain('<form')
      expect(lower, payload).not.toContain('alert(')
    }
  })

  test('strictly rejects XSS, event handlers, spoofed </details> inside <script>, and javascript: URLs inside <details>', () => {
    const payloads = [
      '<details ontoggle="alert(1)" onclick="alert(2)" style="color:red" open><summary onmouseover="alert(3)"><script>alert(4)</script>Clean title</summary><iframe src="https://evil.com"></iframe><svg onload="alert(5)"></svg><style>p{color:red}</style><object data="x"></object><embed src="x"><form action="https://evil.com"><input/></form>Safe body</details>',
      '<details>\n<summary>Mixed</summary>\n\n<script>alert(6)</script>\n\n<iframe src="https://evil.com"></iframe>\n\n[bad](javascript:alert(7))\n\nSafe **content**.\n</details>',
      '<details><summary><a href="javascript:alert(8)">link</a></summary><scr<script>ipt>alert(9)</script>ok</details>',
      '<details><summary>Spoof</summary><script>const x = "</details>"; alert(10)</script>After spoof</details>',
    ]

    for (const payload of payloads) {
      const html = renderReply(payload, false)
      const lower = html.toLowerCase()
      expect(lower, payload).not.toContain('<script')
      expect(lower, payload).not.toContain('<style')
      expect(lower, payload).not.toContain('<iframe')
      expect(lower, payload).not.toContain('<object')
      expect(lower, payload).not.toContain('<embed')
      expect(lower, payload).not.toContain('<form')
      expect(lower, payload).not.toContain('javascript:')
      expect(lower, payload).not.toMatch(/\bon[a-z]+\s*=/)
      expect(lower, payload).not.toContain('alert(')
      expect(lower, payload).not.toContain('onload')
      expect(lower, payload).not.toContain('<circle')
    }

    expect(
      stripDangerousHtmlToText(
        '<script>evil()</script>Safe<style>x{}</style><script>unclosed',
      ),
    ).toBe('Safe')
    expect(stripDangerousHtmlToText('A &amp; B &lt;3&gt;')).toBe('A & B <3>')
  })
})
