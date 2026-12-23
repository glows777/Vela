import type {
  HighlighterCore,
  LanguageRegistration,
  ThemeRegistration,
} from '@shikijs/core'
import { useEffect, useMemo, useState } from 'react'
import {
  normalizeCodeLanguage,
  type SyntaxTokenKind,
  tokenizeCode,
} from '../components/code-highlight.ts'
import {
  type HighlightedLine,
  type HighlightedSpan,
  languageFromPath,
  splitTokensIntoLines,
} from './files-helpers.ts'

export const MAX_SHIKI_HIGHLIGHT_CHARS = 100_000
const TOKENIZE_TIME_LIMIT_MS = 5_000
const TOKENIZE_MAX_LINE_LENGTH = 10_000
const RESULT_CACHE_LIMIT = 24
const VELA_SHIKI_THEME_NAME = 'vela-semantic'

const SENTINEL_COLORS: ReadonlyMap<string, SyntaxTokenKind> = new Map(
  Object.entries({
    '#000001': 'kw',
    '#000002': 'fn',
    '#000003': 'str',
    '#000004': 'num',
    '#000005': 'type',
    '#000006': 'cm',
    '#000007': 'op',
  }) as [string, SyntaxTokenKind][],
)

/**
 * Theme-invariant TextMate scope mapping into Vela's 7 semantic token kinds.
 * Actual colors are resolved purely via `--vela-syn-*` CSS variables so theme
 * switches never re-tokenize.
 */
const VELA_SHIKI_THEME: ThemeRegistration = {
  name: VELA_SHIKI_THEME_NAME,
  type: 'light',
  fg: '#000000',
  bg: '#ffffff',
  tokenColors: [
    // Strings -> str
    {
      scope: [
        'string',
        'punctuation.definition.string',
        'markup.inline.raw',
        'markup.fenced_code.block',
        'constant.character.escape',
        'markup.deleted',
      ],
      settings: { foreground: '#000003' },
    },
    // Comments & docstrings -> cm (placed after strings so Python docstrings resolve cleanly)
    {
      scope: [
        'comment',
        'punctuation.definition.comment',
        'string.quoted.docstring',
        'string.quoted.docstring punctuation.definition.string',
        'markup.quote',
        'meta.diff.header',
      ],
      settings: { foreground: '#000006' },
    },
    // Numbers, units & constants -> num
    {
      scope: [
        'constant.numeric',
        'constant.language',
        'constant.character',
        'constant.other.color',
        'support.constant',
        'keyword.other.unit',
      ],
      settings: { foreground: '#000004' },
    },
    // Keywords, storage, HTML/XML tags & headings -> kw
    {
      scope: [
        'keyword',
        'storage',
        'storage.type',
        'storage.modifier',
        'entity.name.tag',
        'variable.language',
        'markup.heading',
        'markup.bold',
        'markup.inserted',
        'punctuation.definition.heading',
        'punctuation.definition.template-expression',
      ],
      settings: { foreground: '#000001' },
    },
    // Operators & punctuation -> op
    {
      scope: [
        'keyword.operator',
        'punctuation.accessor',
        'punctuation.separator.key-value',
        'punctuation.definition.tag',
      ],
      settings: { foreground: '#000007' },
    },
    // Word-like operators remain keywords -> kw
    {
      scope: [
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.operator.wordlike',
        'keyword.operator.logical.python',
        'keyword.operator.sizeof',
        'keyword.operator.instanceof',
      ],
      settings: { foreground: '#000001' },
    },
    // Functions & methods -> fn
    {
      scope: [
        'entity.name.function',
        'meta.function-call entity.name.function',
        'support.function',
        'variable.function',
        'entity.name.method',
      ],
      settings: { foreground: '#000002' },
    },
    // Types, classes, keys, attributes, primitives & decorators -> type
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'entity.name.struct',
        'entity.name.enum',
        'entity.name.interface',
        'entity.name.trait',
        'entity.name.namespace',
        'entity.name.section',
        'entity.other.inherited-class',
        'entity.other.attribute-name',
        'support.type',
        'support.class',
        'support.type.property-name',
        'storage.type.primitive',
        'storage.type.numeric',
        'storage.type.built-in',
        'storage.type.lifetime',
        'meta.object-literal.key',
        'entity.name.tag.yaml',
        'entity.name.tag.toml',
        'variable.other.key',
        'keyword.other.definition.ini',
        'variable.other.normal.shell',
        'variable.other.bracket.shell',
        'variable.other.special.shell',
        'variable.css',
        'variable.scss',
        'variable.other.property.css',
        'support.type.property-name.css',
        'meta.decorator',
        'punctuation.definition.decorator',
        'meta.diff.range',
      ],
      settings: { foreground: '#000005' },
    },
    // Markdown headings stay uniformly kw over entity.name.section
    {
      scope: ['markup.heading entity.name.section'],
      settings: { foreground: '#000001' },
    },
    // Template expression interpolation resets back to plain
    {
      scope: ['meta.template.expression', 'meta.embedded'],
      settings: { foreground: '#000000' },
    },
  ],
}

type LangModule = {
  default: LanguageRegistration | LanguageRegistration[]
}

const SHIKI_LANG_LOADERS = {
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  swift: () => import('@shikijs/langs/swift'),
  rust: () => import('@shikijs/langs/rust'),
  go: () => import('@shikijs/langs/go'),
  python: () => import('@shikijs/langs/python'),
  c: () => import('@shikijs/langs/c'),
  cpp: () => import('@shikijs/langs/cpp'),
  'objective-c': () => import('@shikijs/langs/objective-c'),
  java: () => import('@shikijs/langs/java'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  ruby: () => import('@shikijs/langs/ruby'),
  php: () => import('@shikijs/langs/php'),
  lua: () => import('@shikijs/langs/lua'),
  zig: () => import('@shikijs/langs/zig'),
  csharp: () => import('@shikijs/langs/csharp'),
  dart: () => import('@shikijs/langs/dart'),
  elixir: () => import('@shikijs/langs/elixir'),
  sql: () => import('@shikijs/langs/sql'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  powershell: () => import('@shikijs/langs/powershell'),
  json: () => import('@shikijs/langs/json'),
  jsonc: () => import('@shikijs/langs/jsonc'),
  yaml: () => import('@shikijs/langs/yaml'),
  toml: () => import('@shikijs/langs/toml'),
  ini: () => import('@shikijs/langs/ini'),
  css: () => import('@shikijs/langs/css'),
  scss: () => import('@shikijs/langs/scss'),
  html: () => import('@shikijs/langs/html'),
  xml: () => import('@shikijs/langs/xml'),
  astro: () => import('@shikijs/langs/astro'),
  vue: () => import('@shikijs/langs/vue'),
  svelte: () => import('@shikijs/langs/svelte'),
  graphql: () => import('@shikijs/langs/graphql'),
  proto: () => import('@shikijs/langs/proto'),
  prisma: () => import('@shikijs/langs/prisma'),
  docker: () => import('@shikijs/langs/docker'),
  make: () => import('@shikijs/langs/make'),
  markdown: () => import('@shikijs/langs/markdown'),
  mdx: () => import('@shikijs/langs/mdx'),
  mermaid: () => import('@shikijs/langs/mermaid'),
  diff: () => import('@shikijs/langs/diff'),
  nix: () => import('@shikijs/langs/nix'),
} satisfies Record<string, () => Promise<LangModule>>

export type ShikiLanguageId = keyof typeof SHIKI_LANG_LOADERS

export const SUPPORTED_SHIKI_LANGUAGES: readonly ShikiLanguageId[] =
  Object.keys(SHIKI_LANG_LOADERS) as ShikiLanguageId[]

const SHIKI_LANGUAGE_ALIASES: ReadonlyMap<string, ShikiLanguageId> = new Map(
  Object.entries({
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    typescript: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    javascript: 'javascript',
    jsx: 'jsx',
    'vela-ui': 'jsx',
    swift: 'swift',
    rs: 'rust',
    rust: 'rust',
    go: 'go',
    golang: 'go',
    py: 'python',
    pyi: 'python',
    pyw: 'python',
    python: 'python',
    c: 'c',
    h: 'c',
    cc: 'cpp',
    cpp: 'cpp',
    cxx: 'cpp',
    'c++': 'cpp',
    hpp: 'cpp',
    hh: 'cpp',
    hxx: 'cpp',
    m: 'objective-c',
    mm: 'objective-c',
    objc: 'objective-c',
    'obj-c': 'objective-c',
    'objective-c': 'objective-c',
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    kotlin: 'kotlin',
    rb: 'ruby',
    ruby: 'ruby',
    php: 'php',
    lua: 'lua',
    zig: 'zig',
    cs: 'csharp',
    'c#': 'csharp',
    csharp: 'csharp',
    dart: 'dart',
    ex: 'elixir',
    exs: 'elixir',
    elixir: 'elixir',
    sql: 'sql',
    sh: 'shellscript',
    bash: 'shellscript',
    zsh: 'shellscript',
    shell: 'shellscript',
    shellscript: 'shellscript',
    ps: 'powershell',
    ps1: 'powershell',
    pwsh: 'powershell',
    powershell: 'powershell',
    json: 'json',
    jsonc: 'jsonc',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'toml',
    ini: 'ini',
    env: 'ini',
    dotenv: 'ini',
    conf: 'ini',
    cfg: 'ini',
    properties: 'ini',
    css: 'css',
    scss: 'scss',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'xml',
    plist: 'xml',
    xhtml: 'xml',
    astro: 'astro',
    vue: 'vue',
    svelte: 'svelte',
    gql: 'graphql',
    graphql: 'graphql',
    proto: 'proto',
    protobuf: 'proto',
    prisma: 'prisma',
    docker: 'docker',
    dockerfile: 'docker',
    make: 'make',
    makefile: 'make',
    mk: 'make',
    md: 'markdown',
    markdown: 'markdown',
    mdx: 'mdx',
    mmd: 'mermaid',
    mermaid: 'mermaid',
    diff: 'diff',
    patch: 'diff',
    nix: 'nix',
  }) as [string, ShikiLanguageId][],
)

export function resolveShikiLanguage(raw?: string): ShikiLanguageId | null {
  if (!raw) return null
  const normalized = normalizeCodeLanguage(raw)
  return SHIKI_LANGUAGE_ALIASES.get(normalized) ?? null
}

function fallbackLanguageTag(raw: string): string {
  switch (raw) {
    case 'shellscript':
    case 'docker':
      return 'sh'
    case 'mdx':
      return 'markdown'
    default:
      return raw
  }
}

interface CacheEntry {
  code: string
  lines: HighlightedLine[]
}

let highlighterInstance: HighlighterCore | null = null
let highlighterPromise: Promise<HighlighterCore> | null = null
const loadedLanguages = new Set<ShikiLanguageId>()
const loadingLanguages = new Map<ShikiLanguageId, Promise<boolean>>()
const resultCache = new Map<string, CacheEntry>()

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function cacheKey(lang: ShikiLanguageId, code: string): string {
  return `${lang}:${code.length}:${fnv1a32(code)}`
}

function getCachedLines(
  lang: ShikiLanguageId,
  code: string,
): HighlightedLine[] | null {
  const key = cacheKey(lang, code)
  const hit = resultCache.get(key)
  if (!hit || hit.code !== code) return null
  resultCache.delete(key)
  resultCache.set(key, hit)
  return hit.lines
}

function setCachedLines(
  lang: ShikiLanguageId,
  code: string,
  lines: HighlightedLine[],
): void {
  const key = cacheKey(lang, code)
  resultCache.delete(key)
  resultCache.set(key, { code, lines })
  while (resultCache.size > RESULT_CACHE_LIMIT) {
    const oldest = resultCache.keys().next().value
    if (oldest === undefined) break
    resultCache.delete(oldest)
  }
}

async function ensureHighlighter(): Promise<HighlighterCore> {
  if (highlighterInstance) return highlighterInstance
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('@shikijs/core'),
      import('@shikijs/engine-javascript'),
    ])
      .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
        createHighlighterCore({
          themes: [VELA_SHIKI_THEME],
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        }),
      )
      .then((instance) => {
        highlighterInstance = instance
        return instance
      })
      .catch((cause) => {
        highlighterPromise = null
        throw cause
      })
  }
  return highlighterPromise
}

function isShikiLanguageLoaded(lang: ShikiLanguageId): boolean {
  return highlighterInstance !== null && loadedLanguages.has(lang)
}

export async function ensureShikiLanguage(
  lang: ShikiLanguageId,
): Promise<boolean> {
  if (isShikiLanguageLoaded(lang)) return true
  const existing = loadingLanguages.get(lang)
  if (existing) return existing

  const task = (async () => {
    try {
      const [highlighter, mod] = await Promise.all([
        ensureHighlighter(),
        SHIKI_LANG_LOADERS[lang](),
      ])
      await highlighter.loadLanguage(mod.default)
      loadedLanguages.add(lang)
      return true
    } catch (cause) {
      console.error(`[shiki] Failed to load language "${lang}":`, cause)
      return false
    } finally {
      loadingLanguages.delete(lang)
    }
  })()

  loadingLanguages.set(lang, task)
  return task
}

export function highlightLinesSync(
  code: string,
  lang: ShikiLanguageId,
  options?: { cache?: boolean },
): HighlightedLine[] | null {
  if (!code) return []
  if (code.length > MAX_SHIKI_HIGHLIGHT_CHARS) return null

  const useCache = options?.cache !== false
  if (useCache) {
    const cached = getCachedLines(lang, code)
    if (cached) return cached
  }

  if (!highlighterInstance || !loadedLanguages.has(lang)) return null

  const result = highlighterInstance.codeToTokens(code, {
    lang,
    theme: VELA_SHIKI_THEME_NAME,
    tokenizeTimeLimit: TOKENIZE_TIME_LIMIT_MS,
    tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
  })

  const lines: HighlightedLine[] = result.tokens.map((lineTokens, index) => {
    const lineNumber = index + 1
    const spans: HighlightedSpan[] = []
    for (const token of lineTokens) {
      if (!token.content) continue
      const kind: SyntaxTokenKind =
        (token.color ? SENTINEL_COLORS.get(token.color.toLowerCase()) : null) ??
        'plain'
      const prev = spans.at(-1)
      if (prev && prev.kind === kind) {
        prev.text += token.content
      } else {
        spans.push({
          key: `${lineNumber}:${token.offset}`,
          kind,
          text: token.content,
        })
      }
    }
    return { lineNumber, spans }
  })

  if (useCache) setCachedLines(lang, code, lines)
  return lines
}

export function highlightLinesBest(
  code: string,
  rawLang: string,
  shikiLang: ShikiLanguageId | null,
  options?: { cache?: boolean },
): HighlightedLine[] {
  if (!code) return []
  if (shikiLang && code.length <= MAX_SHIKI_HIGHLIGHT_CHARS) {
    const shikiLines = highlightLinesSync(code, shikiLang, options)
    if (shikiLines) return shikiLines
  }
  return splitTokensIntoLines(tokenizeCode(code, fallbackLanguageTag(rawLang)))
}

export async function highlightLinesAsync(
  code: string,
  languageOrPath?: string,
  options?: { isPath?: boolean; cache?: boolean },
): Promise<HighlightedLine[]> {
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

/** Triggers lazy loading of a Shiki language and returns a tick when it becomes ready. */
export function useShikiLanguageReady(
  shikiLang: ShikiLanguageId | null,
  enabled: boolean,
): number {
  const [readyTick, setReadyTick] = useState(0)
  const needsLoad = Boolean(
    enabled && shikiLang && !isShikiLanguageLoaded(shikiLang),
  )

  useEffect(() => {
    if (!needsLoad || !shikiLang) return
    let cancelled = false
    void ensureShikiLanguage(shikiLang).then((loaded) => {
      if (!cancelled && loaded) setReadyTick((n) => n + 1)
    })
    return () => {
      cancelled = true
    }
  }, [needsLoad, shikiLang])

  return readyTick
}

/**
 * Highlights source code into line spans with zero Frame-0 flash:
 * returns synchronous Shiki tokens when the grammar is already loaded (or cached),
 * otherwise renders instant fallback tokens and upgrades once the grammar finishes loading.
 */
export function useHighlightedLines(
  code: string | undefined,
  languageOrPath: string | undefined,
  options?: { isPath?: boolean },
): HighlightedLine[] {
  const rawLang = options?.isPath
    ? languageOrPath
      ? languageFromPath(languageOrPath)
      : 'text'
    : (languageOrPath ?? 'text')
  const shikiLang = resolveShikiLanguage(rawLang)
  const enabled = Boolean(code && code.length <= MAX_SHIKI_HIGHLIGHT_CHARS)
  const readyTick = useShikiLanguageReady(shikiLang, enabled)

  return useMemo(() => {
    void readyTick
    if (!code) return []
    return highlightLinesBest(code, rawLang, shikiLang)
  }, [code, rawLang, shikiLang, readyTick])
}
