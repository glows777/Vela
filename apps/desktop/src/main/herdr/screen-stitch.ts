import {
  edgeChar,
  sliceTailSafe,
  truncatePreviewUtf8,
  visualWidth,
} from '../../shared/herdr-live-match.ts'
import { stripAnsi } from './ansi.ts'

const CJK_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u

type PreviewSnapshot = {
  text: string
  thinking?: string
  tail?: string
  thinkingTail?: string
}

/** Preserve the stable prefix only for an unambiguous overlap after scroll. */
export function stitchScrolled(
  prevText: string | undefined,
  visibleText: string,
): string | null {
  if (!prevText || !visibleText) return null
  const normalizedVisible = visibleText.replace(/^\n+/, '')
  const firstNonEmpty = normalizedVisible.split('\n').find((l) => l.trim())
  if (!firstNonEmpty || firstNonEmpty.trim().length < 4) return null
  const beforeFlat = prevText.replaceAll('\n', ' ')
  const visibleFlat = normalizedVisible.replaceAll('\n', ' ')
  const anchor = firstNonEmpty
  const at = beforeFlat.indexOf(anchor)
  if (
    at < 0 ||
    beforeFlat.indexOf(anchor, at + 1) >= 0 ||
    !visibleFlat.startsWith(beforeFlat.slice(at))
  ) {
    return null
  }
  return prevText.slice(0, at) + normalizedVisible
}

/**
 * Splits a styled PTY screen into paired `rawLines` and ANSI-stripped `cleanLines`,
 * dropping trailing blank rows and returning `null` when fewer than `minLines` remain.
 */
export function splitStyledScreenLines(
  rawScreen: string,
  minLines = 4,
): { rawLines: string[]; cleanLines: string[] } | null {
  const rawLines = rawScreen.split(/\r?\n/).map((l) => l.trimEnd())
  const cleanLines = rawLines.map((l) => stripAnsi(l).trimEnd())
  while (cleanLines.length > 0 && !cleanLines.at(-1)!.trim()) {
    cleanLines.pop()
    rawLines.pop()
  }
  return cleanLines.length < minLines ? null : { rawLines, cleanLines }
}

/** Joins extracted preview rows while unwrapping full-width CJK terminal soft-wraps. */
export function joinWrappedPreviewLines(
  entries: readonly { text: string; rawClean: string }[],
  width: number,
): string {
  if (entries.length === 0) return ''
  let out = entries[0]!.text
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i]!.text
    const before = entries[i - 1]!.rawClean
    const wrapped =
      cur.length > 0 &&
      before.length > 0 &&
      CJK_RE.test(edgeChar(before, true)) &&
      CJK_RE.test(edgeChar(cur, false)) &&
      visualWidth(before) >= width - 2
    out += wrapped ? cur : `\n${cur}`
  }
  return out.trimEnd()
}

/** Caps preview text to `maxBytes` UTF-8 while keeping a sliding `tail` window for scroll stitching. */
export function capTextWithTail(
  full: string,
  prevText: string | undefined,
  prevTail: string | undefined,
  maxBytes: number,
): { text: string; tail?: string } {
  if (!full) return { text: '' }
  if (prevTail === undefined && Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return { text: full }
  }
  return {
    text:
      prevTail !== undefined && prevText
        ? prevText
        : truncatePreviewUtf8(full, maxBytes),
    tail: sliceTailSafe(full, maxBytes),
  }
}

/** Applies scrolled thinking/prose overlap stitching and byte capping to a live PTY frame. */
export function finalizeScrolledPreviewSnapshot(input: {
  visibleProse: string
  visibleThinking: string
  scrolled: boolean
  previous?: PreviewSnapshot | null
  maxBytes: number
}): PreviewSnapshot | null {
  let { visibleProse, visibleThinking } = input
  const { scrolled, previous, maxBytes } = input
  if (!visibleThinking && !visibleProse) return null

  if (scrolled) {
    if (visibleThinking && visibleProse) {
      const stitchedThinking = stitchScrolled(
        previous?.thinkingTail ?? previous?.thinking,
        visibleThinking,
      )
      visibleThinking =
        stitchedThinking ?? previous?.thinking ?? visibleThinking
    } else if (visibleThinking) {
      const stitched = stitchScrolled(
        previous?.thinkingTail ?? previous?.thinking,
        visibleThinking,
      )
      if (!stitched) return null
      visibleThinking = stitched
    } else {
      const stitched = stitchScrolled(
        previous?.tail ?? previous?.text,
        visibleProse,
      )
      if (!stitched) return null
      visibleProse = stitched
      if (previous?.thinking) visibleThinking = previous.thinking
    }
  }

  const proseCapped = capTextWithTail(
    visibleProse,
    previous?.text,
    previous?.tail,
    maxBytes,
  )
  const thinkingCapped = capTextWithTail(
    visibleThinking,
    previous?.thinking,
    previous?.thinkingTail,
    maxBytes,
  )
  if (!proseCapped.text && !thinkingCapped.text) return null

  return {
    text: proseCapped.text,
    ...(thinkingCapped.text ? { thinking: thinkingCapped.text } : {}),
    ...(proseCapped.tail ? { tail: proseCapped.tail } : {}),
    ...(thinkingCapped.tail ? { thinkingTail: thinkingCapped.tail } : {}),
  }
}
