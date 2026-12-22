import type {
  WorkspaceFileEntry,
  WorkspaceFileStatusCode,
} from '../../shared/workspace-inspector.ts'
import type {
  SyntaxToken,
  SyntaxTokenKind,
} from '../components/code-highlight.ts'
import { splitRelPath } from './inspector-styles.ts'

export interface HighlightedSpan {
  key: string
  kind: SyntaxTokenKind
  text: string
}

export interface HighlightedLine {
  lineNumber: number
  spans: HighlightedSpan[]
}

const EXACT_FILENAME_LANGUAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    dockerfile: 'docker',
    makefile: 'make',
    gnumakefile: 'make',
    '.bashrc': 'shellscript',
    '.zshrc': 'shellscript',
    '.profile': 'shellscript',
    '.bash_profile': 'shellscript',
    '.zprofile': 'shellscript',
    '.zshenv': 'shellscript',
    '.env': 'ini',
    '.gitignore': 'ini',
    '.dockerignore': 'ini',
    '.editorconfig': 'ini',
    '.npmrc': 'ini',
    'cargo.lock': 'toml',
    'package.resolved': 'json',
    '.prettierrc': 'json',
    '.eslintrc': 'json',
    podfile: 'ruby',
    gemfile: 'ruby',
    rakefile: 'ruby',
    fastfile: 'ruby',
  }),
)

const EXTENSION_LANGUAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'jsx',
    swift: 'swift',
    rs: 'rust',
    go: 'go',
    py: 'python',
    pyi: 'python',
    pyw: 'python',
    c: 'c',
    h: 'c',
    cc: 'cpp',
    cpp: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    hh: 'cpp',
    hxx: 'cpp',
    m: 'objective-c',
    mm: 'objective-c',
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    rb: 'ruby',
    gemspec: 'ruby',
    php: 'php',
    lua: 'lua',
    zig: 'zig',
    cs: 'csharp',
    dart: 'dart',
    ex: 'elixir',
    exs: 'elixir',
    sql: 'sql',
    sh: 'shellscript',
    bash: 'shellscript',
    zsh: 'shellscript',
    ps1: 'powershell',
    psm1: 'powershell',
    psd1: 'powershell',
    json: 'json',
    jsonc: 'jsonc',
    webmanifest: 'json',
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
    graphql: 'graphql',
    gql: 'graphql',
    proto: 'proto',
    prisma: 'prisma',
    dockerfile: 'docker',
    mk: 'make',
    md: 'markdown',
    markdown: 'markdown',
    mdx: 'mdx',
    diff: 'diff',
    patch: 'diff',
    nix: 'nix',
  }),
)

export function languageFromPath(relPath: string): string {
  const { name } = splitRelPath(relPath)
  const lower = name.toLowerCase()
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
  return EXTENSION_LANGUAGES.get(ext) ?? ext
}

export function splitTokensIntoLines(tokens: SyntaxToken[]): HighlightedLine[] {
  const lines: HighlightedLine[] = [{ lineNumber: 1, spans: [] }]
  for (const token of tokens) {
    const parts = token.text.split('\n')
    let offset = token.offset
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        lines.push({ lineNumber: lines.length + 1, spans: [] })
        offset += 1
      }
      const part = parts[i]!
      if (part.length > 0) {
        const current = lines.at(-1)!
        current.spans.push({
          key: `${current.lineNumber}:${offset}`,
          kind: token.kind,
          text: part,
        })
        offset += part.length
      }
    }
  }
  return lines
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

export function ancestorDirs(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean)
  const dirs: string[] = []
  for (let i = 0; i < parts.length - 1; i += 1) {
    dirs.push(parts.slice(0, i + 1).join('/'))
  }
  return dirs
}

export function sortEntries(
  entries: WorkspaceFileEntry[],
): WorkspaceFileEntry[] {
  return [...entries].sort((a, b) =>
    a.kind !== b.kind
      ? a.kind === 'dir'
        ? -1
        : 1
      : a.name.localeCompare(b.name),
  )
}

export function dirHasDirtyDescendant(
  dirPath: string,
  gitStatusMap?: ReadonlyMap<string, WorkspaceFileStatusCode>,
): boolean {
  if (!gitStatusMap || gitStatusMap.size === 0) return false
  const prefix = `${dirPath}/`
  for (const key of gitStatusMap.keys()) {
    if (key.startsWith(prefix)) return true
  }
  return false
}
