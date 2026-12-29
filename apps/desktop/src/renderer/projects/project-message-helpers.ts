/**
 * Pure helpers for Vela Projects v3 Message Log rendering:
 * - Host-canonical display segment projection (`Markdown` + Intelligent UI MDX
 *   + clickable `[[thread:<id>]]` pills + inline Proposals / P2P cards)
 * - Safe `attached_outputs` resolution (`artifact`, `file`, `url`)
 * - Subscription URL formatting
 */

import type { DesktopBridge } from '../../shared/bridge.ts'
import { projectMarkdownDisplaySegments } from '../../shared/display-projection/projector.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import type {
  LibraryFileCategory,
  LibraryNode,
  ProjectAttachedOutput,
  ProjectMessage,
} from '../../shared/projects.ts'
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

function inferFileCategory(name: string): LibraryFileCategory {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'json') return 'json'
  if (
    ext === 'png' ||
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'gif' ||
    ext === 'webp' ||
    ext === 'svg' ||
    ext === 'avif'
  ) {
    return 'image'
  }
  if (
    [
      'ts',
      'tsx',
      'js',
      'jsx',
      'py',
      'rs',
      'go',
      'swift',
      'sh',
      'css',
      'html',
      'sql',
      'yaml',
      'yml',
      'toml',
    ].includes(ext)
  ) {
    return 'code'
  }
  return 'other'
}

function normalizeSafeLibraryRelativePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null
  let rel = trimmed
  const libMarker = '/library/'
  const markerIdx = trimmed.lastIndexOf(libMarker)
  if (markerIdx >= 0) {
    rel = trimmed.slice(markerIdx + libMarker.length)
  } else {
    rel = trimmed.replace(/^\.\/+/, '').replace(/^library\//, '')
  }
  rel = rel.replace(/^\/+/, '')
  if (!rel) return null
  const segments = rel.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  return segments.join('/')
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
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    const combined = `${parsed.host}${path}`
    const display =
      combined.length > 48 ? `${combined.slice(0, 45)}…` : combined
    return { href: parsed.href, display }
  } catch {
    return null
  }
}

function isLocalHostFilePath(raw: string): boolean {
  const trimmed = raw.trim()
  return /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(trimmed)
}

export function formatSubscriptionUrlLabel(url: string): string {
  const parsed = parseSafeHttpUrl(url)
  if (!parsed) return url.length > 32 ? `${url.slice(0, 29)}…` : url
  return parsed.display.length > 30
    ? `${parsed.display.slice(0, 27)}…`
    : parsed.display
}

export function projectMessageDisplaySegments(
  message: Pick<ProjectMessage, 'id' | 'content'>,
): readonly CanonicalDisplaySegment[] {
  return projectMarkdownDisplaySegments(message.content, {
    baseId: `proj-msg:${message.id}`,
    streaming: false,
  }).displaySegments
}

export function collectProjectMessagesInlineCardIds(
  messages: readonly ProjectMessage[],
): InlineCardIdSets {
  const turns = messages
    .filter((m) => m.author.kind !== 'human')
    .map((m) => ({ displaySegments: projectMessageDisplaySegments(m) }))
  return collectInlineCardIds(turns)
}

function hasUnsafeFilePathSegments(raw: string): boolean {
  if (!raw || raw.includes('\0')) return true
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)
}

export async function openAttachedOutput(
  output: ProjectAttachedOutput,
  options: {
    sourceThreadId?: string
    invalidUrlMessage: string
    invalidPathMessage?: string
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
    if (isLocalHostFilePath(output.pathOrUrl)) {
      const bridge = getDesktopBridge()
      if (bridge?.revealPath) {
        try {
          await bridge.revealPath(output.pathOrUrl.trim())
          return null
        } catch (cause) {
          return errorMessage(cause)
        }
      }
    }
    return null
  }

  if (output.kind === 'url') {
    const parsed = parseSafeHttpUrl(output.pathOrUrl)
    if (!parsed) return options.invalidUrlMessage
    try {
      const bridge = getDesktopBridge()
      if (bridge?.openMessageLink) {
        await bridge.openMessageLink(parsed.href)
      }
      return null
    } catch (cause) {
      return errorMessage(cause)
    }
  }

  const target = output.pathOrUrl.trim()
  if (!target || hasUnsafeFilePathSegments(target)) return badPath
  if (!isLocalHostFilePath(target) && options.onOpenArtifact) {
    if (!buildLibraryNodeForAttachedArtifact(output, options.sourceThreadId)) {
      return badPath
    }
    options.onOpenArtifact(output, options.sourceThreadId)
    return null
  }
  try {
    const bridge = getDesktopBridge()
    if (bridge?.revealPath) {
      await bridge.revealPath(target)
    }
    return null
  } catch (cause) {
    return errorMessage(cause)
  }
}
