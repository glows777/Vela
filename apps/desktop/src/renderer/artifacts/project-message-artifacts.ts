/**
 * Pure Project Message & Library Artifact discovery for Vela Projects v3.
 *
 * Unifies three artifact sources under the shared `SessionArtifactItem` contract:
 * 1. Substantial inline fenced `html`, `svg`, `jsx`, `tsx`, and `mermaid` blocks
 *    in non-human, non-system `ProjectMessage.content` (reusing `artifact-discovery.ts`).
 * 2. Previewable `attachedOutputs` (`kind === 'artifact'`) validated via
 *    `normalizeSafeLibraryRelativePath` and mapped to `'project-library'` sources.
 * 3. `2A` dual-track Open Artifacts created in the underlying Main/Thread session
 *    (reusing `resolveSessionOpenArtifacts` and `buildOpenArtifactItems`).
 */

import {
  type ArtifactKind,
  detectPreviewableKind,
  getArtifactMimeType,
  isAllowedArtifactMime,
} from '../../shared/artifacts.ts'
import type { Message } from '../../shared/bridge.ts'
import { basenamePosix } from '../../shared/display-projection/artifact-classify.ts'
import { extensionOf } from '../../shared/display-projection/artifact-deliverables.ts'
import type {
  OpenArtifactsArtifactCard,
  OpenArtifactsNativeBinding,
} from '../../shared/open-artifacts.ts'
import {
  LIBRARY_LINKED_PATH_PREFIX,
  type LibraryNode,
  normalizeSafeLibraryRelativePath,
  type ProjectMessage,
} from '../../shared/projects.ts'
import {
  assignSessionArtifactRevisions,
  buildOpenArtifactItems,
  collectInlineFencedArtifacts,
  type RawSessionArtifactItem,
} from './artifact-discovery.ts'
import {
  artifactKindHumanLabel,
  type SessionArtifactItem,
} from './artifact-types.ts'
import {
  type ResolvedSessionOpenArtifact,
  resolveSessionOpenArtifacts,
} from './open-artifacts-filter.ts'

const PROJECT_LIBRARY_PREVIEW_KINDS: ReadonlySet<ArtifactKind> = new Set([
  'html',
  'jsx',
  'svg',
  'mermaid',
  'markdown',
  'image',
  'pdf',
])

/**
 * Returns the `ArtifactKind` supported for direct `<ArtifactsPanel />` preview
 * from a Project Library file path, or `null` when the file should fall back to
 * `LibraryPreviewDialog` (plain code, JSON, or non-previewable binary).
 */
export function detectProjectLibraryPreviewKind(
  filePath: string,
): ArtifactKind | null {
  const kind = detectPreviewableKind(filePath)
  if (!kind || !PROJECT_LIBRARY_PREVIEW_KINDS.has(kind)) return null
  return kind
}

function isAgentProjectMessage(message: ProjectMessage): boolean {
  return message.author.kind !== 'human' && message.author.kind !== 'system'
}

function resolveProjectMessageSourceThreadId(
  message: ProjectMessage,
): string | undefined {
  if (message.author.kind === 'thread') return message.author.threadId
  if (message.target !== 'channel') return message.target
  return undefined
}

function dedupeOpenArtifactCards(
  cards: readonly OpenArtifactsArtifactCard[],
): OpenArtifactsArtifactCard[] {
  const byId = new Map<string, OpenArtifactsArtifactCard>()
  for (const card of cards) {
    const prev = byId.get(card.id)
    if (!prev || card.updatedAt.localeCompare(prev.updatedAt) >= 0) {
      byId.set(card.id, card)
    }
  }
  return [...byId.values()]
}

function toAssistantAdapterMessages(
  messages: readonly ProjectMessage[],
  projectKey: string,
): Message[] {
  const adapted: Message[] = []
  for (const msg of messages) {
    if (!isAgentProjectMessage(msg)) continue
    adapted.push({
      id: msg.id,
      sessionId: projectKey,
      role: 'assistant',
      text: msg.content,
      createdAt: new Date(msg.timestamp).toISOString(),
    })
  }
  return adapted
}

export type DiscoverProjectMessageArtifactsOptions = {
  projectKey: string
  workspaceCwd?: string
  openArtifacts?: readonly OpenArtifactsArtifactCard[]
  openArtifactsSessionKey?: string
  openArtifactsNativeBinding?: OpenArtifactsNativeBinding
  /** Optional underlying Main/Thread session messages for corroborating unowned Open Artifacts. */
  sessionMessages?: readonly Message[]
}

/**
 * Discovers all Artifacts across a Project Channel or Thread message stream
 * (non-human, non-system `ProjectMessage`s) plus `2A` dual-track Open Artifacts.
 */
export function discoverProjectMessageArtifacts(
  messages: readonly ProjectMessage[],
  options: DiscoverProjectMessageArtifactsOptions,
): SessionArtifactItem[] {
  const raw: RawSessionArtifactItem[] = []
  let fallbackAnchorMessageId = 'project:open-artifacts'

  for (const message of messages) {
    if (!isAgentProjectMessage(message)) continue
    fallbackAnchorMessageId = message.id
    const createdAt = new Date(message.timestamp).toISOString()

    // 1. Inline fenced blocks (substantial HTML/SVG/JSX/TSX + Mermaid)
    const { items: inlineItems } = collectInlineFencedArtifacts(
      message.content ? [message.content] : [],
      { messageId: message.id, createdAt },
    )
    raw.push(...inlineItems)

    // 2. Previewable Library `attachedOutputs` (`kind === 'artifact'`)
    if (!message.attachedOutputs?.length) continue
    const perMessageLibrary = new Map<string, RawSessionArtifactItem>()
    const sourceThreadId = resolveProjectMessageSourceThreadId(message)

    for (const output of message.attachedOutputs) {
      if (output.kind !== 'artifact') continue
      const relPath = normalizeSafeLibraryRelativePath(output.pathOrUrl)
      if (!relPath) continue
      const kind = detectProjectLibraryPreviewKind(relPath)
      if (!kind) continue
      const groupKey = `project-library:${options.projectKey}:${relPath}`
      const title = output.label.trim() || basenamePosix(relPath)
      perMessageLibrary.set(groupKey, {
        id: `project-library:${message.id}:${relPath}`,
        groupKey,
        title,
        kind,
        kindLabel: artifactKindHumanLabel(kind),
        codeLanguage: extensionOf(relPath) || 'text',
        messageId: message.id,
        inlineBlockCard: false,
        createdAt,
        source: {
          kind: 'project-library',
          projectKey: options.projectKey,
          path: relPath,
          mime: getArtifactMimeType(relPath),
          messageId: message.id,
          ...(sourceThreadId ? { sourceThreadId } : {}),
        },
      })
    }

    for (const item of perMessageLibrary.values()) {
      raw.push(item)
    }
  }

  // 3. `2A` dual-track Open Artifacts scoped to the underlying Main/Thread session
  //    (skipped cleanly when unattached/remote with neither session key nor native binding)
  if (
    options.openArtifacts?.length &&
    (options.openArtifactsSessionKey || options.openArtifactsNativeBinding)
  ) {
    const dedupedCards = dedupeOpenArtifactCards(options.openArtifacts)
    const adapterMessages = toAssistantAdapterMessages(
      messages,
      options.projectKey,
    )
    const resolved: ResolvedSessionOpenArtifact[] = resolveSessionOpenArtifacts(
      adapterMessages,
      {
        openArtifacts: dedupedCards,
        openArtifactsSessionKey: options.openArtifactsSessionKey,
        openArtifactsNativeBinding: options.openArtifactsNativeBinding,
        workspaceCwd: options.workspaceCwd,
      },
    )
    if (options.sessionMessages?.length) {
      const seenIds = new Set(resolved.map((entry) => entry.card.id))
      const remaining = dedupedCards.filter((card) => !seenIds.has(card.id))
      if (remaining.length > 0) {
        const fromSession = resolveSessionOpenArtifacts(
          options.sessionMessages,
          {
            openArtifacts: remaining,
            openArtifactsSessionKey: options.openArtifactsSessionKey,
            openArtifactsNativeBinding: options.openArtifactsNativeBinding,
            workspaceCwd: options.workspaceCwd,
          },
        )
        for (const entry of fromSession) {
          resolved.push({ card: entry.card, anchorMessageId: null })
        }
      }
    }
    raw.push(...buildOpenArtifactItems(resolved, fallbackAnchorMessageId))
  }

  return assignSessionArtifactRevisions(raw)
}

/**
 * Converts a previewable `Overview › Library` `LibraryNode` into a `'project-library'`
 * `SessionArtifactItem` for `<ArtifactsPanel />`, or returns `null` when the entry is
 * a folder, broken link, unsafe path, or non-previewable binary/code file.
 */
export function buildProjectLibraryArtifactItem(
  projectKey: string,
  node: LibraryNode,
  revealPath?: string | null,
): SessionArtifactItem | null {
  if (node.kind !== 'file' || node.broken) return null
  const relPath = normalizeSafeLibraryRelativePath(node.path)
  if (!relPath) return null
  const kind =
    detectProjectLibraryPreviewKind(relPath) ??
    detectProjectLibraryPreviewKind(node.name)
  if (!kind) return null

  const mime =
    node.mimeType &&
    node.mimeType !== 'application/octet-stream' &&
    isAllowedArtifactMime(node.mimeType)
      ? node.mimeType
      : getArtifactMimeType(relPath)
  const explicitLinkedFolderId =
    node.linkedFolderId && !relPath.startsWith(`${LIBRARY_LINKED_PATH_PREFIX}/`)
      ? node.linkedFolderId
      : undefined
  const cleanRevealPath = revealPath?.trim() || undefined

  return {
    id: `project-library:${projectKey}:${relPath}`,
    groupKey: `project-library:${projectKey}:${relPath}`,
    version: 1,
    versionCount: 1,
    title: node.name.trim() || basenamePosix(relPath),
    kind,
    kindLabel: artifactKindHumanLabel(kind),
    codeLanguage: extensionOf(relPath) || extensionOf(node.name) || 'text',
    messageId: `library:${relPath}`,
    inlineBlockCard: false,
    ...(node.updatedAt
      ? { createdAt: new Date(node.updatedAt).toISOString() }
      : {}),
    source: {
      kind: 'project-library',
      projectKey,
      path: relPath,
      mime,
      ...(explicitLinkedFolderId
        ? { linkedFolderId: explicitLinkedFolderId }
        : {}),
      ...(cleanRevealPath ? { revealPath: cleanRevealPath } : {}),
      ...(node.sourceThreadId ? { sourceThreadId: node.sourceThreadId } : {}),
    },
  }
}
