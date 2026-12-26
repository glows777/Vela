/**
 * Pure turn-level deliverable artifact extractors: Open Artifacts URLs,
 * SEP-1865 MCP Apps, and previewable Workspace / Office-ZIP files.
 *
 * Strictly Electron-free, DOM-free, and Node-free.
 */

import { detectPreviewableKind } from '../artifacts.ts'
import type { MessageToolCall } from '../bridge-messages.ts'
import { findCodeSpanEnd } from '../streaming-markdown-split.ts'
import {
  basenamePosix,
  boundInlineSource,
  measureSourceStats,
  titleFromMarkdown,
} from './artifact-classify.ts'
import type {
  CanonicalDisplayArtifactCard,
  CanonicalDisplayArtifactKind,
} from './types.ts'

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multiedit',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'filechange',
  'apply_patch',
  'create_file',
])

const WORKSPACE_ARTIFACT_EXTS = new Set([
  'html',
  'htm',
  'svg',
  'pdf',
  'xlsx',
  'docx',
  'pptx',
  'zip',
  'mmd',
  'mermaid',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
])

export const AGY_BRAIN_MD_RE = /(?:^|\/)brain\/[^/]+\/[^/]+\.md$/i
const AGY_BRAIN_SUFFIX_RE = /(?:^|\/)(brain\/[^/]+\/[^/]+\.md)$/i
const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:\/|$)/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in file paths
const UNSAFE_PATH_CHAR_RE = /[\x00-\x1f\x7f]/
const MAX_OPEN_ARTIFACT_CARDS_PER_SCAN = 64
const OA_LOOPBACK_HOST_RE = /(?:127\.0\.0\.1|localhost)(?::\d+)?$/i
const OA_WINDOW_BEFORE = 180
const OA_WINDOW_AFTER = 320
const PATCH_FILE_RE = /^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+)$/gm
const OA_FRAGMENT_PATH_RE =
  /(?:^|\/)project\/(?:slides|artboards)\/[^/]+\.html?$/i
const OA_MARKDOWN_LINK_RE =
  /\[([^\]]{1,120})\]\(((?:open-artifacts:\/\/artifact\/|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/a\/)([A-Za-z0-9_-]+)(?:[^)\s]*))\)/g
const OA_BARE_URL_RE =
  /((?:open-artifacts:\/\/artifact\/|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/a\/)([A-Za-z0-9_-]+))/g
const MCP_UI_URI_RE = /\b(ui:\/\/[A-Za-z0-9._~:/?#@!$&'()*+,;=-]+)/

export type ToolDeliverableCandidate = {
  rawPath: string
  inlineContent?: string
}

export function normalizePosixPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/\/+/g, '/').trim()
}

export function extensionOf(rawPath: string): string {
  const base = basenamePosix(rawPath)
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

function hasUnsafePathChars(posixPath: string): boolean {
  return UNSAFE_PATH_CHAR_RE.test(posixPath)
}

function hasDotTraversalSegment(posixPath: string): boolean {
  return posixPath.split('/').some((seg) => seg === '..' || seg === '.')
}

function toSafeAgyBrainRelativePath(normalized: string): string | null {
  if (!normalized || hasUnsafePathChars(normalized)) return null
  if (hasDotTraversalSegment(normalized)) return null
  const match = AGY_BRAIN_SUFFIX_RE.exec(normalized)
  return match?.[1] ?? null
}

export function toWorkspaceRelativePath(
  rawPath: string,
  workspaceCwd?: string,
): string | null {
  const normalized = normalizePosixPath(rawPath)
  if (!normalized || hasUnsafePathChars(normalized)) return null
  if (!normalized.startsWith('/')) {
    if (WINDOWS_DRIVE_RE.test(normalized)) return null
    const stripped = normalized.replace(/^\.\//, '')
    if (!stripped || hasDotTraversalSegment(stripped)) {
      return null
    }
    return stripped
  }
  if (!workspaceCwd) return null
  const cleanCwd = normalizePosixPath(workspaceCwd).replace(/\/+$/, '')
  if (!cleanCwd || hasUnsafePathChars(cleanCwd)) return null
  if (normalized.startsWith(`${cleanCwd}/`)) {
    const rel = normalized.slice(cleanCwd.length + 1)
    if (!rel || hasDotTraversalSegment(rel)) {
      return null
    }
    return rel
  }
  return null
}

export function isPreviewableWorkspaceDeliverable(rawPath: string): boolean {
  const normalized = normalizePosixPath(rawPath)
  if (AGY_BRAIN_MD_RE.test(normalized)) return true
  return WORKSPACE_ARTIFACT_EXTS.has(extensionOf(normalized))
}

export function formatMcpAppTitle(tool: string, resourceUri: string): string {
  const cleanTool = tool
    .replace(/^get[_-]/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()
  if (cleanTool.length > 0) {
    return cleanTool.replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
  }
  const stem = basenamePosix(resourceUri.replace(/^ui:\/\//i, '')).replace(
    /\.[a-z0-9]+$/i,
    '',
  )
  return stem ? stem.replace(/[_-]+/g, ' ') : 'Interactive App'
}

function extractToolInlineContent(
  rec: Record<string, unknown>,
): string | undefined {
  for (const key of ['Content', 'CodeContent', 'content', 'text']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim().length > 0) return val
  }
  return undefined
}

export function extractToolDeliverables(
  tool: MessageToolCall,
): ToolDeliverableCandidate[] {
  if (tool.status === 'error' || tool.isError) return []
  const lowerName = tool.name.trim().toLowerCase()
  if (!WRITE_TOOL_NAMES.has(lowerName)) return []

  const results: ToolDeliverableCandidate[] = []
  const input = tool.input

  if (typeof input === 'string') {
    if (lowerName === 'apply_patch') {
      PATCH_FILE_RE.lastIndex = 0
      let m = PATCH_FILE_RE.exec(input)
      while (m) {
        if (m[1]?.trim()) results.push({ rawPath: m[1].trim() })
        m = PATCH_FILE_RE.exec(input)
      }
    } else if (input.trim()) {
      results.push({ rawPath: input.trim() })
    }
    return results
  }

  if (typeof input !== 'object' || input === null) return []
  const rec = input as Record<string, unknown>

  if (Array.isArray(rec.changes)) {
    for (const item of rec.changes) {
      if (typeof item === 'object' && item !== null) {
        const pathVal = (item as Record<string, unknown>).path
        if (typeof pathVal === 'string' && pathVal.trim()) {
          results.push({ rawPath: pathVal.trim() })
        }
      }
    }
  }

  if (typeof rec.patch === 'string') {
    PATCH_FILE_RE.lastIndex = 0
    let m = PATCH_FILE_RE.exec(rec.patch)
    while (m) {
      if (m[1]?.trim()) results.push({ rawPath: m[1].trim() })
      m = PATCH_FILE_RE.exec(rec.patch)
    }
  }

  const inlineContent = extractToolInlineContent(rec)
  for (const key of [
    'file_path',
    'path',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'filePath',
  ]) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) {
      results.push({ rawPath: val.trim(), inlineContent })
      break
    }
  }

  return results
}

function maskInlineCodeSpans(line: string): string {
  if (!line.includes('`')) return line
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] === '`') {
      const closed = findCodeSpanEnd(line, i)
      if (closed > 0) {
        out += ' '.repeat(closed - i)
        i = closed
        continue
      }
      while (i < line.length && line[i] === '`') {
        out += '`'
        i++
      }
      continue
    }
    out += line[i]
    i++
  }
  return out
}

function findOpenArtifactWindows(text: string): Array<[number, number]> {
  const raw: Array<[number, number]> = []
  const pushWindow = (pos: number) => {
    raw.push([
      Math.max(0, pos - OA_WINDOW_BEFORE),
      Math.min(text.length, pos + OA_WINDOW_AFTER),
    ])
  }

  let idx = text.indexOf('open-artifacts://')
  while (idx >= 0) {
    pushWindow(idx)
    idx = text.indexOf('open-artifacts://', idx + 17)
  }

  idx = text.indexOf('/a/')
  while (idx >= 0) {
    const hostTail = text.slice(Math.max(0, idx - 32), idx)
    if (OA_LOOPBACK_HOST_RE.test(hostTail)) {
      pushWindow(idx)
    }
    idx = text.indexOf('/a/', idx + 3)
  }

  if (raw.length <= 1) return raw
  raw.sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = [raw[0]!]
  for (let i = 1; i < raw.length; i++) {
    const cur = raw[i]!
    const prev = merged[merged.length - 1]!
    if (cur[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], cur[1])
    } else {
      merged.push(cur)
    }
  }
  return merged
}

function scanOpenArtifactText(
  text: string,
  turnId: string,
  seenKeys: Set<string>,
): CanonicalDisplayArtifactCard[] {
  if (!text.includes('open-artifacts://') && !text.includes('/a/')) return []
  const windows = findOpenArtifactWindows(text)
  if (windows.length === 0) return []
  const cards: CanonicalDisplayArtifactCard[] = []

  const addCard = (oaId: string, url: string, title: string): boolean => {
    if (cards.length >= MAX_OPEN_ARTIFACT_CARDS_PER_SCAN) return false
    const dedupeKey = `oa:${oaId}`
    if (seenKeys.has(dedupeKey)) return true
    seenKeys.add(dedupeKey)
    cards.push({
      artifactId: `oa:${turnId}:${oaId}`,
      kind: 'open-artifacts',
      title: title || 'Interactive Artifact',
      language: 'artifact',
      lineCount: 0,
      byteLength: 0,
      previewRef: `open-artifacts:${oaId}`,
      url,
    })
    return cards.length < MAX_OPEN_ARTIFACT_CARDS_PER_SCAN
  }

  for (const [start, end] of windows) {
    const slice = text.slice(start, end)
    OA_MARKDOWN_LINK_RE.lastIndex = 0
    let linkMatch = OA_MARKDOWN_LINK_RE.exec(slice)
    while (linkMatch) {
      if (!addCard(linkMatch[3]!, linkMatch[2]!.trim(), linkMatch[1]!.trim())) {
        return cards
      }
      linkMatch = OA_MARKDOWN_LINK_RE.exec(slice)
    }
  }

  for (const [start, end] of windows) {
    const slice = text.slice(start, end)
    OA_BARE_URL_RE.lastIndex = 0
    let bareMatch = OA_BARE_URL_RE.exec(slice)
    while (bareMatch) {
      if (
        !addCard(bareMatch[2]!, bareMatch[1]!.trim(), 'Interactive Artifact')
      ) {
        return cards
      }
      bareMatch = OA_BARE_URL_RE.exec(slice)
    }
  }

  return cards
}

/**
 * Extracts Open Artifacts URL references (`open-artifacts://artifact/<id>` or
 * `http://127.0.0.1:<port>/a/<id>`) outside fenced code blocks and inline code spans.
 */
export function extractOpenArtifactCardsFromProse(
  markdown: string,
  turnId: string,
  seenKeys: Set<string>,
  fencedLines?: ReadonlySet<number>,
): CanonicalDisplayArtifactCard[] {
  if (!markdown.includes('open-artifacts://') && !markdown.includes('/a/')) {
    return []
  }
  const lines = markdown.split('\n')
  const unscopedLines: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (fencedLines?.has(i)) continue
    unscopedLines.push(maskInlineCodeSpans(lines[i]!))
  }
  return scanOpenArtifactText(unscopedLines.join('\n'), turnId, seenKeys)
}

function extractMcpUiUri(tool: MessageToolCall): string | null {
  if (typeof tool.output === 'string' && tool.output.includes('ui://')) {
    const match = MCP_UI_URI_RE.exec(tool.output.slice(0, 8_192))
    if (match?.[1]) return match[1]
  }
  if (
    tool.input &&
    typeof tool.input === 'object' &&
    !Array.isArray(tool.input)
  ) {
    const rec = tool.input as Record<string, unknown>
    for (const key of ['resourceUri', 'uri', 'uiResourceUri']) {
      const val = rec[key]
      if (typeof val === 'string' && val.toLowerCase().startsWith('ui://')) {
        return val
      }
    }
  }
  return null
}

function isBareOpenArtifactsFragment(
  path: string,
  inlineContent?: string,
): boolean {
  if (!OA_FRAGMENT_PATH_RE.test(path)) return false
  if (!inlineContent) return true
  return !/<!doctype\s+html\b|<html\b/i.test(inlineContent)
}

function buildMcpAppCard(input: {
  turnId: string
  toolId: string
  dedupeKey: string
  mcpServer?: string
  mcpTool: string
  resourceUri: string
  outputText?: string
  maxInlineSourceBytes: number
}): CanonicalDisplayArtifactCard {
  const stats = measureSourceStats(input.outputText ?? '')
  const bounded = boundInlineSource(
    input.outputText,
    input.maxInlineSourceBytes,
  )
  return {
    artifactId: `mcp:${input.turnId}:${input.toolId}`,
    kind: 'mcp-app',
    title: formatMcpAppTitle(input.mcpTool, input.resourceUri),
    language: 'mcp-app',
    lineCount: stats.lineCount,
    byteLength: stats.byteLength,
    previewRef: input.dedupeKey,
    ...(input.mcpServer ? { mcpServer: input.mcpServer } : {}),
    mcpTool: input.mcpTool,
    resourceUri: input.resourceUri,
    ...bounded,
  }
}

/**
 * Extracts turn-level Artifact Cards from tool calls: SEP-1865 MCP Apps,
 * Open Artifacts URLs in tool output, and previewable workspace/Office-ZIP
 * file deliverables.
 */
export function extractToolArtifactCards(
  tools: readonly MessageToolCall[],
  turnId: string,
  seenKeys: Set<string>,
  options: {
    workspaceCwd?: string
    maxInlineSourceBytes: number
  },
): CanonicalDisplayArtifactCard[] {
  const cards: CanonicalDisplayArtifactCard[] = []
  const deliverableIndexByKey = new Map<string, number>()

  for (const tool of tools) {
    if (tool.status === 'error' || tool.isError) continue

    const mcpSpec = tool.mcpApp
      ? {
          dedupeKey: `mcp:${tool.mcpApp.server}:${tool.mcpApp.tool}:${tool.mcpApp.resourceUri}`,
          mcpServer: tool.mcpApp.server,
          mcpTool: tool.mcpApp.tool,
          resourceUri: tool.mcpApp.resourceUri,
        }
      : (() => {
          const uri = extractMcpUiUri(tool)
          return uri
            ? {
                dedupeKey: `mcp:tool:${tool.name}:${uri}`,
                mcpTool: tool.name,
                resourceUri: uri,
              }
            : null
        })()

    if (mcpSpec && !seenKeys.has(mcpSpec.dedupeKey)) {
      seenKeys.add(mcpSpec.dedupeKey)
      cards.push(
        buildMcpAppCard({
          turnId,
          toolId: tool.id,
          ...mcpSpec,
          outputText: tool.output?.trim(),
          maxInlineSourceBytes: options.maxInlineSourceBytes,
        }),
      )
    }

    if (typeof tool.output === 'string' && tool.output) {
      cards.push(...scanOpenArtifactText(tool.output, turnId, seenKeys))
    }

    for (const candidate of extractToolDeliverables(tool)) {
      if (!isPreviewableWorkspaceDeliverable(candidate.rawPath)) continue
      const normalized = normalizePosixPath(candidate.rawPath)
      const relPath = toWorkspaceRelativePath(normalized, options.workspaceCwd)
      const brainRelPath =
        relPath === null && candidate.inlineContent
          ? toSafeAgyBrainRelativePath(normalized)
          : null
      const effectivePath = relPath ?? brainRelPath
      if (!effectivePath) continue
      if (isBareOpenArtifactsFragment(effectivePath, candidate.inlineContent)) {
        continue
      }
      const isOutOfWorkspaceBrain = relPath === null && brainRelPath !== null
      const dedupeKey = isOutOfWorkspaceBrain
        ? `brain:${effectivePath.toLowerCase()}`
        : `ws:${effectivePath.toLowerCase()}`
      const existingIdx = deliverableIndexByKey.get(dedupeKey)
      if (existingIdx === undefined && seenKeys.has(dedupeKey)) continue

      const ext = extensionOf(effectivePath)
      const isBrainMd =
        isOutOfWorkspaceBrain || AGY_BRAIN_MD_RE.test(effectivePath)
      const kind: CanonicalDisplayArtifactKind = isBrainMd
        ? 'markdown'
        : ((detectPreviewableKind(effectivePath) ??
            'html') as CanonicalDisplayArtifactKind)
      const stats = measureSourceStats(candidate.inlineContent ?? '')
      const bounded = boundInlineSource(
        candidate.inlineContent,
        options.maxInlineSourceBytes,
      )
      const title =
        kind === 'markdown' && candidate.inlineContent
          ? titleFromMarkdown(candidate.inlineContent, effectivePath)
          : basenamePosix(effectivePath)

      const nextCard: CanonicalDisplayArtifactCard = {
        artifactId: `${isOutOfWorkspaceBrain ? 'brain' : 'ws'}:${turnId}:${effectivePath}`,
        kind,
        title,
        language: ext || (isBrainMd ? 'md' : 'file'),
        lineCount: stats.lineCount,
        byteLength: stats.byteLength,
        previewRef: isOutOfWorkspaceBrain
          ? `inline:brain:${effectivePath}`
          : `workspace:${effectivePath}`,
        sourcePath: effectivePath,
        ...bounded,
      }
      if (existingIdx !== undefined) {
        cards[existingIdx] = nextCard
      } else {
        seenKeys.add(dedupeKey)
        deliverableIndexByKey.set(dedupeKey, cards.length)
        cards.push(nextCard)
      }
    }
  }

  return cards
}
