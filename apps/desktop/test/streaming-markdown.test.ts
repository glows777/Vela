import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import {
  createRemarkMathResilience,
  escapeSingleLineMathPercent,
  shieldNonMathDollars,
} from '../src/renderer/components/markdown-math.ts'
import { holdbackIncompleteFenceTail } from '../src/renderer/components/streaming-fence-holdback.ts'
import {
  advanceStreamingInkState,
  createStreamingInkState,
  ReplyText,
} from '../src/renderer/components/streaming-markdown.tsx'
import { maskStreamingPreMdxText } from '../src/shared/intelligent-ui/mdx-scanner.ts'

function renderReply(text: string, live: boolean): string {
  return renderToStaticMarkup(createElement(ReplyText, { text, live }))
}

/** Approximates rendered `innerText` by stripping tags and decoding basic entities. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
}

const FENCE_HEADERS = [
  { header: '```', language: 'text' },
  { header: '```ts', language: 'ts' },
  { header: '```vela-ui', language: 'vela-ui' },
  { header: '```html', language: 'html' },
  { header: '```jsx', language: 'jsx' },
  { header: '   ```ts', language: 'ts' },
  { header: '~~~', language: 'text' },
  { header: '~~~ts', language: 'ts' },
]

// Same fixture streamed by apps/desktop/scripts/verify-surfaces-live.ts (#1189).
const SURFACES_FIXTURE = [
  'Streaming preview',
  '```vela-ui',
  'const [n, setN] = useState(0)',
  'return (',
  '  <Stack>',
  '    <Text>Count {n}</Text>',
  '    <Button label="Increment" onClick={() => setN(n + 1)} />',
  '  </Stack>',
  ')',
  '```',
  '',
  '```ts',
  'const liveCode = 1183',
  '```',
  '',
  '```html',
  '<!doctype html><title>HTML preview</title><h1>HTML viewport</h1>',
  '```',
  '',
  '```jsx',
  'export default function Preview() {',
  '  return (',
  '    <main>',
  '      <h1>JSX viewport</h1>',
  '      <p>Responsive preview</p>',
  '    </main>',
  '  )',
  '}',
  '```',
  '',
  'Streaming complete',
].join('\n')

describe('ReplyText streaming fence-opener holdback', () => {
  test('holds 1-2 line-start backticks or tildes while live and releases them when settled', () => {
    for (const suffix of ['`', '``', '~', '~~']) {
      const text = `Streaming preview\n${suffix}`
      const liveHtml = renderReply(text, true)
      expect(liveHtml).toContain('Streaming preview')
      expect(visibleText(liveHtml)).not.toContain(suffix)
      expect(liveHtml).not.toContain('<pre')

      const settledHtml = renderReply(text, false)
      expect(visibleText(settledHtml)).toContain(suffix)
    }

    // A message that starts mid-opener stays blank until the fence header resolves.
    const leadingOpener = renderReply('`', true)
    expect(visibleText(leadingOpener)).not.toContain('`')
    expect(leadingOpener).not.toContain('<p')
    expect(visibleText(renderReply('``', false))).toContain('``')
  })

  test('holds an unclosed opening fence header line until its newline arrives', () => {
    for (const { header, language } of FENCE_HEADERS) {
      const partial = `Streaming preview\n${header}`
      const liveHtml = renderReply(partial, true)
      expect(liveHtml).toContain('Streaming preview')
      expect(visibleText(liveHtml)).not.toContain('`')
      expect(visibleText(liveHtml)).not.toContain('~')
      expect(liveHtml).not.toContain('<pre')
      expect(liveHtml).not.toContain(`data-language="${language}"`)

      const completedHtml = renderReply(`${partial}\n`, true)
      expect(completedHtml).toContain('<pre')
      expect(completedHtml).toContain(`data-language="${language}"`)
    }

    // CRLF header split between \r and \n remains held.
    expect(renderReply('Streaming preview\n```ts\r', true)).not.toContain(
      '<pre',
    )
  })

  test('line-start fence holdback applies after completed blocks before the next fence', () => {
    const before = 'Intro\n```ts\nconst answer = 42\n```\nNext'
    for (const suffix of ['`', '``', '```vela-ui', '~~~html']) {
      const liveHtml = renderReply(`${before}\n${suffix}`, true)
      expect(liveHtml).toContain('data-language="ts"')
      expect(visibleText(liveHtml)).toContain('Next')
      expect(visibleText(liveHtml)).not.toContain('`')
      expect(visibleText(liveHtml)).not.toContain('~')
    }
  })

  test('does not suppress inline code spans or invalid backtick info strings in prose', () => {
    const inlineComplete = renderReply('Use `bun run test` to verify', true)
    expect(inlineComplete).toContain('<code>bun run test</code>')

    // An unfinished inline code span mid-line is not a line-start fence opener:
    // fence holdback leaves it intact, live inline healing closes it cleanly,
    // and settled rendering preserves the literal unclosed backtick.
    expect(holdbackIncompleteFenceTail('Use `bun')).toBe('Use `bun')
    const inlinePartial = renderReply('Use `bun', true)
    expect(inlinePartial).toContain('<code>bun</code>')
    expect(visibleText(renderReply('Use `bun', false))).toContain('Use `bun')

    // A backtick fence info string containing a backtick is not a valid opener.
    expect(holdbackIncompleteFenceTail('Intro\n```foo`bar')).toBe(
      'Intro\n```foo`bar',
    )
    const invalidFenceLive = renderReply('Intro\n```foo`bar', true)
    expect(invalidFenceLive).not.toContain('<pre')
    const invalidFenceSettled = renderReply('Intro\n```foo`bar', false)
    expect(visibleText(invalidFenceSettled)).toContain('```foo`bar')
    expect(invalidFenceSettled).not.toContain('<pre')
  })

  test('holds an incomplete closing-fence prefix at the tail of an open fence and renders it when settled', () => {
    for (const { opener, char, len } of [
      { opener: '```ts', char: '`', len: 3 },
      { opener: '~~~ts', char: '~', len: 3 },
      { opener: '````ts', char: '`', len: 4 },
    ]) {
      for (let count = 1; count < len; count++) {
        const prefix = char.repeat(count)
        const base = `${opener}\nconst marker = 1\n`
        const liveHtml = renderReply(`${base}${prefix}`, true)
        expect(liveHtml).toContain('<pre')
        expect(visibleText(liveHtml)).toContain('const marker = 1')
        expect(visibleText(liveHtml)).not.toContain(char)

        // Optional leading 0-3 spaces and trailing whitespace still count as a close prefix.
        for (const line of [
          `  ${prefix}`,
          `   ${prefix}  `,
          `${prefix}\t`,
          `${prefix}\r`,
        ]) {
          const spacedLive = renderReply(`${base}${line}`, true)
          expect(visibleText(spacedLive)).not.toContain(char)
        }

        const settledHtml = renderReply(`${base}${prefix}`, false)
        expect(visibleText(settledHtml)).toContain(prefix)
      }
    }
  })

  test('does not hold back complete closing fences or ordinary code content inside an open fence', () => {
    // Complete closing fence (length >= opener length, whitespace only) closes normally.
    const closed = renderReply('```ts\nconst marker = 1\n```\nAfter', true)
    expect(closed.match(/<pre/g) ?? []).toHaveLength(1)
    expect(visibleText(closed)).not.toContain('`')
    expect(closed).toContain('<p>After</p>')

    const longerClose = renderReply(
      '```ts\nconst marker = 1\n````  \nAfter',
      true,
    )
    expect(longerClose).toContain('<p>After</p>')
    expect(visibleText(longerClose)).not.toContain('`')

    // Content lines inside an open fence that are not a partial closing fence stay visible.
    const contentCases = [
      '```ts\nconst marker = 1\n`foo',
      '```ts\nconst marker = 1\n``foo',
      '```ts\nconst marker = 1\n~~',
      '~~~ts\nconst marker = 1\n``',
      '```ts\nconst marker = 1\n    ``',
      '~~~~ts\nconst marker = 1\n```',
    ]
    for (const text of contentCases) {
      const liveHtml = renderReply(text, true)
      expect(visibleText(liveHtml)).toContain('const marker = 1')
      const tail = text.slice(text.lastIndexOf('\n') + 1)
      expect(visibleText(liveHtml)).toContain(tail.trim())
    }
  })

  test('multi-chunk streaming of vela-ui, Artifact html/jsx, and standard code fences never flashes raw backticks or partial fence headers', () => {
    const full = [
      'Here is a live estimator.',
      '',
      '```vela-ui',
      'const [rps, setRps] = useState(400)',
      'return (<Stack gap="md"><Text>{rps}</Text></Stack>)',
      '```',
      '',
      'A dashboard artifact:',
      '',
      '```html',
      '<div class="card">Peak load</div>',
      '```',
      '',
      'A JSX artifact:',
      '',
      '```jsx',
      'return <Card title="Plan" />',
      '```',
      '',
      'Finally:',
      '',
      '```ts',
      'const answer = 42',
      '```',
      '',
      'All blocks rendered.',
    ].join('\n')

    const flashes: string[] = []
    for (let end = 5; end < full.length; end += 5) {
      const prefix = full.slice(0, end)
      const html = renderReply(prefix, true)
      if (html.includes('`') || html.includes('~')) {
        flashes.push(`raw fence char at ${end}: ${prefix.slice(-24)}`)
      }
      if (!prefix.endsWith('\n')) {
        const lastLine = prefix.slice(prefix.lastIndexOf('\n') + 1)
        const info = lastLine.match(/^ {0,3}(?:`{3,}|~{3,})(.*)$/)?.[1]
        if (info && !info.includes('`')) {
          const language = info.trim()
          if (language && html.includes(`data-language="${language}"`)) {
            flashes.push(`partial header ${language} at ${end}`)
          }
        }
      }
    }
    expect(flashes).toEqual([])

    const settled = renderReply(full, false)
    expect(settled.match(/<pre/g) ?? []).toHaveLength(4)
    for (const language of ['vela-ui', 'html', 'jsx', 'ts']) {
      expect(settled).toContain(`data-language="${language}"`)
    }
    expect(visibleText(settled)).toContain('All blocks rendered.')
  })

  test('verify-surfaces fixture streamed in 1/5/8-char chunks renders zero raw backticks while live and settles complete', () => {
    for (const chunkSize of [1, 5, 8]) {
      const flashes: string[] = []
      for (let end = 1; end <= SURFACES_FIXTURE.length; end += chunkSize) {
        const prefix = SURFACES_FIXTURE.slice(
          0,
          Math.min(end, SURFACES_FIXTURE.length),
        )
        const html = renderReply(prefix, true)
        // Same rule as verify-surfaces-live.ts: scan full rendered innerText (including <pre>).
        const visible = visibleText(html)
        if (/`/.test(visible)) {
          flashes.push(
            `chunk ${chunkSize} end ${end}: ${JSON.stringify(prefix.slice(-24))}`,
          )
        }
      }
      expect(flashes).toEqual([])

      const settled = renderReply(SURFACES_FIXTURE, false)
      expect(visibleText(settled)).toContain('Streaming complete')
      expect(visibleText(settled)).not.toContain('`')
      expect(settled.match(/<pre/g) ?? []).toHaveLength(4)
    }
  })

  test('indented fence and pre-MDX holdback contractions clamp paintedLen instead of resetting ink slices to 0', () => {
    const state = createStreamingInkState(0, 0, 0, true, false)
    const step = (text: string, now: number) => {
      const masked = maskStreamingPreMdxText(text)
      const tailText = holdbackIncompleteFenceTail(masked)
      advanceStreamingInkState(state, {
        text,
        tailText,
        tailOffset: 0,
        visibleLen: tailText.length,
        isMdx: false,
        live: true,
        reduced: false,
        now,
      })
      return tailText
    }

    // 1. Initial list prose paints once.
    step('- First bullet', 10)
    expect(state.paintedLen).toBe(14)
    const initialBulletSlices = [...state.slices]
    expect(initialBulletSlices.length).toBeGreaterThan(0)

    // 2. Next list item + 2 leading spaces paint before any backtick arrives.
    step('- First bullet\n- Run tests:\n  ', 20)
    expect(state.paintedLen).toBe(30)

    // 3. First backtick arrives on the indented line: holdback trims `"  \`"`, so visibleLen
    // shrinks 30 -> 28 while `text.length` grew 30 -> 31. `paintedLen` MUST clamp to 28 (not 0),
    // and the settled `"- First bullet"` slices MUST NOT be wiped or re-emitted.
    const held = step('- First bullet\n- Run tests:\n  `', 30)
    expect(held).toBe('- First bullet\n- Run tests:\n')
    expect(state.paintedLen).toBe(28)
    expect(state.slices.slice(0, initialBulletSlices.length)).toEqual(
      initialBulletSlices,
    )

    // 4. Inline code completes on the indented line: only `"  \`foo\`"` is sliced as fresh delta.
    step('- First bullet\n- Run tests:\n  `foo`', 40)
    expect(state.paintedLen).toBe(35)
    expect(state.slices.slice(0, initialBulletSlices.length)).toEqual(
      initialBulletSlices,
    )
    const newest = state.slices[state.slices.length - 1]!
    expect(newest.start).toBeGreaterThanOrEqual(28)
    expect(newest.addedAt).toBe(40)

    // 5. Genuine stream reset (`text.length` shrinks) still resets `paintedLen` and slices fresh.
    step('Fresh reply', 50)
    expect(state.paintedLen).toBe('Fresh reply'.length)
    expect(state.slices.every((s) => s.addedAt === 50)).toBe(true)
  })

  test('1-char live streaming masks pre-signal MDX {expr} and partial <vela-js / <Stack prefixes without touching plain Markdown', () => {
    const codexForwardRefMdx = [
      'At **{qps} QPS** (**{readPct}% reads**), the monthly run-rate is **{`$${cost.toFixed(2)}`}/month**.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      'const [readPct, setReadPct] = useState(90)',
      'const cost = 20',
      '</vela-js>',
      '',
      '<Text>{qps}</Text>',
    ].join('\n')

    const proseThenStack = [
      'Capacity overview ready.',
      '',
      '<Stack gap="md">',
      '  <Divider/>',
      '  <Text>ok</Text>',
      '</Stack>',
    ].join('\n')

    for (const sample of [codexForwardRefMdx, proseThenStack]) {
      const leaks: string[] = []
      for (let end = 1; end <= sample.length; end++) {
        const prefix = sample.slice(0, end)
        const html = renderReply(prefix, true)
        const visible = visibleText(html)
        for (const forbidden of [
          '{qps',
          '{readPct',
          'cost.toFixed',
          '<vela-j',
          '<Stack',
          '<Divider',
        ]) {
          if (visible.includes(forbidden)) {
            leaks.push(
              `leaked ${forbidden} at ${end}: ${JSON.stringify(visible)}`,
            )
          }
        }
      }
      expect(leaks).toEqual([])
    }

    // Forward-reference prose before `<vela-js>` renders clean `…` placeholders while live.
    const preSignalHtml = renderReply(
      'At **{qps} QPS** (**{readPct}% reads**), cost is **{`$${cost.toFixed(2)}`}/month**.\n\n<vela-j',
      true,
    )
    expect(visibleText(preSignalHtml)).toBe(
      'At … QPS (…% reads), cost is …/month.',
    )

    // Right-flanking bold healing across `{expr}`, trailing space, and trailing single `*` never flashes raw `*`.
    const boldExprStream = 'At **{qps} QPS**'
    for (
      let end = boldExprStream.indexOf('{') + 1;
      end <= boldExprStream.length;
      end++
    ) {
      const html = renderReply(boldExprStream.slice(0, end), true)
      expect(visibleText(html)).not.toContain('*')
    }

    // Earlier `{expr}` prose never defeats `#1188` fence-header holdback before header newline arrives.
    for (const fenceTail of [
      '`',
      '``',
      '```',
      '```vela-u',
      '```vela-ui',
      '```html',
    ]) {
      const html = renderReply(`At **{qps} QPS**:\n\n${fenceTail}`, true)
      expect(html).not.toContain('<pre')
      expect(visibleText(html)).not.toContain('`')
      expect(visibleText(html)).toBe('At … QPS:')
    }

    // Closed multiline inline code span on the final line still holds back a trailing `<vela-j` prefix,
    // while an unclosed multiline inline code span keeps `<Stack` inside code literal.
    expect(maskStreamingPreMdxText('Use `line1\nline2` <vela-j')).toBe(
      'Use `line1\nline2` ',
    )
    expect(maskStreamingPreMdxText('Use `line1\n<Stack')).toBe(
      'Use `line1\n<Stack',
    )

    // Negative controls: plain Markdown generics, routes, JSON, units, code spans/fences, and settled replies stay untouched.
    const plainSamples = [
      'Call GET /users/{id} returning Array<Stack> and {"ok": true} within {500ms} for {hello world}.',
      'Inline `{qps}` and `<vela-js` stay literal.',
      '```ts\nconst raw = {qps}\nconst tag = "<Stack"\n```',
    ]
    for (const plain of plainSamples) {
      expect(maskStreamingPreMdxText(plain)).toBe(plain)
    }
    expect(
      visibleText(renderReply('Plain settled {variable} prose.', false)),
    ).toBe('Plain settled {variable} prose.')
  })
})

describe('ReplyText offline MIT KaTeX math rendering', () => {
  test('renders block display math (multiline and single-line $$...$$) and inline $...$ math', () => {
    const multilineBlock = renderReply(
      'Equation:\n\n$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$',
      false,
    )
    expect(multilineBlock).toContain('class="katex-display"')
    expect(multilineBlock).toContain('class="katex"')

    const singleLineBlock = renderReply('$$E = mc^2$$', false)
    expect(singleLineBlock).toContain('class="katex-display"')
    expect(singleLineBlock).toContain('class="katex"')

    const inlineDouble = renderReply('Inline $$a + b$$ inside prose.', false)
    expect(inlineDouble).toContain('class="katex"')
    expect(inlineDouble).not.toContain('class="katex-display"')

    const inlineSubscript = renderReply(
      'Subscripts $a_1 + a_2 = b_3$ and $\\alpha + \\beta$.',
      false,
    )
    expect(inlineSubscript).toContain('class="katex"')
    // Underscores inside inline math must not become <em> emphasis.
    expect(inlineSubscript).not.toContain('<em>')

    const cjkMath = renderReply('当$x > 0$时，和是 $15$，元组 $1,1,1$。', false)
    expect((cjkMath.match(/class="katex"/g) ?? []).length).toBe(3)
  })

  test('protects currency amounts, shell env vars, and code from false math rendering while preserving adjacent math', () => {
    const nonMathCases = [
      'It costs $5.',
      'Budget is $100 USD.',
      'Price range is $5 to $10 today.',
      'Costs $5 and $10 today.',
      'Ratio $5/$10 or $5-$10 or $5–$10.',
      'Spend $100 USD or $200 EUR.',
      'Prices: ($5) and ($10).',
      'Check $HOME and $PATH first.',
      'Look inside $HOME/$PATH.',
      'PATH=$HOME/bin:$PATH',
      'Set $FOO=$BAR in env.',
      'SSH to $USER@$HOST now.',
      'PID is $$ and costs $5 to $10.',
      'Identifier foo$bar$baz stays plain.',
      'Inline code `$x^2$` stays code.',
      '```sh\necho $HOME $PATH $x$\n```',
    ]
    for (const sample of nonMathCases) {
      const html = renderReply(sample, false)
      expect(html, sample).not.toContain('class="katex"')
      expect(html, sample).not.toContain('katex-error')
    }

    // Preserves math-in-prose immediately followed by letters (e.g. $n$th) and restores
    // shielded `$` sentinels inside image alt and link title attributes without PUA leaks.
    const ordinalMath = renderReply('The $n$th item works.', false)
    expect((ordinalMath.match(/class="katex"/g) ?? []).length).toBe(1)

    const imgAltMd = '![Price chart $5](https://example.com/chart.png)'
    const imgShielded = shieldNonMathDollars(imgAltMd)
    const rawImgHtml = renderToStaticMarkup(
      createElement(
        Markdown,
        {
          remarkPlugins: [
            remarkGfm,
            remarkMath,
            createRemarkMathResilience(imgShielded.sentinel, imgShielded.text),
          ],
        },
        imgShielded.text,
      ),
    )
    expect(rawImgHtml).toContain('alt="Price chart $5"')
    expect(rawImgHtml).not.toMatch(/[\uE000-\uF8FF]/)
    expect(renderReply(imgAltMd, false)).not.toMatch(/[\uE000-\uF8FF]/)

    const linkTitleMd = '[pricing](https://example.com "Save $5")'
    const linkShielded = shieldNonMathDollars(linkTitleMd)
    const rawLinkHtml = renderToStaticMarkup(
      createElement(
        Markdown,
        {
          remarkPlugins: [
            remarkGfm,
            remarkMath,
            createRemarkMathResilience(
              linkShielded.sentinel,
              linkShielded.text,
            ),
          ],
        },
        linkShielded.text,
      ),
    )
    expect(rawLinkHtml).toContain('title="Save $5"')
    expect(rawLinkHtml).not.toMatch(/[\uE000-\uF8FF]/)
    expect(renderReply(linkTitleMd, false)).not.toMatch(/[\uE000-\uF8FF]/)

    // Unclosed inline $$ must not prevent currency shielding later on the same line or message.
    const inlinePidHtml = renderReply('PID is $$ and costs $5 to $10.', false)
    expect(visibleText(inlinePidHtml)).toBe('PID is $$ and costs $5 to $10.')
    expect(inlinePidHtml).not.toContain('class="katex"')
    expect(inlinePidHtml).not.toMatch(/[\uE000-\uF8FF]/)

    // Currency followed by real inline math on the same line preserves currency and renders math.
    const mixed1 = renderReply('from $5 to $x$', false)
    expect(mixed1).toContain('from $5 to ')
    expect((mixed1.match(/class="katex"/g) ?? []).length).toBe(1)

    const mixed2 = renderReply('Price is $50 ($x$)', false)
    expect(mixed2).toContain('Price is $50 (')
    expect((mixed2.match(/class="katex"/g) ?? []).length).toBe(1)

    const mixed3 = renderReply('Check $HOME and $E = mc^2$', false)
    expect(mixed3).toContain('Check $HOME and ')
    expect((mixed3.match(/class="katex"/g) ?? []).length).toBe(1)

    // Shielding is strictly 1:1 length-preserving so UTF-16 source offsets never shift.
    const offsetSample = 'Cost $5 to $10, formula $x^2$, and $HOME/$PATH.'
    expect(shieldNonMathDollars(offsetSample).text.length).toBe(
      offsetSample.length,
    )
  })

  test('escapes unescaped % in single-line formulas without breaking multiline LaTeX comments', () => {
    expect(escapeSingleLineMathPercent('50%')).toBe('50\\%')
    expect(escapeSingleLineMathPercent('p = 5% \\times n')).toBe(
      'p = 5\\% \\times n',
    )
    expect(escapeSingleLineMathPercent('50\\%')).toBe('50\\%')
    expect(escapeSingleLineMathPercent('a \\\\%')).toBe('a \\\\\\%')
    expect(escapeSingleLineMathPercent('x = 1 % comment\n+ 2')).toBe(
      'x = 1 % comment\n+ 2',
    )

    const pctHtml = renderReply(
      'Growth is $50%$ and $p = 5% \\times n$.',
      false,
    )
    expect((pctHtml.match(/class="katex"/g) ?? []).length).toBe(2)
    const pctVisual = pctHtml
      .split('class="katex-html"')
      .slice(1)
      .map((part) => visibleText(part))
      .join(' ')
    expect(pctVisual).toContain('50%')
    expect(pctVisual).toContain('5%×n')

    const multilineComment = renderReply(
      '$$\nx = 1 % keep comment hidden\n+ 2\n$$',
      false,
    )
    expect(multilineComment).toContain('class="katex-display"')
    const commentVisual = visibleText(
      multilineComment.slice(multilineComment.indexOf('class="katex-html"')),
    )
    expect(commentVisual).toContain('x=1+2')
    expect(commentVisual).not.toContain('%')
    expect(commentVisual).not.toContain('keep')
  })

  test('falls back gracefully on malformed TeX without throwing and keeps multiline $$ blocks intact while streaming', () => {
    for (const malformed of [
      '$\\frac{1}{$',
      '$\\unknowncmd$',
      '$x^$',
      '$$\\left( a + b$$',
    ]) {
      const html = renderReply(malformed, false)
      expect(html.length).toBeGreaterThan(0)
    }

    // Blank line inside a streaming $$...$$ display math block must not split mid-equation.
    const streamingBlock = renderReply('Intro\n\n$$\na = 1\n\nb = 2\n$$', true)
    expect(streamingBlock).toContain('class="katex-display"')
  })
})
