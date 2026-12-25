/**
 * Pure Markdown-to-plain-text converter and Reply blockquote serializer for
 * Desktop message copy actions and the Composer Reply Quote Chip.
 */

const MAX_REPLY_QUOTE_CHARS = 400
const MAX_REPLY_QUOTE_LINES = 6

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/
const HORIZONTAL_RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const TABLE_SEP_RE =
  /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$|^\s*\|\s*:?-{2,}:?\s*\|\s*$/
const REF_LINK_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s+\S/
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+\s*)?$/
const UNORDERED_LIST_RE = /^(\s*)[*+-]\s+(.*)$/

/** Matches non-empty inline link/image destinations with up to one level of nested parentheses (linear time). */
const INLINE_DEST = '(?:<[^<>\\n]+>|(?:[^()\\s]|\\([^()\\s]*\\))+)'
const INLINE_TITLE = '(?:[ \\t]+(?:"[^"\\n]*"|\'[^\'\\n]*\'|\\([^)\\n]*\\)))?'
const INLINE_TARGET = `(?:\\([ \\t]*\\)|\\([ \\t]*${INLINE_DEST}${INLINE_TITLE}[ \\t]*\\))`
const INLINE_IMAGE_RE = new RegExp(`!\\[([^\\]]*)\\]${INLINE_TARGET}`, 'g')
const REF_IMAGE_RE = /!\[([^\]]*)\]\[[^\]]*\]/g
const INLINE_LINK_RE = new RegExp(`\\[([^\\]]+)\\]${INLINE_TARGET}`, 'g')
const REF_LINK_RE = /\[([^\]]+)\]\[[^\]]*\]/g
const AUTOLINK_RE = /<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/gi

function stripInlineMarkdown(input: string): string {
  const codeSpans: string[] = []
  let text = input.replace(
    /(`+)([^\n]*?)\1/g,
    (_match, _ticks, inner: string) => {
      // CommonMark strips one leading and trailing space when both are present and content isn't all spaces.
      const cleaned =
        inner.length >= 2 &&
        inner.startsWith(' ') &&
        inner.endsWith(' ') &&
        inner.trim().length > 0
          ? inner.slice(1, -1)
          : inner
      const token = `\uE000VELACODE${codeSpans.length}\uE001`
      codeSpans.push(cleaned)
      return token
    },
  )

  const escapes: string[] = []
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, (_m, ch: string) => {
    const token = `\uE000VELAESC${escapes.length}\uE001`
    escapes.push(ch)
    return token
  })

  text = text.replace(INLINE_IMAGE_RE, '$1')
  text = text.replace(REF_IMAGE_RE, '$1')
  text = text.replace(INLINE_LINK_RE, '$1')
  text = text.replace(REF_LINK_RE, '$1')
  text = text.replace(AUTOLINK_RE, (_m, target: string) =>
    target.replace(/^mailto:/i, ''),
  )

  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, '$1')
    text = text.replace(/\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*/g, '$1')
    text = text.replace(/(?<!\w)___([^\s_](?:[^_\n]*?[^\s_])?)___(?!\w)/g, '$1')
    text = text.replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, '$1')
    text = text.replace(/(?<!\w)__([^\s_](?:[^_\n]*?[^\s_])?)__(?!\w)/g, '$1')
    text = text.replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g, '$1')
    text = text.replace(/(?<!\w)_([^\s_](?:[^_\n]*?[^\s_])?)_(?!\w)/g, '$1')
  }

  text = text.replace(
    /\uE000VELAESC(\d+)\uE001/g,
    (_m, idx: string) => escapes[Number(idx)] ?? '',
  )
  text = text.replace(
    /\uE000VELACODE(\d+)\uE001/g,
    (_m, idx: string) => codeSpans[Number(idx)] ?? '',
  )
  return text
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim()
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch === '\\' && inner[i + 1] === '|') {
      current += '|'
      i++
      continue
    }
    if (ch === '|') {
      cells.push(stripInlineMarkdown(current.trim()))
      current = ''
      continue
    }
    current += ch
  }
  cells.push(stripInlineMarkdown(current.trim()))
  return cells
}

/**
 * Deterministic client-side Markdown-to-plain-text stripper.
 * Preserves fenced code content verbatim while stripping formatting syntax,
 * headings, blockquote prefixes, link/image URLs, horizontal rules, and table chrome.
 */
export function markdownToPlainText(markdown: string): string {
  if (!markdown) return ''
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let activeFence: { char: string; len: number } | null = null

  for (const rawLine of lines) {
    if (activeFence) {
      const trimmed = rawLine.trim()
      if (
        trimmed.length >= activeFence.len &&
        [...trimmed].every((c) => c === activeFence!.char)
      ) {
        activeFence = null
        continue
      }
      out.push(rawLine.replace(/[ \t]+$/, ''))
      continue
    }

    const fenceOpen = FENCE_OPEN_RE.exec(rawLine)
    if (fenceOpen) {
      const marker = fenceOpen[1]!
      // Backtick info strings cannot contain backticks (otherwise it's an inline code span on the line).
      if (!(marker.startsWith('`') && fenceOpen[2]!.includes('`'))) {
        activeFence = { char: marker[0]!, len: marker.length }
        continue
      }
    }

    if (REF_LINK_DEF_RE.test(rawLine)) continue
    if (TABLE_SEP_RE.test(rawLine)) continue
    if (HORIZONTAL_RULE_RE.test(rawLine)) {
      out.push('')
      continue
    }

    // Strip leading blockquote prefixes (`> `) while keeping inner content intact.
    let line = rawLine.replace(/^(?:\s*>\s?)+/, '')

    if (TABLE_SEP_RE.test(line)) continue
    if (HORIZONTAL_RULE_RE.test(line)) {
      out.push('')
      continue
    }

    // Table rows framed by outer pipes: drop outer pipes and strip inline syntax per cell.
    if (/^\s*\|.+\|\s*$/.test(line)) {
      const cells = splitTableCells(line)
      out.push(cells.join(' | ').trimEnd())
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      line = heading[1]!
    } else {
      const listMatch = UNORDERED_LIST_RE.exec(line)
      if (listMatch) {
        line = `${listMatch[1]}- ${stripInlineMarkdown(listMatch[2]!)}`
        out.push(line.replace(/[ \t]+$/, ''))
        continue
      }
    }

    out.push(stripInlineMarkdown(line).replace(/[ \t]+$/, ''))
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Single-line plain-text summary for the Composer Reply Quote Chip. */
export function replyQuotePreview(text: string): string {
  return markdownToPlainText(text).replace(/\s+/g, ' ').trim()
}

function sliceSafeUtf16(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  let end = maxUnits
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return text.slice(0, end)
}

/**
 * Serializes a quoted message into a bounded Markdown `> ` blockquote prefix
 * (max 6 lines / 400 chars with ellipsis) so every engine receives referenced context.
 */
export function formatReplyQuotePrefix(text: string): string {
  const plain = markdownToPlainText(text) || text.trim()
  if (!plain) return ''

  const rawLines = plain.split('\n')
  let truncated = false
  let lines = rawLines
  if (lines.length > MAX_REPLY_QUOTE_LINES) {
    lines = lines.slice(0, MAX_REPLY_QUOTE_LINES)
    truncated = true
  }

  const kept: string[] = []
  let chars = 0
  for (const line of lines) {
    const sep = kept.length > 0 ? 1 : 0
    if (chars + sep + line.length <= MAX_REPLY_QUOTE_CHARS) {
      kept.push(line)
      chars += sep + line.length
      continue
    }
    const remaining = Math.max(0, MAX_REPLY_QUOTE_CHARS - chars - sep)
    if (remaining > 0) {
      kept.push(sliceSafeUtf16(line, remaining).trimEnd())
    }
    truncated = true
    break
  }

  if (truncated && kept.length > 0) {
    const lastIdx = kept.length - 1
    kept[lastIdx] = `${kept[lastIdx]!.replace(/[.\s…]+$/, '')}…`
  }

  return kept.map((line) => (line ? `> ${line}` : '>')).join('\n')
}

/** Prepends a formatted Markdown blockquote prefix ahead of the user's reply body. */
export function composeReplyMessage(quoteText: string, body: string): string {
  const prefix = formatReplyQuotePrefix(quoteText)
  const trimmedBody = body.trim()
  if (!prefix) return trimmedBody
  if (!trimmedBody) return prefix
  return `${prefix}\n\n${trimmedBody}`
}

/** Prepends one or more stacked Markdown blockquote prefixes ahead of the user's reply body. */
export function composeReplyMessages(
  quoteTexts: readonly string[],
  body: string,
): string {
  const prefixes = quoteTexts
    .map((quote) => formatReplyQuotePrefix(quote))
    .filter(Boolean)
  const trimmedBody = body.trim()
  if (prefixes.length === 0) return trimmedBody
  const block = prefixes.join('\n\n')
  if (!trimmedBody) return block
  return `${block}\n\n${trimmedBody}`
}
