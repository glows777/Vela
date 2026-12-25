/**
 * Pure session-wide Artifact discovery across all five Herdr engines
 * (`claude`, `codex`, `pi`, `agy`, `vela`) and Vela `Projects`.
 *
 * Detects:
 * 1. Inline Mermaid diagrams (rendered inline as paper figures + listed in session switcher)
 * 2. Substantial inline `html`, `svg`, `jsx`, and `tsx` artifacts (Claude-style standalone cards)
 * 3. Previewable workspace deliverables created/edited by tool calls across all engines
 *    (`.html`, `.htm`, `.svg`, `.pdf`, `.mmd`, `.mermaid`, images, and `agy` `brain/<id>/*.md`)
 */

import {
  type ArtifactInlineLanguage,
  type ArtifactKind,
  detectPreviewableKind,
  getArtifactMimeType,
} from '../../shared/artifacts.ts'
import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import type {
  OpenArtifactsArtifactCard,
  OpenArtifactsNativeBinding,
} from '../../shared/open-artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  artifactKindHumanLabel,
  type SessionArtifactItem,
} from './artifact-types.ts'
import {
  hasOpenArtifactsSessionSignal,
  inferOpenArtifactsRootFromManifest,
  isBareOpenArtifactsHtmlFragment,
  isExcludedOpenArtifactsSubfile,
  type ResolvedSessionOpenArtifact,
  resolveSessionOpenArtifacts,
} from './open-artifacts-filter.ts'

type ExtractedCodeFence = {
  blockIndex: number
  language: string
  content: string
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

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

const AGY_BRAIN_MD_RE = /(?:^|\/)brain\/[^/]+\/[^/]+\.md$/i
const PATCH_FILE_RE = /^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+)$/gm

function collectOpenArtifactsExcludedRoots(
  messages: readonly Message[],
  options: DiscoverSessionArtifactsOptions,
  sessionOpenArtifacts: readonly ResolvedSessionOpenArtifact[],
): string[] {
  const roots = new Set<string>()
  const sessionTexts: string[] = []
  const candidates: Array<{ rel: string; inlineContent?: string }> = []
  let hasCorroboratingFragment = false

  for (const { card } of sessionOpenArtifacts) {
    if (!card.root) continue
    const rel = toWorkspaceRelativePath(card.root, options.workspaceCwd)
    if (rel) roots.add(rel.replace(/\/+$/, ''))
  }
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    sessionTexts.push(...messageMarkdownTexts(message))
    for (const tool of collectMessageTools(message)) {
      if (typeof tool.input === 'string') sessionTexts.push(tool.input)
      else if (tool.input && typeof tool.input === 'object') {
        const cmd = (tool.input as Record<string, unknown>).command
        if (typeof cmd === 'string') sessionTexts.push(cmd)
      }
      for (const candidate of extractToolDeliverables(tool)) {
        const rel = toWorkspaceRelativePath(
          candidate.rawPath,
          options.workspaceCwd,
        )
        if (!rel) continue
        candidates.push({ rel, inlineContent: candidate.inlineContent })
        if (isBareOpenArtifactsHtmlFragment(rel, candidate.inlineContent)) {
          hasCorroboratingFragment = true
        }
      }
    }
  }
  const corroborated =
    roots.size > 0 ||
    hasCorroboratingFragment ||
    hasOpenArtifactsSessionSignal(sessionTexts)
  for (const { rel } of candidates) {
    const manifestRoot = inferOpenArtifactsRootFromManifest(rel, corroborated)
    if (manifestRoot) roots.add(manifestRoot)
  }
  return [...roots]
}

/** Extracts all fenced code blocks from Markdown text in source order. */
export function extractMarkdownCodeFences(text: string): ExtractedCodeFence[] {
  if (!text) return []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const fences: ExtractedCodeFence[] = []
  let active: {
    char: '`' | '~'
    len: number
    language: string
    lines: string[]
  } | null = null

  for (const line of lines) {
    if (active) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (
        close &&
        close[1]![0] === active.char &&
        close[1]!.length >= active.len
      ) {
        fences.push({
          blockIndex: fences.length,
          language: active.language,
          content: active.lines.join('\n'),
        })
        active = null
      } else {
        active.lines.push(line)
      }
      continue
    }

    const open = FENCE_OPEN_RE.exec(line)
    if (!open) continue
    const marker = open[1]!
    const info = (open[2] ?? '').trim()
    if (marker[0] === '`' && info.includes('`')) continue
    const langToken = info.split(/\s+/, 1)[0]?.toLowerCase() ?? ''
    active = {
      char: marker[0] as '`' | '~',
      len: marker.length,
      language: langToken,
      lines: [],
    }
  }

  return fences
}

function normalizeInlineArtifactLanguage(
  raw: string,
): ArtifactInlineLanguage | null {
  const lower = raw.trim().toLowerCase()
  if (lower === 'html' || lower === 'htm') return 'html'
  if (lower === 'svg') return 'svg'
  if (lower === 'jsx') return 'jsx'
  if (lower === 'tsx') return 'tsx'
  if (lower === 'mermaid' || lower === 'mmd') return 'mermaid'
  return null
}

/**
 * Determines whether a fenced `html` / `svg` / `jsx` / `tsx` block is substantial
 * enough to present as a standalone interactive/visual Artifact card rather than a short snippet.
 */
export function isSubstantialInlineArtifact(
  language: ArtifactInlineLanguage,
  content: string,
): boolean {
  const trimmed = content.trim()
  if (!trimmed) return false
  if (language === 'mermaid') return trimmed.length >= 8

  const nonEmptyLines = trimmed
    .split('\n')
    .filter((line) => line.trim().length > 0).length

  if (language === 'svg') {
    return /<svg\b/i.test(trimmed) && /<\/svg>/i.test(trimmed)
  }

  if (language === 'html') {
    if (/<!doctype\s+html\b/i.test(trimmed) || /<html\b/i.test(trimmed)) {
      return true
    }
    const hasRichTag =
      /<(?:body|main|section|article|style|script|canvas|svg|form|table|header|nav|dialog)\b/i.test(
        trimmed,
      )
    const hasAnyTag = /<[a-z][a-z0-9-]*(?:\s|>)/i.test(trimmed)
    return (
      hasAnyTag &&
      ((hasRichTag && nonEmptyLines >= 4) ||
        nonEmptyLines >= 8 ||
        trimmed.length >= 220)
    )
  }

  // jsx / tsx component artifact
  const hasJsxTag = /<[A-Za-z][A-Za-z0-9.]*(?:\s|\/|>)/.test(trimmed)
  const hasComponentShape =
    /\b(?:export\s+default|function\s+[A-Z]|const\s+[A-Z][A-Za-z0-9]*\s*=|return\s*\()/.test(
      trimmed,
    )
  return (
    hasJsxTag &&
    hasComponentShape &&
    (nonEmptyLines >= 8 || trimmed.length >= 220)
  )
}

function splitCamelTitle(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function titleFromHtml(content: string): string {
  const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(content)
  if (titleMatch?.[1]?.trim()) return titleMatch[1].trim()
  const h1Match = /<h1[^>]*>([^<]{1,120})<\/h1>/i.exec(content)
  if (h1Match?.[1]?.trim()) return h1Match[1].trim()
  return 'Interactive Preview'
}

function titleFromSvg(content: string): string {
  const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(content)
  if (titleMatch?.[1]?.trim()) return titleMatch[1].trim()
  const ariaMatch = /\baria-label=["']([^"']{1,120})["']/i.exec(content)
  if (ariaMatch?.[1]?.trim()) return ariaMatch[1].trim()
  return 'Vector Graphic'
}

function titleFromJsx(content: string): string {
  const exportFn =
    /export\s+default\s+function\s+([A-Z][A-Za-z0-9_]*)/.exec(content) ??
    /function\s+([A-Z][A-Za-z0-9_]*)\s*\(/.exec(content) ??
    /const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\(|async\s*\()/.exec(
      content,
    )
  if (exportFn?.[1]) return splitCamelTitle(exportFn[1])
  return 'Interactive Component'
}

function titleFromMermaid(content: string): string {
  const commentTitle = /^\s*%%\s*title\s*:\s*(.+)$/im.exec(content)
  if (commentTitle?.[1]?.trim()) return commentTitle[1].trim().slice(0, 80)
  const directiveTitle = /^\s*title\s+(.+)$/im.exec(content)
  if (directiveTitle?.[1]?.trim()) return directiveTitle[1].trim().slice(0, 80)
  const first = content
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('%%'))
  if (!first) return 'Diagram'
  if (/^(?:flowchart|graph)\b/i.test(first)) return 'Flowchart'
  if (/^sequenceDiagram\b/i.test(first)) return 'Sequence Diagram'
  if (/^classDiagram\b/i.test(first)) return 'Class Diagram'
  if (/^stateDiagram\b/i.test(first)) return 'State Diagram'
  if (/^erDiagram\b/i.test(first)) return 'Entity Diagram'
  if (/^gantt\b/i.test(first)) return 'Timeline'
  if (/^architecture\b/i.test(first)) return 'Architecture Diagram'
  if (/^pie\b/i.test(first)) return 'Pie Chart'
  if (/^mindmap\b/i.test(first)) return 'Mind Map'
  if (/^gitGraph\b/i.test(first)) return 'Git Graph'
  if (/^timeline\b/i.test(first)) return 'Timeline'
  if (/^xychart/i.test(first)) return 'Chart'
  return 'Diagram'
}

function titleFromMarkdown(content: string, fallbackPath?: string): string {
  const heading = /^\s*#\s+(.+)$/m.exec(content)
  if (heading?.[1]?.trim()) return heading[1].trim().slice(0, 100)
  if (fallbackPath) return basenamePosix(fallbackPath)
  return 'Document'
}

function deriveInlineTitle(
  language: ArtifactInlineLanguage,
  content: string,
): string {
  switch (language) {
    case 'html':
      return titleFromHtml(content)
    case 'svg':
      return titleFromSvg(content)
    case 'jsx':
    case 'tsx':
      return titleFromJsx(content)
    case 'mermaid':
      return titleFromMermaid(content)
  }
}

function basenamePosix(rawPath: string): string {
  const clean = rawPath.replaceAll('\\', '/').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

function extensionOf(rawPath: string): string {
  const base = basenamePosix(rawPath)
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

function normalizePosix(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/\/+/g, '/').trim()
}

function toWorkspaceRelativePath(
  rawPath: string,
  workspaceCwd?: string,
): string | null {
  const normalized = normalizePosix(rawPath)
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
  const cleanCwd = normalizePosix(workspaceCwd).replace(/\/+$/, '')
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

function isPreviewableWorkspaceDeliverable(rawPath: string): boolean {
  const normalized = normalizePosix(rawPath)
  if (AGY_BRAIN_MD_RE.test(normalized)) return true
  const ext = extensionOf(normalized)
  return WORKSPACE_ARTIFACT_EXTS.has(ext)
}

type ToolDeliverableCandidate = {
  rawPath: string
  inlineContent?: string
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

function extractToolDeliverables(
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

function messageMarkdownTexts(message: Message): string[] {
  if (message.blocks?.length) {
    const texts: string[] = []
    for (const block of message.blocks) {
      if (block.type === 'text' && block.text.trim()) {
        texts.push(block.text)
      }
    }
    if (texts.length > 0) return texts
  }
  return message.text?.trim() ? [message.text] : []
}

function collectMessageTools(message: Message): MessageToolCall[] {
  const out: MessageToolCall[] = []
  if (message.tools?.length) {
    out.push(...message.tools)
  }
  const maybeParts = (message as { parts?: readonly Message[] }).parts
  if (Array.isArray(maybeParts)) {
    const seenIds = new Set(out.map((t) => t.id))
    for (const part of maybeParts) {
      for (const tool of part.tools ?? []) {
        if (!seenIds.has(tool.id)) {
          seenIds.add(tool.id)
          out.push(tool)
        }
      }
    }
  }
  return out
}

function normalizeTitleSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function languageToKind(language: ArtifactInlineLanguage): ArtifactKind {
  if (language === 'tsx' || language === 'jsx') return 'jsx'
  return language
}

export type DiscoverSessionArtifactsOptions = {
  workspaceTarget?: WorkspaceInspectorTarget
  workspaceCwd?: string
  sessionId?: string
  openArtifacts?: readonly OpenArtifactsArtifactCard[]
  openArtifactsSessionKey?: string
  openArtifactsNativeBinding?: OpenArtifactsNativeBinding
}

function formatMcpAppTitle(tool: string, resourceUri: string): string {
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

/**
 * Discovers all session artifacts from chronological messages in a Herdr or Vela Project session.
 * Deduplicates repeat edits inside the same assistant message and tracks cross-turn version counts.
 */
export function discoverSessionArtifacts(
  messages: readonly Message[],
  options: DiscoverSessionArtifactsOptions = {},
): SessionArtifactItem[] {
  const raw: Array<Omit<SessionArtifactItem, 'version' | 'versionCount'>> = []
  const resolvedOpenArtifacts = resolveSessionOpenArtifacts(messages, options)
  const excludedOaRoots = collectOpenArtifactsExcludedRoots(
    messages,
    options,
    resolvedOpenArtifacts,
  )

  for (const message of messages) {
    if (message.role !== 'assistant') continue

    // 1. Inline fenced code blocks (substantial HTML/SVG/JSX/TSX + Mermaid diagrams)
    let blockOrdinal = 0
    for (const text of messageMarkdownTexts(message)) {
      const fences = extractMarkdownCodeFences(text)
      for (const fence of fences) {
        const lang = normalizeInlineArtifactLanguage(fence.language)
        if (!lang) continue
        if (!isSubstantialInlineArtifact(lang, fence.content)) continue
        const kind = languageToKind(lang)
        const title = deriveInlineTitle(lang, fence.content)
        const slug = normalizeTitleSlug(title) || kind
        const currentOrdinal = blockOrdinal++
        raw.push({
          id: `inline:${message.id}:${currentOrdinal}`,
          groupKey: `inline:${kind}:${slug}`,
          title,
          kind,
          kindLabel: artifactKindHumanLabel(kind),
          codeLanguage: lang,
          messageId: message.id,
          inlineBlockCard: lang !== 'mermaid',
          createdAt: message.createdAt,
          source: {
            kind: 'inline',
            messageId: message.id,
            blockIndex: currentOrdinal,
            language: lang,
            content: fence.content,
          },
        })
      }
    }

    // 2. Previewable workspace deliverables from tool calls across all 5 engines
    const tools = collectMessageTools(message)
    const perMessageWorkspace = new Map<
      string,
      Omit<SessionArtifactItem, 'version' | 'versionCount'>
    >()

    for (const tool of tools) {
      if (tool.mcpApp && !tool.isError) {
        const mcpKey = `mcp:${tool.mcpApp.server}:${tool.mcpApp.tool}:${tool.mcpApp.resourceUri}`
        perMessageWorkspace.set(mcpKey, {
          id: `mcp:${message.id}:${tool.id}`,
          groupKey: mcpKey,
          title: formatMcpAppTitle(tool.mcpApp.tool, tool.mcpApp.resourceUri),
          kind: 'mcp-app',
          kindLabel: artifactKindHumanLabel('mcp-app'),
          codeLanguage: 'html',
          messageId: message.id,
          inlineBlockCard: false,
          createdAt: message.createdAt,
          source: {
            kind: 'mcp-app',
            server: tool.mcpApp.server,
            tool: tool.mcpApp.tool,
            resourceUri: tool.mcpApp.resourceUri,
            ...(tool.input &&
            typeof tool.input === 'object' &&
            !Array.isArray(tool.input)
              ? { toolArguments: tool.input as Record<string, unknown> }
              : {}),
            ...(tool.mcpApp.toolResult
              ? { toolResult: tool.mcpApp.toolResult }
              : {}),
            ...(tool.mcpApp.prefersBorder !== undefined
              ? { prefersBorder: tool.mcpApp.prefersBorder }
              : {}),
            ...(options.workspaceCwd ? { cwd: options.workspaceCwd } : {}),
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          },
        })
      }

      for (const candidate of extractToolDeliverables(tool)) {
        if (!isPreviewableWorkspaceDeliverable(candidate.rawPath)) continue
        const relPath = toWorkspaceRelativePath(
          candidate.rawPath,
          options.workspaceCwd,
        )

        if (relPath && options.workspaceTarget) {
          if (
            isExcludedOpenArtifactsSubfile(
              relPath,
              excludedOaRoots,
              candidate.inlineContent,
            )
          ) {
            continue
          }
          const detectedKind = detectPreviewableKind(relPath) ?? 'html'
          const mime = getArtifactMimeType(relPath)
          const ext = extensionOf(relPath) || 'text'
          const key = `workspace:${relPath}`
          perMessageWorkspace.set(key, {
            id: `workspace:${message.id}:${relPath}`,
            groupKey: key,
            title: basenamePosix(relPath),
            kind: detectedKind,
            kindLabel: artifactKindHumanLabel(detectedKind),
            codeLanguage: ext,
            messageId: message.id,
            inlineBlockCard: false,
            createdAt: message.createdAt,
            source: {
              kind: 'workspace',
              target: options.workspaceTarget,
              path: relPath,
              mime,
              messageId: message.id,
              toolCallId: tool.id,
            },
          })
          continue
        }

        // Antigravity `brain/<id>/*.md` artifacts often live outside the repo cwd;
        // surface them cleanly when the tool call carries the markdown content.
        if (
          AGY_BRAIN_MD_RE.test(normalizePosix(candidate.rawPath)) &&
          candidate.inlineContent
        ) {
          const displayPath = normalizePosix(candidate.rawPath)
          const key = `brain:${displayPath}`
          perMessageWorkspace.set(key, {
            id: `brain:${message.id}:${basenamePosix(displayPath)}`,
            groupKey: key,
            title: titleFromMarkdown(candidate.inlineContent, displayPath),
            kind: 'markdown',
            kindLabel: artifactKindHumanLabel('markdown'),
            codeLanguage: 'md',
            messageId: message.id,
            inlineBlockCard: false,
            createdAt: message.createdAt,
            source: {
              kind: 'inline',
              messageId: message.id,
              blockIndex: blockOrdinal++,
              language: 'markdown',
              content: candidate.inlineContent,
              displayPath,
            },
          })
        }
      }
    }

    for (const item of perMessageWorkspace.values()) {
      raw.push(item)
    }
  }

  // 3. Shared Open Artifacts cards scoped to this session (ordered oldest -> newest so latest is default active)
  if (resolvedOpenArtifacts.length) {
    let fallbackAnchorMessageId = 'session:open-artifacts'
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === 'assistant') {
        fallbackAnchorMessageId = messages[i]!.id
        break
      }
    }
    const ordered = [...resolvedOpenArtifacts].sort((a, b) =>
      a.card.updatedAt.localeCompare(b.card.updatedAt),
    )
    for (const { card, anchorMessageId } of ordered) {
      raw.push({
        id: `oa:${card.id}`,
        groupKey: `oa:${card.id}`,
        title: card.title?.trim() || 'Interactive Artifact',
        kind: 'open-artifacts',
        kindLabel: artifactKindHumanLabel('open-artifacts'),
        codeLanguage: 'text',
        messageId: anchorMessageId ?? fallbackAnchorMessageId,
        inlineBlockCard: false,
        createdAt: card.updatedAt,
        source: {
          kind: 'open-artifacts',
          url: card.url,
          artifactId: card.id,
          oaType: card.type,
          viewUrl: card.viewUrl,
        },
      })
    }
  }

  // Assign 1-based version numbers and totals per groupKey.
  const groupTotals = new Map<string, number>()
  for (const item of raw) {
    groupTotals.set(item.groupKey, (groupTotals.get(item.groupKey) ?? 0) + 1)
  }

  const groupCounters = new Map<string, number>()
  return raw.map((item) => {
    const version = (groupCounters.get(item.groupKey) ?? 0) + 1
    groupCounters.set(item.groupKey, version)
    return {
      ...item,
      version,
      versionCount: groupTotals.get(item.groupKey) ?? 1,
    }
  })
}

/** Matches a rendered `CodeBlock` to its discovered inline artifact item. */
export function matchInlineCodeArtifact(
  artifacts: readonly SessionArtifactItem[],
  opts: { messageId?: string; language: string; source: string },
): SessionArtifactItem | undefined {
  const normalizedLang = normalizeInlineArtifactLanguage(opts.language)
  if (!normalizedLang) return undefined
  const trimmed = opts.source.trim()
  if (!trimmed) return undefined

  if (opts.messageId) {
    const exact = artifacts.find(
      (item) =>
        item.source.kind === 'inline' &&
        item.source.language === normalizedLang &&
        item.messageId === opts.messageId &&
        item.source.content.trim() === trimmed,
    )
    if (exact) return exact
  }

  return artifacts.find(
    (item) =>
      item.source.kind === 'inline' &&
      item.source.language === normalizedLang &&
      item.source.content.trim() === trimmed,
  )
}
