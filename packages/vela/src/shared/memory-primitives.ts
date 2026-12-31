/**
 * Pure memory slugging, YAML frontmatter scalar formatting, BM25 ranking, and
 * index truncation primitives shared by core `runtime/memory/*` and Desktop
 * `main/projects/memory-format.ts`.
 */

import { createHash } from 'node:crypto'

const SAFE_PLAIN_NAME_RE = /^[a-zA-Z0-9\u4e00-\u9fff\s_-]+$/
const YAML_NUMBER_RE =
  /^[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?$|^0[xbo][\da-f_]+$/i
const YAML_KEYWORD_RE =
  /^(?:true|false|yes|no|on|off|y|n|null|~|\.inf|-\.inf|\+\.inf|\.nan)$/i
const YAML_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/

const BM25_K1 = 1.5
const BM25_B = 0.75

/**
 * Generates a collision-safe, cross-platform filename slug for a memory name.
 * Preserves readable slugs for plain ASCII/CJK names while adding a deterministic
 * short hash whenever symbols, punctuation, or length could collide (e.g. `C++` vs `C#`).
 */
export function memorySlug(name: string): string {
  const normalized = name.normalize('NFKC').toLowerCase()
  const full = normalized.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
  const base = full.slice(0, 64).replace(/-+$/g, '')
  if (SAFE_PLAIN_NAME_RE.test(name) && full.length > 0 && full.length <= 64) {
    return base
  }
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8)
  return base ? `${base}-${hash}` : `note-${hash}`
}

/** Formats a string as a safe plain or JSON-quoted YAML frontmatter scalar. */
export function formatYamlScalar(value: string): string {
  if (
    value.length > 0 &&
    !/[\r\n:#{}[\],&*!|>'"%@`]|^\s|\s$|^(?:-|\?)(?:\s|$)/.test(value) &&
    !YAML_KEYWORD_RE.test(value) &&
    !YAML_NUMBER_RE.test(value) &&
    !YAML_DATE_RE.test(value)
  ) {
    return value
  }
  return JSON.stringify(value)
}

/**
 * Simple tokenizer for English and Unicode/CJK text:
 * - ASCII alphanumerics and underscores group into words
 * - Unicode letters/digits outside ASCII (e.g. CJK) split per character
 */
function tokenizeMemoryText(text: string): string[] {
  const tokens: string[] = []
  const lower = text.toLowerCase()
  let buf = ''
  for (const ch of lower) {
    if (/[a-z0-9_]/.test(ch)) {
      buf += ch
    } else if (/[\p{L}\p{N}]/u.test(ch)) {
      if (buf) {
        tokens.push(buf)
        buf = ''
      }
      tokens.push(ch)
    } else if (buf) {
      tokens.push(buf)
      buf = ''
    }
  }
  if (buf) tokens.push(buf)
  return tokens
}

/** BM25 ranking over memory entries (supports English words and CJK characters). */
export function bm25Rank<
  T extends { name: string; description: string; content: string },
>(
  entries: readonly T[],
  query: string,
  options?: {
    topK?: number
    tieBreaker?: (a: T, b: T) => number
  },
): Array<{ entry: T; score: number }> {
  const topK = options?.topK ?? 5
  if (entries.length === 0 || !query.trim() || topK <= 0) return []

  const queryTokens = tokenizeMemoryText(query)
  if (queryTokens.length === 0) return []

  const docs = entries.map((entry) =>
    tokenizeMemoryText(
      `${entry.name} ${entry.name} ${entry.name} ${entry.description} ${entry.description} ${entry.content}`,
    ),
  )
  const docCount = docs.length
  const avgDocLen = docs.reduce((sum, doc) => sum + doc.length, 0) / docCount
  if (avgDocLen === 0) return []

  const docFreq = new Map<string, number>()
  for (const doc of docs) {
    for (const token of new Set(doc)) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1)
    }
  }

  const hits: Array<{ entry: T; score: number }> = []
  for (let i = 0; i < entries.length; i++) {
    const doc = docs[i]!
    const docLen = doc.length
    const termCounts = new Map<string, number>()
    for (const token of doc) {
      termCounts.set(token, (termCounts.get(token) ?? 0) + 1)
    }
    let score = 0
    for (const qt of queryTokens) {
      const df = docFreq.get(qt) ?? 0
      if (df === 0) continue
      const tf = termCounts.get(qt) ?? 0
      if (tf === 0) continue
      const idf = Math.log((docCount - df + 0.5) / (df + 0.5) + 1)
      const norm =
        (tf * (BM25_K1 + 1)) /
        (tf + BM25_K1 * (1 - BM25_B + (BM25_B * docLen) / avgDocLen))
      score += idf * norm
    }
    if (score > 0) {
      hits.push({ entry: entries[i]!, score })
    }
  }

  const tieBreaker = options?.tieBreaker
  return hits
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return tieBreaker ? tieBreaker(a.entry, b.entry) : 0
    })
    .slice(0, topK)
}

/** Truncates a Markdown `MEMORY.md` index to `<= maxChars` on whole-line boundaries. */
export function truncateMemoryIndex(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw
  const lines = raw.split('\n')
  const total = lines.filter((line) => line.startsWith('- ')).length
  const kept: string[] = []
  let shown = 0
  for (const line of lines) {
    const nextShown = shown + (line.startsWith('- ') ? 1 : 0)
    const marker = `\n${total - nextShown} more entries not shown; use memory search`
    if ([...kept, line].join('\n').length + marker.length > maxChars) break
    kept.push(line)
    shown = nextShown
  }
  return `${kept.join('\n')}\n${total - shown} more entries not shown; use memory search`
}
