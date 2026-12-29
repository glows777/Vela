/**
 * Pure Markdown + YAML frontmatter formatting, filename validation, <=200-line
 * `MEMORY.md` index building, and BM25 ranking helpers for `ProjectMemoryService`.
 */

import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import {
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_MEMORY_MAX_INDEX_LINES,
  PROJECT_MEMORY_MAX_TOPIC_BYTES,
  type ProjectMemoryEntry,
  type ProjectMemoryLayer,
  type ProjectMemoryLintIssue,
  type ProjectMemoryLintReport,
  type ProjectMemorySearchHit,
  type ProjectMemoryType,
} from '../../shared/projects.ts'

export const VALID_MEMORY_TYPES = new Set<ProjectMemoryType>([
  'user',
  'feedback',
  'project',
  'reference',
])

/**
 * 1 header line + up to 198 entry lines = 199 lines (and 200 split segments with trailing LF),
 * guaranteeing `wc -l <= 200` and `raw.split('\n').length <= 200`.
 */
export const MAX_MEMORY_INDEX_ENTRIES = PROJECT_MEMORY_MAX_INDEX_LINES - 2

const SAFE_PLAIN_NAME_RE = /^[a-zA-Z0-9\u4e00-\u9fff\s_-]+$/
const SAFE_MEMORY_FILENAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}\.md$/u
const YAML_NUMBER_RE =
  /^[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?$|^0[xbo][\da-f_]+$/i
const YAML_KEYWORD_RE =
  /^(?:true|false|yes|no|on|off|y|n|null|~|\.inf|-\.inf|\+\.inf|\.nan)$/i
const YAML_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/
const URL_REF_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s)\]>'"`]+/g
const PATH_REF_RE =
  /(?<![\w./~:-])((?:~\/[\w./-]*|[\w./-]+)\.(?:tsx|ts|jsx|json|js|mdx|md|yaml|yml|toml|sql|env|sh|py))(?![\w/])(?!\.\w)/g
const INDEX_LINK_RE = /^\s*-\s+\[[^\]]*\]\(([^)]+)\)(?:\s|$)/

const MAX_SOURCES = 10
const BM25_K1 = 1.5
const BM25_B = 0.75
const DEFAULT_PREVIEW_MAX_CHARS = 240

/** Normalizes UTF-8 BOM and CRLF/CR line endings into canonical LF text. */
export function normalizeMemoryRaw(rawUtf8: string): string {
  return rawUtf8
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

/**
 * Strips volatile `lastReadAt:` lines inside opening YAML frontmatter so
 * read-timestamp touches (`touchReadAt`) never break OCC `if_version` checks.
 */
function stripVolatileReadAtFrontmatter(normalizedRaw: string): string {
  if (!normalizedRaw.startsWith('---\n')) return normalizedRaw
  const closeIdx = normalizedRaw.indexOf('\n---', 3)
  if (closeIdx === -1) return normalizedRaw
  const afterMarker = normalizedRaw.slice(closeIdx + 4)
  if (afterMarker.length > 0 && !afterMarker.startsWith('\n')) {
    return normalizedRaw
  }
  const headerLines = normalizedRaw
    .slice(4, closeIdx)
    .split('\n')
    .filter((line) => !/^\s*lastReadAt\s*:/.test(line))
  return `---\n${headerLines.join('\n')}\n---${afterMarker}`
}

/**
 * Computes a deterministic 12-character hex OCC version token from raw memory UTF-8 text.
 * Normalizes line endings (`CRLF -> LF`) and ignores volatile `lastReadAt` frontmatter lines.
 */
export function computeMemoryVersion(rawUtf8: string): string {
  const canonical = stripVolatileReadAtFrontmatter(normalizeMemoryRaw(rawUtf8))
  return createHash('sha256')
    .update(canonical, 'utf8')
    .digest('hex')
    .slice(0, 12)
}

/**
 * Patches ONLY `lastReadAt` in place inside opening YAML frontmatter while keeping
 * every other frontmatter field, quoting style, and body verbatim so OCC
 * `computeMemoryVersion` stays invariant and <= 4 KB topic files never overflow.
 */
export function patchMemoryFrontmatterReadAt(
  rawUtf8: string,
  lastReadAt: number,
): { updatedRaw: string; modified: boolean } {
  const bom = rawUtf8.startsWith('\uFEFF') ? '\uFEFF' : ''
  const withoutBom = bom ? rawUtf8.slice(1) : rawUtf8
  const eol = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const normalized = normalizeMemoryRaw(withoutBom)
  if (!normalized.startsWith('---\n')) {
    return { updatedRaw: rawUtf8, modified: false }
  }
  const closeIdx = normalized.indexOf('\n---', 3)
  if (closeIdx === -1) {
    return { updatedRaw: rawUtf8, modified: false }
  }
  const afterMarker = normalized.slice(closeIdx + 4)
  if (afterMarker.length > 0 && !afterMarker.startsWith('\n')) {
    return { updatedRaw: rawUtf8, modified: false }
  }
  const headerLines = normalized.slice(4, closeIdx).split('\n')
  const readAtLine = `lastReadAt: ${lastReadAt}`
  const existingIdx = headerLines.findIndex((line) =>
    /^\s*lastReadAt\s*:/.test(line),
  )
  const nextHeaderLines =
    existingIdx >= 0
      ? headerLines.map((line, idx) =>
          idx === existingIdx ? readAtLine : line,
        )
      : [...headerLines, readAtLine]
  const nextNormalized = `---\n${nextHeaderLines.join('\n')}\n---${afterMarker}`
  const candidate = `${bom}${eol === '\r\n' ? nextNormalized.replaceAll('\n', '\r\n') : nextNormalized}`

  const origBytes = Buffer.byteLength(rawUtf8, 'utf8')
  const nextBytes = Buffer.byteLength(candidate, 'utf8')
  if (
    origBytes <= PROJECT_MEMORY_MAX_TOPIC_BYTES &&
    nextBytes > PROJECT_MEMORY_MAX_TOPIC_BYTES
  ) {
    return { updatedRaw: rawUtf8, modified: false }
  }
  return { updatedRaw: candidate, modified: candidate !== rawUtf8 }
}

/** Extracts a concise preview (<= `maxChars`, default 240) from raw memory Markdown. */
export function buildMemoryPreview(
  rawUtf8: string,
  maxChars = DEFAULT_PREVIEW_MAX_CHARS,
): string {
  const parsed = parseMemoryFrontmatter(rawUtf8)
  const source = parsed.ok
    ? parsed.entry.content
    : normalizeMemoryRaw(rawUtf8).trim()
  const compact = source.trim()
  if (compact.length <= maxChars) return compact
  if (maxChars <= 3) return compact.slice(0, maxChars)
  return `${compact.slice(0, maxChars - 3).trimEnd()}...`
}

/**
 * Generates a collision-safe filename slug for a memory entry name.
 * Preserves readable slugs for plain ASCII/CJK names and appends a deterministic
 * 8-char SHA-256 suffix whenever symbols, punctuation, or length could collide.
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

/** Validates a plain `*.md` filename inside a memory directory (no traversal or dotfiles). */
export function assertSafeMemoryFilename(
  filename: string,
  options?: { allowIndex?: boolean },
): string {
  const allowIndex = options?.allowIndex ?? false
  if (
    typeof filename !== 'string' ||
    !filename ||
    filename.includes('\0') ||
    filename !== basename(filename) ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.startsWith('.') ||
    !SAFE_MEMORY_FILENAME_RE.test(filename)
  ) {
    throw new Error(
      `Invalid memory filename "${filename}": expected a plain .md filename with no path separators or special characters.`,
    )
  }
  if (
    !allowIndex &&
    filename.toLowerCase() === PROJECT_MEMORY_INDEX_FILE.toLowerCase()
  ) {
    throw new Error(
      `Cannot use reserved index filename "${PROJECT_MEMORY_INDEX_FILE}" as a topic memory file.`,
    )
  }
  return filename
}

function formatYamlScalar(value: string): string {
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

function parseYamlScalar(rawValue: string): string {
  const val = rawValue.trim()
  if (!val) return ''
  if (val.startsWith('"')) {
    const parsed: unknown = JSON.parse(val)
    if (typeof parsed !== 'string') {
      throw new Error('Expected quoted string scalar')
    }
    return parsed
  }
  if (val.startsWith("'")) {
    if (val.length < 2 || !val.endsWith("'")) {
      throw new Error('Unterminated single-quoted scalar')
    }
    return val.slice(1, -1).replaceAll("''", "'")
  }
  return val
}

export function mergeSources(
  previous: readonly string[] | undefined,
  explicit: readonly string[] | undefined,
  sourceThreadId: string | undefined,
): string[] | undefined {
  const merged: string[] = []
  const seen = new Set<string>()
  const push = (candidate: string | undefined) => {
    const trimmed = candidate?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    merged.push(trimmed)
  }
  for (const item of previous ?? []) push(item)
  for (const item of explicit ?? []) push(item)
  push(sourceThreadId)
  if (merged.length === 0) return undefined
  return merged.slice(-MAX_SOURCES)
}

export function serializeMemoryEntry(entry: {
  name: string
  description: string
  type: ProjectMemoryType
  content: string
  lastWriteAt: number
  lastReadAt: number
  sourceThreadId?: string
  sources?: readonly string[]
}): string {
  const lines = [
    '---',
    `name: ${formatYamlScalar(entry.name)}`,
    `description: ${formatYamlScalar(entry.description)}`,
    `type: ${entry.type}`,
    `lastWriteAt: ${entry.lastWriteAt}`,
    `lastReadAt: ${entry.lastReadAt}`,
    ...(entry.sourceThreadId
      ? [`sourceThreadId: ${formatYamlScalar(entry.sourceThreadId)}`]
      : []),
    ...(entry.sources && entry.sources.length > 0
      ? [`sources: ${JSON.stringify(entry.sources.slice(-MAX_SOURCES))}`]
      : []),
    '---',
    '',
    entry.content,
  ]
  return `${lines.join('\n')}\n`
}

type ParsedFrontmatterResult =
  | {
      ok: true
      entry: Omit<ProjectMemoryEntry, 'filename' | 'layer' | 'filePath'>
    }
  | { ok: false; error: string }

/** Strictly parses Markdown + YAML frontmatter for a memory topic file. */
export function parseMemoryFrontmatter(
  raw: string,
  options?: { defaultType?: ProjectMemoryType },
): ParsedFrontmatterResult {
  const normalized = normalizeMemoryRaw(raw)
  if (!normalized.startsWith('---\n')) {
    return { ok: false, error: 'Missing opening YAML frontmatter delimiter.' }
  }
  const closeIdx = normalized.indexOf('\n---', 3)
  if (closeIdx === -1) {
    return { ok: false, error: 'Missing closing YAML frontmatter delimiter.' }
  }
  const afterMarker = normalized.slice(closeIdx + 4)
  if (afterMarker.length > 0 && !afterMarker.startsWith('\n')) {
    return { ok: false, error: 'Malformed closing YAML frontmatter delimiter.' }
  }
  const header = normalized.slice(4, closeIdx)
  const body = afterMarker.replace(/^\n+/, '').trim()
  if (!body) {
    return { ok: false, error: 'Memory note body is empty.' }
  }

  const fields = new Map<string, string>()
  let parsedSources: string[] | undefined
  for (const rawLine of header.split('\n')) {
    if (!rawLine.trim()) continue
    const colon = rawLine.indexOf(':')
    if (colon <= 0) {
      return { ok: false, error: `Invalid frontmatter line: ${rawLine}` }
    }
    const key = rawLine.slice(0, colon).trim()
    const valueText = rawLine.slice(colon + 1).trim()
    if (!key) {
      return { ok: false, error: `Empty frontmatter key in line: ${rawLine}` }
    }
    if (key === 'sources') {
      try {
        const parsed: unknown = JSON.parse(valueText)
        if (
          !Array.isArray(parsed) ||
          !parsed.every((item) => typeof item === 'string')
        ) {
          return {
            ok: false,
            error: 'Frontmatter sources must be a string array.',
          }
        }
        parsedSources = parsed.slice(-MAX_SOURCES)
      } catch {
        return { ok: false, error: 'Malformed frontmatter sources JSON array.' }
      }
      continue
    }
    try {
      fields.set(key, parseYamlScalar(valueText))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        error: `Malformed frontmatter value for "${key}": ${detail}`,
      }
    }
  }

  const name = fields.get('name')?.trim() ?? ''
  const rawType = fields.get('type')?.trim()
  if (!name) {
    return { ok: false, error: 'Frontmatter is missing required "name" field.' }
  }
  let resolvedType: ProjectMemoryType
  if (rawType === undefined || rawType === '') {
    resolvedType = options?.defaultType ?? 'project'
  } else if (VALID_MEMORY_TYPES.has(rawType as ProjectMemoryType)) {
    resolvedType = rawType as ProjectMemoryType
  } else {
    return {
      ok: false,
      error: `Invalid memory type "${rawType}": expected user, feedback, project, or reference.`,
    }
  }
  const description = fields.get('description')?.trim() ?? ''
  const sourceThreadId = fields.get('sourceThreadId')?.trim() || undefined

  const parseTimestamp = (key: string): number | undefined => {
    const rawVal = fields.get(key)
    if (rawVal === undefined || rawVal === '') return undefined
    const num = Number(rawVal)
    if (!Number.isFinite(num) || num < 0) return undefined
    return num
  }

  const lastWriteAt = parseTimestamp('lastWriteAt')
  const lastReadAt = parseTimestamp('lastReadAt')

  return {
    ok: true,
    entry: {
      name,
      description,
      type: resolvedType,
      content: body,
      ...(lastWriteAt !== undefined ? { lastWriteAt } : {}),
      ...(lastReadAt !== undefined ? { lastReadAt } : {}),
      ...(sourceThreadId !== undefined ? { sourceThreadId } : {}),
      ...(parsedSources !== undefined ? { sources: parsedSources } : {}),
    },
  }
}

export function sortMemoryEntries(
  entries: readonly ProjectMemoryEntry[],
): ProjectMemoryEntry[] {
  return [...entries].sort((a, b) => {
    const delta = (b.lastWriteAt ?? 0) - (a.lastWriteAt ?? 0)
    return delta !== 0 ? delta : a.filename.localeCompare(b.filename)
  })
}

export function assertValidMemoryText(
  value: string,
  label: string,
  maxChars?: number,
): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(
      `Memory ${label} must be a non-empty string without NUL bytes.`,
    )
  }
  if (maxChars !== undefined && trimmed.length > maxChars) {
    throw new Error(
      `Memory ${label} exceeds maximum length of ${maxChars} characters (got ${trimmed.length}).`,
    )
  }
  return trimmed
}

/**
 * Builds deterministic `MEMORY.md` index text strictly bounded to `<= 200` lines
 * (including trailing LF) while sorting newest entries first.
 */
export function buildMemoryIndexContent(
  entries: readonly ProjectMemoryEntry[],
): string {
  const sorted = sortMemoryEntries(entries)
  const lines = ['# Memory Index']
  const overflow = sorted.length > MAX_MEMORY_INDEX_ENTRIES
  const visibleCount = overflow ? MAX_MEMORY_INDEX_ENTRIES - 1 : sorted.length

  for (let i = 0; i < visibleCount; i++) {
    const entry = sorted[i]!
    const safeName = entry.name
      .replace(/[\r\n]+/g, ' ')
      .replace(/[[\]]/g, '')
      .trim()
    const safeDesc = entry.description.replace(/[\r\n]+/g, ' ').trim()
    lines.push(
      safeDesc
        ? `- [${safeName}](${entry.filename}) — ${safeDesc}`
        : `- [${safeName}](${entry.filename})`,
    )
  }

  if (overflow) {
    const omitted = sorted.length - visibleCount
    lines.push(
      `<!-- ${omitted} more entries stored on disk; use memory search or dream to consolidate -->`,
    )
  }

  return `${lines.join('\n')}\n`
}

function tokenizeBm25(text: string): string[] {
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
export function bm25SearchMemories(
  entries: readonly ProjectMemoryEntry[],
  query: string,
  topK = 5,
): ProjectMemorySearchHit[] {
  if (entries.length === 0 || !query.trim() || topK <= 0) return []
  const queryTokens = tokenizeBm25(query)
  if (queryTokens.length === 0) return []

  const docs = entries.map((entry) =>
    tokenizeBm25(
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

  const hits: ProjectMemorySearchHit[] = []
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

  return hits
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return a.entry.filename.localeCompare(b.entry.filename)
    })
    .slice(0, topK)
}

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

export function extractReferencedPaths(content: string): string[] {
  const sanitized = content.replace(URL_REF_RE, ' ')
  const paths = new Set<string>()
  for (const match of sanitized.matchAll(PATH_REF_RE)) {
    const candidate = match[1]
    if (candidate) paths.add(candidate)
  }
  return Array.from(paths)
}

function extractIndexLinks(indexRaw: string): string[] {
  const filenames: string[] = []
  for (const line of indexRaw.split('\n')) {
    const match = INDEX_LINK_RE.exec(line)
    if (match?.[1]) filenames.push(match[1])
  }
  return filenames
}

export async function buildMemoryLintReports(params: {
  layer: ProjectMemoryLayer
  entries: readonly ProjectMemoryEntry[]
  malformed: ReadonlyArray<{ filename: string; error: string }>
  indexRaw: string | null
  checkPath: (candidate: string) => Promise<boolean>
  sizeBytesByFilename?: ReadonlyMap<string, number>
}): Promise<ProjectMemoryLintReport[]> {
  const {
    layer,
    entries,
    malformed,
    indexRaw,
    checkPath,
    sizeBytesByFilename,
  } = params
  const reports: ProjectMemoryLintReport[] = malformed.map((broken) => ({
    layer,
    filename: broken.filename,
    name: broken.filename,
    issues: [
      {
        kind: 'malformed_frontmatter',
        filename: broken.filename,
        message: broken.error,
      },
    ],
  }))

  const nameCounts = new Map<string, number>()
  for (const entry of entries) {
    const key = entry.name.trim().toLowerCase()
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
  }

  for (const entry of entries) {
    const issues: ProjectMemoryLintIssue[] = []
    const sizeBytes =
      sizeBytesByFilename?.get(entry.filename) ??
      Buffer.byteLength(entry.content, 'utf8')
    if (sizeBytes > PROJECT_MEMORY_MAX_TOPIC_BYTES) {
      issues.push({
        kind: 'oversized_note',
        filename: entry.filename,
        message: `Memory note "${entry.filename}" is ${sizeBytes} UTF-8 bytes (limit ${PROJECT_MEMORY_MAX_TOPIC_BYTES} bytes); split into smaller topic documents.`,
      })
    }
    for (const refPath of extractReferencedPaths(entry.content)) {
      if (!(await checkPath(refPath))) {
        issues.push({
          kind: 'stale_path',
          filename: entry.filename,
          message: `Referenced path does not exist: ${refPath}`,
        })
      }
    }
    const dupCount = nameCounts.get(entry.name.trim().toLowerCase()) ?? 0
    if (dupCount > 1) {
      issues.push({
        kind: 'duplicate_name',
        filename: entry.filename,
        message: `${dupCount} memories share the name "${entry.name}"; consider running dream consolidation.`,
      })
    }
    if (issues.length > 0) {
      reports.push({
        layer,
        filename: entry.filename,
        name: entry.name,
        issues,
      })
    }
  }

  const indexIssues: ProjectMemoryLintIssue[] = []
  if (indexRaw !== null) {
    const normalizedIdx = normalizeMemoryRaw(indexRaw)
    const indexLineCount = (
      normalizedIdx.endsWith('\n') ? normalizedIdx.slice(0, -1) : normalizedIdx
    ).split('\n').length
    if (indexLineCount > PROJECT_MEMORY_MAX_INDEX_LINES) {
      indexIssues.push({
        kind: 'oversized_index',
        filename: PROJECT_MEMORY_INDEX_FILE,
        message: `${PROJECT_MEMORY_INDEX_FILE} has ${indexLineCount} lines (limit ${PROJECT_MEMORY_MAX_INDEX_LINES}).`,
      })
    }
    const existingFiles = new Set(entries.map((entry) => entry.filename))
    const linkedFiles = new Set(extractIndexLinks(indexRaw))
    for (const linked of linkedFiles) {
      if (!existingFiles.has(linked)) {
        indexIssues.push({
          kind: 'orphan_index',
          filename: linked,
          message: `${PROJECT_MEMORY_INDEX_FILE} references missing memory file "${linked}".`,
        })
      }
    }
    if (entries.length <= MAX_MEMORY_INDEX_ENTRIES) {
      for (const entry of entries) {
        if (!linkedFiles.has(entry.filename)) {
          indexIssues.push({
            kind: 'missing_index',
            filename: entry.filename,
            message: `Memory file "${entry.filename}" is not listed in ${PROJECT_MEMORY_INDEX_FILE}.`,
          })
        }
      }
    }
  }
  if (entries.length > MAX_MEMORY_INDEX_ENTRIES) {
    indexIssues.push({
      kind: 'oversized_index',
      filename: PROJECT_MEMORY_INDEX_FILE,
      message: `${entries.length} topic memories exceed the ${MAX_MEMORY_INDEX_ENTRIES}-entry index window; run dream consolidation.`,
    })
  }
  if (indexIssues.length > 0) {
    reports.push({
      layer,
      filename: PROJECT_MEMORY_INDEX_FILE,
      name: PROJECT_MEMORY_INDEX_FILE,
      issues: indexIssues,
    })
  }

  return reports
}
