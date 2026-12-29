/**
 * Prevents multi-line or non-command `!` / `$` chat messages from being hijacked
 * as bash commands by CLI agents (`claude`, `codex`, `pi`, `omp`).
 *
 * Single-line shell commands (`!git status`, `!!npm test`, `!./run.sh`, `$ 1+1`)
 * pass through unchanged. Multi-line `!` / `$ ` messages or non-command `!766` /
 * `!重要` messages are prefixed with `PLAIN_MARK` (`\u200b`) on the wire and
 * stripped back out when normalizing transcripts for display.
 */

export const PLAIN_MARK = '\u200b'

const SHELL_COMMAND_STARTERS = '_./~$({["\'`\\'

function beginsShellCommand(s: string): boolean {
  if (!s) return false
  const c = s[0]!
  return (
    (c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    SHELL_COMMAND_STARTERS.includes(c)
  )
}

function wouldHijackAsShellCommand(trimmedStart: string): boolean {
  const oneLine = !/[\r\n]/.test(trimmedStart.trimEnd())
  if (trimmedStart.startsWith('!')) {
    const afterFirst = trimmedStart.slice(1)
    const rest = afterFirst.startsWith('!') ? afterFirst.slice(1) : afterFirst
    return !oneLine || !beginsShellCommand(rest.replace(/^[ \t]+/, ''))
  }
  if (trimmedStart.startsWith('$')) {
    const afterFirst = trimmedStart.slice(1)
    const rest = afterFirst.startsWith('$') ? afterFirst.slice(1) : afterFirst
    return !oneLine && (rest === '' || /^[ \t\r\n]/.test(rest))
  }
  return false
}

/**
 * Prefixes `PLAIN_MARK` when `text` starts with `!` or `$` in a form that CLI
 * agents would otherwise execute as a shell/code cell instead of a user prompt.
 * Idempotent (`plainPrompt(plainPrompt(x)) === plainPrompt(x)`).
 */
export function plainPrompt(text: string): string {
  const trimmedStart = text.trimStart()
  if (!trimmedStart || !wouldHijackAsShellCommand(trimmedStart)) {
    return text
  }
  return `${PLAIN_MARK}${trimmedStart}`
}

/**
 * Strips a leading `PLAIN_MARK` placed before `!` or `$` by `plainPrompt` so
 * user chat bubbles, titles, and previews show the exact text typed by the user.
 */
export function stripPlainMark(text: string): string {
  if (!text.includes(PLAIN_MARK)) return text
  const trimmedStart = text.trimStart()
  if (!trimmedStart.startsWith(PLAIN_MARK)) return text
  const rest = trimmedStart.slice(PLAIN_MARK.length)
  if (rest.startsWith('!') || rest.startsWith('$')) {
    return rest
  }
  return text
}
