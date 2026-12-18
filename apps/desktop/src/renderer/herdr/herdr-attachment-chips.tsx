/**
 * Compact Paper & Ink attachment pills for Herdr user messages.
 * Extracts standalone `herdr-core/.../files/<tid>/<name>` upload path lines
 * outside fenced code blocks while leaving prose, code fences, and arbitrary paths intact.
 */

import { Check, Image, Paperclip } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { vela } from '../vela.ts'

export type HerdrMessageAttachment = {
  name: string
  path?: string
  isImage: boolean
}

const IMAGE_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|heic|heif|avif|tiff?)$/i
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const HERDR_FAST_PATH_RE = /herdr-core[\\/]/i
const HERDR_FILES_FAST_RE = /[\\/]files[\\/]/i
const HERDR_ATTACHMENT_PATH_RE =
  /^(?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/])(?:[^\r\n]*[\\/])?herdr-core[\\/](?:[^/\\\r\n]+[\\/])*files[\\/]([^/\\\s\r\n]+)[\\/]([^/\\\r\n]+)$/
const UNQUOTED_SECOND_ROOT_RE =
  /\s(?:~[\\/]|\\\\\?\\[A-Za-z]:[\\/]|[A-Za-z]:[\\/]|[\\/])/
const EXT_TRAILING_PROSE_RE = /\.[a-zA-Z][a-zA-Z0-9]{0,9}\s+\S/
const COPY_FEEDBACK_MS = 1500

const CHIP_BASE_CLASS =
  'inline-flex items-center gap-1.5 max-w-[260px] h-7 px-2.5 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper text-ink text-[12px] font-medium leading-none select-none'
const CHIP_BUTTON_CLASS = `${CHIP_BASE_CLASS} cursor-default hover:bg-menu-hover hover:border-paper-edge active:bg-surface-active transition-[background-color,border-color,color] duration-micro ease-standard`

/** Returns true when a filename carries a common image extension. */
export function isImageAttachmentName(name: string): boolean {
  return IMAGE_EXT_RE.test(name.trim())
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

function parseAttachmentLine(line: string): HerdrMessageAttachment | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const { value: candidate, quoted } = unwrapStandaloneQuotes(trimmed)
  if (!quoted && UNQUOTED_SECOND_ROOT_RE.test(candidate)) return null
  const match = HERDR_ATTACHMENT_PATH_RE.exec(candidate)
  if (!match?.[2]) return null
  const name = match[2]
  if (
    name.length === 0 ||
    name.length > 200 ||
    name === '.' ||
    name === '..' ||
    (!quoted && EXT_TRAILING_PROSE_RE.test(name))
  ) {
    return null
  }
  return {
    name,
    path: candidate,
    isImage: isImageAttachmentName(name),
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

function AttachmentPill({ item }: { item: HerdrMessageAttachment }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    }
  }, [])

  const icon = copied ? (
    <Check size={12} className="flex-none text-teal" aria-hidden="true" />
  ) : item.isImage ? (
    <Image size={12} className="flex-none text-teal" aria-hidden="true" />
  ) : (
    <Paperclip size={12} className="flex-none text-teal" aria-hidden="true" />
  )

  if (!item.path) {
    return (
      <span
        className={CHIP_BASE_CLASS}
        title={item.name}
        data-herdr-attachment-chip="true"
        data-attachment-kind={item.isImage ? 'image' : 'file'}
      >
        {icon}
        <span className="min-w-0 truncate">{item.name}</span>
      </span>
    )
  }

  const fullPath = item.path
  const handleCopy = () => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    void vela
      .copyMessageCode(fullPath)
      .then(() => {
        setCopied(true)
        timerRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS)
      })
      .catch(() => {})
  }

  return (
    <button
      type="button"
      className={CHIP_BUTTON_CLASS}
      title={copied ? `Copied: ${fullPath}` : fullPath}
      aria-label={
        copied ? `Copied path for ${item.name}` : `Copy path for ${item.name}`
      }
      data-herdr-attachment-chip="true"
      data-attachment-kind={item.isImage ? 'image' : 'file'}
      data-attachment-path={fullPath}
      data-copied={copied ? 'true' : undefined}
      onClick={handleCopy}
    >
      {icon}
      <span className="min-w-0 truncate">{item.name}</span>
    </button>
  )
}

export function HerdrAttachmentChips({
  attachments,
}: {
  attachments: readonly HerdrMessageAttachment[]
}) {
  if (attachments.length === 0) return null
  const seen = new Map<string, number>()
  const keyed = attachments.map((item) => {
    const base = item.path ?? item.name
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { item, key: count === 1 ? base : `${base}#${count}` }
  })
  return (
    <div
      className="flex flex-wrap justify-end gap-1.5 max-w-[78%]"
      data-herdr-attachments="true"
    >
      {keyed.map(({ item, key }) => (
        <AttachmentPill key={key} item={item} />
      ))}
    </div>
  )
}
