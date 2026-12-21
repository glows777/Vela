/**
 * Pure Open Artifacts internal sub-file exclusion helpers for session artifact discovery.
 * Prevents Open Artifacts internal fragments (such as `slides/cover.html`, `artboards/*.html`,
 * or files inside an Open Artifacts folder) from being duplicated as unstyled raw HTML cards
 * without ever suppressing ordinary repository deliverables (such as `history/timeline.html`).
 */

/** Unambiguous Open Artifacts manifest markers that never collide with ordinary repos. */
const UNAMBIGUOUS_OA_MANIFEST_SUFFIXES = [
  '/.artifact.json',
  '/db/dash/meta.json',
  '/db/film/meta.json',
  '/db/board/meta.json',
] as const

/** Type manifest markers that require corroborating Open Artifacts evidence in the session. */
const CORROBORATED_OA_MANIFEST_SUFFIXES = [
  '/project/deck.json',
  '/project/deck.css',
  '/project/canvas.json',
  '/project/design-system.json',
  '/doc/doc.json',
  '/sheet/sheet.json',
] as const

const OPEN_ARTIFACTS_FRAGMENT_PATH_RE =
  /(?:^|\/)project\/(?:slides|artboards)\/[^/]+\.html?$/i

const OPEN_ARTIFACTS_SESSION_SIGNAL_RE =
  /\bopen-artifacts:\/\/|\/a\/art_[a-z0-9]+|open-artifacts\.mjs\b/i

function normalizePosixPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/\/+/g, '/').trim()
}

function rootFromSuffixes(
  cleanPath: string,
  suffixes: readonly string[],
): string | null {
  for (const suffix of suffixes) {
    if (cleanPath.endsWith(suffix)) {
      const root = cleanPath.slice(0, cleanPath.length - suffix.length)
      if (root) return root
    }
  }
  return null
}

/** True when a session's assistant messages or tool inputs reference Open Artifacts. */
export function hasOpenArtifactsSessionSignal(
  texts: readonly string[],
): boolean {
  return texts.some((text) => OPEN_ARTIFACTS_SESSION_SIGNAL_RE.test(text))
}

/**
 * Infers the workspace-relative Open Artifacts root from a manifest path.
 * Generic filenames (`project/design-system.json`, `doc/doc.json`, `project/deck.css`, etc.)
 * are only treated as Open Artifacts roots when `corroborated` is true (the session has
 * Open Artifacts cards, an explicit Open Artifacts link/CLI reference, or a sibling bare
 * slide/artboard HTML fragment).
 */
export function inferOpenArtifactsRootFromManifest(
  relPath: string,
  corroborated = false,
): string | null {
  const clean = normalizePosixPath(relPath).replace(/^\/+|\/+$/g, '')
  if (!clean) return null
  const direct = rootFromSuffixes(clean, UNAMBIGUOUS_OA_MANIFEST_SUFFIXES)
  if (direct) return direct
  if (!corroborated) return null
  return rootFromSuffixes(clean, CORROBORATED_OA_MANIFEST_SUFFIXES)
}

function isStandaloneHtmlDocument(content: string): boolean {
  return /<!doctype\s+html\b|<html\b/i.test(content)
}

/** True when `relPath` + `inlineContent` is a bare non-document slide/artboard HTML fragment. */
export function isBareOpenArtifactsHtmlFragment(
  relPath: string,
  inlineContent?: string,
): boolean {
  return Boolean(
    OPEN_ARTIFACTS_FRAGMENT_PATH_RE.test(relPath) &&
      inlineContent &&
      !isStandaloneHtmlDocument(inlineContent),
  )
}

/**
 * Returns true when `relPath` is an internal sub-file inside an identified Open Artifacts
 * folder (by daemon-reported `root` or inferred manifest root) or a bare non-document
 * slide/artboard HTML fragment. Ordinary workspace paths such as `history/timeline.html`
 * outside identified Open Artifacts roots are never suppressed.
 */
export function isExcludedOpenArtifactsSubfile(
  relPath: string,
  excludedRoots: readonly string[],
  inlineContent?: string,
): boolean {
  for (const root of excludedRoots) {
    if (relPath === root || relPath.startsWith(`${root}/`)) return true
  }
  return isBareOpenArtifactsHtmlFragment(relPath, inlineContent)
}
