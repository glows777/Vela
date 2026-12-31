import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  consumeCodeBlockHandoff,
  saveCodeBlockState,
} from '../src/renderer/components/code-block-state.ts'
import {
  normalizeCodeLanguage,
  tokenizeCode,
} from '../src/renderer/components/code-highlight.ts'
import {
  type IncrementalTokenState,
  tokenizeCodeIncremental,
} from '../src/renderer/components/code-highlight-incremental.ts'
import {
  isProseWrapLanguage,
  StandardCodeBlock,
} from '../src/renderer/components/standard-code-block.tsx'
import { languageFromPath } from '../src/renderer/inspector/files-helpers.ts'
import {
  ensureShikiLanguage,
  highlightLinesBest,
  highlightLinesSync,
  MAX_SHIKI_HIGHLIGHT_CHARS,
  resolveShikiLanguage,
  type ShikiLanguageId,
} from '../src/renderer/inspector/shiki-highlighter.ts'

async function highlightLinesAsync(
  code: string,
  languageOrPath?: string,
  options?: { isPath?: boolean; cache?: boolean },
) {
  if (!code) return []
  const rawLang = options?.isPath
    ? languageOrPath
      ? languageFromPath(languageOrPath)
      : 'text'
    : (languageOrPath ?? 'text')
  const shikiLang = resolveShikiLanguage(rawLang)
  if (shikiLang && code.length <= MAX_SHIKI_HIGHLIGHT_CHARS) {
    await ensureShikiLanguage(shikiLang)
  }
  return highlightLinesBest(code, rawLang, shikiLang, options)
}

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

test('languageFromPath and resolveShikiLanguage resolve dotfiles, special filenames, and language aliases', () => {
  expect(languageFromPath('Dockerfile')).toBe('docker')
  expect(languageFromPath('ops/Dockerfile.prod')).toBe('docker')
  expect(languageFromPath('deploy/app.dockerfile')).toBe('docker')
  expect(languageFromPath('Makefile')).toBe('make')
  expect(languageFromPath('GNUmakefile')).toBe('make')
  expect(languageFromPath('rules/build.mk')).toBe('make')
  expect(languageFromPath('.zshrc')).toBe('shellscript')
  expect(languageFromPath('.bash_profile')).toBe('shellscript')
  expect(languageFromPath('.env')).toBe('ini')
  expect(languageFromPath('.env.production')).toBe('ini')
  expect(languageFromPath('.gitignore')).toBe('ini')
  expect(languageFromPath('app.properties')).toBe('ini')
  expect(languageFromPath('Cargo.lock')).toBe('toml')
  expect(languageFromPath('Cargo.toml')).toBe('toml')
  expect(languageFromPath('Package.resolved')).toBe('json')
  expect(languageFromPath('.prettierrc')).toBe('json')
  expect(languageFromPath('tsconfig.app.json')).toBe('jsonc')
  expect(languageFromPath('Podfile')).toBe('ruby')
  expect(languageFromPath('Fastfile')).toBe('ruby')
  expect(languageFromPath('Sources/App.swift')).toBe('swift')
  expect(languageFromPath('native/bridge.mm')).toBe('objective-c')
  expect(languageFromPath('include/foo.h')).toBe('c')
  expect(languageFromPath('src/foo.cpp')).toBe('cpp')
  expect(languageFromPath('src/Main.kt')).toBe('kotlin')
  expect(languageFromPath('src/Page.astro')).toBe('astro')
  expect(languageFromPath('src/App.vue')).toBe('vue')
  expect(languageFromPath('src/App.svelte')).toBe('svelte')
  expect(languageFromPath('schema.graphql')).toBe('graphql')
  expect(languageFromPath('api/service.proto')).toBe('proto')
  expect(languageFromPath('prisma/schema.prisma')).toBe('prisma')
  expect(languageFromPath('src/main.zig')).toBe('zig')
  expect(languageFromPath('Program.cs')).toBe('csharp')
  expect(languageFromPath('lib/main.dart')).toBe('dart')
  expect(languageFromPath('lib/app.exs')).toBe('elixir')
  expect(languageFromPath('flake.nix')).toBe('nix')
  expect(languageFromPath('Info.plist')).toBe('xml')
  expect(languageFromPath('docs/intro.mdx')).toBe('mdx')
  expect(languageFromPath('scripts/deploy.ps1')).toBe('powershell')
  expect(languageFromPath('README')).toBe('text')
  expect(languageFromPath('foo.')).toBe('text')
  // Prototype property names must never leak Object.prototype methods
  expect(languageFromPath('constructor')).toBe('text')
  expect(languageFromPath('__proto__')).toBe('text')
  expect(languageFromPath('src/foo.constructor')).toBe('constructor')
  expect(languageFromPath('src/foo.toString')).toBe('tostring')

  expect(resolveShikiLanguage('language-ts title="a.ts"')).toBe('typescript')
  expect(resolveShikiLanguage('vela-ui')).toBe('jsx')
  expect(resolveShikiLanguage('c++')).toBe('cpp')
  expect(resolveShikiLanguage('objc')).toBe('objective-c')
  expect(resolveShikiLanguage('c#')).toBe('csharp')
  expect(resolveShikiLanguage('bash')).toBe('shellscript')
  expect(resolveShikiLanguage('dockerfile')).toBe('docker')
  expect(resolveShikiLanguage('unknown-ext')).toBeNull()
  expect(resolveShikiLanguage('constructor')).toBeNull()
  expect(resolveShikiLanguage('__proto__')).toBeNull()
  expect(resolveShikiLanguage(languageFromPath('constructor'))).toBeNull()
  expect(resolveShikiLanguage(languageFromPath('foo.toString'))).toBeNull()
})

test('pure-JS Shiki highlighter tokenizes TextMate grammars losslessly, caches sync hits, and guards oversized files', async () => {
  const swift = [
    'import Foundation',
    'struct User: Codable {',
    '  // greeting helper',
    '  func greet(name: String) -> String {',
    '    return "Hi \\(name)"',
    '  }',
    '}',
  ].join('\n')

  const swiftLines = await highlightLinesAsync(swift, 'Sources/User.swift', {
    isPath: true,
  })
  expect(swiftLines.map((l) => l.spans.map((s) => s.text).join(''))).toEqual(
    swift.split('\n'),
  )
  const swiftSpans = swiftLines.flatMap((l) => l.spans)
  expect(swiftSpans).toContainEqual(
    expect.objectContaining({ kind: 'kw', text: 'struct' }),
  )
  expect(swiftSpans).toContainEqual(
    expect.objectContaining({ kind: 'type', text: 'User' }),
  )
  expect(swiftSpans).toContainEqual(
    expect.objectContaining({ kind: 'fn', text: 'greet' }),
  )
  expect(swiftSpans).toContainEqual(
    expect.objectContaining({ kind: 'cm', text: '// greeting helper' }),
  )
  expect(swiftSpans.some((s) => s.kind === 'str')).toBe(true)

  // Synchronous hit returns the cached lines immediately without re-tokenizing
  expect(highlightLinesSync(swift, 'swift')).toBe(swiftLines)

  // TypeScript full cold line check (verifies tokenizeTimeLimit does not abort cold compile)
  const ts =
    'export async function greet(name: string, count = 42): Promise<boolean> {\n  return count > 0\n}'
  const tsLines = await highlightLinesAsync(ts, 'typescript')
  expect(tsLines[0]?.spans).toContainEqual(
    expect.objectContaining({ kind: 'type', text: 'Promise' }),
  )
  expect(tsLines[0]?.spans).toContainEqual(
    expect.objectContaining({ kind: 'num', text: '42' }),
  )
  expect(tsLines[1]?.spans).toContainEqual(
    expect.objectContaining({ kind: 'kw', text: 'return' }),
  )

  // Oversized code bypasses Shiki cleanly
  const oversized = 'const x = 1\n'.repeat(
    Math.ceil(MAX_SHIKI_HIGHLIGHT_CHARS / 12) + 5,
  )
  expect(highlightLinesSync(oversized, 'typescript')).toBeNull()
  const fallbackOversized = await highlightLinesAsync(oversized, 'typescript')
  expect(fallbackOversized.length).toBeGreaterThan(1000)
  expect(fallbackOversized[0]?.spans[0]?.kind).toBe('plain')

  // Core curated grammars load cleanly in the pure-JS engine without WASM
  const sampleLanguages: readonly ShikiLanguageId[] = [
    'typescript',
    'tsx',
    'javascript',
    'swift',
    'python',
    'rust',
    'go',
    'shellscript',
    'json',
    'yaml',
    'markdown',
    'diff',
  ]
  for (const lang of sampleLanguages) {
    expect(await ensureShikiLanguage(lang), `load ${lang}`).toBe(true)
  }
}, 20_000)

test('tokenizeCodeIncremental keeps O(delta) reuse inside multiline comments, template literals, docstrings, SQL, shell, and HTML comments', () => {
  const multilineCases: Array<[string, string, number]> = [
    [
      'ts',
      `const head = 1\n/* block line 1\n * block line 2\n * block line 3\n * block line 4\n */\nconst tail = 2\n`,
      35,
    ],
    [
      'ts',
      'const tpl = `line 1\\\nline 2\nline 3\nline 4`\nconst after = 1\n',
      26,
    ],
    ['go', 'raw := `line 1\nline 2\nline 3\nline 4`\n_ = raw\n', 20],
    [
      'python',
      'doc = """line 1\nline 2\n"" still inside\nline 4"""\nx = 1\n',
      24,
    ],
    ['sql', "SELECT 'line 1\nline ''2''\nline 3', \"col\nname\" FROM t\n", 22],
    [
      'bash',
      'msg="line 1\nline 2\nline 3"\necho "$msg"\nraw="a\nb"#attached\n',
      18,
    ],
    [
      'html',
      '<!-- comment 1\ncomment 2\n-- still comment\ncomment 3 -->\n<div>ok</div>\n',
      26,
    ],
    ['css', '.a {\n/* c1\nc2\nc3 */\ncolor: #fff;\n}\n', 16],
    // Adjacent mixed quotes merged into a single `str` token must track the active
    // construct entering each newline instead of checking `tok.text.startsWith(...)` at index 0.
    ['bash', 'echo \'prefix\'"line 1\nline 2"\necho done\n', 22],
    ['bash', 'echo "prefix"\'line 1\nline 2\'\necho done\n', 22],
    ['bash', 'echo \'a\nb\'"c\nd"\necho end\n', 14],
    ['python', 'x = """a"""\'\'\'line 1\nline 2\'\'\'\ny = 1\n', 22],
    ['ts', 'const s = `a`"line 1\\\nline 2"\nconst y = 1\n', 23],
  ]

  for (const [lang, full, insideStart] of multilineCases) {
    let state: IncrementalTokenState | null = null
    let reusedInsideMultiline = false
    for (let len = 1; len <= full.length; len++) {
      const prefix = full.slice(0, len)
      state = tokenizeCodeIncremental(state, prefix, lang)
      expect(state.tokens, `${lang}@${len}`).toEqual(tokenizeCode(prefix, lang))
      if (len >= insideStart && state.reusedTokens > 0) {
        reusedInsideMultiline = true
      }
    }
    expect(
      reusedInsideMultiline,
      `${lang} should reuse prefix tokens inside multiline construct`,
    ).toBe(true)
  }
})

test('StandardCodeBlock auto-wraps prose languages, preserves explicit user unwrap across handoff, keeps sticky header, and uses Shiki when settled', async () => {
  for (const prose of ['text', 'txt', 'plaintext', 'markdown', 'md', 'mdx']) {
    expect(isProseWrapLanguage(prose), prose).toBe(true)
  }
  for (const codeLang of ['ts', 'swift', 'docker', 'rust', 'python']) {
    expect(isProseWrapLanguage(codeLang), codeLang).toBe(false)
  }

  // Markdown prose code block defaults to wrapped (`aria-pressed="true"`).
  const mdDefault = renderToStaticMarkup(
    createElement(
      StandardCodeBlock,
      { language: 'markdown', source: 'Long prose line\n' },
      null,
    ),
  )
  expect(mdDefault).toContain('aria-pressed="true"')
  expect(mdDefault).toContain('vela-code-block')
  expect(mdDefault).toContain('vela-code-head')
  expect(mdDefault).toContain('vela-code-body')
  expect(mdDefault).toContain('vela-code-wrap-btn')

  // Explicitly unwrapping a prose block persists across live -> settled handoff.
  const liveScope = {
    sessionId: 'prose-wrap-handoff',
    runId: 'r1',
    live: true,
    blockKey: '["",0]',
  }
  saveCodeBlockState(liveScope, 0, { wrapped: false, scrollLeft: 0 }, true)
  const settledScope = {
    sessionId: 'prose-wrap-handoff',
    runId: 'r1',
    messageId: 'm1',
    live: false,
    blockKey: '["",0]',
  }
  expect(consumeCodeBlockHandoff(settledScope, 0)).toEqual({
    wrapped: false,
    scrollLeft: 0,
  })
  const mdUnwrapped = renderToStaticMarkup(
    createElement(
      StandardCodeBlock,
      {
        language: 'md',
        source: 'Long prose line\n',
        scope: settledScope,
        offset: 0,
      },
      null,
    ),
  )
  expect(mdUnwrapped).toContain('aria-pressed="false"')

  // Settled Swift & Dockerfile blocks upgrade to theme-invariant Shiki once loaded;
  // live streaming blocks stay on incremental tokenizer (zero flash / zero async churn).
  expect(await ensureShikiLanguage('swift')).toBe(true)
  expect(await ensureShikiLanguage('docker')).toBe(true)

  const swiftCode = 'struct Widget {\n  let name: String\n}\n'
  const settledSwift = renderToStaticMarkup(
    createElement(
      StandardCodeBlock,
      { language: 'swift', source: swiftCode, streaming: false },
      null,
    ),
  )
  expect(settledSwift).toContain('data-highlighter="shiki"')
  expect(settledSwift).toContain('data-token="kw"')
  expect(settledSwift).toContain('struct')

  const liveSwift = renderToStaticMarkup(
    createElement(
      StandardCodeBlock,
      { language: 'swift', source: swiftCode, streaming: true },
      null,
    ),
  )
  expect(liveSwift).toContain('data-highlighter="incremental"')

  const dockerCode = 'FROM node:22-alpine\nRUN bun install\n'
  const settledDocker = renderToStaticMarkup(
    createElement(
      StandardCodeBlock,
      { language: 'dockerfile', source: dockerCode, streaming: false },
      null,
    ),
  )
  expect(settledDocker).toContain('data-highlighter="shiki"')
  expect(settledDocker).toContain('data-token="kw"')
})
