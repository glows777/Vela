/**
 * Pure Open Artifacts internal sub-file exclusion helpers for session artifact discovery.
 * Prevents Open Artifacts internal fragments (such as `slides/cover.html`, `artboards/*.html`,
 * or files inside an Open Artifacts folder) from being duplicated as unstyled raw HTML cards
 * without ever suppressing ordinary repository deliverables (such as `history/timeline.html`).
 */

import type { Message } from '../../shared/bridge.ts'
import {
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsArtifactCard,
  type OpenArtifactsNativeBinding,
} from '../../shared/open-artifacts.ts'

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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripTrailingSlashes(raw: string): string {
  const normalized = normalizePosixPath(raw)
  if (!normalized || normalized === '/') return normalized
  return normalized.replace(/\/+$/, '')
}

function relativeRootUnderCwd(
  root: string | null | undefined,
  workspaceCwd: string | undefined,
): string | null {
  if (!root || !workspaceCwd) return null
  const normRoot = stripTrailingSlashes(root)
  const normCwd = stripTrailingSlashes(workspaceCwd)
  if (!normRoot || !normCwd || normCwd === '/') return null
  if (!normRoot.startsWith(`${normCwd}/`)) return null
  const rel = normRoot.slice(normCwd.length + 1)
  return rel.length > 0 ? rel : null
}

function collectMessageSearchTexts(message: Message): string[] {
  const texts: string[] = []
  if (message.text) texts.push(message.text)
  for (const block of message.blocks ?? []) {
    if (block.type === 'text' && block.text) texts.push(block.text)
  }
  for (const tool of message.tools ?? []) {
    collectToolSearchTexts(tool, texts)
  }
  const maybeParts = (message as { parts?: readonly Message[] }).parts
  if (Array.isArray(maybeParts)) {
    for (const part of maybeParts) {
      if (part.text) texts.push(part.text)
      for (const tool of part.tools ?? []) {
        collectToolSearchTexts(tool, texts)
      }
    }
  }
  return texts
}

function collectToolSearchTexts(
  tool: NonNullable<Message['tools']>[number],
  out: string[],
): void {
  if (typeof tool.input === 'string') {
    out.push(tool.input)
  } else if (tool.input && typeof tool.input === 'object') {
    try {
      out.push(JSON.stringify(tool.input))
    } catch {
      // Ignore unserializable inputs.
    }
  }
  if (typeof tool.output === 'string' && tool.output) {
    out.push(tool.output)
  }
}

function containsPathReference(text: string, targetPath: string): boolean {
  const normalizedText = text.replaceAll('\\', '/')
  let idx = normalizedText.indexOf(targetPath)
  while (idx !== -1) {
    const before = idx > 0 ? normalizedText[idx - 1]! : ''
    const after = normalizedText[idx + targetPath.length] ?? ''
    const dotSlashBefore =
      !targetPath.startsWith('/') &&
      idx >= 2 &&
      normalizedText.slice(idx - 2, idx) === './' &&
      (idx === 2 || /[\s"'`([{:;=]/.test(normalizedText[idx - 3]!))
    const okBefore = idx === 0 || /[\s"'`([{:;=]/.test(before) || dotSlashBefore
    const okAfter =
      after === '' || after === '/' || /[\s"'`),\]}:;!?]/.test(after)
    if (okBefore && okAfter) return true
    idx = normalizedText.indexOf(targetPath, idx + 1)
  }
  return false
}

/**
 * Finds the latest assistant message in `messages` that explicitly references
 * an Open Artifacts card by its `open-artifacts://artifact/<id>` URL, its
 * `/a/<id>` shell path, or its filesystem `root` (absolute or workspace-relative).
 * Returns `null` when no message in the session mentions the artifact.
 */
export function findOpenArtifactAnchorMessageId(
  messages: readonly Message[],
  card: Pick<OpenArtifactsArtifactCard, 'id' | 'url' | 'root'>,
  workspaceCwd?: string,
): string | null {
  const id = card.id.trim()
  const url = card.url.trim()
  const urlRe = url ? new RegExp(`${escapeRegex(url)}(?![a-zA-Z0-9_-])`) : null
  const viewPathRe = id
    ? new RegExp(`/a/${escapeRegex(id)}(?![a-zA-Z0-9_-])`)
    : null
  const absRoot = card.root ? stripTrailingSlashes(card.root) : null
  const relRoot = relativeRootUnderCwd(card.root, workspaceCwd)

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'assistant') continue
    const texts = collectMessageSearchTexts(message)
    for (const text of texts) {
      if (urlRe?.test(text)) return message.id
      if (viewPathRe?.test(text)) return message.id
      if (absRoot && absRoot !== '/' && containsPathReference(text, absRoot)) {
        return message.id
      }
      if (relRoot && containsPathReference(text, relRoot)) {
        return message.id
      }
    }
  }
  return null
}

/** Applies a live Open Artifacts report into the sorted renderer card list while preserving `ownerHarness`. */
export function applyOpenArtifactsReportToCards(
  cards: readonly OpenArtifactsArtifactCard[],
  report: Extract<
    import('../../shared/open-artifacts.ts').OpenArtifactsEvent,
    { type: 'artifact' }
  >['report'],
): OpenArtifactsArtifactCard[] {
  if (report.change === 'removed') {
    return cards.filter(
      (item) =>
        item.id !== report.artifact.id && item.url !== report.artifact.url,
    )
  }
  const nextCard: OpenArtifactsArtifactCard = {
    ...report.artifact,
    ...(report.ownerHarness !== undefined
      ? { ownerHarness: report.ownerHarness }
      : {}),
    session: report.session,
    workspace: report.workspace,
    ...(report.author ? { author: report.author } : {}),
    ...(report.paths ? { paths: [...report.paths] } : {}),
  }
  const filtered = cards.filter(
    (item) => item.id !== nextCard.id && item.url !== nextCard.url,
  )
  filtered.push(nextCard)
  return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * Strictly matches Open Artifacts cards owned by this exact session:
 * either Vela/Herdr session (`oaSessionKey`) or the Herdr terminal's bound
 * native engine session (`nativeBinding`). Never matches by workspace/cwd
 * path prefix so ancestor directories (such as `~`) or sibling sessions in
 * the same repo cannot leak unrelated artifacts across chats.
 */
export function matchesOpenArtifactsSessionFilter(
  card: OpenArtifactsArtifactCard,
  oaSessionKey?: string,
  nativeBinding?: OpenArtifactsNativeBinding,
): boolean {
  if (!card.session) return false
  if (
    oaSessionKey &&
    card.session === oaSessionKey &&
    (!card.ownerHarness || card.ownerHarness === OPEN_ARTIFACTS_HARNESS_NAME)
  ) {
    return true
  }
  if (
    nativeBinding &&
    card.session === nativeBinding.sessionId &&
    card.ownerHarness === nativeBinding.harness
  ) {
    return true
  }
  return false
}

export type ResolvedSessionOpenArtifact = {
  card: OpenArtifactsArtifactCard
  anchorMessageId: string | null
}

/**
 * Resolves the Open Artifacts cards that truly belong to a session:
 * - Session-owned cards match strictly by `(ownerHarness, session)`.
 * - Unowned cards (`owner.session == null`) are included ONLY when an assistant
 *   message or tool call in this session explicitly references the artifact.
 */
export function resolveSessionOpenArtifacts(
  messages: readonly Message[],
  options: {
    openArtifacts?: readonly OpenArtifactsArtifactCard[]
    openArtifactsSessionKey?: string
    openArtifactsNativeBinding?: OpenArtifactsNativeBinding
    workspaceCwd?: string
  },
): ResolvedSessionOpenArtifact[] {
  if (!options.openArtifacts?.length) return []
  const enforceOwnership = Boolean(
    options.openArtifactsSessionKey || options.openArtifactsNativeBinding,
  )
  const resolved: ResolvedSessionOpenArtifact[] = []
  for (const card of options.openArtifacts) {
    const owned = enforceOwnership
      ? matchesOpenArtifactsSessionFilter(
          card,
          options.openArtifactsSessionKey,
          options.openArtifactsNativeBinding,
        )
      : Boolean(card.session)
    const anchorMessageId = findOpenArtifactAnchorMessageId(
      messages,
      card,
      options.workspaceCwd,
    )
    if (!owned && (card.session || !anchorMessageId)) continue
    resolved.push({ card, anchorMessageId })
  }
  return resolved
}
