/**
 * Shared language normalization, file-path language resolution, and semantic
 * syntax-token types backing Vela's unified pure-JS Shiki v4 highlighter.
 */

export type SyntaxTokenKind =
  | 'plain'
  | 'kw'
  | 'fn'
  | 'str'
  | 'num'
  | 'type'
  | 'cm'
  | 'op'

export interface HighlightedSpan {
  key: string
  kind: SyntaxTokenKind
  text: string
}

export interface HighlightedLine {
  lineNumber: number
  spans: HighlightedSpan[]
}

const ALIAS_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ['typescript', 'ts mts cts'],
  ['javascript', 'js mjs cjs'],
  ['jsx', 'vela-ui'],
  ['rust', 'rs'],
  ['go', 'golang'],
  ['python', 'py pyi pyw'],
  ['c', 'h'],
  ['cpp', 'cc cxx c++ hpp hh hxx'],
  ['objective-c', 'm mm objc obj-c'],
  ['kotlin', 'kt kts'],
  ['ruby', 'rb gemspec'],
  ['csharp', 'cs c#'],
  ['elixir', 'ex exs'],
  ['shellscript', 'sh bash zsh shell'],
  ['powershell', 'ps ps1 psm1 psd1 pwsh'],
  ['json', 'webmanifest'],
  ['yaml', 'yml'],
  ['ini', 'env dotenv conf cfg properties'],
  ['html', 'htm'],
  ['xml', 'svg plist xhtml'],
  ['graphql', 'gql'],
  ['proto', 'protobuf'],
  ['docker', 'dockerfile'],
  ['make', 'makefile mk'],
  ['markdown', 'md'],
  ['mermaid', 'mmd'],
  ['diff', 'patch'],
]

const EXACT_FILENAME_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ['docker', 'dockerfile'],
  ['make', 'makefile gnumakefile'],
  ['shellscript', '.bashrc .zshrc .profile .bash_profile .zprofile .zshenv'],
  ['ini', '.env .gitignore .dockerignore .editorconfig .npmrc'],
  ['toml', 'cargo.lock'],
  ['json', 'package.resolved .prettierrc .eslintrc'],
  ['ruby', 'podfile gemfile rakefile fastfile'],
]

function buildAliasMap(
  groups: ReadonlyArray<readonly [string, string]>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  for (const [id, names] of groups) {
    for (const name of names.split(' ')) map.set(name, id)
  }
  return map
}

const LANGUAGE_ALIASES = buildAliasMap(ALIAS_GROUPS)
const EXACT_FILENAME_LANGUAGES = buildAliasMap(EXACT_FILENAME_GROUPS)

/** Normalizes a Markdown fence info string or `language-*` class name into a display tag. */
export function normalizeCodeLanguage(raw?: string): string {
  if (!raw) return 'text'
  const token = raw
    .trim()
    .split(/\s+/)[0]
    ?.replace(/^language-/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_+#.-]/g, '')
  return token || 'text'
}

/** Maps a normalized fence tag or file extension alias to its canonical language name. */
export function canonicalizeCodeLanguage(raw: string): string {
  const normalized = normalizeCodeLanguage(raw)
  return LANGUAGE_ALIASES.get(normalized) ?? normalized
}

/** Infers a canonical language tag from a workspace-relative file path. */
export function languageFromPath(relPath: string): string {
  const slash = relPath.lastIndexOf('/')
  const lower = (slash >= 0 ? relPath.slice(slash + 1) : relPath).toLowerCase()
  if (!lower) return 'text'
  const exact = EXACT_FILENAME_LANGUAGES.get(lower)
  if (exact) return exact
  if (lower.startsWith('dockerfile.')) return 'docker'
  if (lower.startsWith('.env.')) return 'ini'
  if (
    (lower.startsWith('tsconfig') || lower.startsWith('jsconfig')) &&
    lower.endsWith('.json')
  ) {
    return 'jsonc'
  }
  const dot = lower.lastIndexOf('.')
  if (dot <= 0 || dot === lower.length - 1) return 'text'
  const ext = lower.slice(dot + 1)
  return LANGUAGE_ALIASES.get(ext) ?? ext
}

/** Splits source text into lossless plain-text lines (used while an uncommon grammar loads or on oversized blocks). */
export function plainHighlightedLines(code: string): HighlightedLine[] {
  if (!code) return []
  const lines: HighlightedLine[] = []
  for (let pos = 0, lineNumber = 1; pos <= code.length; lineNumber++) {
    const nl = code.indexOf('\n', pos)
    const rawEnd = nl < 0 ? code.length : nl
    const end = rawEnd > pos && code[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
    const text = code.slice(pos, end)
    lines.push({
      lineNumber,
      spans: text ? [{ key: `${lineNumber}:${pos}`, kind: 'plain', text }] : [],
    })
    if (nl < 0) break
    pos = nl + 1
  }
  return lines
}
