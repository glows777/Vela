/**
 * Holds back an unfinished line-start Markdown fence opener at the very end of
 * a live streaming tail so react-markdown never renders raw backticks/tildes
 * or an empty partial code block before the header newline arrives, and holds
 * back an incomplete closing-fence prefix inside an already open fence so the
 * closing delimiter never flashes as raw code text.
 */

export const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
export const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

const PARTIAL_OPENER_RE = /^ {0,3}(?:`{1,2}|~{1,2})$/
const CLOSE_PREFIX_RE = /^ {0,3}(`+|~+)[ \t]*$/

type FenceState = { char: '`' | '~'; len: number } | null

function isOpeningFence(match: RegExpExecArray): boolean {
  return match[1]![0] !== '`' || !(match[2] ?? '').includes('`')
}

function advanceFence(fence: FenceState, line: string): FenceState {
  if (fence) {
    const close = FENCE_CLOSE_RE.exec(line)
    return close && close[1]![0] === fence.char && close[1]!.length >= fence.len
      ? null
      : fence
  }
  const open = FENCE_OPEN_RE.exec(line)
  return open && isOpeningFence(open)
    ? { char: open[1]![0] as '`' | '~', len: open[1]!.length }
    : null
}

/** A partial closing-fence prefix inside an open fence: same char, shorter than opener. */
function isPartialClose(fence: FenceState, line: string): boolean {
  if (!fence) return false
  const close = CLOSE_PREFIX_RE.exec(line)
  return Boolean(
    close && close[1]![0] === fence.char && close[1]!.length < fence.len,
  )
}

export function holdbackIncompleteFenceTail(text: string): string {
  const lines = text.split('\n')
  const lastLine = lines.pop() ?? ''
  const lastContent = lastLine.endsWith('\r') ? lastLine.slice(0, -1) : lastLine
  let fence: FenceState = null
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    fence = advanceFence(fence, line)
  }
  if (fence) {
    return isPartialClose(fence, lastContent)
      ? text.slice(0, text.length - lastLine.length)
      : text
  }
  const open = FENCE_OPEN_RE.exec(lastContent)
  const pending = open
    ? isOpeningFence(open)
    : PARTIAL_OPENER_RE.test(lastContent)
  if (!pending) return text
  // Drop the whole partial line (including its leading indentation and any CR),
  // which is a whitespace-only or partial-fence tail and never visible content.
  return text.slice(0, text.length - lastLine.length)
}
