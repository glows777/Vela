/**
 * Strict sanitizer for base64-encoded PNG app icons attached to
 * `ScreenWindowSummary.icon`. Prevents untrusted strings, SVGs, oversized
 * buffers, or high-dimension decompression bombs from reaching `<img src>`.
 */

const PNG_MAGIC_BYTES = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
] as const
const PNG_IHDR_BYTES = [0x49, 0x48, 0x44, 0x52] as const
const MIN_WINDOW_ICON_PNG_BYTES = 24
const MAX_WINDOW_ICON_PNG_BYTES = 16 * 1024
const MAX_WINDOW_ICON_DIMENSION = 256
const MIN_WINDOW_ICON_BASE64_CHARS = 32
const MAX_WINDOW_ICON_BASE64_CHARS =
  Math.ceil(MAX_WINDOW_ICON_PNG_BYTES / 3) * 4
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

function readUint32BE(decoded: string, offset: number): number {
  return (
    ((decoded.charCodeAt(offset) << 24) |
      (decoded.charCodeAt(offset + 1) << 16) |
      (decoded.charCodeAt(offset + 2) << 8) |
      decoded.charCodeAt(offset + 3)) >>>
    0
  )
}

/**
 * Validates that `iconBase64` is a compact, well-formed standard base64 PNG
 * (`\x89PNG\r\n\x1a\n`, valid `IHDR` chunk with `1 <= width, height <= 256`,
 * `24..16384` decoded bytes) and returns a safe `data:image/png;base64,...`
 * URL, or `null` when invalid or absent.
 */
export function toSafeWindowIconDataUrl(
  iconBase64: string | undefined,
): string | null {
  if (
    typeof iconBase64 !== 'string' ||
    iconBase64.length < MIN_WINDOW_ICON_BASE64_CHARS ||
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
    decoded.length < MIN_WINDOW_ICON_PNG_BYTES ||
    decoded.length > MAX_WINDOW_ICON_PNG_BYTES
  ) {
    return null
  }
  for (let i = 0; i < PNG_MAGIC_BYTES.length; i++) {
    if (decoded.charCodeAt(i) !== PNG_MAGIC_BYTES[i]) {
      return null
    }
  }
  for (let i = 0; i < PNG_IHDR_BYTES.length; i++) {
    if (decoded.charCodeAt(12 + i) !== PNG_IHDR_BYTES[i]) {
      return null
    }
  }
  const width = readUint32BE(decoded, 16)
  const height = readUint32BE(decoded, 20)
  if (
    width < 1 ||
    width > MAX_WINDOW_ICON_DIMENSION ||
    height < 1 ||
    height > MAX_WINDOW_ICON_DIMENSION
  ) {
    return null
  }
  return `data:image/png;base64,${iconBase64}`
}
