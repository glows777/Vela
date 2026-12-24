import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createSandboxHost } from '../src/main/intelligent-ui/sandbox-worker.ts'
import { holdbackIncompleteFenceTail } from '../src/renderer/components/streaming-fence-holdback.ts'
import { ReplyText } from '../src/renderer/components/streaming-markdown.tsx'
import { VelaUiTreeRenderer } from '../src/renderer/intelligent-ui/renderer.tsx'
import { compileIntelligentUi } from '../src/shared/intelligent-ui/compiler.ts'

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

describe('ReplyText streaming fence holdback across blockquotes, nested lists, and MDX prose', () => {
  test('#1208 blockquote fences (``` and ~~~) stream in small chunks without raw fence markers and settle intact', () => {
    const fixtures = [
      [
        'They said:',
        '',
        '> ```py',
        '> print(1)',
        '> ```',
        '',
        'QUOTE_DONE',
      ].join('\n'),
      [
        'They said:',
        '',
        '> ~~~py',
        '> print(1)',
        '> ~~~',
        '',
        'QUOTE_DONE',
      ].join('\n'),
      [
        'Nested quote:',
        '',
        '> > ```py',
        '> > print(2)',
        '> > ```',
        '',
        'QUOTE_DONE',
      ].join('\n'),
      [
        'Tight quote:',
        '',
        '>```py',
        '>print(3)',
        '>```',
        '',
        'QUOTE_DONE',
      ].join('\n'),
    ]

    for (const fixture of fixtures) {
      for (const chunkSize of [1, 3, 7]) {
        const flashes: string[] = []
        for (let end = 1; end <= fixture.length; end += chunkSize) {
          const prefix = fixture.slice(0, Math.min(end, fixture.length))
          const visible = visibleText(renderReply(prefix, true))
          if (/[`~]/.test(visible)) {
            flashes.push(
              `chunk ${chunkSize} end ${end}: ${JSON.stringify(prefix.slice(-24))} -> ${JSON.stringify(visible)}`,
            )
          }
        }
        expect(flashes).toEqual([])
      }
      const settled = renderReply(fixture, false)
      expect(visibleText(settled)).toContain('QUOTE_DONE')
      expect(settled).toContain('<pre')
      expect(settled).toContain('data-language="py"')
      expect(visibleText(settled)).not.toMatch(/[`~]/)
    }

    for (const header of ['> ```py', '> ~~~py', '> > ```py', '>```py']) {
      const liveHtml = renderReply(`They said:\n\n${header}`, true)
      expect(visibleText(liveHtml)).toContain('They said:')
      expect(visibleText(liveHtml)).not.toMatch(/[`~]/)
      expect(liveHtml).not.toContain('<pre')
    }

    for (const base of [
      '> ```py\n> print(1)\n',
      '> ~~~py\n> print(1)\n',
      '> > ```py\n> print(1)\n',
    ]) {
      const quotePrefix = base.startsWith('> > ') ? '> > ' : '> '
      const char = base.includes('~~~') ? '~' : '`'
      for (const count of [1, 2]) {
        const partialLine = quotePrefix + char.repeat(count)
        const liveHtml = renderReply(`${base}${partialLine}`, true)
        expect(visibleText(liveHtml)).toContain('print(1)')
        expect(visibleText(liveHtml)).not.toContain(char)
        const settledHtml = renderReply(`${base}${partialLine}`, false)
        expect(visibleText(settledHtml)).toContain(char.repeat(count))
      }
    }

    for (const line of ['> `foo', '> ``foo', '> `print(1)`', '> ~~foo']) {
      const liveHtml = renderReply(
        `> \`\`\`ts\n> const marker = 1\n${line}`,
        true,
      )
      expect(visibleText(liveHtml)).toContain('const marker = 1')
      expect(visibleText(liveHtml)).toContain(line.replace(/^> /, '').trim())
    }
  })

  test('#1208 nested-list fences stream in small chunks without raw fence markers while top-level indented code stays untouched', () => {
    const fixtures = [
      [
        'Nested case:',
        '  - Inner step:',
        '',
        '    ```sh',
        '    ls -la',
        '    ```',
        '',
        'NEST_DONE',
      ].join('\n'),
      [
        'Nested tilde:',
        '  - Inner step:',
        '',
        '    ~~~sh',
        '    ls -la',
        '    ~~~',
        '',
        'NEST_DONE',
      ].join('\n'),
      [
        'Two levels:',
        '- outer',
        '  - inner',
        '',
        '    ```sh',
        '    echo deep',
        '    ```',
        '',
        'NEST_DONE',
      ].join('\n'),
      [
        'Top-level list item:',
        '- item',
        '',
        '  ```sh',
        '  echo two-space',
        '  ```',
        '',
        'NEST_DONE',
      ].join('\n'),
    ]

    for (const fixture of fixtures) {
      for (const chunkSize of [1, 3, 7]) {
        const flashes: string[] = []
        for (let end = 1; end <= fixture.length; end += chunkSize) {
          const prefix = fixture.slice(0, Math.min(end, fixture.length))
          const visible = visibleText(renderReply(prefix, true))
          if (/[`~]/.test(visible)) {
            flashes.push(
              `chunk ${chunkSize} end ${end}: ${JSON.stringify(prefix.slice(-24))} -> ${JSON.stringify(visible)}`,
            )
          }
        }
        expect(flashes).toEqual([])
      }
      const settled = renderReply(fixture, false)
      expect(visibleText(settled)).toContain('NEST_DONE')
      expect(settled).toContain('<pre')
      expect(settled).toContain('data-language="sh"')
      expect(visibleText(settled)).not.toMatch(/[`~]/)
    }

    for (const header of [
      '  - Inner step:\n\n    ```sh',
      '  - Inner step:\n\n    ~~~sh',
      '- outer\n  - inner\n\n    ```sh',
    ]) {
      const liveHtml = renderReply(`Nested case:\n${header}`, true)
      expect(visibleText(liveHtml)).toContain('Nested case:')
      expect(visibleText(liveHtml)).not.toMatch(/[`~]/)
      expect(liveHtml).not.toContain('<pre')
    }

    const listBase =
      'Nested case:\n  - Inner step:\n\n    ```sh\n    ls -la\n    '
    for (const suffix of ['`', '``']) {
      const liveHtml = renderReply(`${listBase}${suffix}`, true)
      expect(visibleText(liveHtml)).toContain('ls -la')
      expect(visibleText(liveHtml)).not.toContain('`')
      expect(visibleText(renderReply(`${listBase}${suffix}`, false))).toContain(
        suffix,
      )
    }

    const indentedCode = [
      'Indented:',
      '',
      '    ```sh',
      '    ls -la',
      '    ```',
    ].join('\n')
    expect(holdbackIncompleteFenceTail(indentedCode)).toBe(indentedCode)
    for (const partialIndented of [
      'Indented:\n\n    `',
      'Indented:\n\n    ``',
      'Indented:\n\n    ```sh',
      'Indented:\n\n    ~~~',
    ]) {
      expect(holdbackIncompleteFenceTail(partialIndented)).toBe(partialIndented)
      const visible = visibleText(renderReply(partialIndented, true))
      expect(visible).toContain('Indented:')
      expect(visible).toMatch(/[`~]/)
    }

    // Tab-indented list continuation fences (CommonMark tab stops at 4 columns) are held too.
    const tabFixture = [
      'Tab case:',
      '  - Inner step:',
      '',
      '\t```sh',
      '\tls -la',
      '\t```',
      '',
      'TAB_DONE',
    ].join('\n')
    for (const chunkSize of [1, 3, 7]) {
      const flashes: string[] = []
      for (let end = 1; end <= tabFixture.length; end += chunkSize) {
        const prefix = tabFixture.slice(0, Math.min(end, tabFixture.length))
        const visible = visibleText(renderReply(prefix, true))
        if (/[`~]/.test(visible))
          flashes.push(
            `tab chunk ${chunkSize} end ${end}: ${JSON.stringify(prefix.slice(-16))}`,
          )
      }
      expect(flashes).toEqual([])
    }
    expect(visibleText(renderReply(tabFixture, false))).toContain('TAB_DONE')
    expect(holdbackIncompleteFenceTail('\t```sh\n\tls\n\t```')).toBe(
      '\t```sh\n\tls\n\t```',
    )
    expect(holdbackIncompleteFenceTail('\t`')).toBe('\t`')

    for (const deepListCode of [
      '- item\n\n      ```sh\n      ls\n      ```',
      '- item\n\n      `',
    ]) {
      expect(holdbackIncompleteFenceTail(deepListCode)).toBe(deepListCode)
      expect(visibleText(renderReply(deepListCode, true))).toContain('`')
    }
  })

  test('#1208 full-message streaming MDX replies with trailing fenced blocks never flash raw fence markers', async () => {
    const mdxJs = [
      'MDX reply.',
      '',
      '<Stack>',
      '  <Text>Top widget</Text>',
      '</Stack>',
      '',
      'Code below the widget:',
      '',
      '```js',
      'const below = true',
      '```',
      '',
      'MDXB_DONE',
    ].join('\n')
    const mdxSql = [
      'Widget first.',
      '',
      '<Stack>',
      '  <Text>Top widget</Text>',
      '</Stack>',
      '',
      'SQL below the widget:',
      '',
      '~~~sql',
      'SELECT 1',
      '~~~',
      '',
      'MDXB_DONE',
    ].join('\n')

    for (const fixture of [mdxJs, mdxSql]) {
      for (const chunkSize of [1, 3, 7]) {
        const flashes: string[] = []
        for (let end = 1; end <= fixture.length; end += chunkSize) {
          const prefix = fixture.slice(0, Math.min(end, fixture.length))
          const visible = visibleText(renderReply(prefix, true))
          if (/[`~]/.test(visible)) {
            flashes.push(
              `fallback chunk ${chunkSize} end ${end}: ${JSON.stringify(prefix.slice(-24))} -> ${JSON.stringify(visible)}`,
            )
          }
        }
        expect(flashes).toEqual([])
      }
      const settledFallback = renderReply(fixture, false)
      expect(visibleText(settledFallback)).toContain('MDXB_DONE')
      expect(visibleText(settledFallback)).not.toMatch(/[`~]/)

      const host = createSandboxHost({ evalTimeoutMs: 500 })
      try {
        for (const chunkSize of [1, 5]) {
          const flashes: string[] = []
          for (let end = 1; end <= fixture.length; end += chunkSize) {
            const prefix = fixture.slice(0, Math.min(end, fixture.length))
            const compiled = compileIntelligentUi(prefix, {
              mode: 'mdx',
              streaming: true,
            })
            if (compiled.status === 'pending') continue
            expect(compiled.status).toBe('ok')
            if (compiled.status !== 'ok') continue
            const rendered = await host.render(
              'stream-mdx',
              'scope',
              compiled.code,
            )
            expect(rendered.status).toBe('ready')
            if (rendered.status !== 'ready' || !rendered.tree) continue
            const html = renderToStaticMarkup(
              createElement(VelaUiTreeRenderer, {
                tree: rendered.tree,
                mode: 'mdx',
                live: true,
                onDispatch: () => {},
              }),
            )
            const visible = visibleText(html)
            if (/[`~]/.test(visible)) {
              flashes.push(
                `tree chunk ${chunkSize} end ${end}: ${JSON.stringify(prefix.slice(-24))} -> ${JSON.stringify(visible)}`,
              )
            }
          }
          expect(flashes).toEqual([])
        }

        const settled = compileIntelligentUi(fixture, {
          mode: 'mdx',
          streaming: false,
        })
        expect(settled.status).toBe('ok')
        if (settled.status === 'ok') {
          const rendered = await host.render(
            'stream-mdx-settled',
            'scope',
            settled.code,
          )
          expect(rendered.status).toBe('ready')
          const tree = rendered.tree
          expect(tree).not.toBeNull()
          if (tree) {
            const html = renderToStaticMarkup(
              createElement(VelaUiTreeRenderer, {
                tree,
                mode: 'mdx',
                live: false,
                onDispatch: () => {},
              }),
            )
            const visible = visibleText(html)
            expect(visible).toContain('MDXB_DONE')
            expect(visible).toContain('Top widget')
            expect(visible).not.toMatch(/[`~]/)
            expect(html).toContain('<pre')
            expect(html).toContain(
              `data-language="${fixture === mdxJs ? 'js' : 'sql'}"`,
            )
            expect(visible).toContain(
              fixture === mdxJs ? 'const below = true' : 'SELECT 1',
            )
          }
        }
      } finally {
        host.disposeAll()
      }
    }
  })
})
