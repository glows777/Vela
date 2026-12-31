/**
 * Shared renderer types and human-facing copy helpers for Vela Desktop Artifacts.
 * Never exposes internal transport or protocol plumbing terms in primary UI text.
 */

import type {
  ArtifactBridge,
  ArtifactInlineLanguage,
  ArtifactKind,
  ArtifactRegisterInput,
  ArtifactSaveFileResult,
  ArtifactSessionHandle,
} from '../../shared/artifacts.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { McpAppHandle, McpAppToolResult } from '../../shared/mcp-apps.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  captureRenderedMarkdownHtml,
  openMarkdownPopout,
} from './markdown-popout.ts'
import {
  escapeHtml,
  openMermaidPopout,
  suggestedExportStem,
} from './media-export.ts'
import type { VelaThemeSnapshot } from './theme-sync.ts'

export type ArtifactViewportMode = 'fill' | 'tablet' | 'mobile'

export type SessionArtifactSource =
  | {
      kind: 'inline'
      messageId: string
      blockIndex: number
      language: ArtifactInlineLanguage | 'markdown'
      content: string
      /** Optional original path (for example an Antigravity brain markdown artifact). */
      displayPath?: string
    }
  | {
      kind: 'workspace'
      target: WorkspaceInspectorTarget
      path: string
      mime: string
      /** Optional absolute host path for local workspace files (enables Reveal in Finder). */
      revealPath?: string
      messageId?: string
      toolCallId?: string
    }
  | {
      kind: 'project-library'
      projectKey: string
      path: string
      mime?: string
      linkedFolderId?: string
      /** Absolute host path for local Project Library files (enables Reveal fallback on load error). */
      revealPath?: string
      messageId?: string
      sourceThreadId?: string
    }
  | {
      kind: 'open-artifacts'
      url: string
      artifactId: string
      oaType: string
      viewUrl: string | null
    }
  | {
      kind: 'mcp-app'
      server: string
      tool: string
      resourceUri: string
      toolArguments?: Record<string, unknown>
      toolResult?: McpAppToolResult
      prefersBorder?: boolean
      cwd?: string
      sessionId?: string
    }

export type SessionArtifactItem = {
  /** Stable identifier for this artifact revision. */
  id: string
  /** Shared identity across revisions of the same artifact (e.g. same file or title). */
  groupKey: string
  /** 1-based revision number within `groupKey`. */
  version: number
  /** Total revisions discovered for `groupKey` (`> 1` reveals the version badge). */
  versionCount: number
  title: string
  kind: ArtifactKind
  /** Human-readable category shown on cards and switcher rows. */
  kindLabel: string
  source: SessionArtifactSource
  /** Syntax-highlighting language hint for Code view. */
  codeLanguage: string
  /** Message ID that produced this artifact (used for in-chat card placement). */
  messageId: string
  /** True when the artifact originates from a substantial inline code block (replaces raw code in chat). */
  inlineBlockCard: boolean
  /** Normalized `attachedOutputs[].pathOrUrl` values promoted into this item (deduplicated from raw output chips). */
  attachedOutputTargets?: readonly string[]
  createdAt?: string
}

export type ArtifactRuntimeError = {
  id: string
  message: string
  filename?: string
  lineno?: number
  colno?: number
  stack?: string
}

export type ArtifactPickedElement = {
  selector: string
  textExcerpt: string
  rect: { x: number; y: number; width: number; height: number }
}

export type ArtifactCommentPayload = {
  artifactTitle: string
  artifactPath?: string
  selector: string
  textExcerpt: string
  comment: string
}

export type ArtifactErrorFixPayload = {
  artifactTitle: string
  artifactPath?: string
  message: string
  location?: string
  stack?: string
}

/** Maps an internal `ArtifactKind` to calm, human-facing UI copy. */
export function artifactKindHumanLabel(kind: ArtifactKind): string {
  switch (kind) {
    case 'html':
      return 'Interactive'
    case 'svg':
      return 'Vector'
    case 'mermaid':
      return 'Diagram'
    case 'markdown':
      return 'Document'
    case 'jsx':
      return 'Component'
    case 'image':
      return 'Image'
    case 'pdf':
      return 'PDF'
    case 'spreadsheet':
      return 'Spreadsheet'
    case 'document':
      return 'Document'
    case 'presentation':
      return 'Presentation'
    case 'archive':
      return 'Archive'
    case 'open-artifacts':
      return 'Interactive'
    case 'mcp-app':
      return 'App'
  }
}

/** Localized human-facing label for an `ArtifactKind` (updates reactively on locale switch). */
export function localizeArtifactKindLabel(
  kind: ArtifactKind,
  t: TranslateFn,
): string {
  switch (kind) {
    case 'html':
    case 'open-artifacts':
      return t('artifacts.kind.interactive')
    case 'svg':
      return t('artifacts.kind.vector')
    case 'mermaid':
      return t('artifacts.kind.diagram')
    case 'markdown':
      return t('artifacts.kind.document')
    case 'jsx':
      return t('artifacts.kind.component')
    case 'image':
      return t('artifacts.kind.image')
    case 'pdf':
      return t('artifacts.kind.pdf')
    case 'spreadsheet':
      return t('artifacts.kind.spreadsheet')
    case 'document':
      return t('artifacts.kind.document')
    case 'presentation':
      return t('artifacts.kind.presentation')
    case 'archive':
      return t('artifacts.kind.archive')
    case 'mcp-app':
      return t('artifacts.kind.app')
  }
}

/** True when the artifact has human-readable source text eligible for `[Preview | Code]` toggling. */
export function artifactHasSourceCode(kind: ArtifactKind): boolean {
  return (
    kind !== 'image' &&
    kind !== 'pdf' &&
    kind !== 'spreadsheet' &&
    kind !== 'document' &&
    kind !== 'presentation' &&
    kind !== 'archive' &&
    kind !== 'open-artifacts' &&
    kind !== 'mcp-app'
  )
}

/** Optional workspace/display path referenced in structured agent feedback messages. */
export function artifactFeedbackPath(
  item: SessionArtifactItem,
): string | undefined {
  if (
    item.source.kind === 'workspace' ||
    item.source.kind === 'project-library'
  ) {
    return item.source.path
  }
  if (item.source.kind === 'inline') return item.source.displayPath
  return undefined
}

/** Formats an anchored preview comment into concise structured feedback for the active agent. */
export function formatArtifactCommentMessage(
  payload: ArtifactCommentPayload,
): string {
  const ref = payload.artifactPath
    ? `${payload.artifactTitle} (${payload.artifactPath})`
    : payload.artifactTitle
  const lines = [`Feedback on artifact "${ref}":`]
  if (payload.selector) {
    lines.push(`- Element: \`${payload.selector}\``)
  }
  if (payload.textExcerpt.trim()) {
    lines.push(`- Text: "${payload.textExcerpt.trim().slice(0, 140)}"`)
  }
  lines.push(`- Note: ${payload.comment.trim()}`)
  return lines.join('\n')
}

/** Formats a captured preview runtime error into an actionable fix request for the active agent. */
export function formatArtifactFixMessage(
  payload: ArtifactErrorFixPayload,
): string {
  const ref = payload.artifactPath
    ? `${payload.artifactTitle} (${payload.artifactPath})`
    : payload.artifactTitle
  const lines = [`Please fix this runtime error in "${ref}":`]
  lines.push(`- Error: ${payload.message.trim()}`)
  if (payload.location) {
    lines.push(`- Location: ${payload.location}`)
  }
  if (payload.stack?.trim()) {
    const snippet = payload.stack.trim().split('\n').slice(0, 6).join('\n')
    lines.push('```', snippet, '```')
  }
  return lines.join('\n')
}

/** Builds a main-process sandbox registration payload for framed artifacts, or `null` for non-framed kinds. */
export function buildArtifactRegisterInput(
  scope: string,
  item: SessionArtifactItem,
): ArtifactRegisterInput | null {
  const src = item.source
  if (src.kind === 'inline' && src.language !== 'markdown') {
    return {
      scope,
      title: item.title,
      source: {
        kind: 'inline',
        messageId: src.messageId,
        blockIndex: src.blockIndex,
        language: src.language,
      },
      content: src.content,
    }
  }
  if (src.kind === 'workspace') {
    return {
      scope,
      title: item.title,
      source: {
        kind: 'workspace',
        target: src.target,
        path: src.path,
        mime: src.mime,
      },
    }
  }
  return null
}

/** True when the artifact kind supports native `Save as…` export from the overflow menu. */
export function isArtifactExportableKind(kind: ArtifactKind): boolean {
  return kind !== 'open-artifacts' && kind !== 'mcp-app'
}

/** Produces a clean default filename with extension for universal `Save as…` export. */
export function suggestedArtifactSaveName(item: SessionArtifactItem): string {
  if (item.kind === 'markdown') {
    return `${suggestedExportStem(item.title, 'document')}.md`
  }
  if (item.kind === 'mermaid') {
    return `${suggestedExportStem(item.title, 'diagram')}.mmd`
  }
  if (
    item.source.kind === 'workspace' ||
    item.source.kind === 'project-library'
  ) {
    const normalized = item.source.path.replaceAll('\\', '/')
    const base = normalized.slice(normalized.lastIndexOf('/') + 1)
    if (base) return base
  }
  if (item.source.kind === 'inline') {
    return `${suggestedExportStem(item.title, 'artifact')}.${item.source.language}`
  }
  return suggestedExportStem(item.title, 'artifact')
}

/** Map iframe layout pixels to the rendered canvas, keeping subpixels until note placement. */
export function offsetPickedElementRect(
  picked: ArtifactPickedElement,
  iframeRect: { left: number; top: number; width: number; height: number },
  canvasRect: { left: number; top: number },
  iframeLayout: { width: number; height: number },
): ArtifactPickedElement {
  // A collapsed iframe has no layout box to scale from.
  const scaleX =
    iframeLayout.width > 0 ? iframeRect.width / iframeLayout.width : 1
  const scaleY =
    iframeLayout.height > 0 ? iframeRect.height / iframeLayout.height : 1
  return {
    ...picked,
    rect: {
      x: iframeRect.left - canvasRect.left + picked.rect.x * scaleX,
      y: iframeRect.top - canvasRect.top + picked.rect.y * scaleY,
      width: picked.rect.width * scaleX,
      height: picked.rect.height * scaleY,
    },
  }
}

/**
 * Exports an artifact via native `Save as…` without truncating large workspace files:
 * - Framed artifacts (`activeHandle`) stream directly from their active token.
 * - Unframed workspace-backed artifacts (`markdown` / `mermaid`) mint a transient
 *   workspace token so main-process `workspaceProxy` streams full untruncated bytes
 *   (up to `ARTIFACT_MAX_BYTES = 8 MiB`) instead of `workspaceInspector.readFile`'s
 *   512 KiB preview cap, and unconditionally revoke the token in `finally`.
 * - Inline `markdown` / `mermaid` artifacts save their full in-memory source text.
 */
export async function saveArtifactItem(options: {
  bridge: Pick<ArtifactBridge, 'register' | 'saveFile' | 'revoke'>
  scope: string
  item: SessionArtifactItem
  activeHandle: ArtifactSessionHandle | null
  resolveSourceText: () => Promise<string>
}): Promise<ArtifactSaveFileResult> {
  const { bridge, scope, item, activeHandle, resolveSourceText } = options
  const suggestedName = suggestedArtifactSaveName(item)

  if (activeHandle) {
    return bridge.saveFile({
      token: activeHandle.token,
      suggestedName,
    })
  }

  if (item.source.kind === 'workspace') {
    const registerInput = buildArtifactRegisterInput(scope, item)
    if (!registerInput || typeof bridge.register !== 'function') {
      throw new Error('Workspace artifact export is unavailable')
    }
    const created = await bridge.register(registerInput)
    try {
      return await bridge.saveFile({
        token: created.token,
        suggestedName,
      })
    } finally {
      if (typeof bridge.revoke === 'function') {
        void bridge.revoke(created.token).catch(() => {})
      }
    }
  }

  if (item.kind === 'markdown' || item.kind === 'mermaid') {
    const text = await resolveSourceText()
    return bridge.saveFile({
      suggestedName,
      text,
      mime:
        item.kind === 'markdown'
          ? 'text/markdown; charset=utf-8'
          : 'text/plain; charset=utf-8',
    })
  }

  return { saved: false }
}

/** Dispatches Pop-out window creation across Mermaid, Markdown, Open Artifacts, MCP App, and framed artifacts. */
export async function openArtifactItemPopout(options: {
  bridge: ArtifactBridge
  scope: string
  item: SessionArtifactItem
  activeHandle: ArtifactSessionHandle | null
  oaEmbedUrl: string | null
  mcpAppHandle: McpAppHandle | null
  markdownElement: HTMLElement | null
  resolveSourceText: () => Promise<string>
  theme: VelaThemeSnapshot
  t: TranslateFn
}): Promise<void> {
  const {
    bridge,
    scope,
    item,
    activeHandle,
    oaEmbedUrl,
    mcpAppHandle,
    markdownElement,
    resolveSourceText,
    theme,
    t,
  } = options

  if (item.kind === 'mermaid') {
    if (typeof bridge.register !== 'function' || !bridge.openPopout) return
    const source = await resolveSourceText()
    await openMermaidPopout({
      bridge,
      scope,
      artifactId: item.id,
      title: item.title,
      source,
      theme,
      labels: {
        fit: t('artifacts.canvas.fit'),
        actualSize: t('artifacts.canvas.actualSize'),
        zoomIn: t('artifacts.canvas.zoomIn'),
        zoomOut: t('artifacts.canvas.zoomOut'),
      },
    })
    return
  }

  if (item.kind === 'markdown') {
    if (typeof bridge.register !== 'function' || !bridge.openPopout) return
    const htmlFragment = markdownElement
      ? captureRenderedMarkdownHtml(markdownElement)
      : `<pre><code>${escapeHtml(await resolveSourceText())}</code></pre>`
    await openMarkdownPopout({
      bridge,
      scope,
      artifactId: item.id,
      title: item.title,
      htmlFragment,
      theme,
    })
    return
  }

  if (item.source.kind === 'open-artifacts') {
    if (!oaEmbedUrl || typeof bridge.openPopoutUrl !== 'function') return
    await bridge.openPopoutUrl({
      scope,
      artifactId: item.source.artifactId,
      url: oaEmbedUrl,
      title: item.title,
    })
    return
  }

  if (item.source.kind === 'mcp-app') {
    if (!mcpAppHandle || typeof bridge.openMcpAppPopout !== 'function') return
    await bridge.openMcpAppPopout({
      token: mcpAppHandle.artifact.token,
      title: item.title,
      theme: theme.appearance,
      toolArguments: item.source.toolArguments,
      toolResult: item.source.toolResult,
    })
    return
  }

  if (!activeHandle || !bridge.openPopout) return
  await bridge.openPopout(activeHandle.token, item.title)
}
