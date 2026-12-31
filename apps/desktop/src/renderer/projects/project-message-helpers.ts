/**
 * Pure helpers for Vela Projects v3 Message Log rendering, safe
 * `attached_outputs` resolution, fallback terminal construction, and URL checks.
 */

import type { DesktopBridge } from '../../shared/bridge.ts'
import { projectMarkdownDisplaySegments } from '../../shared/display-projection/projector.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  type LibraryFileCategory,
  type LibraryNode,
  normalizeSafeLibraryRelativePath,
  type ProjectAttachedOutput,
  type ProjectMessage,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  detectProjectLibraryPreviewKind,
  type ProjectLinkedFolderScope,
  resolveProjectLibraryPathFromHostPath,
} from '../artifacts/project-message-artifacts.ts'
import { canRenderDisplaySegments } from '../components/display-segments-view.tsx'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import {
  collectInlineCardIds,
  type InlineCardIdSets,
} from './project-inline-context.tsx'

export function getDesktopBridge(): DesktopBridge | undefined {
  if (typeof window !== 'undefined' && window.vela) return window.vela
  return vela
}

const IMAGE_EXT_RE = /^(?:png|jpe?g|gif|webp|svg|avif)$/
const CODE_EXT_RE = /^(?:tsx?|jsx?|py|rs|go|swift|sh|css|html|sql|ya?ml|toml)$/

function inferFileCategory(name: string): LibraryFileCategory {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'json') return 'json'
  if (IMAGE_EXT_RE.test(ext)) return 'image'
  if (CODE_EXT_RE.test(ext)) return 'code'
  return 'other'
}

const SAFE_GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

/** Builds a synthetic finished `HerdrTerminal` shell for offline/cleaned or inactive thread rendering. */
export function buildFallbackThreadTerminal(
  thread: Pick<
    ProjectThreadRef,
    | 'terminalAddress'
    | 'machine'
    | 'title'
    | 'worktreePath'
    | 'cwd'
    | 'engine'
    | 'createdAt'
  >,
): HerdrTerminal {
  return {
    address: thread.terminalAddress,
    machine: thread.machine,
    name: thread.title,
    title: thread.title,
    cwd: thread.worktreePath ?? thread.cwd ?? '',
    argv: [thread.engine],
    state: 'finished',
    created_ms: thread.createdAt,
    finished_ms: null,
    pid: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: null,
    parent: null,
    labels: {},
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: '',
    engine: thread.engine,
  }
}

/** Validates `owner/repo` and positive integer PR number before building a GitHub PR URL. */
export function buildSafePrUrl(repo: string, prNumber: number): string | null {
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null
  const trimmed = repo.trim()
  if (!SAFE_GITHUB_REPO_RE.test(trimmed)) return null
  const [owner, name] = trimmed.split('/')
  if (
    !owner ||
    !name ||
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..'
  ) {
    return null
  }
  return `https://github.com/${owner}/${name}/pull/${prNumber}`
}

/** Normalizes an `artifact` attached output into a `LibraryNode` for `LibraryPreviewDialog`. */
export function buildLibraryNodeForAttachedArtifact(
  output: ProjectAttachedOutput,
  sourceThreadId?: string,
): LibraryNode | null {
  const rel = normalizeSafeLibraryRelativePath(output.pathOrUrl)
  if (!rel) return null
  const name = rel.split('/').pop() || output.label.trim() || 'artifact'
  return {
    path: rel,
    name,
    kind: 'file',
    sizeBytes: 0,
    updatedAt: Date.now(),
    fileCategory: inferFileCategory(name),
    ...(sourceThreadId ? { sourceThreadId } : {}),
    ...(output.description ? { description: output.description } : {}),
  }
}

/** Strictly allows only `http:` and `https:` URLs to prevent unsafe URI execution. */
export function parseSafeHttpUrl(
  raw: string,
): { href: string; display: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const combined = `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
    const display =
      combined.length > 48 ? `${combined.slice(0, 45)}…` : combined
    return { href: parsed.href, display }
  } catch {
    return null
  }
}

function isLocalHostFilePath(raw: string): boolean {
  return /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(raw.trim())
}

export function formatSubscriptionUrlLabel(url: string): string {
  const parsed = parseSafeHttpUrl(url)
  if (!parsed) return url.length > 32 ? `${url.slice(0, 29)}…` : url
  return parsed.display.length > 30
    ? `${parsed.display.slice(0, 27)}…`
    : parsed.display
}

export function projectMessageDisplaySegments(
  message: Pick<ProjectMessage, 'id' | 'content' | 'displaySegments'>,
): readonly CanonicalDisplaySegment[] {
  if (
    message.displaySegments !== undefined &&
    (message.displaySegments.length === 0 ||
      canRenderDisplaySegments(message.displaySegments))
  ) {
    return message.displaySegments
  }
  return projectMarkdownDisplaySegments(message.content, {
    baseId: `proj-msg:${message.id}`,
    streaming: false,
    maxInlineSourceBytes: Number.MAX_SAFE_INTEGER,
  }).displaySegments
}

export function collectProjectMessagesInlineCardIds(
  messages: readonly ProjectMessage[],
): InlineCardIdSets {
  return collectInlineCardIds(
    messages
      .filter((m) => m.author.kind !== 'human')
      .map((m) => ({ displaySegments: projectMessageDisplaySegments(m) })),
  )
}

async function revealLocalPath(target: string): Promise<string | null> {
  try {
    await getDesktopBridge()?.revealPath?.(target)
    return null
  } catch (cause) {
    return errorMessage(cause)
  }
}

export async function openAttachedOutput(
  output: ProjectAttachedOutput,
  options: {
    sourceThreadId?: string
    isRemote?: boolean
    linkedFolders?: readonly ProjectLinkedFolderScope[]
    libraryRootPath?: string
    invalidUrlMessage: string
    invalidPathMessage?: string
    remoteFileUnavailableMessage?: string
    onOpenArtifact?: (
      output: ProjectAttachedOutput,
      sourceThreadId?: string,
    ) => void
  },
): Promise<string | null> {
  const badPath = options.invalidPathMessage ?? options.invalidUrlMessage
  if (output.kind === 'artifact') {
    if (!buildLibraryNodeForAttachedArtifact(output, options.sourceThreadId)) {
      return badPath
    }
    if (options.onOpenArtifact) {
      options.onOpenArtifact(output, options.sourceThreadId)
      return null
    }
    if (
      !options.isRemote &&
      isLocalHostFilePath(output.pathOrUrl) &&
      getDesktopBridge()?.revealPath
    ) {
      return revealLocalPath(output.pathOrUrl.trim())
    }
    return options.isRemote
      ? (options.remoteFileUnavailableMessage ?? badPath)
      : null
  }

  if (output.kind === 'url') {
    const parsed = parseSafeHttpUrl(output.pathOrUrl)
    if (!parsed) return options.invalidUrlMessage
    try {
      await getDesktopBridge()?.openMessageLink?.(parsed.href)
      return null
    } catch (cause) {
      return errorMessage(cause)
    }
  }

  const target = output.pathOrUrl.trim()
  if (
    !target ||
    target.includes('\0') ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(target)
  ) {
    return badPath
  }
  if (!isLocalHostFilePath(target) && options.onOpenArtifact) {
    if (!buildLibraryNodeForAttachedArtifact(output, options.sourceThreadId)) {
      return badPath
    }
    options.onOpenArtifact(output, options.sourceThreadId)
    return null
  }
  if (
    options.onOpenArtifact &&
    (options.linkedFolders?.length || options.libraryRootPath)
  ) {
    const resolved = resolveProjectLibraryPathFromHostPath(target, {
      linkedFolders: options.linkedFolders,
      libraryRootPath: options.libraryRootPath,
    })
    if (resolved && detectProjectLibraryPreviewKind(resolved.libraryPath)) {
      options.onOpenArtifact(
        { ...output, pathOrUrl: resolved.libraryPath },
        options.sourceThreadId,
      )
      return null
    }
  }
  if (options.isRemote) return options.remoteFileUnavailableMessage ?? badPath
  return revealLocalPath(target)
}

/** Extracts a calm single-line plain preview from a collapsed inter-agent relay message. */
export function extractRelaySnippet(content: string): string {
  for (const raw of content.split(/\r?\n/)) {
    const cleaned = raw
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*[-*+]\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/\[\[thread:[^\]|]+(?:\|([^\]]+))?\]\]/g, (_, label) =>
        label ? String(label).trim() : '',
      )
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) {
      return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned
    }
  }
  return ''
}
