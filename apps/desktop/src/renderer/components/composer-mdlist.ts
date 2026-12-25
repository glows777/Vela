/**
 * Markdown list auto-continuation on `Shift+Enter` inside `<Composer />`.
 * Continues bullet (`- `, `* `, `+ `), ordered (`1. `, `1) `), and task
 * (`- [ ] `, `- [x] `) list items, or clears an empty marker line cleanly.
 */

const TASK_LINE_RE = /^([ \t]*)([-*+])[ \t]+\[[ xX]\][ \t]+(.*)$/
const ORDERED_LINE_RE = /^([ \t]*)(\d+)([.)])[ \t]+(.*)$/
const BULLET_LINE_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/

export type MarkdownListEnterResult = {
  text: string
  caret: number
}

/**
 * Computes the next draft text and caret offset when `Shift+Enter` is pressed
 * inside a Markdown list line, or `null` to fall back to default newline.
 */
export function continueMarkdownList(
  text: string,
  selStart: number,
  selEnd: number,
): MarkdownListEnterResult | null {
  if (selStart < 0 || selEnd < selStart || selEnd > text.length) return null

  let lineStart = selStart
  while (lineStart > 0 && text[lineStart - 1] !== '\n') {
    lineStart -= 1
  }
  let lineEnd = selEnd
  while (lineEnd < text.length && text[lineEnd] !== '\n') {
    lineEnd += 1
  }

  const before = text.slice(lineStart, selStart)
  const after = text.slice(selEnd, lineEnd)

  let nextPrefix = ''
  let body = ''
  const taskMatch = TASK_LINE_RE.exec(before)
  if (taskMatch) {
    nextPrefix = `${taskMatch[1]}${taskMatch[2]} [ ] `
    body = taskMatch[3] ?? ''
  } else {
    const orderedMatch = ORDERED_LINE_RE.exec(before)
    if (orderedMatch) {
      const n = Number.parseInt(orderedMatch[2]!, 10)
      if (!Number.isFinite(n)) return null
      nextPrefix = `${orderedMatch[1]}${n + 1}${orderedMatch[3]} `
      body = orderedMatch[4] ?? ''
    } else {
      const bulletMatch = BULLET_LINE_RE.exec(before)
      if (!bulletMatch) return null
      nextPrefix = `${bulletMatch[1]}${bulletMatch[2]} `
      body = bulletMatch[3] ?? ''
    }
  }

  // Pressing Shift+Enter on an empty list marker exits the list cleanly.
  if (selStart === selEnd && body.trim() === '' && after.trim() === '') {
    return {
      text: `${text.slice(0, lineStart)}${text.slice(lineEnd)}`,
      caret: lineStart,
    }
  }

  const insertion = `\n${nextPrefix}`
  return {
    text: `${text.slice(0, selStart)}${insertion}${text.slice(selEnd)}`,
    caret: selStart + insertion.length,
  }
}
