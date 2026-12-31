import {
  createHighlighterCoreSync,
  type GrammarState,
  type HighlighterCore,
  type LanguageRegistration,
  type ThemedToken,
  type ThemeRegistration,
} from '@shikijs/core'
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript'
import langDiff from '@shikijs/langs/diff'
import langJavascript from '@shikijs/langs/javascript'
import langJson from '@shikijs/langs/json'
import langJsx from '@shikijs/langs/jsx'
import langMarkdown from '@shikijs/langs/markdown'
import langPython from '@shikijs/langs/python'
import langShellscript from '@shikijs/langs/shellscript'
import langSwift from '@shikijs/langs/swift'
import langTsx from '@shikijs/langs/tsx'
import langTypescript from '@shikijs/langs/typescript'
import { useEffect, useMemo, useState } from 'react'
import {
  canonicalizeCodeLanguage,
  type HighlightedLine,
  type HighlightedSpan,
  languageFromPath,
  plainHighlightedLines,
  type SyntaxTokenKind,
} from '../components/code-highlight.ts'

export const MAX_SHIKI_HIGHLIGHT_CHARS = 100_000
const TOKENIZE_TIME_LIMIT_MS = 5_000
const TOKENIZE_MAX_LINE_LENGTH = 10_000
const RESULT_CACHE_LIMIT = 24
const VELA_SHIKI_THEME_NAME = 'vela-semantic'

const SENTINEL_COLORS: ReadonlyMap<string, SyntaxTokenKind> = new Map([
  ['#000001', 'kw'],
  ['#000002', 'fn'],
  ['#000003', 'str'],
  ['#000004', 'num'],
  ['#000005', 'type'],
  ['#000006', 'cm'],
  ['#000007', 'op'],
])

const scopeRule = (foreground: string, scopes: string) => ({
  scope: scopes.trim().split(/\s+/),
  settings: { foreground },
})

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
    scopeRule(
      '#000003',
      'string punctuation.definition.string markup.inline.raw markup.fenced_code.block constant.character.escape markup.deleted',
    ),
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
    scopeRule(
      '#000004',
      'constant.numeric constant.language constant.character constant.other.color support.constant keyword.other.unit',
    ),
    scopeRule(
      '#000001',
      'keyword storage storage.type storage.modifier entity.name.tag variable.language markup.heading markup.bold markup.inserted punctuation.definition.heading punctuation.definition.template-expression',
    ),
    scopeRule(
      '#000007',
      'keyword.operator punctuation.accessor punctuation.separator.key-value punctuation.definition.tag',
    ),
    scopeRule(
      '#000001',
      'keyword.operator.new keyword.operator.expression keyword.operator.wordlike keyword.operator.logical.python keyword.operator.sizeof keyword.operator.instanceof',
    ),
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
    scopeRule(
      '#000005',
      'entity.name.type entity.name.class entity.name.struct entity.name.enum entity.name.interface entity.name.trait entity.name.namespace entity.name.section entity.other.inherited-class entity.other.attribute-name support.type support.class support.type.property-name storage.type.primitive storage.type.numeric storage.type.built-in storage.type.lifetime meta.object-literal.key entity.name.tag.yaml entity.name.tag.toml variable.other.key keyword.other.definition.ini variable.other.normal.shell variable.other.bracket.shell variable.other.special.shell variable.css variable.scss variable.other.property.css support.type.property-name.css meta.decorator punctuation.definition.decorator meta.diff.range',
    ),
    {
      scope: ['markup.heading entity.name.section'],
      settings: { foreground: '#000001' },
    },
    scopeRule('#000000', 'meta.template.expression meta.embedded'),
  ],
}

type LangRegistrationInput = LanguageRegistration | LanguageRegistration[]
type LangModule = { default: LangRegistrationInput }

const PRELOADED_GRAMMARS: Readonly<
  Partial<Record<ShikiLanguageId, LangRegistrationInput>>
> = {
  typescript: langTypescript,
  tsx: langTsx,
  javascript: langJavascript,
  jsx: langJsx,
  swift: langSwift,
  python: langPython,
  shellscript: langShellscript,
  json: langJson,
  markdown: langMarkdown,
  diff: langDiff,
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

/** Top languages preloaded synchronously into the pure-JS Shiki engine for zero Frame-0 flash. */
const COMMON_SHIKI_LANGUAGES: readonly ShikiLanguageId[] = Object.keys(
  PRELOADED_GRAMMARS,
) as ShikiLanguageId[]

export function resolveShikiLanguage(raw?: string): ShikiLanguageId | null {
  if (!raw) return null
  const id = canonicalizeCodeLanguage(raw)
  return Object.hasOwn(SHIKI_LANG_LOADERS, id) ? (id as ShikiLanguageId) : null
}

export interface IncrementalHighlightState {
  readonly code: string
  readonly language: ShikiLanguageId
  readonly lines: readonly HighlightedLine[]
  readonly lineEndOffsets: readonly number[]
  readonly lineEndStates: readonly (GrammarState | undefined)[]
  readonly tailEndState: GrammarState | undefined
  readonly reusedLines: number
}

let highlighterInstance: HighlighterCore | null = null
const loadedLanguages = new Set<ShikiLanguageId>()
const loadingLanguages = new Map<ShikiLanguageId, Promise<boolean>>()
const resultCache = new Map<
  string,
  { code: string; lines: HighlightedLine[] }
>()

function cacheKey(lang: ShikiLanguageId, code: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${lang}:${code.length}:${(hash >>> 0).toString(36)}`
}

function toHighlightedLine(
  lineTokens: readonly ThemedToken[],
  lineNumber: number,
  offsetBase = 0,
): HighlightedLine {
  const spans: HighlightedSpan[] = []
  for (const token of lineTokens) {
    if (!token.content) continue
    const kind: SyntaxTokenKind =
      (token.color ? SENTINEL_COLORS.get(token.color.toLowerCase()) : null) ??
      'plain'
    const prev = spans.at(-1)
    if (prev && prev.kind === kind) prev.text += token.content
    else {
      spans.push({
        key: `${lineNumber}:${offsetBase + token.offset}`,
        kind,
        text: token.content,
      })
    }
  }
  return { lineNumber, spans }
}

function getHighlighterSync(): HighlighterCore {
  if (!highlighterInstance) {
    highlighterInstance = createHighlighterCoreSync({
      themes: [VELA_SHIKI_THEME],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
  }
  return highlighterInstance
}

function ensureLanguageLoadedSync(
  lang: ShikiLanguageId,
): HighlighterCore | null {
  if (loadedLanguages.has(lang)) return getHighlighterSync()
  const preloaded = PRELOADED_GRAMMARS[lang]
  if (!preloaded) return null
  const highlighter = getHighlighterSync()
  highlighter.loadLanguageSync(preloaded)
  loadedLanguages.add(lang)
  return highlighter
}

export const isShikiLanguageLoaded = (lang: ShikiLanguageId): boolean =>
  loadedLanguages.has(lang) || Object.hasOwn(PRELOADED_GRAMMARS, lang)

export async function ensureShikiLanguage(
  lang: ShikiLanguageId,
): Promise<boolean> {
  if (ensureLanguageLoadedSync(lang)) return true
  const existing = loadingLanguages.get(lang)
  if (existing) return existing

  const task = (async () => {
    try {
      const highlighter = getHighlighterSync()
      const mod = await SHIKI_LANG_LOADERS[lang]()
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

/** Prewarms the pure-JS Shiki engine with Vela's common languages on renderer boot. */
export function warmCommonShikiLanguages(): Promise<void> {
  for (const lang of COMMON_SHIKI_LANGUAGES) ensureLanguageLoadedSync(lang)
  return Promise.resolve()
}

export function highlightLinesSync(
  code: string,
  lang: ShikiLanguageId,
  options?: { cache?: boolean },
): HighlightedLine[] | null {
  if (!code) return []
  if (code.length > MAX_SHIKI_HIGHLIGHT_CHARS) return null

  const useCache = options?.cache !== false
  const key = useCache ? cacheKey(lang, code) : ''
  if (useCache) {
    const hit = resultCache.get(key)
    if (hit && hit.code === code) {
      resultCache.delete(key)
      resultCache.set(key, hit)
      return hit.lines
    }
  }
  const highlighter = ensureLanguageLoadedSync(lang)
  if (!highlighter) return null

  const lines = highlighter
    .codeToTokensBase(code, {
      lang,
      theme: VELA_SHIKI_THEME_NAME,
      tokenizeTimeLimit: TOKENIZE_TIME_LIMIT_MS,
      tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
    })
    .map((lineTokens, index) => toHighlightedLine(lineTokens, index + 1))

  if (useCache) {
    resultCache.delete(key)
    resultCache.set(key, { code, lines })
    if (resultCache.size > RESULT_CACHE_LIMIT) {
      const oldest = resultCache.keys().next().value
      if (oldest !== undefined) resultCache.delete(oldest)
    }
  }
  return lines
}

function findReusablePrefixLines(
  prev: IncrementalHighlightState,
  code: string,
): number {
  let commonLen = 0
  if (code.length >= prev.code.length && code.startsWith(prev.code)) {
    commonLen = prev.code.length
  } else {
    const max = Math.min(prev.code.length, code.length)
    while (
      commonLen < max &&
      prev.code.charCodeAt(commonLen) === code.charCodeAt(commonLen)
    ) {
      commonLen++
    }
  }
  let lo = 0
  let hi = prev.lineEndOffsets.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (prev.lineEndOffsets[mid]! <= commonLen) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found + 1
}

/**
 * Incrementally highlights streaming code blocks line-by-line using Shiki v4's
 * native TextMate `grammarState`, reusing unchanged completed prefix lines in
 * O(delta) time across multiline comments, template literals, docstrings, and
 * shell/SQL strings. Returns `null` while an uncommon grammar loads or oversized.
 */
export function highlightCodeIncremental(
  prev: IncrementalHighlightState | null,
  code: string,
  lang: ShikiLanguageId,
): IncrementalHighlightState | null {
  if (!code) {
    return {
      code,
      language: lang,
      lines: [],
      lineEndOffsets: [],
      lineEndStates: [],
      tailEndState: undefined,
      reusedLines: 0,
    }
  }
  if (code.length > MAX_SHIKI_HIGHLIGHT_CHARS) return null
  const highlighter = ensureLanguageLoadedSync(lang)
  if (!highlighter) return null
  if (prev && prev.language === lang && prev.code === code) return prev

  // Fast path: when `prev.code` ended at a non-empty unterminated line and the
  // new text appends `\n...` or `\r\n...` immediately after it, promote the
  // already-tokenized final line without re-tokenizing it.
  let reusedLines = 0
  let pos = 0
  let grammarState: GrammarState | undefined
  let lines: HighlightedLine[]
  let lineEndOffsets: number[]
  let lineEndStates: (GrammarState | undefined)[]

  const prevLen = prev?.code.length ?? 0
  const canPromoteTailLine =
    prev !== null &&
    prev.language === lang &&
    prev.lines.length > 0 &&
    prevLen > 0 &&
    !prev.code.endsWith('\n') &&
    code.length > prevLen &&
    code.startsWith(prev.code) &&
    (code[prevLen] === '\n' ||
      (!prev.code.endsWith('\r') &&
        code[prevLen] === '\r' &&
        code[prevLen + 1] === '\n'))

  if (canPromoteTailLine) {
    const promotedEnd = code[prevLen] === '\n' ? prevLen + 1 : prevLen + 2
    reusedLines = prev.lines.length
    pos = promotedEnd
    grammarState = prev.tailEndState
    lines = prev.lines.slice()
    lineEndOffsets = [...prev.lineEndOffsets, promotedEnd]
    lineEndStates = [...prev.lineEndStates, prev.tailEndState]
  } else if (prev && prev.language === lang && prev.lineEndOffsets.length > 0) {
    reusedLines = findReusablePrefixLines(prev, code)
    pos = reusedLines > 0 ? prev.lineEndOffsets[reusedLines - 1]! : 0
    grammarState =
      reusedLines > 0 ? prev.lineEndStates[reusedLines - 1] : undefined
    lines = reusedLines > 0 ? prev.lines.slice(0, reusedLines) : []
    lineEndOffsets =
      reusedLines > 0 ? prev.lineEndOffsets.slice(0, reusedLines) : []
    lineEndStates =
      reusedLines > 0 ? prev.lineEndStates.slice(0, reusedLines) : []
  } else {
    lines = []
    lineEndOffsets = []
    lineEndStates = []
  }

  let tailEndState = grammarState
  for (let lineNumber = reusedLines + 1; pos <= code.length; lineNumber++) {
    const nl = code.indexOf('\n', pos)
    const rawEnd = nl < 0 ? code.length : nl
    const end = rawEnd > pos && code[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
    const tokenized = highlighter.codeToTokensBase(code.slice(pos, end), {
      lang,
      theme: VELA_SHIKI_THEME_NAME,
      grammarState,
      tokenizeTimeLimit: TOKENIZE_TIME_LIMIT_MS,
      tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
    })
    lines.push(toHighlightedLine(tokenized[0] ?? [], lineNumber, pos))
    tailEndState = highlighter.getLastGrammarState(tokenized)
    if (nl < 0) break
    grammarState = tailEndState
    pos = nl + 1
    lineEndOffsets.push(pos)
    lineEndStates.push(grammarState)
  }

  return {
    code,
    language: lang,
    lines,
    lineEndOffsets,
    lineEndStates,
    tailEndState,
    reusedLines,
  }
}

export function highlightLinesBest(
  code: string,
  shikiLang: ShikiLanguageId | null,
  options?: { cache?: boolean },
): HighlightedLine[] {
  if (!code) return []
  if (shikiLang && code.length <= MAX_SHIKI_HIGHLIGHT_CHARS) {
    const shikiLines = highlightLinesSync(code, shikiLang, options)
    if (shikiLines) return shikiLines
  }
  return plainHighlightedLines(code)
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
 * returns synchronous Shiki tokens immediately for preloaded or cached grammars,
 * otherwise renders clean plain text and upgrades once an uncommon grammar loads.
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
    return code ? highlightLinesBest(code, shikiLang) : []
  }, [code, shikiLang, readyTick])
}
