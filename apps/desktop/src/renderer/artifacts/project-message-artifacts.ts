/**
 * Pure Project Message & Library Artifact discovery for Vela Projects v3.
 *
 * Unifies three artifact sources under the shared `SessionArtifactItem` contract:
 * 1. Substantial inline fenced `html`, `svg`, `jsx`, `tsx`, and `mermaid` blocks
 *    in non-human, non-system `ProjectMessage.content` (reusing `artifact-discovery.ts`).
 * 2. Previewable `attachedOutputs` (all 22 previewable extensions across `kind === 'artifact'`
 *    and project-scoped `kind === 'file'` outputs strictly inside Project Library,
 *    `linkedFolders`, connected `repos`, or Thread `worktreePath`).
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
import {
  isPreviewableRasterImageName,
  parseHerdrAttachmentPath,
} from '../../shared/herdr-attachments.ts'
import type {
  OpenArtifactsArtifactCard,
  OpenArtifactsNativeBinding,
} from '../../shared/open-artifacts.ts'
import {
  LIBRARY_LINKED_PATH_PREFIX,
  LIBRARY_MANIFEST_FILE,
  type LibraryNode,
  normalizeSafeLibraryRelativePath,
  type ProjectAttachedOutput,
  type ProjectMessage,
  type ProjectRepo,
} from '../../shared/projects.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0 and DEL control chars in host file paths
const HOST_PATH_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

const PROJECT_LIBRARY_PREVIEW_KINDS: ReadonlySet<ArtifactKind> = new Set([
  'html',
  'jsx',
  'svg',
  'mermaid',
  'markdown',
  'image',
  'pdf',
  'spreadsheet',
  'document',
  'presentation',
  'archive',
])

export type ProjectLinkedFolderScope = {
  id: string
  hostPath: string
  broken?: boolean
}

export type ProjectWorkspaceScope = {
  rootPath: string
  target: WorkspaceInspectorTarget
  /** Herdr machine name (`null` for local); enforces host/machine parity against `project.repos`. */
  machine?: string | null
}

/**
 * Returns the `ArtifactKind` supported for direct `<ArtifactsPanel />` preview
 * from a Project Library or project-scoped file path, or `null` when the file
 * should fall back to `LibraryPreviewDialog` or a plain File chip.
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

function normalizeSafeAbsolutePosixFilePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    HOST_PATH_CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('://')
  ) {
    return null
  }
  const segments = trimmed.slice(1).split('/')
  if (segments.length === 0) return null
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  return `/${segments.join('/')}`
}

function normalizeSafeAbsoluteRootPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith('/') ||
    HOST_PATH_CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('://')
  ) {
    return null
  }
  const stripped = trimmed.replace(/\/+$/, '')
  // Never authorize filesystem root `/` as a project folder or workspace root.
  if (!stripped || stripped === '/') return null
  const segments = stripped.slice(1).split('/')
  if (segments.length === 0) return null
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  return `/${segments.join('/')}`
}

function relativePosixPathInsideRoot(
  absFilePath: string,
  rootPath: string,
): string | null {
  const cleanFile = normalizeSafeAbsolutePosixFilePath(absFilePath)
  const cleanRoot = normalizeSafeAbsoluteRootPath(rootPath)
  if (!cleanFile || !cleanRoot) return null
  const prefix = `${cleanRoot}/`
  if (!cleanFile.startsWith(prefix)) return null
  const rel = cleanFile.slice(prefix.length)
  if (!rel) return null
  const segments = rel.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
  }
  return segments.join('/')
}

function hasForbiddenDotGitSegment(relPath: string): boolean {
  return relPath.split('/').some((seg) => seg.toLowerCase() === '.git')
}

function isUploadedHerdrRasterImage(output: ProjectAttachedOutput): boolean {
  if (output.kind !== 'file') return false
  const parsed = parseHerdrAttachmentPath(output.pathOrUrl)
  if (!parsed) return false
  return (
    isPreviewableRasterImageName(parsed.name) ||
    isPreviewableRasterImageName(output.label)
  )
}

/**
 * Resolves an absolute host path strictly inside Project `linkedFolders` or
 * `libraryRootPath` into a safe Library-relative path (`@linked/<id>/<relPath>`
 * or `<relPath>`), returning `null` for any out-of-project, traversal, broken,
 * or prefix-confused path (`/foo/bar-evil` never matches `/foo/bar`).
 */
export function resolveProjectLibraryPathFromHostPath(
  rawPath: string,
  options: {
    linkedFolders?: readonly ProjectLinkedFolderScope[]
    libraryRootPath?: string
  },
): { libraryPath: string; hostPath: string } | null {
  const cleanAbs = normalizeSafeAbsolutePosixFilePath(rawPath)
  if (!cleanAbs) return null

  // Match the longest active linked folder hostPath first so nested links resolve specifically.
  const validLinked = (options.linkedFolders ?? [])
    .filter((folder) => {
      if (folder.broken) return false
      const id = folder.id.trim()
      return (
        id.length > 0 &&
        id !== '.' &&
        id !== '..' &&
        !id.includes('/') &&
        !id.includes('\\') &&
        !HOST_PATH_CONTROL_CHARS_RE.test(id)
      )
    })
    .map((folder) => ({
      id: folder.id.trim(),
      root: normalizeSafeAbsoluteRootPath(folder.hostPath),
    }))
    .filter((entry): entry is { id: string; root: string } =>
      Boolean(entry.root),
    )
    .sort((a, b) => b.root.length - a.root.length)

  for (const folder of validLinked) {
    const rel = relativePosixPathInsideRoot(cleanAbs, folder.root)
    if (!rel) continue
    return {
      libraryPath: `${LIBRARY_LINKED_PATH_PREFIX}/${folder.id}/${rel}`,
      hostPath: cleanAbs,
    }
  }

  if (options.libraryRootPath) {
    const rel = relativePosixPathInsideRoot(cleanAbs, options.libraryRootPath)
    if (
      rel &&
      rel !== LIBRARY_MANIFEST_FILE &&
      rel !== LIBRARY_LINKED_PATH_PREFIX &&
      !rel.startsWith(`${LIBRARY_LINKED_PATH_PREFIX}/`)
    ) {
      // `rel` is already strictly validated relative to `libraryRootPath`; preserve
      // literal directory names such as `library/report.pdf` without stripping.
      return { libraryPath: rel, hostPath: cleanAbs }
    }
  }

  return null
}

function resolveAuthorizedWorkspaceScopes(
  options: DiscoverProjectMessageArtifactsOptions,
): Array<{
  rootPath: string
  target: WorkspaceInspectorTarget
  machine: string | null
}> {
  const authorizedRoots: Array<{
    rootPath: string
    machine: string | null | undefined
  }> = []
  for (const repo of options.repos ?? []) {
    const clean = normalizeSafeAbsoluteRootPath(repo.path)
    if (clean) {
      authorizedRoots.push({ rootPath: clean, machine: repo.machine ?? null })
    }
  }
  const cleanWorktree = options.worktreePath
    ? normalizeSafeAbsoluteRootPath(options.worktreePath)
    : null
  if (cleanWorktree) {
    authorizedRoots.push({ rootPath: cleanWorktree, machine: undefined })
  }
  for (const wt of options.worktreePaths ?? []) {
    const clean = normalizeSafeAbsoluteRootPath(wt.path)
    if (clean) {
      authorizedRoots.push({ rootPath: clean, machine: wt.machine })
    }
  }

  const isRootAuthorized = (
    candidateRoot: string,
    candidateMachine: string | null | undefined,
  ): boolean => {
    if (authorizedRoots.length === 0) return false
    return authorizedRoots.some((auth) => {
      if (
        auth.machine !== undefined &&
        candidateMachine !== undefined &&
        auth.machine !== candidateMachine
      ) {
        return false
      }
      return (
        candidateRoot === auth.rootPath ||
        candidateRoot.startsWith(`${auth.rootPath}/`)
      )
    })
  }

  const scopes: Array<{
    rootPath: string
    target: WorkspaceInspectorTarget
    machine: string | null
  }> = []
  const seen = new Set<string>()
  const pushScope = (
    rootPath: string,
    target: WorkspaceInspectorTarget,
    machine: string | null,
  ) => {
    const targetKey =
      target.kind === 'herdr'
        ? `herdr:${target.address}`
        : `session:${target.sessionId}`
    const dedupe = `${rootPath}\0${targetKey}\0${machine ?? ''}`
    if (seen.has(dedupe)) return
    seen.add(dedupe)
    scopes.push({ rootPath, target, machine })
  }

  for (const scope of options.workspaceScopes ?? []) {
    const clean = normalizeSafeAbsoluteRootPath(scope.rootPath)
    if (!clean) continue
    if (
      authorizedRoots.length > 0 &&
      !isRootAuthorized(clean, scope.machine ?? null)
    ) {
      continue
    }
    pushScope(clean, scope.target, scope.machine ?? null)
  }

  if (options.workspaceTarget) {
    const cleanCwd = options.workspaceCwd
      ? normalizeSafeAbsoluteRootPath(options.workspaceCwd)
      : null
    if (cleanCwd && isRootAuthorized(cleanCwd, undefined)) {
      pushScope(cleanCwd, options.workspaceTarget, null)
    } else if (!cleanCwd && cleanWorktree) {
      pushScope(cleanWorktree, options.workspaceTarget, null)
    }
  }

  return scopes.sort((a, b) => b.rootPath.length - a.rootPath.length)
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

function mergePerMessageArtifact(
  map: Map<string, RawSessionArtifactItem>,
  item: RawSessionArtifactItem,
  rawTarget: string,
): void {
  const prev = map.get(item.groupKey)
  const mergedTargets = prev?.attachedOutputTargets
    ? prev.attachedOutputTargets.includes(rawTarget)
      ? prev.attachedOutputTargets
      : [...prev.attachedOutputTargets, rawTarget]
    : [rawTarget]
  map.set(item.groupKey, {
    ...item,
    attachedOutputTargets: mergedTargets,
  })
}

export type DiscoverProjectMessageArtifactsOptions = {
  projectKey: string
  isRemote?: boolean
  libraryRootPath?: string
  linkedFolders?: readonly ProjectLinkedFolderScope[]
  repos?: readonly Pick<ProjectRepo, 'id' | 'path' | 'machine'>[]
  worktreePath?: string
  worktreePaths?: readonly { path: string; machine?: string | null }[]
  workspaceTarget?: WorkspaceInspectorTarget
  workspaceCwd?: string
  /** Concrete project terminal workspace bindings (e.g. project threads visible from Main). */
  workspaceScopes?: readonly ProjectWorkspaceScope[]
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
  const workspaceScopes = resolveAuthorizedWorkspaceScopes(options)
  const cleanLibraryRoot =
    !options.isRemote && options.libraryRootPath
      ? normalizeSafeAbsoluteRootPath(options.libraryRootPath)
      : null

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

    // 2. Previewable `attachedOutputs` (`kind === 'artifact'` and project-scoped `kind === 'file'`)
    if (!message.attachedOutputs?.length) continue
    const perMessageOutputs = new Map<string, RawSessionArtifactItem>()
    const sourceThreadId = resolveProjectMessageSourceThreadId(message)
    const addLibraryOutput = (
      libraryPath: string,
      kind: ArtifactKind,
      label: string,
      rawTarget: string,
      revealPath?: string,
    ): void => {
      mergePerMessageArtifact(
        perMessageOutputs,
        {
          id: `project-library:${message.id}:${libraryPath}`,
          groupKey: `project-library:${options.projectKey}:${libraryPath}`,
          title: label.trim() || basenamePosix(libraryPath),
          kind,
          kindLabel: artifactKindHumanLabel(kind),
          codeLanguage: extensionOf(libraryPath) || 'text',
          messageId: message.id,
          inlineBlockCard: false,
          createdAt,
          source: {
            kind: 'project-library',
            projectKey: options.projectKey,
            path: libraryPath,
            mime: getArtifactMimeType(libraryPath),
            ...(revealPath ? { revealPath } : {}),
            messageId: message.id,
            ...(sourceThreadId ? { sourceThreadId } : {}),
          },
        },
        rawTarget,
      )
    }

    for (const output of message.attachedOutputs) {
      if (output.kind === 'url') continue
      const rawTarget = output.pathOrUrl.trim()
      if (!rawTarget) continue

      if (output.kind === 'artifact') {
        const relPath = normalizeSafeLibraryRelativePath(rawTarget)
        if (!relPath) continue
        const kind = detectProjectLibraryPreviewKind(relPath)
        if (!kind) continue
        const revealPath =
          cleanLibraryRoot &&
          !relPath.startsWith(`${LIBRARY_LINKED_PATH_PREFIX}/`)
            ? `${cleanLibraryRoot}/${relPath}`
            : undefined
        addLibraryOutput(relPath, kind, output.label, rawTarget, revealPath)
        continue
      }

      // `kind === 'file'`: preserve uploaded Herdr raster image Lightbox UX
      if (isUploadedHerdrRasterImage(output)) continue
      const previewKind = detectProjectLibraryPreviewKind(rawTarget)
      if (!previewKind) continue

      // 2a. Safe relative Library path (e.g. `Artifacts/brief.pdf`, `library/spec.md`, `@linked/<id>/a.md`)
      if (!rawTarget.startsWith('/')) {
        const relPath = normalizeSafeLibraryRelativePath(rawTarget)
        if (!relPath) continue
        const revealPath =
          cleanLibraryRoot &&
          !relPath.startsWith(`${LIBRARY_LINKED_PATH_PREFIX}/`)
            ? `${cleanLibraryRoot}/${relPath}`
            : undefined
        addLibraryOutput(
          relPath,
          previewKind,
          output.label,
          rawTarget,
          revealPath,
        )
        continue
      }

      // 2b. Absolute path inside Project `linkedFolders` or `libraryRootPath` -> `'project-library'`
      const libMatch = resolveProjectLibraryPathFromHostPath(rawTarget, {
        linkedFolders: options.linkedFolders,
        libraryRootPath: options.libraryRootPath,
      })
      if (libMatch) {
        addLibraryOutput(
          libMatch.libraryPath,
          previewKind,
          output.label,
          rawTarget,
          !options.isRemote ? libMatch.hostPath : undefined,
        )
        continue
      }

      // 2c. Absolute path inside an authorized connected repo or Thread worktree -> `'workspace'`
      // Repo `.jsx`/`.tsx` files are application source code (with relative imports),
      // not standalone runnable JSX artifacts — align with `detectFilesPreviewKind`.
      if (previewKind === 'jsx') continue
      const cleanAbs = normalizeSafeAbsolutePosixFilePath(rawTarget)
      if (!cleanAbs) continue
      for (const scope of workspaceScopes) {
        const relPath = relativePosixPathInsideRoot(cleanAbs, scope.rootPath)
        if (!relPath || hasForbiddenDotGitSegment(relPath)) continue
        // Remote Host Bridge terminals route `workspaceInspector.readFile` (markdown/mermaid)
        // cleanly, while framed `vela-artifact://` workspace proxy reads are local-host only.
        if (
          scope.target.kind === 'herdr' &&
          isBridgeTerminalAddress(scope.target.address) &&
          previewKind !== 'markdown' &&
          previewKind !== 'mermaid'
        ) {
          continue
        }
        const targetId =
          scope.target.kind === 'herdr'
            ? scope.target.address
            : scope.target.sessionId
        const groupKey = `workspace:${targetId}:${relPath}`
        const title = output.label.trim() || basenamePosix(relPath)
        mergePerMessageArtifact(
          perMessageOutputs,
          {
            id: `workspace:${message.id}:${targetId}:${relPath}`,
            groupKey,
            title,
            kind: previewKind,
            kindLabel: artifactKindHumanLabel(previewKind),
            codeLanguage: extensionOf(relPath) || 'text',
            messageId: message.id,
            inlineBlockCard: false,
            createdAt,
            source: {
              kind: 'workspace',
              target: scope.target,
              path: relPath,
              mime: getArtifactMimeType(relPath),
              ...(!options.isRemote && scope.machine === null
                ? { revealPath: cleanAbs }
                : {}),
              messageId: message.id,
            },
          },
          rawTarget,
        )
        break
      }
    }

    for (const item of perMessageOutputs.values()) {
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
