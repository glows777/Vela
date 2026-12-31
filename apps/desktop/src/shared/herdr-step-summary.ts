/**
 * Pure shared helpers for settled collapsed step-group summaries:
 * canonical tool normalization, key target path/command extraction,
 * deterministic signature tokens, locale resolution, and LLM output sanitization.
 *
 * Strictly free of Node, Electron, Bun, and Zod imports.
 */

import type { MessageToolCall } from './bridge-messages.ts'
import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_TRANSCRIPT_MODELS } from './protocol/herdr-transcript-contract.ts'

type M = InferModelMap<typeof HERDR_TRANSCRIPT_MODELS>

export type HerdrLocalizedSummary = M['HerdrLocalizedSummary']
export type HerdrStepSummaryUpdate = M['HerdrStepSummaryUpdate']
export type HerdrStepSummariesResult = M['HerdrStepSummariesResult']
export type HerdrReplySuggestionsState = M['HerdrReplySuggestionsState']

const TOOL_PREFIX_RE = /^(?:default_api:|functions\.|mcp_tools_)/
const MCP_NAME_RE = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/
const SHELL_WRAP_RE =
  /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+(?:-[a-z]*c[a-z]*|-lc)\s+([\s\S]+)$/
const URL_HOST_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi
const LEAD_LABEL_RE = /^(?:summary|title|label|摘要|标题|概要)\s*[:：]\s*/i
const MULTI_WS_RE = /\s+/g
const GENERIC_FILLER_RE =
  /^(?:\d+\s+)?(?:other\s+steps?|steps?|tool\s+calls?|tools?\s+used|ran\s+tools?|executed\s+(?:tools?|commands?)|working|thinking|n\/?a|null|undefined|工具调用|其他步骤|执行命令|运行工具)$/i

const MAX_SUMMARY_CHARS = 80
const MAX_ARG_CHARS = 90

const ARG_FIELDS = [
  'toolSummary',
  'description',
  'command',
  'CommandLine',
  'file_path',
  'filePath',
  'TargetFile',
  'AbsolutePath',
  'path',
  'notebook_path',
  'target_file',
  'pattern',
  'Pattern',
  'query',
  'Query',
  'url',
  'Url',
  'skill',
  'toolName',
] as const

/** Strips wrapper prefixes (`default_api:`, `mcp_tools_`, `mcp__server__tool`) into canonical tool names. */
export function normalizeStepSummaryToolName(name: string): string {
  let clean = name.trim()
  if (!clean) return 'Tool'
  clean = clean.replace(TOOL_PREFIX_RE, '')
  const mcp = MCP_NAME_RE.exec(clean)
  if (mcp?.[1] && mcp[2]) clean = `${mcp[1]}/${mcp[2]}`
  switch (clean.toLowerCase()) {
    case 'bash':
    case 'run_command':
    case 'shell':
    case 'exec_command':
    case 'local_shell':
    case 'commandexecution':
      return 'Bash'
    case 'read':
    case 'read_file':
    case 'view_file':
    case 'view':
      return 'Read'
    case 'edit':
    case 'edit_file':
    case 'replace_file_content':
    case 'apply_patch':
    case 'filechange':
      return 'Edit'
    case 'multiedit':
    case 'multi_edit':
    case 'multi_replace_file_content':
      return 'MultiEdit'
    case 'write':
    case 'write_file':
    case 'write_to_file':
      return 'Write'
    case 'grep':
    case 'grep_search':
      return 'Grep'
    case 'glob':
    case 'find_by_name':
    case 'find':
      return 'Glob'
    case 'ls':
    case 'list_dir':
      return 'ListDir'
    case 'websearch':
    case 'web_search':
    case 'search_web':
      return 'WebSearch'
    case 'webfetch':
    case 'read_url_content':
      return 'WebFetch'
    default:
      return clean
  }
}

function clipChars(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`
}

/** Strip redundant `/bin/zsh -lc '...'` shell wrapper for scannable display & fingerprinting. */
export function stripShellWrapper(raw: string): string {
  const trimmed = raw.trim()
  const m = SHELL_WRAP_RE.exec(trimmed)
  if (!m?.[1]) return trimmed
  const inner = m[1].trim()
  if (
    inner.length >= 2 &&
    ((inner.startsWith("'") && inner.endsWith("'")) ||
      (inner.startsWith('"') && inner.endsWith('"')))
  ) {
    return inner.slice(1, -1).trim()
  }
  return inner
}

function compactTargetValue(raw: string): string {
  let s = stripShellWrapper(raw)
  const url = URL_HOST_RE.exec(s)
  if (url?.[1]) {
    s = url[1]
  } else if ((s.includes('/') || s.includes('\\')) && !/\s/.test(s)) {
    const cleaned = s.replace(/[/\\]+$/, '')
    const parts = cleaned.split(/[/\\]/)
    const base = parts[parts.length - 1]
    if (base && base !== '.') s = base
  }
  return clipChars(s.replace(MULTI_WS_RE, ' ').trim(), MAX_ARG_CHARS)
}

/** Extracts a concise target path, URL host, query, or command for fingerprinting & prompting. */
export function extractStepSummaryKeyArg(
  input: unknown,
  toolName?: string,
): string {
  if (typeof input === 'string') {
    return compactTargetValue(input)
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ''
  const rec = input as Record<string, unknown>
  for (const field of ARG_FIELDS) {
    const val = rec[field]
    if (typeof val !== 'string' || !val.trim()) continue
    return compactTargetValue(val)
  }
  // Support Codex FileChange / apply_patch structured file lists.
  const changes = rec.changes ?? rec.files
  if (Array.isArray(changes)) {
    for (const entry of changes) {
      if (typeof entry === 'string' && entry.trim()) {
        return compactTargetValue(entry)
      }
      if (entry && typeof entry === 'object') {
        const path = (entry as Record<string, unknown>).path
        if (typeof path === 'string' && path.trim()) {
          return compactTargetValue(path)
        }
      }
    }
  }
  if (toolName && normalizeStepSummaryToolName(toolName) === 'ListDir') {
    return '.'
  }
  return ''
}

export type StepSummaryFingerprintTool = Pick<
  MessageToolCall,
  'name' | 'input'
> & {
  isError?: boolean
}

/**
 * Builds deterministic canonical fingerprint payload string over normalized
 * settled tool names + key target paths/commands + failure state. Hashed with
 * SHA-256 on host as `herdr:<sha256[:16]>`.
 */
export function buildStepGroupFingerprintPayload(
  tools: readonly StepSummaryFingerprintTool[],
): string {
  const tokens: string[] = []
  for (const tool of tools) {
    const name = normalizeStepSummaryToolName(tool.name)
    const arg = extractStepSummaryKeyArg(tool.input, tool.name)
    const base = arg ? `${name}=${arg}` : name
    tokens.push(tool.isError ? `${base}!err` : base)
  }
  if (tokens.length === 0) return ''
  return `herdr:${tokens.join('|')}`
}

function unwrapOuterQuotes(s: string): string {
  const pairs: readonly [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
  ]
  let cur = s
  for (const [open, close] of pairs) {
    if (
      cur.startsWith(open) &&
      cur.endsWith(close) &&
      cur.length > open.length + close.length
    ) {
      cur = cur.slice(open.length, cur.length - close.length).trim()
    }
  }
  return cur
}

function sanitizeSummaryLine(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!s) return ''
  const nl = s.indexOf('\n')
  if (nl >= 0) s = s.slice(0, nl)
  s = s
    .replace(HTML_TAG_RE, ' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\*/g, '')
    .replace(LEAD_LABEL_RE, '')
    .replace(MULTI_WS_RE, ' ')
    .trim()
  s = unwrapOuterQuotes(s)
    .replace(/[.。!！;；]+$/, '')
    .trim()
  if (!s || GENERIC_FILLER_RE.test(s)) return ''
  return clipChars(s, MAX_SUMMARY_CHARS)
}

/** Extracts and parses the outermost `{...}` JSON object from a model response. */
export function parseFirstJsonObject(
  raw: string,
): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }
  return parsed as Record<string, unknown>
}

/**
 * Parses and sanitizes a utility-model JSON response into `{ en, zh }`,
 * rejecting empty, malformed, or vague generic filler responses.
 */
export function cleanStepGroupSummary(
  raw: string,
): HerdrLocalizedSummary | null {
  const rec = parseFirstJsonObject(raw)
  if (!rec) return null
  const en = sanitizeSummaryLine(rec.en)
  const zh = sanitizeSummaryLine(rec.zh)
  if (!en && !zh) return null
  return {
    en: en || zh,
    zh: zh || en,
  }
}

/** Picks the localized 1-line summary string matching active UI locale (`zh*` vs `en`). */
export function pickLocalizedStepSummary(
  summary: HerdrLocalizedSummary | null | undefined,
  locale: string | undefined,
): string | null {
  if (!summary) return null
  const isZh = Boolean(locale?.toLowerCase().startsWith('zh'))
  const preferred = (isZh ? summary.zh : summary.en).trim()
  if (preferred) return preferred
  const fallback = (isZh ? summary.en : summary.zh).trim()
  return fallback || null
}
