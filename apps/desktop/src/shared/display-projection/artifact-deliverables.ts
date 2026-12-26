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

export function toWorkspaceRelativePath(
  rawPath: string,
  workspaceCwd?: string,
): string | null {
  const normalized = normalizePosixPath(rawPath)
  if (!normalized || normalized.includes('\0')) return null
  if (!normalized.startsWith('/')) {
    const stripped = normalized.replace(/^\.\//, '')
    if (
      !stripped ||
      stripped === '..' ||
      stripped.startsWith('../') ||
      stripped.includes('/../')
    ) {
      return null
    }
    return stripped
  }
  if (!workspaceCwd) return null
  const cleanCwd = normalizePosixPath(workspaceCwd).replace(/\/+$/, '')
  if (!cleanCwd) return null
  if (normalized.startsWith(`${cleanCwd}/`)) {
    const rel = normalized.slice(cleanCwd.length + 1)
    if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '.')) {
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

function scanOpenArtifactText(
  text: string,
  turnId: string,
  seenKeys: Set<string>,
): CanonicalDisplayArtifactCard[] {
  if (!text.includes('open-artifacts://') && !text.includes('/a/')) return []
  const prefix = text.slice(0, 32_768)
  const cards: CanonicalDisplayArtifactCard[] = []

  const addCard = (oaId: string, url: string, title: string) => {
    const dedupeKey = `oa:${oaId}`
    if (seenKeys.has(dedupeKey)) return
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
  }

  OA_MARKDOWN_LINK_RE.lastIndex = 0
  let linkMatch = OA_MARKDOWN_LINK_RE.exec(prefix)
  while (linkMatch) {
    addCard(linkMatch[3]!, linkMatch[2]!.trim(), linkMatch[1]!.trim())
    linkMatch = OA_MARKDOWN_LINK_RE.exec(prefix)
  }

  OA_BARE_URL_RE.lastIndex = 0
  let bareMatch = OA_BARE_URL_RE.exec(prefix)
  while (bareMatch) {
    addCard(bareMatch[2]!, bareMatch[1]!.trim(), 'Interactive Artifact')
    bareMatch = OA_BARE_URL_RE.exec(prefix)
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
      const effectivePath = relPath ?? normalized
      if (isBareOpenArtifactsFragment(effectivePath, candidate.inlineContent)) {
        continue
      }
      const dedupeKey = `ws:${effectivePath.toLowerCase()}`
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)

      const ext = extensionOf(effectivePath)
      const isBrainMd = AGY_BRAIN_MD_RE.test(normalized)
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

      cards.push({
        artifactId: `ws:${turnId}:${effectivePath}`,
        kind,
        title,
        language: ext || (isBrainMd ? 'md' : 'file'),
        lineCount: stats.lineCount,
        byteLength: stats.byteLength,
        previewRef: `workspace:${effectivePath}`,
        sourcePath: effectivePath,
        ...bounded,
      })
    }
  }

  return cards
}
