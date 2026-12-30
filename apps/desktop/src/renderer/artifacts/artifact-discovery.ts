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
import {
  basenamePosix,
  deriveInlineArtifactTitle,
  isSubstantialInlineArtifact,
  normalizeInlineArtifactLanguage,
  titleFromMarkdown,
} from '../../shared/display-projection/artifact-classify.ts'
import {
  AGY_BRAIN_MD_RE,
  extensionOf,
  extractToolDeliverables,
  formatMcpAppTitle,
  isPreviewableWorkspaceDeliverable,
  normalizePosixPath,
  toWorkspaceRelativePath,
} from '../../shared/display-projection/artifact-deliverables.ts'
import { scanMarkdownChunks } from '../../shared/display-projection/fence-scanner.ts'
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

export { isSubstantialInlineArtifact }

type ExtractedCodeFence = {
  blockIndex: number
  language: string
  content: string
}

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

/**
 * Extracts closed fenced code blocks from Markdown text in source order using
 * the host-canonical container-aware CommonMark fence scanner.
 */
export function extractMarkdownCodeFences(text: string): ExtractedCodeFence[] {
  if (!text) return []
  const normalized = text.replace(/\r\n?/g, '\n')
  const fences: ExtractedCodeFence[] = []
  for (const chunk of scanMarkdownChunks(normalized)) {
    if (chunk.kind !== 'fence' || !chunk.isClosed) continue
    fences.push({
      blockIndex: fences.length,
      language: chunk.lang,
      content: chunk.body,
    })
  }
  return fences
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

export type RawSessionArtifactItem = Omit<
  SessionArtifactItem,
  'version' | 'versionCount'
>

/**
 * Extracts substantial inline fenced artifacts (`html`, `svg`, `jsx`, `tsx`, `mermaid`)
 * from one or more Markdown strings belonging to a single assistant/project message.
 */
export function collectInlineFencedArtifacts(
  texts: readonly string[],
  meta: {
    messageId: string
    createdAt?: string
    startBlockOrdinal?: number
  },
): { items: RawSessionArtifactItem[]; nextBlockOrdinal: number } {
  const items: RawSessionArtifactItem[] = []
  let blockOrdinal = meta.startBlockOrdinal ?? 0
  for (const text of texts) {
    for (const fence of extractMarkdownCodeFences(text)) {
      const lang = normalizeInlineArtifactLanguage(fence.language)
      if (!lang) continue
      if (!isSubstantialInlineArtifact(lang, fence.content)) continue
      const kind = languageToKind(lang)
      const title = deriveInlineArtifactTitle(lang, fence.content)
      const slug = normalizeTitleSlug(title) || kind
      const currentOrdinal = blockOrdinal++
      items.push({
        id: `inline:${meta.messageId}:${currentOrdinal}`,
        groupKey: `inline:${kind}:${slug}`,
        title,
        kind,
        kindLabel: artifactKindHumanLabel(kind),
        codeLanguage: lang,
        messageId: meta.messageId,
        inlineBlockCard: lang !== 'mermaid',
        createdAt: meta.createdAt,
        source: {
          kind: 'inline',
          messageId: meta.messageId,
          blockIndex: currentOrdinal,
          language: lang,
          content: fence.content,
        },
      })
    }
  }
  return { items, nextBlockOrdinal: blockOrdinal }
}

/** Converts resolved Open Artifacts cards into ordered raw `SessionArtifactItem` entries. */
export function buildOpenArtifactItems(
  resolved: readonly ResolvedSessionOpenArtifact[],
  fallbackAnchorMessageId: string,
): RawSessionArtifactItem[] {
  if (resolved.length === 0) return []
  const ordered = [...resolved].sort((a, b) =>
    a.card.updatedAt.localeCompare(b.card.updatedAt),
  )
  return ordered.map(({ card, anchorMessageId }) => ({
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
  }))
}

/** Assigns 1-based revision numbers and totals per `groupKey`. */
export function assignSessionArtifactRevisions(
  raw: readonly RawSessionArtifactItem[],
): SessionArtifactItem[] {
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

export type DiscoverSessionArtifactsOptions = {
  workspaceTarget?: WorkspaceInspectorTarget
  workspaceCwd?: string
  sessionId?: string
  openArtifacts?: readonly OpenArtifactsArtifactCard[]
  openArtifactsSessionKey?: string
  openArtifactsNativeBinding?: OpenArtifactsNativeBinding
}

/**
 * Discovers all session artifacts from chronological messages in a Herdr or Vela Project session.
 * Deduplicates repeat edits inside the same assistant message and tracks cross-turn version counts.
 */
export function discoverSessionArtifacts(
  messages: readonly Message[],
  options: DiscoverSessionArtifactsOptions = {},
): SessionArtifactItem[] {
  const raw: RawSessionArtifactItem[] = []
  const resolvedOpenArtifacts = resolveSessionOpenArtifacts(messages, options)
  const excludedOaRoots = collectOpenArtifactsExcludedRoots(
    messages,
    options,
    resolvedOpenArtifacts,
  )

  for (const message of messages) {
    if (message.role !== 'assistant') continue

    // 1. Inline fenced code blocks (substantial HTML/SVG/JSX/TSX + Mermaid diagrams)
    const inlineResult = collectInlineFencedArtifacts(
      messageMarkdownTexts(message),
      { messageId: message.id, createdAt: message.createdAt },
    )
    let blockOrdinal = inlineResult.nextBlockOrdinal
    raw.push(...inlineResult.items)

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
          AGY_BRAIN_MD_RE.test(normalizePosixPath(candidate.rawPath)) &&
          candidate.inlineContent
        ) {
          const displayPath = normalizePosixPath(candidate.rawPath)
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
    raw.push(
      ...buildOpenArtifactItems(resolvedOpenArtifacts, fallbackAnchorMessageId),
    )
  }

  return assignSessionArtifactRevisions(raw)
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
