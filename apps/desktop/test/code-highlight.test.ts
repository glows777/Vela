import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  consumeCodeBlockHandoff,
  saveCodeBlockState,
} from '../src/renderer/components/code-block-state.ts'
import {
  normalizeCodeLanguage,
  plainHighlightedLines,
} from '../src/renderer/components/code-highlight.ts'
import {
  isProseWrapLanguage,
  StandardCodeBlock,
} from '../src/renderer/components/standard-code-block.tsx'
import { languageFromPath } from '../src/renderer/inspector/files-helpers.ts'
import {
  ensureShikiLanguage,
  highlightCodeIncremental,
  highlightLinesBest,
  highlightLinesSync,
  type IncrementalHighlightState,
  isShikiLanguageLoaded,
  MAX_SHIKI_HIGHLIGHT_CHARS,
  resolveShikiLanguage,
  type ShikiLanguageId,
  warmCommonShikiLanguages,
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
  return highlightLinesBest(code, shikiLang, options)
}

const reconstructLines = (
  lines: ReadonlyArray<{ spans: ReadonlyArray<{ text: string }> }>,
) =>
  lines.map((line) => line.spans.map((span) => span.text).join('')).join('\n')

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

test('plainHighlightedLines and unloaded grammars degrade gracefully without flashing or throwing', () => {
  expect(plainHighlightedLines('')).toEqual([])
  expect(plainHighlightedLines('alpha\nbeta')).toEqual([
    { lineNumber: 1, spans: [{ key: '1:0', kind: 'plain', text: 'alpha' }] },
    { lineNumber: 2, spans: [{ key: '2:6', kind: 'plain', text: 'beta' }] },
  ])
  expect(highlightLinesBest('plain text', null)).toEqual([
    {
      lineNumber: 1,
      spans: [{ key: '1:0', kind: 'plain', text: 'plain text' }],
    },
  ])

  // Before an uncommon grammar loads, sync/incremental highlighting returns null
  // and StandardCodeBlock renders clean plain text with zero crash.
  if (!isShikiLanguageLoaded('zig')) {
    const zigCode = 'pub fn main() void {}\n'
    expect(highlightCodeIncremental(null, zigCode, 'zig')).toBeNull()
    const unloadedHtml = renderToStaticMarkup(
      createElement(
        StandardCodeBlock,
        { language: 'zig', source: zigCode, streaming: true },
        null,
      ),
    )
    expect(unloadedHtml).toContain('data-highlighter="plain"')
    expect(unloadedHtml).toContain('pub fn main()')
  }
})

test('warmCommonShikiLanguages preloads common languages and classifies tokens losslessly across languages', async () => {
  await warmCommonShikiLanguages()
  const preloadedCommon: readonly ShikiLanguageId[] = [
    'typescript',
    'tsx',
    'javascript',
    'jsx',
    'swift',
    'python',
    'shellscript',
    'json',
    'markdown',
    'diff',
  ]
  for (const lang of preloadedCommon) {
    expect(isShikiLanguageLoaded(lang), `preloaded ${lang}`).toBe(true)
  }

  const ts = `export async function run(n: number): Promise<string> {\n  const s = \`hi \\\`x\\\`\`; // note\n  return n === 42 ? s : 'ok'\n}`
  const tsLines = highlightLinesSync(ts, 'typescript')
  expect(tsLines).not.toBeNull()
  expect(reconstructLines(tsLines!)).toBe(ts)
  const tsSpans = tsLines!.flatMap((line) => line.spans)
  expect(tsSpans).toContainEqual(
    expect.objectContaining({ kind: 'kw', text: 'export' }),
  )
  expect(tsSpans).toContainEqual(
    expect.objectContaining({ kind: 'fn', text: 'run' }),
  )
  expect(tsSpans).toContainEqual(
    expect.objectContaining({ kind: 'type', text: 'Promise' }),
  )
  expect(tsSpans).toContainEqual(
    expect.objectContaining({ kind: 'cm', text: '// note' }),
  )
  expect(tsSpans).toContainEqual(
    expect.objectContaining({ kind: 'num', text: '42' }),
  )

  const samples: Array<[string, string, string]> = [
    ['python', '@cache\ndef f(x: int = 1):\n  return f"""hi""" # c\n', 'kw'],
    ['go', 'func main() { s := `raw\\n`; _ = len(s) }\n', 'kw'],
    ['rust', "fn keep<'a>(s: &'a str, c: char) -> char { 'z' }", 'kw'],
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
    const lines = await highlightLinesAsync(sample, lang)
    expect(reconstructLines(lines), lang).toBe(sample)
    const spans = lines.flatMap((line) => line.spans)
    expect(
      spans.some((span) => span.kind === expectedKind),
      lang,
    ).toBe(true)
  }
}, 20_000)

test('highlightCodeIncremental matches full Shiki highlighting losslessly and reuses prefix lines across multiline constructs', async () => {
  await warmCommonShikiLanguages()
  for (const lang of ['go', 'sql', 'html', 'css', 'yaml'] as const) {
    expect(await ensureShikiLanguage(lang)).toBe(true)
  }

  const multilineCases: Array<[string, string, number]> = [
    [
      'typescript',
      `const head = 1\n/* block line 1\n * block line 2\n * block line 3\n * block line 4\n */\nconst tail = 2\n`,
      35,
    ],
    [
      'typescript',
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
      'shellscript',
      'msg="line 1\nline 2\nline 3"\necho "$msg"\nraw="a\nb"\n',
      18,
    ],
    [
      'html',
      '<!-- comment 1\ncomment 2\n-- still comment\ncomment 3 -->\n<div>ok</div>\n',
      26,
    ],
    ['css', '.a {\n/* c1\nc2\nc3 */\ncolor: #fff;\n}\n', 16],
    ['yaml', '---\nname: vela\nenabled: true\ncount: 42\n', 15],
  ]

  for (const [lang, full, insideStart] of multilineCases) {
    const shikiId = resolveShikiLanguage(lang)!
    let state: IncrementalHighlightState | null = null
    let reusedInsideMultiline = false
    for (let len = 1; len <= full.length; len += 3) {
      const prefix = full.slice(0, Math.min(len, full.length))
      state = highlightCodeIncremental(state, prefix, shikiId)
      expect(state, `${lang}@${len}`).not.toBeNull()
      expect(state!.lines, `${lang}@${len}`).toEqual(
        highlightLinesSync(prefix, shikiId, { cache: false })!,
      )
      if (len >= insideStart && state!.reusedLines > 0) {
        reusedInsideMultiline = true
      }
    }
    state = highlightCodeIncremental(state, full, shikiId)
    expect(state!.lines).toEqual(
      highlightLinesSync(full, shikiId, { cache: false })!,
    )
    // Settling with identical source hits O(1) reference reuse
    expect(highlightCodeIncremental(state, full, shikiId)).toBe(state)
    expect(
      reusedInsideMultiline,
      `${lang} should reuse prefix lines inside multiline construct`,
    ).toBe(true)
  }

  // Line-by-line appends promote the prior unterminated line (LF & CRLF) with zero re-tokenization,
  // and mid-document edits safely re-tokenize from the modified line forward.
  for (const sep of ['\n', '\r\n'] as const) {
    let s = highlightCodeIncremental(null, 'const a = 1', 'typescript')!
    const line0 = s.lines[0]
    s = highlightCodeIncremental(
      s,
      `const a = 1${sep}/* comment`,
      'typescript',
    )!
    expect(s.reusedLines).toBe(1)
    expect(s.lines[0]).toBe(line0)
    const line1 = s.lines[1]
    s = highlightCodeIncremental(
      s,
      `const a = 1${sep}/* comment${sep}still comment */${sep}const b = 2`,
      'typescript',
    )!
    expect(s.reusedLines).toBe(2)
    expect(s.lines[1]).toBe(line1)
    expect(s.lines).toEqual(
      highlightLinesSync(
        `const a = 1${sep}/* comment${sep}still comment */${sep}const b = 2`,
        'typescript',
        { cache: false },
      )!,
    )
    // Mid-block edit on line 2 reuses line 1 and re-tokenizes from line 2 onward.
    const edited = `const a = 1${sep}const mid = 99${sep}const b = 2`
    const sEdited = highlightCodeIncremental(s, edited, 'typescript')!
    expect(sEdited.reusedLines).toBe(1)
    expect(sEdited.lines).toEqual(
      highlightLinesSync(edited, 'typescript', { cache: false })!,
    )
  }
}, 20_000)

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

  // Oversized code bypasses Shiki cleanly
  const oversized = 'const x = 1\n'.repeat(
    Math.ceil(MAX_SHIKI_HIGHLIGHT_CHARS / 12) + 5,
  )
  expect(highlightLinesSync(oversized, 'typescript')).toBeNull()
  expect(highlightCodeIncremental(null, oversized, 'typescript')).toBeNull()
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

test('StandardCodeBlock auto-wraps prose languages, preserves explicit user unwrap across handoff, and uses unified Shiki for live and settled blocks', async () => {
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

  // Both settled and live streaming blocks use unified theme-invariant Shiki once loaded.
  expect(await ensureShikiLanguage('swift')).toBe(true)
  expect(await ensureShikiLanguage('docker')).toBe(true)

  const swiftCode = 'struct Widget {\n  let name: String\n}\n'
  for (const streaming of [false, true]) {
    const html = renderToStaticMarkup(
      createElement(
        StandardCodeBlock,
        { language: 'swift', source: swiftCode, streaming },
        null,
      ),
    )
    expect(html).toContain('data-highlighter="shiki"')
    expect(html).toContain('data-token="kw"')
    expect(html).toContain('struct')
  }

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

  // Unknown language renders clean plain text with zero crash.
  const unknownHtml = renderToStaticMarkup(
    createElement(
      StandardCodeBlock,
      { language: 'unknown-lang', source: 'hello world\n', streaming: false },
      null,
    ),
  )
  expect(unknownHtml).toContain('data-highlighter="plain"')
  expect(unknownHtml).toContain('hello world')
})
