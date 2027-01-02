/**
 * Pure shared types, settings normalizers, strict slug validation, and YAML
 * frontmatter parsing/validation for Cross-5-Engine `afterturn` Skill
 * Auto-Extraction.
 *
 * Strictly free of Node, Electron, Bun, and runtime Zod imports.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_TRANSCRIPT_MODELS } from './protocol/herdr-transcript-contract.ts'

type M = InferModelMap<typeof HERDR_TRANSCRIPT_MODELS>

export type SkillSuggestionStatus = M['SkillSuggestionStatus']
export type SkillSuggestionAction = M['SkillSuggestionAction']
export type SkillSuggestionRecord = M['SkillSuggestionRecord']
export type SkillExtractionSnapshot = M['SkillExtractionSnapshot']
export type SkillSuggestionUpdate = M['SkillSuggestionUpdate']
export type SkillSuggestionActionResult = M['SkillSuggestionActionResult']

export type SkillExtractionSettings = {
  enabled: boolean
  minToolCalls: number
  autoSave: boolean
}

export const SKILL_EXTRACTION_DEFAULT_ENABLED = true
export const SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS = 5
const SKILL_EXTRACTION_MIN_TOOL_CALLS_MIN = 3
const SKILL_EXTRACTION_MIN_TOOL_CALLS_MAX = 15
export const SKILL_EXTRACTION_DEFAULT_AUTO_SAVE = false
export const SKILL_EXTRACTION_QUIET_DAYS = [1, 3, 7, 14, 30] as const
export const SKILL_MAX_CONTENT_BYTES = 256 * 1024
const SKILL_MAX_DESCRIPTION_CHARS = 1_024

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/

const UNSAFE_CONTENT_CONTROL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls (except tab, LF, CR), Unicode line/paragraph separators, and BOM
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufeff]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject all control characters inside single-line YAML scalar values
const UNSAFE_SCALAR_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\ufeff]/
const BARE_CR_RE = /\r(?!\n)/
const FENCE_LINE_RE = /^---[ \t]*$/
const YAML_KEY_LINE_RE = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/
const YAML_UNSAFE_TAG_RE =
  /(?:^|[\s[\]{},:])(?:!![A-Za-z0-9/_-]+|!<[^>]+>|![A-Za-z0-9_-]+)/
const YAML_NEEDS_QUOTING_RE =
  /(?:^[\s\-?:,[\]{}#&*!|>'"%@`]|:\s|\s#|^$|^(?:true|false|yes|no|null|~)$)/i

const UTF8_ENCODER = new TextEncoder()

/** Computes exact UTF-8 byte length without requiring Node's `Buffer`. */
function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length
}

/** Validates a canonical lowercase kebab-case skill directory slug. */
export function isValidSkillSlug(value: unknown): value is string {
  return typeof value === 'string' && SKILL_SLUG_RE.test(value)
}

/** Clamps a skill extraction `minToolCalls` value to `[3, 15]` (default `5`). */
export function clampSkillExtractionMinToolCalls(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS
  }
  const rounded = Math.trunc(value)
  return Math.max(
    SKILL_EXTRACTION_MIN_TOOL_CALLS_MIN,
    Math.min(SKILL_EXTRACTION_MIN_TOOL_CALLS_MAX, rounded),
  )
}

/**
 * Normalizes a persisted `skillExtractionMinToolCalls` preference:
 * returns `undefined` when invalid or equal to the default (`5`) so preferences
 * JSON stays minimal.
 */
export function normalizeSkillExtractionMinToolCallsPreference(
  value: unknown,
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const clamped = clampSkillExtractionMinToolCalls(value)
  return clamped === SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS
    ? undefined
    : clamped
}

type ParsedSkillMarkdown = {
  ok: true
  name: string
  description: string
  body: string
  frontmatter: Record<string, string | string[]>
}

type InvalidSkillMarkdown = {
  ok: false
  error: string
}

export type SkillMarkdownValidationResult =
  | ParsedSkillMarkdown
  | InvalidSkillMarkdown

function parseQuotedYamlScalar(
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const quote = raw[0]
  if (quote === '"') {
    if (raw.length < 2 || !raw.endsWith('"')) {
      return { ok: false, error: 'Unclosed double-quoted YAML value.' }
    }
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed !== 'string') {
        return { ok: false, error: 'Invalid double-quoted YAML string.' }
      }
      return { ok: true, value: parsed }
    } catch {
      return { ok: false, error: 'Malformed double-quoted YAML escape.' }
    }
  }
  if (quote === "'") {
    if (raw.length < 2 || !raw.endsWith("'")) {
      return { ok: false, error: 'Unclosed single-quoted YAML value.' }
    }
    const inner = raw.slice(1, -1)
    if (!/^(?:[^']|'')*$/.test(inner)) {
      return { ok: false, error: 'Malformed single-quoted YAML string.' }
    }
    return { ok: true, value: inner.replace(/''/g, "'") }
  }
  return { ok: true, value: raw }
}

/**
 * Returns true when an unquoted/flow YAML value contains a YAML tag token
 * (`!!...`, `!<...>`, or `!local`) that must be rejected before sanitization.
 */
function hasUnsafeYamlTag(rawValue: string): boolean {
  const trimmed = rawValue.trim()
  if (!trimmed) return false
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const parsed = parseQuotedYamlScalar(trimmed)
    if (parsed.ok) return false
  }
  return YAML_UNSAFE_TAG_RE.test(trimmed)
}

function findColumnZeroClosingFence(lines: readonly string[]): number {
  for (let i = 1; i < lines.length; i++) {
    if (FENCE_LINE_RE.test(lines[i]!)) {
      return i
    }
  }
  return -1
}

/**
 * Strips an optional outer markdown code fence (` ```markdown ... ``` `) that
 * LLMs occasionally wrap around generated `SKILL.md` output.
 */
export function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('```')) return trimmed
  const openMatch = /^```(?:markdown|md|yaml)?\r?\n/.exec(trimmed)
  if (!openMatch) return trimmed
  const afterOpen = trimmed.slice(openMatch[0].length)
  const closeMatch = /\r?\n```$/.exec(afterOpen)
  if (!closeMatch) return trimmed
  return afterOpen.slice(0, closeMatch.index).trim()
}

/**
 * Quotes plain YAML `description` values containing `: ` or leading YAML syntax
 * characters so every engine's frontmatter parser reads `SKILL.md` reliably.
 *
 * Preserves bare `\r` and unsafe YAML tags untouched so subsequent strict
 * validation always rejects them rather than masking smuggling attempts.
 */
export function sanitizeSkillMarkdownFrontmatter(raw: string): string {
  if (BARE_CR_RE.test(raw) || UNSAFE_CONTENT_CONTROL_RE.test(raw)) {
    return raw
  }
  const normalized = raw.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length < 3 || !FENCE_LINE_RE.test(lines[0]!)) return normalized
  const closeIndex = findColumnZeroClosingFence(lines)
  if (closeIndex < 0) return normalized
  const nextLines = [...lines]
  for (let i = 1; i < closeIndex; i++) {
    const line = nextLines[i]!
    const m = /^description[ \t]*:[ \t]*(.*)$/.exec(line)
    if (!m) continue
    const val = m[1]!.trim()
    if (!val || val.startsWith('"') || val.startsWith("'")) continue
    if (val === '|' || val === '>' || val === '|-' || val === '>-') continue
    if (hasUnsafeYamlTag(val)) continue
    if (YAML_NEEDS_QUOTING_RE.test(val)) {
      nextLines[i] = `description: ${JSON.stringify(val)}`
    }
  }
  return nextLines.join('\n')
}

/**
 * Strictly parses and validates a `SKILL.md` document's YAML frontmatter and
 * markdown body. Rejects bare `\r`, control characters, U+2028/U+2029/BOM,
 * indented/missing fences, tab indentation in block/list constructs, unsafe
 * YAML tags (`!!`, `!<...>`, `!tag`), duplicate keys, invalid slugs, missing
 * descriptions, or empty bodies.
 */
export function parseAndValidateSkillMarkdown(
  content: unknown,
  expectedSlug?: string,
): SkillMarkdownValidationResult {
  if (typeof content !== 'string') {
    return { ok: false, error: 'SKILL.md content must be a string.' }
  }
  if (content.length === 0) {
    return { ok: false, error: 'SKILL.md content is empty.' }
  }
  if (utf8ByteLength(content) > SKILL_MAX_CONTENT_BYTES) {
    return {
      ok: false,
      error: `SKILL.md content exceeds ${SKILL_MAX_CONTENT_BYTES} UTF-8 bytes.`,
    }
  }
  if (BARE_CR_RE.test(content)) {
    return {
      ok: false,
      error: 'SKILL.md content contains bare carriage returns (\\r).',
    }
  }
  if (UNSAFE_CONTENT_CONTROL_RE.test(content)) {
    return {
      ok: false,
      error: 'SKILL.md content contains unsafe control characters.',
    }
  }

  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length < 2 || !FENCE_LINE_RE.test(lines[0]!)) {
    return {
      ok: false,
      error:
        'SKILL.md must begin with a column-0 YAML frontmatter fence (`---`).',
    }
  }

  const closeIndex = findColumnZeroClosingFence(lines)
  if (closeIndex < 0) {
    return {
      ok: false,
      error:
        'SKILL.md is missing a column-0 closing YAML frontmatter fence (`---`).',
    }
  }

  const fmLines = lines.slice(1, closeIndex)
  const frontmatter: Record<string, string | string[]> = {}
  let i = 0
  while (i < fmLines.length) {
    const rawLine = fmLines[i]!
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i++
      continue
    }
    if (/^\s/.test(rawLine)) {
      return {
        ok: false,
        error: `Unexpected indentation in YAML frontmatter at line ${i + 2}.`,
      }
    }
    const keyMatch = YAML_KEY_LINE_RE.exec(rawLine)
    if (!keyMatch) {
      return {
        ok: false,
        error: `Invalid YAML frontmatter entry at line ${i + 2}.`,
      }
    }
    const key = keyMatch[1]!
    const rawValue = keyMatch[2]!.trim()
    if (hasUnsafeYamlTag(rawValue)) {
      return {
        ok: false,
        error: `Unsafe YAML tag in frontmatter at line ${i + 2}.`,
      }
    }
    if (Object.hasOwn(frontmatter, key)) {
      return {
        ok: false,
        error: `Duplicate YAML frontmatter key "${key}".`,
      }
    }

    if (
      rawValue === '|' ||
      rawValue === '>' ||
      rawValue === '|-' ||
      rawValue === '>-'
    ) {
      const folded = rawValue.startsWith('>')
      const blockLines: string[] = []
      i++
      while (i < fmLines.length) {
        const nextLine = fmLines[i]!
        if (!nextLine.trim()) {
          blockLines.push('')
          i++
          continue
        }
        if (/^[ ]*\t/.test(nextLine)) {
          return {
            ok: false,
            error: `Tab indentation is not allowed in YAML block scalar at line ${i + 2}.`,
          }
        }
        if (!/^ +/.test(nextLine)) break
        blockLines.push(nextLine.trim())
        i++
      }
      frontmatter[key] = folded
        ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trim()
      continue
    }

    if (rawValue === '') {
      const items: string[] = []
      i++
      while (i < fmLines.length) {
        const nextLine = fmLines[i]!
        const nextTrimmed = nextLine.trim()
        if (!nextTrimmed || nextTrimmed.startsWith('#')) {
          i++
          continue
        }
        if (/^[ ]*\t/.test(nextLine)) {
          return {
            ok: false,
            error: `Tab indentation is not allowed in YAML list at line ${i + 2}.`,
          }
        }
        if (!/^ *-[ \t]+/.test(nextLine)) break
        const itemRaw = nextLine.replace(/^ *-[ \t]+/, '').trim()
        if (hasUnsafeYamlTag(itemRaw)) {
          return {
            ok: false,
            error: `Unsafe YAML tag in list item at line ${i + 2}.`,
          }
        }
        const parsedItem = parseQuotedYamlScalar(itemRaw)
        if (!parsedItem.ok) return parsedItem
        if (UNSAFE_SCALAR_CONTROL_RE.test(parsedItem.value)) {
          return {
            ok: false,
            error: `Control characters are not allowed in "${key}" items.`,
          }
        }
        items.push(parsedItem.value)
        i++
      }
      frontmatter[key] = items
      continue
    }

    const parsedScalar = parseQuotedYamlScalar(rawValue)
    if (!parsedScalar.ok) return parsedScalar
    if (UNSAFE_SCALAR_CONTROL_RE.test(parsedScalar.value)) {
      return {
        ok: false,
        error: `Control characters are not allowed in "${key}".`,
      }
    }
    frontmatter[key] = parsedScalar.value.trim()
    i++
  }

  const name = frontmatter.name
  if (typeof name !== 'string' || !isValidSkillSlug(name)) {
    return {
      ok: false,
      error:
        'SKILL.md frontmatter "name" must be a valid lowercase kebab-case slug (2-63 chars).',
    }
  }
  if (expectedSlug !== undefined && name !== expectedSlug) {
    return {
      ok: false,
      error: `SKILL.md frontmatter "name" ("${name}") must match skill slug "${expectedSlug}".`,
    }
  }

  const description = frontmatter.description
  if (
    typeof description !== 'string' ||
    description.trim().length === 0 ||
    description.length > SKILL_MAX_DESCRIPTION_CHARS
  ) {
    return {
      ok: false,
      error: `SKILL.md frontmatter "description" must be a non-empty string (<= ${SKILL_MAX_DESCRIPTION_CHARS} chars).`,
    }
  }

  const body = lines
    .slice(closeIndex + 1)
    .join('\n')
    .trim()
  if (body.length === 0) {
    return {
      ok: false,
      error: 'SKILL.md must include non-empty markdown instructions.',
    }
  }

  return {
    ok: true,
    name,
    description: description.trim(),
    body,
    frontmatter,
  }
}
