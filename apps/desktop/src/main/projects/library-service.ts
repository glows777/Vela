/**
 * Clean-slate, Electron-free, cross-process concurrent-safe `ProjectLibraryService`.
 *
 * Maps `~/.vela/projects/<slug>/library/` 1:1 as a real directory tree:
 * - Always preserves top-level `Artifacts/` (pinned first) with `.manifest.json` provenance
 * - Supports read-only `Link local folder` mounts (never copies host dirs, flags broken links loudly)
 * - Enforces strict symlink/traversal/hardlink/reserved-file containment
 * - Coordinates locks with `ProjectStore.deleteProject` (`.library-<slug>.lock`) so deleted
 *   projects can never be resurrected as ghost directories
 * - Provides paginated chunked lazy reads (`offset` + `maxBytes`) for UI Preview & remote SSH CLI
 */

import { randomUUID } from 'node:crypto'
import { chmod, lstat, realpath, rm, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import {
  LIBRARY_ARTIFACTS_DIR,
  LIBRARY_DEFAULT_READ_CHUNK_BYTES,
  LIBRARY_MAX_FILE_BYTES,
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  type LibraryArtifactProvenance,
  type LibraryLinkedFolder,
  type LibraryLinkedFolderStatus,
  type LibraryManifest,
  type LibraryNode,
  type LibraryReadFileResult,
  type LibraryTreeOptions,
  type LibraryTreeResult,
} from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  withFileLock,
} from './atomic-fs.ts'
import {
  makeErrnoError,
  readLibraryFileChunk,
  readUploadSourceBounded,
} from './library-content.ts'
import {
  buildLinkedRootNodes,
  buildManagedFileNode,
  ensurePrivateNestedDir,
  inspectLinkedFolder,
  resolveLibraryReadTarget,
  statManagedTargetOrNull,
  walkManagedDir,
  writeManagedBufferLocked,
} from './library-fs.ts'
import {
  assertValidLinkedFolderName,
  assertValidTreeOptions,
  chooseLinkedFolderDisplayName,
  countTreeNodes,
  filterAndSortLibraryTree,
  normalizeArtifactsRelativePath,
  normalizeManagedLibraryPath,
  parseLinkedPath,
  pruneArtifactsForRemovedPath,
  readLibraryManifest,
  writeLibraryManifest,
} from './library-manifest.ts'
import {
  isPathInsideOrEqual,
  type ProjectLayout,
  type ProjectPathsOptions,
  physicalPath,
  type VelaProjectsRootLayout,
} from './paths.ts'
import { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'

const DEFAULT_TREE_MAX_DEPTH = 10

export type ProjectLibraryServiceOptions = ProjectPathsOptions & {
  store?: ProjectStore
  /** Maximum bytes permitted per managed file write/upload (default 50 MiB). */
  maxFileBytes?: number
}

export type WriteLibraryFileInput = {
  /** Relative POSIX path inside `library/` (e.g. `specs/v2.md` or `notes.txt`). */
  relativePath: string
  content: string | Uint8Array
  /** When false, refuses overwriting an existing file (default `true`). */
  overwrite?: boolean
  /** Optional per-call size cap in bytes (clamped to service `maxFileBytes`). */
  maxBytes?: number
}

export type UploadLibraryFileInput =
  | {
      /** Local file path to copy atomically into `library/`. */
      sourcePath: string
      /** Optional relative POSIX path inside `library/`; defaults to `targetDir/basename(sourcePath)` or `basename(sourcePath)`. */
      relativePath?: string
      /** Optional relative target folder inside `library/` when `relativePath` is omitted. */
      targetDir?: string
      overwrite?: boolean
      maxBytes?: number
    }
  | {
      relativePath: string
      content: string | Uint8Array
      overwrite?: boolean
      maxBytes?: number
    }

export type RegisterArtifactInput = {
  /** Relative path inside `Artifacts/` (`report.md` or `Artifacts/report.md`). */
  relativePath: string
  /** Optional content to write atomically into `library/Artifacts/`. */
  content?: string | Uint8Array
  /** Optional local file to copy atomically into `library/Artifacts/`. Mutually exclusive with `content`. */
  sourcePath?: string
  sourceThreadId: string
  sourceThreadTitle?: string
  description?: string
  overwrite?: boolean
  maxBytes?: number
}

export type LinkLocalFolderInput = {
  /** Absolute local directory path to link read-only (never copied). */
  hostPath: string
  /** Optional display name in the Library tree (defaults to directory basename). */
  name?: string
}

export type ReadLibraryFileOptions = {
  /** Byte offset to start reading from (default `0`). */
  offset?: number
  /** Max bytes to return in this chunk (default 256 KiB, max 4 MiB). */
  maxBytes?: number
  /** When set, reads `targetPath` relative to the registered linked local folder. */
  linkedFolderId?: string
}

function toBuffer(content: string | Uint8Array): Buffer {
  return typeof content === 'string'
    ? Buffer.from(content, 'utf8')
    : Buffer.from(content.buffer, content.byteOffset, content.byteLength)
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: expected a positive integer.`)
  }
  return value
}

/** Real directory-tree library service for Vela Projects v2. */
export class ProjectLibraryService {
  readonly root: VelaProjectsRootLayout
  readonly store: ProjectStore
  readonly maxFileBytes: number

  constructor(options: ProjectLibraryServiceOptions = {}) {
    this.store = options.store ?? new ProjectStore(options)
    this.root = this.store.root
    this.maxFileBytes = assertPositiveInt(
      options.maxFileBytes ?? LIBRARY_MAX_FILE_BYTES,
      'maxFileBytes',
    )
  }

  private effectiveMaxBytes(requested?: number): number {
    if (requested === undefined) return this.maxFileBytes
    return Math.min(assertPositiveInt(requested, 'maxBytes'), this.maxFileBytes)
  }

  private async requireProject(slug: string): Promise<{
    layout: ProjectLayout
    updatedAt: number
  }> {
    const project = await this.store.getProject(slug)
    if (!project) {
      throw new Error(`Project "${slug}" does not exist.`)
    }
    return {
      layout: this.store.layoutFor(project.slug),
      updatedAt: project.updatedAt,
    }
  }

  private async ensureLibraryDirsLocked(layout: ProjectLayout): Promise<void> {
    await ensurePrivateDir(layout.libraryDir, {
      rootBoundary: layout.projectDir,
      mode: PRIVATE_DIR_MODE,
    })
    await ensurePrivateDir(layout.artifactsDir, {
      rootBoundary: layout.libraryDir,
      mode: PRIVATE_DIR_MODE,
    })
  }

  /**
   * Acquires `.library-<slug>.lock` and re-verifies `project.json` inside the lock
   * before touching disk so concurrent `deleteProject` can never be resurrected.
   */
  private async withLibraryLock<T>(
    slug: string,
    fn: (layout: ProjectLayout) => Promise<T>,
  ): Promise<T> {
    const { layout } = await this.requireProject(slug)
    return await withFileLock(
      layout.libraryLockFile,
      async () => {
        const current = await this.store.getProject(layout.slug)
        if (!current) {
          throw new Error(`Project "${layout.slug}" does not exist.`)
        }
        await this.ensureLibraryDirsLocked(layout)
        return await fn(layout)
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  /** Lists `~/.vela/projects/<slug>/library/` as a real directory tree with filtering & sorting. */
  async listTree(
    slug: string,
    options?: LibraryTreeOptions,
  ): Promise<LibraryTreeResult> {
    const { type, sortBy, sortDir } = assertValidTreeOptions(options)
    const includeLinkedContents = options?.includeLinkedContents ?? true
    const maxDepth =
      options?.maxDepth === undefined
        ? DEFAULT_TREE_MAX_DEPTH
        : assertPositiveInt(options.maxDepth, 'maxDepth')

    const { layout, updatedAt: projectUpdatedAt } =
      await this.requireProject(slug)
    const manifest = await readLibraryManifest(layout)

    const rootNodes: LibraryNode[] = []
    const libStat = await lstat(layout.libraryDir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (libStat) {
      if (libStat.isSymbolicLink() || !libStat.isDirectory()) {
        throw new Error(
          `Project library root must be a real directory (not a symlink): ${layout.libraryDir}`,
        )
      }
      rootNodes.push(
        ...(await walkManagedDir(
          layout.libraryDir,
          layout.libraryDir,
          [],
          manifest,
          0,
          maxDepth,
        )),
      )
    }

    if (
      !rootNodes.some(
        (node) =>
          node.kind === 'directory' && node.path === LIBRARY_ARTIFACTS_DIR,
      )
    ) {
      rootNodes.push({
        path: LIBRARY_ARTIFACTS_DIR,
        name: LIBRARY_ARTIFACTS_DIR,
        kind: 'directory',
        sizeBytes: 0,
        updatedAt: projectUpdatedAt,
        children: [],
      })
    }

    const linked = await buildLinkedRootNodes(manifest.linkedFolders, {
      includeLinkedContents,
      maxDepth,
    })
    rootNodes.push(...linked.nodes)

    const filteredNodes = filterAndSortLibraryTree(rootNodes, {
      type,
      sortBy,
      sortDir,
    })
    const { totalFiles, totalFolders } = countTreeNodes(filteredNodes)
    return {
      rootPath: layout.libraryDir,
      totalFiles,
      totalFolders,
      linkedFolderCount: manifest.linkedFolders.length,
      brokenLinkedFolders: linked.brokenCount,
      nodes: filteredNodes,
    }
  }

  /** Atomically writes raw content into `~/.vela/projects/<slug>/library/<relativePath>`. */
  async writeFile(
    slug: string,
    input: WriteLibraryFileInput,
  ): Promise<LibraryNode> {
    const normalized = normalizeManagedLibraryPath(input.relativePath)
    const maxBytes = this.effectiveMaxBytes(input.maxBytes)
    const buffer = toBuffer(input.content)
    const overwrite = input.overwrite ?? true

    return await this.withLibraryLock(slug, async (layout) => {
      const manifest = await readLibraryManifest(layout)
      const { sizeBytes, updatedAt } = await writeManagedBufferLocked(
        layout,
        normalized.segments,
        normalized.path,
        buffer,
        { overwrite, maxBytes },
      )
      const name = normalized.segments[normalized.segments.length - 1]!
      return buildManagedFileNode(
        normalized.path,
        name,
        sizeBytes,
        updatedAt,
        manifest.artifacts[normalized.path],
      )
    })
  }

  /** Uploads a file from a local source path or in-memory payload into `library/`. */
  async uploadFile(
    slug: string,
    input: UploadLibraryFileInput,
  ): Promise<LibraryNode> {
    const maxBytes = this.effectiveMaxBytes(input.maxBytes)
    if ('sourcePath' in input) {
      const sourcePath = assertNonEmptyString(input.sourcePath, 'sourcePath')
      let targetRel = input.relativePath
      if (!targetRel) {
        const base = basename(sourcePath)
        targetRel = input.targetDir
          ? `${normalizeManagedLibraryPath(input.targetDir, { allowTrailingSlash: true, allowArtifactsRoot: true }).path}/${base}`
          : base
      }
      const normalized = normalizeManagedLibraryPath(targetRel)
      const buffer = await readUploadSourceBounded(sourcePath, maxBytes)
      return await this.writeFile(slug, {
        relativePath: normalized.path,
        content: buffer,
        overwrite: input.overwrite,
        maxBytes,
      })
    }
    return await this.writeFile(slug, {
      relativePath: input.relativePath,
      content: input.content,
      overwrite: input.overwrite,
      maxBytes,
    })
  }

  /** Safely creates a nested private directory (`0700`) inside `library/`. */
  async createFolder(slug: string, relativePath: string): Promise<LibraryNode> {
    const normalized = normalizeManagedLibraryPath(relativePath, {
      allowTrailingSlash: true,
      allowArtifactsRoot: true,
    })
    return await this.withLibraryLock(slug, async (layout) => {
      const createdAbs = await ensurePrivateNestedDir(
        layout.libraryDir,
        normalized.segments,
      )
      const info = await lstat(createdAbs)
      return {
        path: normalized.path,
        name: normalized.segments[normalized.segments.length - 1]!,
        kind: 'directory',
        sizeBytes: 0,
        updatedAt: Math.trunc(info.mtimeMs),
        children: [],
      }
    })
  }

  /**
   * Atomically writes (or registers an existing file) inside `library/Artifacts/`
   * and persists thread provenance (`sourceThreadId`, `sourceThreadTitle`, `description`)
   * into `.manifest.json` under the project library lock.
   */
  async registerArtifact(
    slug: string,
    input: RegisterArtifactInput,
  ): Promise<LibraryNode> {
    if (input.content !== undefined && input.sourcePath !== undefined) {
      throw new Error(
        'registerArtifact accepts either "content" or "sourcePath", not both.',
      )
    }
    const normalized = normalizeArtifactsRelativePath(input.relativePath)
    const sourceThreadId = assertNonEmptyString(
      input.sourceThreadId,
      'sourceThreadId',
    )
    const sourceThreadTitle =
      input.sourceThreadTitle === undefined
        ? undefined
        : assertNonEmptyString(input.sourceThreadTitle, 'sourceThreadTitle')
    const description =
      input.description === undefined
        ? undefined
        : assertNonEmptyString(input.description, 'description')
    const maxBytes = this.effectiveMaxBytes(input.maxBytes)
    const overwrite = input.overwrite ?? true

    let payloadBuffer: Buffer | null = null
    if (input.content !== undefined) {
      payloadBuffer = toBuffer(input.content)
      if (payloadBuffer.length > maxBytes) {
        throw new Error(
          `Artifact "${normalized.path}" exceeds maximum library file size of ${maxBytes} bytes (got ${payloadBuffer.length}).`,
        )
      }
    } else if (input.sourcePath !== undefined) {
      payloadBuffer = await readUploadSourceBounded(input.sourcePath, maxBytes)
    }

    return await this.withLibraryLock(slug, async (layout) => {
      const manifest = await readLibraryManifest(layout)
      let sizeBytes: number
      let updatedAt: number

      if (payloadBuffer !== null) {
        const written = await writeManagedBufferLocked(
          layout,
          normalized.segments,
          normalized.path,
          payloadBuffer,
          { overwrite, maxBytes },
        )
        sizeBytes = written.sizeBytes
        updatedAt = written.updatedAt
      } else {
        const { absPath: existingAbs, info } = await statManagedTargetOrNull(
          layout,
          normalized.segments,
          normalized.path,
          'register',
        )
        if (!info) {
          throw makeErrnoError(
            `Artifact file does not exist at "${normalized.path}". Provide content/sourcePath or create the file first.`,
            'ENOENT',
          )
        }
        if (!info.isFile()) {
          throw new Error(
            `Cannot register non-regular file as artifact at "${normalized.path}".`,
          )
        }
        if (info.size > maxBytes) {
          throw new Error(
            `Artifact "${normalized.path}" exceeds maximum library file size of ${maxBytes} bytes (got ${info.size}).`,
          )
        }
        if (!overwrite && Object.hasOwn(manifest.artifacts, normalized.path)) {
          throw new Error(
            `Artifact provenance for "${normalized.path}" is already registered (pass overwrite: true to replace).`,
          )
        }
        await chmod(existingAbs, PRIVATE_FILE_MODE)
        sizeBytes = info.size
        updatedAt = Math.trunc(info.mtimeMs)
      }

      const now = Math.max(Date.now(), manifest.updatedAt + 1)
      const provenance: LibraryArtifactProvenance = {
        relativePath: normalized.path,
        sourceThreadId,
        ...(sourceThreadTitle !== undefined ? { sourceThreadTitle } : {}),
        ...(description !== undefined ? { description } : {}),
        createdAt: now,
      }
      const nextManifest: LibraryManifest = {
        schemaVersion: 1,
        updatedAt: now,
        linkedFolders: manifest.linkedFolders,
        artifacts: {
          ...manifest.artifacts,
          [normalized.path]: provenance,
        },
      }
      await writeLibraryManifest(layout, nextManifest)

      const name = normalized.segments[normalized.segments.length - 1]!
      return buildManagedFileNode(
        normalized.path,
        name,
        sizeBytes,
        updatedAt,
        provenance,
      )
    })
  }

  /**
   * Links an existing local directory read-only into `.manifest.json` without copying.
   * Deduplicates by canonical realpath so equivalent paths never register twice.
   */
  async linkLocalFolder(
    slug: string,
    input: LinkLocalFolderInput,
  ): Promise<LibraryLinkedFolder> {
    const rawHostPath = assertNonEmptyString(input.hostPath, 'hostPath')
    if (!isAbsolute(rawHostPath)) {
      throw new Error(
        `Linked local folder path must be absolute (got "${rawHostPath}").`,
      )
    }
    let canonicalHostPath: string
    try {
      canonicalHostPath = await realpath(rawHostPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      throw new Error(
        `Linked local folder does not exist or cannot be resolved: "${rawHostPath}"${code ? ` (${code})` : ''}.`,
      )
    }
    const hostInfo = await stat(canonicalHostPath)
    if (!hostInfo.isDirectory()) {
      throw new Error(
        `Linked local path is not a directory: "${canonicalHostPath}".`,
      )
    }

    const explicitName =
      input.name === undefined
        ? undefined
        : assertValidLinkedFolderName(input.name)

    return await this.withLibraryLock(slug, async (layout) => {
      const realAgentDir = physicalPath(this.root.agentDir)
      if (
        isPathInsideOrEqual(realAgentDir, canonicalHostPath) ||
        isPathInsideOrEqual(canonicalHostPath, realAgentDir)
      ) {
        throw new Error(
          `Cannot link a directory inside or containing Vela's private data root: "${canonicalHostPath}".`,
        )
      }

      const manifest = await readLibraryManifest(layout)
      for (const existing of manifest.linkedFolders) {
        const existingCanonical = await realpath(existing.hostPath).catch(
          () => existing.hostPath,
        )
        if (existingCanonical === canonicalHostPath) {
          return existing
        }
      }

      const displayName = chooseLinkedFolderDisplayName(
        manifest.linkedFolders,
        basename(canonicalHostPath),
        explicitName,
        layout.slug,
      )

      const now = Math.max(Date.now(), manifest.updatedAt + 1)
      const created: LibraryLinkedFolder = {
        id: `lnk_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        name: displayName,
        hostPath: canonicalHostPath,
        addedAt: now,
      }
      await writeLibraryManifest(layout, {
        schemaVersion: 1,
        updatedAt: now,
        linkedFolders: [...manifest.linkedFolders, created],
        artifacts: manifest.artifacts,
      })
      return created
    })
  }

  /** Removes a linked local folder registration from `.manifest.json` without touching disk. */
  async unlinkLocalFolder(slug: string, idOrTarget: string): Promise<boolean> {
    const query = assertNonEmptyString(idOrTarget, 'linked folder target')
    const parsedLinked = parseLinkedPath(query)
    if (parsedLinked && parsedLinked.segments.length > 0) {
      throw new Error(
        `Cannot unlink nested path "${query}": pass the linked folder id or root "@linked/<id>".`,
      )
    }
    const targetId = parsedLinked?.linkedFolderId ?? query
    const canonicalQueryPath = isAbsolute(query)
      ? await realpath(query).catch(() => query)
      : null

    return await this.withLibraryLock(slug, async (layout) => {
      const manifest = await readLibraryManifest(layout)
      const nextFolders = manifest.linkedFolders.filter((entry) => {
        if (entry.id === targetId) return false
        if (
          canonicalQueryPath !== null &&
          (entry.hostPath === query || entry.hostPath === canonicalQueryPath)
        ) {
          return false
        }
        return true
      })
      if (nextFolders.length === manifest.linkedFolders.length) return false
      await writeLibraryManifest(layout, {
        schemaVersion: 1,
        updatedAt: Math.max(Date.now(), manifest.updatedAt + 1),
        linkedFolders: nextFolders,
        artifacts: manifest.artifacts,
      })
      return true
    })
  }

  /** Lists linked local folders with live health checks for ProjectRuntime `--add-dir` mounts. */
  async listLinkedFolders(slug: string): Promise<LibraryLinkedFolderStatus[]> {
    const { layout } = await this.requireProject(slug)
    const manifest = await readLibraryManifest(layout)
    const statuses: LibraryLinkedFolderStatus[] = []
    for (const folder of manifest.linkedFolders) {
      const health = await inspectLinkedFolder(folder)
      statuses.push({
        ...folder,
        exists: health.ok,
        ...(health.ok ? {} : { brokenReason: health.reason }),
      })
    }
    return statuses
  }

  /**
   * Removes a managed file/folder inside `library/` (refusing `Artifacts/` root) or
   * unlinks a linked folder entry (NEVER deletes files inside a user's linked folder).
   */
  async removeEntry(slug: string, targetPath: string): Promise<boolean> {
    const parsedLinked = parseLinkedPath(targetPath)
    if (parsedLinked) {
      if (parsedLinked.segments.length > 0) {
        throw new Error(
          `Refusing to delete "${targetPath}" inside a read-only linked local folder. Unlink the folder root instead.`,
        )
      }
      return await this.unlinkLocalFolder(slug, parsedLinked.linkedFolderId)
    }

    const trimmedNoTrailing = targetPath.trim().replace(/\/$/, '')
    if (
      trimmedNoTrailing.toLowerCase() === LIBRARY_ARTIFACTS_DIR.toLowerCase()
    ) {
      throw new Error(
        `Cannot remove the reserved "${LIBRARY_ARTIFACTS_DIR}" root directory.`,
      )
    }

    const normalized = normalizeManagedLibraryPath(targetPath, {
      allowTrailingSlash: true,
      allowArtifactsRoot: true,
    })

    return await this.withLibraryLock(slug, async (layout) => {
      const { absPath: targetAbs, info } = await statManagedTargetOrNull(
        layout,
        normalized.segments,
        normalized.path,
        'remove',
      )
      if (!info) return false

      await rm(targetAbs, { recursive: true, force: false })

      const manifest = await readLibraryManifest(layout)
      const { next: nextArtifacts, pruned } = pruneArtifactsForRemovedPath(
        manifest.artifacts,
        normalized.path,
      )
      if (pruned) {
        await writeLibraryManifest(layout, {
          schemaVersion: 1,
          updatedAt: Math.max(Date.now(), manifest.updatedAt + 1),
          linkedFolders: manifest.linkedFolders,
          artifacts: nextArtifacts,
        })
      }
      return true
    })
  }

  /**
   * Paginated chunked lazy read for UI Preview and remote SSH `vela project library read`.
   * Reads managed files or files strictly contained inside a registered linked local folder.
   */
  async readFile(
    slug: string,
    targetPath: string,
    options?: ReadLibraryFileOptions,
  ): Promise<LibraryReadFileResult> {
    const offset = options?.offset ?? 0
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error('Invalid read offset: expected a non-negative integer.')
    }
    const maxBytes = options?.maxBytes ?? LIBRARY_DEFAULT_READ_CHUNK_BYTES
    if (
      !Number.isInteger(maxBytes) ||
      maxBytes < LIBRARY_MIN_READ_CHUNK_BYTES ||
      maxBytes > LIBRARY_MAX_READ_CHUNK_BYTES
    ) {
      throw new Error(
        `Invalid maxBytes ${String(maxBytes)}: expected an integer between ${LIBRARY_MIN_READ_CHUNK_BYTES} and ${LIBRARY_MAX_READ_CHUNK_BYTES}.`,
      )
    }

    const { layout } = await this.requireProject(slug)
    const manifest = await readLibraryManifest(layout)
    const target = await resolveLibraryReadTarget(
      layout,
      manifest,
      targetPath,
      options?.linkedFolderId,
    )
    return await readLibraryFileChunk({ ...target, offset, maxBytes })
  }
}
