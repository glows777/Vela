/**
 * Head 1/3 + Tail 2/3 tail-preserving truncation for Vela Projects v3
 * routine summaries and compact excerpts.
 *
 * Preserves opening context (head 1/3) AND final conclusions, PR URLs, and
 * error stacks (tail 2/3) with an explicit omitted-char marker in the middle.
 */

import { PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS } from '../../shared/projects.ts'

export type TruncatedExcerptResult = {
  text: string
  truncated: boolean
  omittedChars: number
  originalLength: number
  headChars: number
  tailChars: number
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function sliceHeadSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  let end = Math.min(maxLen, text.length)
  if (
    end > 0 &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1))
  ) {
    end -= 1
  }
  return text.slice(0, end)
}

function sliceTailSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  let start = Math.max(0, text.length - maxLen)
  if (
    start > 0 &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start))
  ) {
    start += 1
  }
  return text.slice(start)
}

function formatOmittedMarker(omittedChars: number): string {
  return `\n… [omitted ${omittedChars} chars] …\n`
}

/**
 * Truncates `rawText` to at most `maxChars`, retaining **head 1/3 + tail 2/3**
 * with an explicit omitted-character marker in the middle so conclusions, PR URLs,
 * and stack traces at the end are preserved instead of clipped away.
 */
export function truncateHeadTail(
  rawText: string,
  maxChars = PROJECT_DEFAULT_WAKE_EXCERPT_MAX_CHARS,
): TruncatedExcerptResult {
  const text = rawText.trim()
  const limit = Math.max(1, Math.floor(maxChars))
  if (text.length <= limit) {
    return {
      text,
      truncated: false,
      omittedChars: 0,
      originalLength: text.length,
      headChars: text.length,
      tailChars: 0,
    }
  }

  const probeMarker = formatOmittedMarker(text.length)
  if (limit <= probeMarker.length + 3) {
    const tailOnly = sliceTailSafe(text, limit)
    return {
      text: tailOnly,
      truncated: true,
      omittedChars: Math.max(0, text.length - tailOnly.length),
      originalLength: text.length,
      headChars: 0,
      tailChars: tailOnly.length,
    }
  }

  let budget = limit - probeMarker.length
  let head = ''
  let tail = ''
  let marker = probeMarker

  // Converge exact marker length + head (1/3) + tail (2/3) <= limit.
  for (let pass = 0; pass < 3; pass++) {
    const headBudget = Math.floor(budget / 3)
    const tailBudget = budget - headBudget
    head = sliceHeadSafe(text, headBudget)
    tail = sliceTailSafe(text, tailBudget)
    const omitted = Math.max(1, text.length - head.length - tail.length)
    marker = formatOmittedMarker(omitted)
    const combinedLen = head.length + marker.length + tail.length
    if (combinedLen <= limit) {
      return {
        text: `${head}${marker}${tail}`,
        truncated: true,
        omittedChars: omitted,
        originalLength: text.length,
        headChars: head.length,
        tailChars: tail.length,
      }
    }
    budget = Math.max(3, limit - marker.length)
  }

  const finalHead = sliceHeadSafe(text, Math.floor(budget / 3))
  const finalTail = sliceTailSafe(text, budget - finalHead.length)
  const finalOmitted = Math.max(
    1,
    text.length - finalHead.length - finalTail.length,
  )
  const finalMarker = formatOmittedMarker(finalOmitted)
  return {
    text: `${finalHead}${finalMarker}${finalTail}`,
    truncated: true,
    omittedChars: finalOmitted,
    originalLength: text.length,
    headChars: finalHead.length,
    tailChars: finalTail.length,
  }
}
