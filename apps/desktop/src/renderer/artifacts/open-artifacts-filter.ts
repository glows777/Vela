/**
 * Pure Open Artifacts internal sub-file exclusion helpers for session artifact discovery.
 * Prevents Open Artifacts internal fragments (such as `slides/cover.html`, `artboards/*.html`,
 * or `_comments`/`history` files) from being duplicated as unstyled raw workspace HTML cards.
 */

const OPEN_ARTIFACTS_MANIFEST_SUFFIXES = [
  '/.artifact.json',
  '/project/deck.json',
  '/project/canvas.json',
  '/project/design-system.json',
  '/doc/doc.json',
  '/sheet/sheet.json',
  '/db/dash/meta.json',
  '/db/film/meta.json',
  '/db/board/meta.json',
  '/project/deck.css',
] as const

const OPEN_ARTIFACTS_INTERNAL_DIR_RE =
  /(?:^|\/)(?:_comments|_agent|_blobs|history)\//i
const OPEN_ARTIFACTS_FRAGMENT_PATH_RE =
  /(?:^|\/)project\/(?:slides|artboards)\/[^/]+\.html?$/i

function normalizePosixPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/\/+/g, '/').trim()
}

/** Infers the workspace-relative Open Artifacts root from any known manifest path. */
export function inferOpenArtifactsRootFromManifest(
  relPath: string,
): string | null {
  const clean = normalizePosixPath(relPath).replace(/^\/+|\/+$/g, '')
  if (!clean) return null
  for (const suffix of OPEN_ARTIFACTS_MANIFEST_SUFFIXES) {
    if (clean.endsWith(suffix)) {
      const root = clean.slice(0, clean.length - suffix.length)
      if (root) return root
    }
  }
  return null
}

function isStandaloneHtmlDocument(content: string): boolean {
  return /<!doctype\s+html\b|<html\b/i.test(content)
}

/**
 * Returns true when `relPath` is an internal sub-file inside an Open Artifacts
 * folder (by daemon-reported `root`, detected manifest root, internal metadata
 * directory, or bare HTML slide/artboard fragment).
 */
export function isExcludedOpenArtifactsSubfile(
  relPath: string,
  excludedRoots: readonly string[],
  inlineContent?: string,
): boolean {
  if (OPEN_ARTIFACTS_INTERNAL_DIR_RE.test(relPath)) return true
  for (const root of excludedRoots) {
    if (relPath === root || relPath.startsWith(`${root}/`)) return true
  }
  if (
    OPEN_ARTIFACTS_FRAGMENT_PATH_RE.test(relPath) &&
    inlineContent &&
    !isStandaloneHtmlDocument(inlineContent)
  ) {
    return true
  }
  return false
}
