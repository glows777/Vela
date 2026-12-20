/**
 * Pure Herdr uploaded attachment path parsing and title stripping shared across
 * Electron `main` and `renderer` processes (zero Node/Electron/React imports).
 */

export type HerdrMessageAttachment = {
  name: string
  path?: string
  isImage: boolean
  /** Optional `data:image/...` URL for Frame-0 optimistic / warm-cache display. */
  preview?: string
}

export type ParsedHerdrAttachmentPath = {
  path: string
  session: string | null
  terminalId: string
  name: string
  isImage: boolean
}

const IMAGE_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|heic|heif|avif|tiff?)$/i
const PREVIEWABLE_RASTER_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in attachment paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const HERDR_FAST_PATH_RE = /herdr-core[\\/]/i
const HERDR_FILES_FAST_RE = /[\\/]files[\\/]/i
const HERDR_ATTACHMENT_PATH_RE =
  /^(?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/])(?:[^\r\n]*[\\/])?herdr-core[\\/](?:([^/\\\r\n]+)[\\/])?files[\\/]([^/\\\s\r\n]+)[\\/]([^/\\\r\n]+)$/
const UNQUOTED_SECOND_ROOT_RE =
  /\s(?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/])/
const EXT_TRAILING_PROSE_RE = /\.[a-zA-Z][a-zA-Z0-9]{0,9}\s+\S/
const ROOT_TOKEN_START_RE =
  /(?:^|\s)(?=['"]?(?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/]))/g
const TRUNCATED_HERDR_TAIL_RE =
  /^(?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/])[^\r\n]*herdr-core[\\/][^\r\n]*…$/i
const INLINE_HERDR_TOKEN_RE =
  /(^|\s)((?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/])\S*herdr-core[\\/]\S*files[\\/]\S+)(?=\s|$)/gi
const MAX_ATTACHMENT_PATH_LENGTH = 4096
const MAX_ATTACHMENT_NAME_LENGTH = 255
const MAX_TITLE_PEEL_PASSES = 32

/** Returns true when a filename carries a common image extension. */
export function isImageAttachmentName(name: string): boolean {
  return IMAGE_EXT_RE.test(name.trim())
}

/**
 * Returns true when a filename carries a raster image extension supported by
 * `main/image-data.ts` (`png`, `jpg`, `jpeg`, `gif`, `webp`).
 */
export function isPreviewableRasterImageName(name: string): boolean {
  return PREVIEWABLE_RASTER_EXT_RE.test(name.trim())
}

function unwrapStandaloneQuotes(value: string): {
  value: string
  quoted: boolean
} {
  if (value.length < 2) return { value, quoted: false }
  const quote = value[0]
  if ((quote !== '"' && quote !== "'") || value.at(-1) !== quote) {
    return { value, quoted: false }
  }
  const inner = value.slice(1, -1)
  return inner.includes(quote)
    ? { value, quoted: false }
    : { value: inner, quoted: true }
}

/**
 * Strictly validates and parses a `herdr-core` uploaded attachment path
 * (`.../herdr-core/(<session>/)?files/<tid>/<filename>`).
 * Rejects control characters, `..` traversal segments, and invalid `<session>`/`<tid>`/`<filename>`.
 */
export function parseHerdrAttachmentPath(
  rawPath: string,
): ParsedHerdrAttachmentPath | null {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_ATTACHMENT_PATH_LENGTH ||
    CONTROL_CHARS_RE.test(rawPath)
  ) {
    return null
  }
  const match = HERDR_ATTACHMENT_PATH_RE.exec(rawPath)
  if (!match?.[2] || !match[3]) return null
  if (rawPath.split(/[/\\]/).includes('..')) return null

  const session = match[1] ?? null
  if (session !== null && !SAFE_SEGMENT_RE.test(session)) return null

  const terminalId = match[2]
  if (!SAFE_SEGMENT_RE.test(terminalId)) return null

  const name = match[3]
  if (
    name.length === 0 ||
    name.length > MAX_ATTACHMENT_NAME_LENGTH ||
    name === '.' ||
    name === '..'
  ) {
    return null
  }

  return {
    path: rawPath,
    session,
    terminalId,
    name,
    isImage: isImageAttachmentName(name),
  }
}

function parseAttachmentLine(line: string): HerdrMessageAttachment | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const { value: candidate, quoted } = unwrapStandaloneQuotes(trimmed)
  if (!quoted && UNQUOTED_SECOND_ROOT_RE.test(candidate)) return null
  const parsed = parseHerdrAttachmentPath(candidate)
  if (!parsed) return null
  if (!quoted && EXT_TRAILING_PROSE_RE.test(parsed.name)) return null
  return {
    name: parsed.name,
    path: parsed.path,
    isImage: parsed.isImage,
  }
}

/**
 * Splits standalone uploaded `herdr-core` attachment path lines out of a Herdr user message.
 * Preserves fenced code blocks, inline prose mentioning paths, and all non-Herdr paths verbatim.
 */
export function parseHerdrMessageAttachments(text: string): {
  text: string
  attachments: HerdrMessageAttachment[]
} {
  if (!HERDR_FAST_PATH_RE.test(text) || !HERDR_FILES_FAST_RE.test(text)) {
    return { text, attachments: [] }
  }

  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  const attachments: HerdrMessageAttachment[] = []
  let activeFence: { char: string; len: number } | null = null

  for (const line of lines) {
    if (activeFence) {
      kept.push(line)
      const closeRe = new RegExp(
        `^ {0,3}${activeFence.char}{${activeFence.len},}[ \\t]*$`,
      )
      if (closeRe.test(line)) activeFence = null
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1]
      // Backtick info strings cannot contain backticks in CommonMark.
      if (
        marker[0] !== '`' ||
        !line.slice(fenceMatch[0].length).includes('`')
      ) {
        activeFence = { char: marker[0]!, len: marker.length }
        kept.push(line)
        continue
      }
    }

    const parsed = parseAttachmentLine(line)
    if (parsed) {
      attachments.push(parsed)
    } else {
      kept.push(line)
    }
  }

  if (attachments.length === 0) {
    return { text, attachments: [] }
  }

  let start = 0
  let end = kept.length
  while (start < end && kept[start]!.trim() === '') start++
  while (end > start && kept[end - 1]!.trim() === '') end--

  return {
    text: kept.slice(start, end).join('\n'),
    attachments,
  }
}

/**
 * Strips raw `herdr-core/.../files/<tid>/<name>` attachment paths from a raw session title
 * (both multiline user prompts and pre-collapsed single-line summaries from `vela`/`codex`),
 * falling back to the attachment filename(s) when the message had no caption.
 */
export function stripHerdrAttachmentsForTitle(raw: string): string {
  const parsed = parseHerdrMessageAttachments(raw)
  if (parsed.attachments.length > 0) {
    return parsed.text
      ? parsed.text
      : parsed.attachments.map((item) => item.name).join(', ')
  }
  if (
    !HERDR_FAST_PATH_RE.test(raw) ||
    raw.includes('```') ||
    raw.includes('~~~')
  ) {
    return raw
  }

  let working = raw.trim()
  const trailingNames: string[] = []
  let strippedAny = false

  for (let pass = 0; pass < MAX_TITLE_PEEL_PASSES; pass++) {
    if (!HERDR_FAST_PATH_RE.test(working)) break
    const matches = [...working.matchAll(ROOT_TOKEN_START_RE)]
    let peeled = false
    for (let i = matches.length - 1; i >= 0; i--) {
      const match = matches[i]!
      const matchIndex = match.index ?? 0
      const tokenStart = matchIndex + match[0].length
      const tail = working.slice(tokenStart)
      const { value: unquoted, quoted } = unwrapStandaloneQuotes(tail)
      if (!HERDR_FAST_PATH_RE.test(unquoted)) continue
      const parsedTail = parseHerdrAttachmentPath(unquoted)
      if (
        parsedTail &&
        (quoted ||
          (!UNQUOTED_SECOND_ROOT_RE.test(unquoted) &&
            !EXT_TRAILING_PROSE_RE.test(parsedTail.name)))
      ) {
        trailingNames.unshift(parsedTail.name)
        working = working.slice(0, matchIndex).trimEnd()
        strippedAny = true
        peeled = true
        break
      }
      if (matchIndex > 0 && TRUNCATED_HERDR_TAIL_RE.test(unquoted)) {
        working = working.slice(0, matchIndex).trimEnd()
        strippedAny = true
        peeled = true
        break
      }
    }
    if (!peeled) break
  }

  const inlineNames: string[] = []
  if (HERDR_FAST_PATH_RE.test(working) && HERDR_FILES_FAST_RE.test(working)) {
    working = working.replace(
      INLINE_HERDR_TOKEN_RE,
      (full, prefix: string, token: string) => {
        const parsedToken = parseHerdrAttachmentPath(token)
        if (!parsedToken) return full
        inlineNames.push(parsedToken.name)
        strippedAny = true
        return prefix
      },
    )
  }

  if (!strippedAny) return raw
  const cleaned = working.trim()
  if (cleaned) return cleaned
  const allNames = [...inlineNames, ...trailingNames]
  return allNames.length > 0 ? allNames.join(', ') : raw
}
