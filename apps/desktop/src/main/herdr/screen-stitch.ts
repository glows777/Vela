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
