/**
 * Clean-slate, Electron-free, cross-process concurrent-safe `ProjectMemoryService`.
 *
 * - Dual-layer Account (`<agentDir>/memory/`) + Project (`<agentDir>/projects/<slug>/memory/`)
 *   reads strictly gated by `useAccountMemory`
 * - Pure Markdown + YAML frontmatter, `MEMORY.md` strictly capped at <= 200 lines, `0600` perms
 * - `sourceThreadId` + `sources` provenance tracking on every write
 * - Cross-process atomic lockfile + atomic temp-file `fsync` + `rename`
 * - BM25 search, `lint`, quick-add / append / delete, and Settings > Memory file drill-in
 */

import { createHash } from 'node:crypto'
import { lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_MEMORY_MAX_NOTE_CHARS,
  type ProjectMemoryEntry,
  type ProjectMemoryFileDetail,
  type ProjectMemoryFileSummary,
  type ProjectMemoryLintReport,
  type ProjectMemoryReadResult,
  type ProjectMemorySearchHit,
  type ProjectMemoryType,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  withFileLock,
  writeFileAtomic,
} from './atomic-fs.ts'
import {
  assertSafeMemoryFilename,
  assertValidMemoryText,
  bm25SearchMemories,
  buildMemoryIndexContent,
  buildMemoryLintReports,
  computeMemoryVersion,
  MAX_MEMORY_INDEX_ENTRIES,
  memorySlug,
  parseMemoryFrontmatter,
  patchMemoryFrontmatterReadAt,
  serializeMemoryEntry,
  sortMemoryEntries,
  truncateMemoryIndex,
  VALID_MEMORY_TYPES,
} from './memory-format.ts'
import {
  ensureMemoryIndexLocked,
  ensureMemoryLayerDirs,
  listMemoryLayerFileSummaries,
  localPathExists,
  MEMORY_MAX_READ_BYTES,
  type MemoryLayerLocation,
  resolveMemoryFilenameForSave,
  resolveMemoryLayerLocation,
  scanMemoryLayerTopicFiles,
  writeMemoryEntryAndRebuildIndex,
} from './memory-layer-fs.ts'
import {
  MemoryVersionConflictError,
  PROJECT_MEMORY_TRUST_NOTICE,
  type VirtualMemoryAppendInput,
  type VirtualMemoryDeleteInput,
  type VirtualMemoryDeleteResult,
  type VirtualMemoryHostContext,
  type VirtualMemoryListOptions,
  type VirtualMemoryListResult,
  type VirtualMemoryStrReplaceInput,
  type VirtualMemoryWriteInput,
  virtualAppendMemory,
  virtualDeleteMemory,
  virtualListMemory,
  virtualReadMemory,
  virtualStrReplaceMemory,
  virtualWriteMemory,
} from './memory-virtual.ts'
import {
  assertContainedPath,
  type ProjectPathsOptions,
  type VelaProjectsRootLayout,
} from './paths.ts'
import { ProjectStore } from './store.ts'

export {
  assertSafeMemoryFilename,
  bm25SearchMemories,
  buildMemoryIndexContent,
  computeMemoryVersion,
  localPathExists,
  MAX_MEMORY_INDEX_ENTRIES,
  MemoryVersionConflictError,
  memorySlug,
  PROJECT_MEMORY_TRUST_NOTICE,
  parseMemoryFrontmatter,
  serializeMemoryEntry,
  type VirtualMemoryAppendInput,
  type VirtualMemoryDeleteInput,
  type VirtualMemoryDeleteResult,
  type VirtualMemoryListOptions,
  type VirtualMemoryListResult,
  type VirtualMemoryStrReplaceInput,
  type VirtualMemoryWriteInput,
}

export type ProjectMemoryTarget =
  | { layer: 'project'; slug: string }
  | { layer: 'account' }

export type SaveMemoryInput = {
  name: string
  description: string
  type: ProjectMemoryType
  content: string
  sourceThreadId?: string
  sources?: string[]
  filename?: string
}

export type AppendMemoryInput = {
  name: string
  addition: string
  description?: string
  type?: ProjectMemoryType
  sourceThreadId?: string
  sources?: string[]
  filename?: string
  separator?: string
}

export type QuickAddMemoryInput = {
  text: string
  name?: string
  description?: string
  type?: ProjectMemoryType
  sourceThreadId?: string
}

export type ProjectMemoryServiceOptions = ProjectPathsOptions & {
  store?: ProjectStore
  defaultProjectDir?: string
}

const DEFAULT_INDEX_MAX_CHARS = 4_000

/** Clean-slate concurrent-safe memory service for Vela Projects v2/v3. */
export class ProjectMemoryService {
  readonly root: VelaProjectsRootLayout
  readonly store: ProjectStore
  private readonly defaultProjectDir: string
  private readonly homeDir: string | undefined

  constructor(options: ProjectMemoryServiceOptions = {}) {
    this.store = options.store ?? new ProjectStore(options)
    this.root = this.store.root
    this.defaultProjectDir = options.defaultProjectDir ?? '.'
    this.homeDir =
      options.homeDir?.trim() ||
      options.env?.HOME?.trim() ||
      options.env?.USERPROFILE?.trim() ||
      undefined
  }

  resolveLayerLocation(target: ProjectMemoryTarget): MemoryLayerLocation {
    return resolveMemoryLayerLocation(this.root, target)
  }

  scanLayerTopicFiles(loc: MemoryLayerLocation) {
    return scanMemoryLayerTopicFiles(loc)
  }

  private async resolveUseAccountMemory(
    slug: string,
    override?: boolean,
  ): Promise<boolean> {
    if (override !== undefined) return override
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    return project.useAccountMemory
  }

  /** Executes a callback under the target memory layer's cross-process lockfile. */
  async withLayerLock<T>(
    target: ProjectMemoryTarget,
    fn: (loc: MemoryLayerLocation) => Promise<T>,
  ): Promise<T> {
    if (target.layer === 'project') {
      const project = await this.store.getProject(target.slug)
      if (!project) {
        throw new Error(`Project "${target.slug}" does not exist.`)
      }
    }
    const loc = this.resolveLayerLocation(target)
    if (target.layer === 'account') {
      await ensureMemoryLayerDirs(this.root, loc)
    }
    return await withFileLock(
      loc.lockFile,
      async () => {
        if (target.layer === 'project') {
          // Re-verify inside the project memory lock before touching projectDir so
          // a concurrent deleteProject can never be resurrected into a ghost directory.
          const project = await this.store.getProject(target.slug)
          if (!project) {
            throw new Error(`Project "${target.slug}" does not exist.`)
          }
          await ensureMemoryLayerDirs(this.root, loc)
        }
        await ensureMemoryIndexLocked(loc)
        return await fn(loc)
      },
      { rootBoundary: loc.lockBoundary },
    )
  }

  /** Saves (creates or updates) a memory topic file and atomically updates `MEMORY.md`. */
  async save(
    target: ProjectMemoryTarget,
    input: SaveMemoryInput,
  ): Promise<ProjectMemoryEntry> {
    const name = assertValidMemoryText(input.name, 'name')
    if (!VALID_MEMORY_TYPES.has(input.type)) {
      throw new Error(
        `Invalid memory type "${String(input.type)}": expected user, feedback, project, or reference.`,
      )
    }
    const content = assertValidMemoryText(
      input.content,
      'content',
      PROJECT_MEMORY_MAX_NOTE_CHARS,
    )
    const description = (input.description ?? '').trim()
    if (description.includes('\0')) {
      throw new Error('Memory entry description cannot contain NUL bytes.')
    }
    if (input.filename !== undefined) assertSafeMemoryFilename(input.filename)

    return await this.withLayerLock(target, async (loc) => {
      const { entries } = await scanMemoryLayerTopicFiles(loc)
      const filename = await resolveMemoryFilenameForSave(loc, entries, {
        name,
        type: input.type,
        filename: input.filename,
      })
      const previous = entries.find((item) => item.filename === filename)
      return await writeMemoryEntryAndRebuildIndex(loc, entries, filename, {
        name,
        description: description || previous?.description || name,
        type: input.type,
        content,
        sourceThreadId: input.sourceThreadId,
        sources: input.sources,
        previous,
      })
    })
  }

  /** Cross-process atomic read-append-write on a topic memory file (zero lost updates). */
  async appendNote(
    target: ProjectMemoryTarget,
    input: AppendMemoryInput,
  ): Promise<ProjectMemoryEntry> {
    const name = assertValidMemoryText(input.name, 'name')
    const addition = assertValidMemoryText(input.addition, 'addition')
    const type: ProjectMemoryType =
      input.type ?? (target.layer === 'project' ? 'project' : 'user')
    if (!VALID_MEMORY_TYPES.has(type)) {
      throw new Error(`Invalid memory type "${String(type)}".`)
    }
    const separator = input.separator ?? '\n'
    if (input.filename !== undefined) assertSafeMemoryFilename(input.filename)

    return await this.withLayerLock(target, async (loc) => {
      const { entries } = await scanMemoryLayerTopicFiles(loc)
      const filename = await resolveMemoryFilenameForSave(loc, entries, {
        name,
        type,
        filename: input.filename,
      })
      const previous = entries.find((item) => item.filename === filename)
      const nextContent = previous
        ? `${previous.content}${separator}${addition}`
        : addition
      if (nextContent.length > PROJECT_MEMORY_MAX_NOTE_CHARS) {
        throw new Error(
          `Appended memory content exceeds maximum length of ${PROJECT_MEMORY_MAX_NOTE_CHARS} characters (got ${nextContent.length}).`,
        )
      }
      return await writeMemoryEntryAndRebuildIndex(loc, entries, filename, {
        name: previous?.name ?? name,
        description: input.description?.trim() || previous?.description || name,
        type: previous?.type ?? type,
        content: nextContent,
        sourceThreadId: input.sourceThreadId,
        sources: input.sources,
        previous,
      })
    })
  }

  /** Quick-adds a standalone note (powers Settings > Memory quick-add bar). */
  async quickAddNote(
    target: ProjectMemoryTarget,
    input: QuickAddMemoryInput,
  ): Promise<ProjectMemoryEntry> {
    const text = assertValidMemoryText(
      input.text,
      'note',
      PROJECT_MEMORY_MAX_NOTE_CHARS,
    )
    const type: ProjectMemoryType =
      input.type ?? (target.layer === 'project' ? 'project' : 'user')
    const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? text
    const derivedName =
      input.name?.trim() ||
      (firstLine.length > 56
        ? `${firstLine.slice(0, 53).trim()}...`
        : firstLine)
    const derivedDescription =
      input.description?.trim() ||
      (firstLine.length > 100
        ? `${firstLine.slice(0, 97).trim()}...`
        : firstLine)

    return await this.withLayerLock(target, async (loc) => {
      const { entries } = await scanMemoryLayerTopicFiles(loc)
      let name = derivedName
      if (
        entries.some(
          (item) =>
            item.type === type &&
            item.name === name &&
            item.content.trim() !== text,
        )
      ) {
        const hash = createHash('sha256').update(text).digest('hex').slice(0, 6)
        name = `${derivedName.slice(0, 48).trim()} (${hash})`
      }
      const filename = await resolveMemoryFilenameForSave(loc, entries, {
        name,
        type,
      })
      const previous = entries.find((item) => item.filename === filename)
      return await writeMemoryEntryAndRebuildIndex(loc, entries, filename, {
        name,
        description: derivedDescription,
        type,
        content: text,
        sourceThreadId: input.sourceThreadId,
        previous,
      })
    })
  }

  /** Deletes a single topic memory file and atomically rebuilds `MEMORY.md`. */
  async deleteEntry(
    target: ProjectMemoryTarget,
    filename: string,
  ): Promise<boolean> {
    const safeFilename = assertSafeMemoryFilename(filename)
    return await this.withLayerLock(target, async (loc) => {
      const filePath = assertContainedPath(
        loc.memoryDir,
        join(loc.memoryDir, safeFilename),
      )
      const info = await lstat(filePath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        throw error
      })
      if (!info) return false
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(
          `Refusing to delete non-regular memory entry at ${filePath}.`,
        )
      }
      await unlink(filePath)
      const { entries } = await scanMemoryLayerTopicFiles(loc)
      await writeFileAtomic(loc.indexFile, buildMemoryIndexContent(entries), {
        rootBoundary: loc.memoryDir,
        mode: PRIVATE_FILE_MODE,
      })
      return true
    })
  }

  /** Rebuilds `MEMORY.md` deterministically from valid topic files on disk. */
  async rebuildIndex(
    target: ProjectMemoryTarget,
  ): Promise<{ entryCount: number; indexLines: number }> {
    return await this.withLayerLock(target, async (loc) => {
      const { entries } = await scanMemoryLayerTopicFiles(loc)
      const indexContent = buildMemoryIndexContent(entries)
      await writeFileAtomic(loc.indexFile, indexContent, {
        rootBoundary: loc.memoryDir,
        mode: PRIVATE_FILE_MODE,
      })
      return {
        entryCount: entries.length,
        indexLines: indexContent.trimEnd().split('\n').length,
      }
    })
  }

  private async touchTopicReadAt(
    target: ProjectMemoryTarget,
    safeFilename: string,
    filePath: string,
  ): Promise<{ entry: ProjectMemoryEntry; rawContent: string } | null> {
    return await this.withLayerLock(target, async (loc) => {
      const currentRaw = await readFileNoFollow(filePath, {
        rootBoundary: loc.memoryDir,
        maxBytes: MEMORY_MAX_READ_BYTES,
      })
      if (currentRaw === null) return null
      const defaultType: ProjectMemoryType =
        loc.layer === 'account' ? 'user' : 'project'
      const parsed = parseMemoryFrontmatter(currentRaw, { defaultType })
      if (!parsed.ok) {
        throw new Error(`Malformed memory file ${filePath}: ${parsed.error}`)
      }
      const now = Math.max(Date.now(), (parsed.entry.lastReadAt ?? 0) + 1)
      const patched = patchMemoryFrontmatterReadAt(currentRaw, now)
      if (patched.modified) {
        await writeFileAtomic(filePath, patched.updatedRaw, {
          rootBoundary: loc.memoryDir,
          mode: PRIVATE_FILE_MODE,
        })
      }
      return {
        rawContent: patched.updatedRaw,
        entry: {
          ...parsed.entry,
          lastReadAt: now,
          filename: safeFilename,
          layer: loc.layer,
          filePath,
        },
      }
    })
  }

  /** Reads a single parsed topic memory entry; throws loudly if malformed or unsafe. */
  async get(
    target: ProjectMemoryTarget,
    filename: string,
    options?: { touchReadAt?: boolean },
  ): Promise<ProjectMemoryEntry | null> {
    const safeFilename = assertSafeMemoryFilename(filename)
    const loc = this.resolveLayerLocation(target)
    const filePath = assertContainedPath(
      loc.memoryDir,
      join(loc.memoryDir, safeFilename),
    )
    if (options?.touchReadAt) {
      const touched = await this.touchTopicReadAt(
        target,
        safeFilename,
        filePath,
      )
      return touched?.entry ?? null
    }
    const raw = await readFileNoFollow(filePath, {
      rootBoundary: loc.memoryDir,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
    if (raw === null) return null
    const parsed = parseMemoryFrontmatter(raw, {
      defaultType: loc.layer === 'account' ? 'user' : 'project',
    })
    if (!parsed.ok) {
      throw new Error(`Malformed memory file ${filePath}: ${parsed.error}`)
    }
    return {
      ...parsed.entry,
      filename: safeFilename,
      layer: loc.layer,
      filePath,
    }
  }

  /** Lists all valid topic memory entries in a single layer. */
  async listLayerEntries(
    target: ProjectMemoryTarget,
  ): Promise<ProjectMemoryEntry[]> {
    const { entries } = await scanMemoryLayerTopicFiles(
      this.resolveLayerLocation(target),
    )
    return sortMemoryEntries(entries)
  }

  /** Lists accessible entries for a project, including Account memory iff `useAccountMemory` is true. */
  async listEntries(
    slug: string,
    options?: { useAccountMemory?: boolean },
  ): Promise<ProjectMemoryEntry[]> {
    const includeAccount = await this.resolveUseAccountMemory(
      slug,
      options?.useAccountMemory,
    )
    const projectEntries = await this.listLayerEntries({
      layer: 'project',
      slug,
    })
    if (!includeAccount) return projectEntries
    return [
      ...projectEntries,
      ...(await this.listLayerEntries({ layer: 'account' })),
    ]
  }

  /** Lists `MEMORY.md` and topic `.md` file summaries for a single layer (Settings > Memory). */
  async listLayerFiles(
    target: ProjectMemoryTarget,
  ): Promise<ProjectMemoryFileSummary[]> {
    return await listMemoryLayerFileSummaries(this.resolveLayerLocation(target))
  }

  /** Lists project memory files (and optionally account files when `useAccountMemory` is true). */
  async listFiles(
    slug: string,
    options?: { useAccountMemory?: boolean },
  ): Promise<ProjectMemoryFileSummary[]> {
    const includeAccount = await this.resolveUseAccountMemory(
      slug,
      options?.useAccountMemory,
    )
    const projectFiles = await this.listLayerFiles({ layer: 'project', slug })
    if (!includeAccount) return projectFiles
    return [
      ...projectFiles,
      ...(await this.listLayerFiles({ layer: 'account' })),
    ]
  }

  /** Reads `MEMORY.md` or any topic `.md` file for Settings > Memory drill-in. */
  async readFile(
    target: ProjectMemoryTarget,
    filename: string,
    options?: { touchReadAt?: boolean },
  ): Promise<ProjectMemoryFileDetail | null> {
    const safeFilename = assertSafeMemoryFilename(filename, {
      allowIndex: true,
    })
    const isIndex =
      safeFilename.toLowerCase() === PROJECT_MEMORY_INDEX_FILE.toLowerCase()
    const loc = this.resolveLayerLocation(target)
    const filePath = assertContainedPath(
      loc.memoryDir,
      join(loc.memoryDir, safeFilename),
    )
    const rawContent = await readFileNoFollow(filePath, {
      rootBoundary: loc.memoryDir,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
    if (rawContent === null) return null
    const info = await lstat(filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!info) return null
    if (isIndex) {
      return {
        filename: PROJECT_MEMORY_INDEX_FILE,
        layer: loc.layer,
        kind: 'index',
        filePath,
        rawContent,
        entry: null,
        sizeBytes: info.size,
        updatedAt: Math.round(info.mtimeMs),
      }
    }

    const parsed = parseMemoryFrontmatter(rawContent, {
      defaultType: loc.layer === 'account' ? 'user' : 'project',
    })
    if (!parsed.ok) {
      return {
        filename: safeFilename,
        layer: loc.layer,
        kind: 'topic',
        filePath,
        rawContent,
        entry: null,
        parseError: parsed.error,
        sizeBytes: info.size,
        updatedAt: Math.round(info.mtimeMs),
      }
    }

    if (options?.touchReadAt) {
      const touched = await this.touchTopicReadAt(
        target,
        safeFilename,
        filePath,
      )
      if (!touched) return null
      const refreshedInfo = await lstat(filePath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        throw error
      })
      if (!refreshedInfo) return null
      return {
        filename: safeFilename,
        layer: loc.layer,
        kind: 'topic',
        filePath,
        rawContent: touched.rawContent,
        entry: touched.entry,
        sizeBytes: refreshedInfo.size,
        updatedAt:
          touched.entry.lastWriteAt ?? Math.round(refreshedInfo.mtimeMs),
      }
    }

    return {
      filename: safeFilename,
      layer: loc.layer,
      kind: 'topic',
      filePath,
      rawContent,
      entry: {
        ...parsed.entry,
        filename: safeFilename,
        layer: loc.layer,
        filePath,
      },
      sizeBytes: info.size,
      updatedAt: parsed.entry.lastWriteAt ?? Math.round(info.mtimeMs),
    }
  }

  /** Loads `MEMORY.md` bounded to `maxChars`, returning an empty index string when absent. */
  async loadIndex(
    target: ProjectMemoryTarget,
    maxChars = DEFAULT_INDEX_MAX_CHARS,
  ): Promise<string> {
    const loc = this.resolveLayerLocation(target)
    const raw = await readFileNoFollow(loc.indexFile, {
      rootBoundary: loc.memoryDir,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
    return raw ? truncateMemoryIndex(raw, maxChars) : '# Memory Index\n'
  }

  /** Searches a single memory layer with BM25. */
  async searchLayer(
    target: ProjectMemoryTarget,
    query: string,
    topK = 5,
  ): Promise<ProjectMemorySearchHit[]> {
    return bm25SearchMemories(await this.listLayerEntries(target), query, topK)
  }

  /** Searches accessible memory layers for a project (gated by `useAccountMemory`). */
  async search(
    slug: string,
    query: string,
    options?: { useAccountMemory?: boolean; topK?: number },
  ): Promise<ProjectMemorySearchHit[]> {
    const entries = await this.listEntries(slug, {
      useAccountMemory: options?.useAccountMemory,
    })
    return bm25SearchMemories(entries, query, options?.topK ?? 5)
  }

  /** Lints a single layer for malformed frontmatter, stale paths, duplicates, and index drift. */
  async lintLayer(
    target: ProjectMemoryTarget,
    options?: {
      baseDir?: string
      homeDir?: string
      pathExists?: (candidate: string) => Promise<boolean>
    },
  ): Promise<ProjectMemoryLintReport[]> {
    const loc = this.resolveLayerLocation(target)
    const baseDir = options?.baseDir ?? this.defaultProjectDir
    const homeDir = options?.homeDir?.trim() || this.homeDir
    const checkPath =
      options?.pathExists ??
      ((candidate: string) => localPathExists(candidate, baseDir, homeDir))
    const { entries, malformed, sizeBytesByFilename } =
      await scanMemoryLayerTopicFiles(loc)
    const indexRaw = await readFileNoFollow(loc.indexFile, {
      rootBoundary: loc.memoryDir,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
    return await buildMemoryLintReports({
      layer: loc.layer,
      entries,
      malformed,
      indexRaw,
      checkPath,
      sizeBytesByFilename,
    })
  }

  /** Lints accessible layers for a project (project + account when `useAccountMemory` is true). */
  async lint(
    slug: string,
    options?: {
      useAccountMemory?: boolean
      baseDir?: string
      homeDir?: string
      pathExists?: (candidate: string) => Promise<boolean>
    },
  ): Promise<ProjectMemoryLintReport[]> {
    const includeAccount = await this.resolveUseAccountMemory(
      slug,
      options?.useAccountMemory,
    )
    const projectReports = await this.lintLayer(
      { layer: 'project', slug },
      options,
    )
    if (!includeAccount) return projectReports
    return [
      ...projectReports,
      ...(await this.lintLayer({ layer: 'account' }, options)),
    ]
  }

  // --- Virtual-path OCC Memory 2.0 API ---

  private virtualHostContext(): VirtualMemoryHostContext {
    return {
      root: this.root,
      requireProject: async (slug: string) => {
        const project = await this.store.getProject(slug)
        if (!project) throw new Error(`Project "${slug}" does not exist.`)
        return project
      },
      withProjectLayerLock: <T>(
        slug: string,
        fn: (loc: MemoryLayerLocation) => Promise<T>,
      ) => this.withLayerLock({ layer: 'project', slug }, fn),
    }
  }

  vList = (
    slug: string,
    options?: VirtualMemoryListOptions,
  ): Promise<VirtualMemoryListResult> =>
    virtualListMemory(this.virtualHostContext(), slug, options)

  vRead = (
    slug: string,
    virtualPath: string,
  ): Promise<ProjectMemoryReadResult | null> =>
    virtualReadMemory(this.virtualHostContext(), slug, virtualPath)

  vWrite = (
    slug: string,
    input: VirtualMemoryWriteInput,
  ): Promise<ProjectMemoryReadResult> =>
    virtualWriteMemory(this.virtualHostContext(), slug, input)

  vAppend = (
    slug: string,
    input: VirtualMemoryAppendInput,
  ): Promise<ProjectMemoryReadResult> =>
    virtualAppendMemory(this.virtualHostContext(), slug, input)

  vStrReplace = (
    slug: string,
    input: VirtualMemoryStrReplaceInput,
  ): Promise<ProjectMemoryReadResult> =>
    virtualStrReplaceMemory(this.virtualHostContext(), slug, input)

  vDelete = (
    slug: string,
    input: VirtualMemoryDeleteInput,
  ): Promise<VirtualMemoryDeleteResult> =>
    virtualDeleteMemory(this.virtualHostContext(), slug, input)
}
