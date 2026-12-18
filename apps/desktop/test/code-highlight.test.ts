import { expect, test } from 'bun:test'
import {
  normalizeCodeLanguage,
  tokenizeCode,
} from '../src/renderer/components/code-highlight.ts'
import {
  type IncrementalTokenState,
  tokenizeCodeIncremental,
} from '../src/renderer/components/code-highlight-incremental.ts'

const reconstruct = (code: string, lang?: string) =>
  tokenizeCode(code, lang)
    .map((token) => token.text)
    .join('')

test('normalizeCodeLanguage strips language- prefix, info metadata, and falls back to text', () => {
  expect(normalizeCodeLanguage(undefined)).toBe('text')
  expect(normalizeCodeLanguage('')).toBe('text')
  expect(normalizeCodeLanguage('   ')).toBe('text')
  expect(normalizeCodeLanguage('language-TS')).toBe('ts')
  expect(normalizeCodeLanguage('language-tsx title="demo.tsx"')).toBe('tsx')
  expect(normalizeCodeLanguage('bash')).toBe('bash')
  expect(normalizeCodeLanguage('c++')).toBe('c++')
  expect(normalizeCodeLanguage('!!!')).toBe('text')
})

test('tokenizeCode classifies tokens across supported languages losslessly', () => {
  const ts = `export async function run(n: number): Promise<string> {\n  const s = \`hi \\\`x\\\`\`; // note\n  return n === 42 ? s : 'ok'\n}`
  const tsTokens = tokenizeCode(ts, 'ts')
  expect(reconstruct(ts, 'ts')).toBe(ts)
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'kw', text: 'export' }),
  )
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'fn', text: 'run' }),
  )
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'type', text: 'number' }),
  )
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'type', text: 'Promise' }),
  )
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'str', text: '`hi \\`x\\``' }),
  )
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'cm', text: '// note' }),
  )
  expect(tsTokens).toContainEqual(
    expect.objectContaining({ kind: 'num', text: '42' }),
  )

  const rust = `fn keep<'a>(s: &'a str, c: char) -> char { let x = '\\n'; 'z' }`
  const rustTokens = tokenizeCode(rust, 'rust')
  expect(reconstruct(rust, 'rust')).toBe(rust)
  expect(rustTokens).toContainEqual(
    expect.objectContaining({ kind: 'type', text: "'a" }),
  )
  expect(rustTokens).toContainEqual(
    expect.objectContaining({ kind: 'str', text: "'z'" }),
  )

  const samples: Array<[string, string, string]> = [
    ['python', '@cache\ndef f(x: int = 1):\n  return f"""hi""" # c\n', 'kw'],
    ['go', 'func main() { s := `raw\\n`; _ = len(s) }\n', 'kw'],
    ['bash', 'export FOO="bar"\necho $' + '{FOO} --flag # comment\n', 'type'],
    ['json', '{"key": "value", "n": -3.14, "ok": true}', 'type'],
    ['yaml', '---\nname: vela\nenabled: true\ncount: 3 # items\n', 'type'],
    ['css', '@media screen { .a { --x: 12px; color: #fff; } }', 'num'],
    ['html', '<!-- hi --><div class="a" data-x>ok</div>', 'str'],
    ['sql', "SELECT count(*) FROM items WHERE name = 'a''b' -- end", 'kw'],
    ['markdown', '# Title\nUse `code` and **bold**.\n> quote\n', 'str'],
    ['diff', '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n', 'kw'],
  ]
  for (const [lang, sample, expectedKind] of samples) {
    const tokens = tokenizeCode(sample, lang)
    expect(reconstruct(sample, lang)).toBe(sample)
    expect(
      tokens.some((token) => token.kind === expectedKind),
      lang,
    ).toBe(true)
    let cursor = 0
    for (const token of tokens) {
      expect(token.offset).toBe(cursor)
      cursor += token.text.length
    }
  }
})

test('tokenizeCode handles unknown languages, empty input, oversized blocks, and unterminated constructs', () => {
  expect(tokenizeCode('', 'ts')).toEqual([])
  expect(tokenizeCode('plain text', 'unknown-lang')).toEqual([
    { kind: 'plain', text: 'plain text', offset: 0 },
  ])
  const huge = 'const x = 1;\n'.repeat(10_000)
  expect(tokenizeCode(huge, 'ts')).toEqual([
    { kind: 'plain', text: huge, offset: 0 },
  ])
  const tricky = [
    ['ts', '"unterminated\\'],
    ['ts', '/* unclosed comment'],
    ['python', '"""unclosed triple'],
    ['bash', 'echo "${unclosed'],
    ['html', '<div attr="unclosed'],
    ['sql', "'unclosed ''"],
    ['scss', '$'],
    ['ts', '0'],
    ['bash', '$'],
  ] as const
  for (const [lang, input] of tricky) {
    expect(reconstruct(input, lang)).toBe(input)
  }
  expect(tokenizeCode('$', 'bash')).toEqual([
    { kind: 'plain', text: '$', offset: 0 },
  ])
})

test('tokenizeCodeIncremental matches full tokenizeCode losslessly while reusing unchanged prefix lines', () => {
  const cases: Array<[string, string]> = [
    [
      'ts',
      `const a = 1\n/* multi\nline comment */\nexport function greet(name: string) {\n  return \`hi \${name}\`\n}\n`,
    ],
    [
      'python',
      `@cache\ndef fib(n: int) -> int:\n  """triple\n  docstring"""\n  return n\n`,
    ],
    ['bash', `#!/usr/bin/env bash\nexport FOO="bar"\necho $FOO # note\n`],
    [
      'html',
      `<!-- comment -->\n<div\n  class="card"\n  data-id="1">\n  <span>ok</span>\n</div>\n`,
    ],
    ['yaml', `---\nname: vela\nenabled: true\ncount: 42\n`],
    ['diff', `--- a.ts\n+++ b.ts\n@@ -1 +1 @@\n-old\n+new\n`],
    ['css', `.box {\n  /* note */\n  color: #fff;\n  padding: 8px;\n}\n`],
  ]

  for (const [lang, full] of cases) {
    let state: IncrementalTokenState | null = null
    let sawReuse = false
    for (let len = 1; len <= full.length; len++) {
      const prefix = full.slice(0, len)
      state = tokenizeCodeIncremental(state, prefix, lang)
      expect(state.tokens, `${lang}@${len}`).toEqual(tokenizeCode(prefix, lang))
      if (state.reusedTokens > 0) sawReuse = true
    }
    expect(sawReuse, `${lang} should reuse prefix tokens`).toBe(true)
  }
})
