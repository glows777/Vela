/**
 * Strict sanitizer for base64-encoded PNG app icons attached to
 * `ScreenWindowSummary.icon`. Prevents untrusted strings, SVGs, or oversized
 * buffers from reaching `<img src>` even under strict CSP.
 */

const PNG_MAGIC_BYTES = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
] as const
const MAX_WINDOW_ICON_PNG_BYTES = 16 * 1024
const MAX_WINDOW_ICON_BASE64_CHARS =
  Math.ceil(MAX_WINDOW_ICON_PNG_BYTES / 3) * 4
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Validates that `iconBase64` is a compact, well-formed standard base64 PNG
 * (`\x89PNG\r\n\x1a\n`, <= 16 KiB decoded) and returns a safe
 * `data:image/png;base64,...` URL, or `null` when invalid or absent.
 */
export function toSafeWindowIconDataUrl(
  iconBase64: string | undefined,
): string | null {
  if (
    typeof iconBase64 !== 'string' ||
    iconBase64.length < 12 ||
    iconBase64.length > MAX_WINDOW_ICON_BASE64_CHARS ||
    iconBase64.length % 4 !== 0 ||
    !STRICT_BASE64_RE.test(iconBase64)
  ) {
    return null
  }
  let decoded: string
  try {
    decoded = atob(iconBase64)
  } catch {
    return null
  }
  if (
    decoded.length < PNG_MAGIC_BYTES.length ||
    decoded.length > MAX_WINDOW_ICON_PNG_BYTES
  ) {
    return null
  }
  for (let i = 0; i < PNG_MAGIC_BYTES.length; i++) {
    if (decoded.charCodeAt(i) !== PNG_MAGIC_BYTES[i]) {
      return null
    }
  }
  return `data:image/png;base64,${iconBase64}`
}
