/**
 * Strict activation and URL protocol guard for embedded xterm `WebLinksAddon`.
 * Requires `⌘+Click` on macOS (`Ctrl+Click` elsewhere) and allows only `http:` / `https:`.
 */

export type TerminalLinkMouseEventLike = {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  preventDefault?: () => void
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Validates that a terminal link is a well-formed `http:` or `https:` URL. */
export function parseSafeTerminalLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || hasAsciiControlChar(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  if (!parsed.hostname) return null
  return parsed.href
}

/** Returns true only when the expected platform activation modifier is held alone. */
export function isTerminalLinkActivationEvent(
  event: TerminalLinkMouseEventLike,
  isMac: boolean,
): boolean {
  if (event.altKey || event.shiftKey) return false
  return isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey
}

/** Creates an xterm `WebLinksAddon` handler enforcing modifier activation and protocol allowlist. */
export function createTerminalWebLinkHandler(options: {
  isMac: boolean
  openUrl: (url: string) => void | Promise<void>
  onOpenStart?: (url: string) => void
  onError?: (cause: unknown, url: string) => void
}): (event: TerminalLinkMouseEventLike, uri: string) => void {
  return (event, uri) => {
    if (!isTerminalLinkActivationEvent(event, options.isMac)) return
    const safeUrl = parseSafeTerminalLinkUrl(uri)
    if (!safeUrl) return
    event.preventDefault?.()
    options.onOpenStart?.(safeUrl)
    try {
      const pending = options.openUrl(safeUrl)
      if (pending && typeof pending.catch === 'function') {
        void pending.catch((cause: unknown) => {
          options.onError?.(cause, safeUrl)
        })
      }
    } catch (cause: unknown) {
      options.onError?.(cause, safeUrl)
    }
  }
}
