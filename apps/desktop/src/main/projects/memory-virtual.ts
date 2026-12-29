/**
 * Virtual-path OCC Project Memory 2.0 operations (`/channel_private/`,
 * `/channel_private/managed/`, `/account/`) for `ProjectMemoryService`.
 */

import { lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PROJECT_MEMORY_INDEX_FILE,
  type ProjectMemoryReadResult,
  type ProjectMemoryVirtualEntry,
  type ProjectRecord,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
} from './atomic-fs.ts'
import {
  buildMemoryIndexContent,
  buildMemoryPreview,
  computeMemoryVersion,
  normalizeMemoryRaw,
  parseMemoryFrontmatter,
} from './memory-format.ts'
import {
  MEMORY_MAX_READ_BYTES,
  type MemoryLayerLocation,
  readDirectoryMarkdownFiles,
  scanMemoryLayerTopicFiles,
} from './memory-layer-fs.ts'
import {
  assertMemoryIfVersion,
  assertWritableVirtualPath,
  MemoryVersionConflictError,
  PROJECT_MEMORY_TRUST_NOTICE,
  parseVirtualListPrefix,
  parseVirtualMemoryPath,
  validateVirtualMemoryContent,
  type WritableVirtualPath,
} from './memory-virtual-validate.ts'
import {
  assertContainedPath,
  resolveProjectLayout,
  type VelaProjectsRootLayout,
} from './paths.ts'

export { MemoryVersionConflictError, PROJECT_MEMORY_TRUST_NOTICE }

const MANAGED_INSTRUCTIONS_FILENAME = 'instructions.md'

export type VirtualMemoryListOptions = {
  pathPrefix?: string
  includePreview?: boolean
}

export type VirtualMemoryListResult = {
  entries: ProjectMemoryVirtualEntry[]
  trustNotice: string
}

export type VirtualMemoryWriteInput = {
  path: string
  content: string
  ifVersion: string
}

export type VirtualMemoryAppendInput = {
  path: string
  content: string
  ifVersion: string
}

export type VirtualMemoryStrReplaceInput = {
  path: string
  oldStr: string
  newStr: string
  ifVersion: string
}

export type VirtualMemoryDeleteInput = {
  path: string
  ifVersion: string
}

export type VirtualMemoryDeleteResult = {
  path: string
  deleted: true
}

export type VirtualMemoryHostContext = {
  readonly root: VelaProjectsRootLayout
  requireProject(slug: string): Promise<ProjectRecord>
  withProjectLayerLock<T>(
    slug: string,
    fn: (loc: MemoryLayerLocation) => Promise<T>,
  ): Promise<T>
}

async function readManagedInstructions(
  layout: ReturnType<typeof resolveProjectLayout>,
): Promise<string | null> {
  const projected = await readFileNoFollow(layout.instructionsFile, {
    rootBoundary: layout.projectDir,
    maxBytes: MEMORY_MAX_READ_BYTES,
  })
  if (projected !== null && projected.trim().length > 0) return projected
  const physicalPath = assertContainedPath(
    layout.managedMemoryDir,
    join(layout.managedMemoryDir, MANAGED_INSTRUCTIONS_FILENAME),
  )
  const physical = await readFileNoFollow(physicalPath, {
    rootBoundary: layout.memoryDir,
    maxBytes: MEMORY_MAX_READ_BYTES,
  })
  return physical ?? projected
}

function makeVirtualEntry(input: {
  path: string
  raw: string
  readOnly: boolean
  includePreview: boolean
  defaultName: string
  defaultDescription: string
  parseFrontmatter: boolean
  fallbackPlainManaged?: boolean
}): ProjectMemoryVirtualEntry {
  let name = input.defaultName
  let description = input.defaultDescription
  if (input.parseFrontmatter) {
    const parsed = parseMemoryFrontmatter(input.raw)
    if (parsed.ok) {
      name = parsed.entry.name
      description = parsed.entry.description
    } else if (!input.fallbackPlainManaged) {
      description = '(malformed frontmatter)'
    }
  }
  return {
    path: input.path,
    name,
    description,
    version: computeMemoryVersion(input.raw),
    sizeBytes: Buffer.byteLength(input.raw, 'utf8'),
    readOnly: input.readOnly,
    ...(input.includePreview ? { preview: buildMemoryPreview(input.raw) } : {}),
  }
}

async function listDirectoryMarkdownEntries(params: {
  dirPath: string
  rootBoundary: string
  virtualDirPrefix: string
  readOnly: boolean
  includePreview: boolean
  skipFilenames?: ReadonlySet<string>
  defaultDescription: string
  fallbackPlainManaged?: boolean
}): Promise<ProjectMemoryVirtualEntry[]> {
  const files = await readDirectoryMarkdownFiles({
    dirPath: params.dirPath,
    rootBoundary: params.rootBoundary,
    includeIndex: true,
    skipFilenames: params.skipFilenames,
  })
  const indexEntries: ProjectMemoryVirtualEntry[] = []
  const topicEntries: ProjectMemoryVirtualEntry[] = []

  for (const { filename, raw } of files) {
    const isIndex =
      filename.toLowerCase() === PROJECT_MEMORY_INDEX_FILE.toLowerCase()
    const canonicalName = isIndex ? PROJECT_MEMORY_INDEX_FILE : filename
    const entry = makeVirtualEntry({
      path: `${params.virtualDirPrefix}${canonicalName}`,
      raw,
      readOnly: params.readOnly,
      includePreview: params.includePreview,
      defaultName: isIndex
        ? PROJECT_MEMORY_INDEX_FILE
        : filename.replace(/\.md$/i, ''),
      defaultDescription: isIndex
        ? 'Memory index read by every thread'
        : params.defaultDescription,
      parseFrontmatter: !isIndex,
      fallbackPlainManaged: params.fallbackPlainManaged,
    })
    if (isIndex) indexEntries.push(entry)
    else topicEntries.push(entry)
  }

  return [...indexEntries, ...topicEntries]
}

async function rebuildProjectIndexLocked(
  loc: MemoryLayerLocation,
): Promise<void> {
  const { entries } = await scanMemoryLayerTopicFiles(loc)
  await writeFileAtomic(loc.indexFile, buildMemoryIndexContent(entries), {
    rootBoundary: loc.memoryDir,
    mode: PRIVATE_FILE_MODE,
  })
}

async function readExistingAndAssertVersionLocked(
  loc: MemoryLayerLocation,
  parsed: WritableVirtualPath,
  ifVersion: string,
): Promise<{ filePath: string; existing: string }> {
  const filePath = assertContainedPath(
    loc.memoryDir,
    join(loc.memoryDir, parsed.filename),
  )
  const existing = await readFileNoFollow(filePath, {
    rootBoundary: loc.memoryDir,
    maxBytes: MEMORY_MAX_READ_BYTES,
  })
  if (existing === null) {
    throw new Error(`Memory file "${parsed.virtualPath}" does not exist.`)
  }
  const currentVersion = computeMemoryVersion(existing)
  if (currentVersion !== ifVersion) {
    throw new MemoryVersionConflictError({
      path: parsed.virtualPath,
      expectedVersion: ifVersion,
      currentVersion,
      currentContent: existing,
    })
  }
  return { filePath, existing }
}

async function commitVirtualWriteLocked(
  loc: MemoryLayerLocation,
  parsed: WritableVirtualPath,
  filePath: string,
  validatedContent: string,
): Promise<ProjectMemoryReadResult> {
  await writeFileAtomic(filePath, validatedContent, {
    rootBoundary: loc.memoryDir,
    mode: PRIVATE_FILE_MODE,
  })
  if (!parsed.isIndex) {
    await rebuildProjectIndexLocked(loc)
  }
  return {
    path: parsed.virtualPath,
    content: validatedContent,
    version: computeMemoryVersion(validatedContent),
    sizeBytes: Buffer.byteLength(validatedContent, 'utf8'),
    readOnly: false,
  }
}

export async function virtualListMemory(
  ctx: VirtualMemoryHostContext,
  slug: string,
  options: VirtualMemoryListOptions = {},
): Promise<VirtualMemoryListResult> {
  const project = await ctx.requireProject(slug)
  const layout = resolveProjectLayout(ctx.root, project.slug)
  const prefix = parseVirtualListPrefix(options.pathPrefix)
  const includePreview = options.includePreview === true
  const entries: ProjectMemoryVirtualEntry[] = []

  if (prefix === 'all' || prefix === 'channel_private') {
    entries.push(
      ...(await listDirectoryMarkdownEntries({
        dirPath: layout.memoryDir,
        rootBoundary: layout.memoryDir,
        virtualDirPrefix: '/channel_private/',
        readOnly: false,
        includePreview,
        defaultDescription: 'Project memory note',
      })),
    )
  }

  if (
    prefix === 'all' ||
    prefix === 'channel_private' ||
    prefix === 'managed'
  ) {
    const skipManaged = new Set<string>()
    const instructionsRaw = await readFileNoFollow(layout.instructionsFile, {
      rootBoundary: layout.projectDir,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
    if (instructionsRaw !== null && instructionsRaw.trim().length > 0) {
      skipManaged.add(MANAGED_INSTRUCTIONS_FILENAME)
      entries.push(
        makeVirtualEntry({
          path: `/channel_private/managed/${MANAGED_INSTRUCTIONS_FILENAME}`,
          raw: instructionsRaw,
          readOnly: true,
          includePreview,
          defaultName: 'instructions',
          defaultDescription: 'Project managed instructions (read-only)',
          parseFrontmatter: false,
        }),
      )
    }
    entries.push(
      ...(await listDirectoryMarkdownEntries({
        dirPath: layout.managedMemoryDir,
        rootBoundary: layout.memoryDir,
        virtualDirPrefix: '/channel_private/managed/',
        readOnly: true,
        includePreview,
        skipFilenames: skipManaged,
        defaultDescription: 'Managed project memory (read-only)',
        fallbackPlainManaged: true,
      })),
    )
  }

  if ((prefix === 'all' || prefix === 'account') && project.useAccountMemory) {
    entries.push(
      ...(await listDirectoryMarkdownEntries({
        dirPath: ctx.root.accountMemoryDir,
        rootBoundary: ctx.root.accountMemoryDir,
        virtualDirPrefix: '/account/',
        readOnly: true,
        includePreview,
        defaultDescription: 'Account memory note (read-only)',
      })),
    )
  }

  return { entries, trustNotice: PROJECT_MEMORY_TRUST_NOTICE }
}

export async function virtualReadMemory(
  ctx: VirtualMemoryHostContext,
  slug: string,
  virtualPath: string,
): Promise<ProjectMemoryReadResult | null> {
  const project = await ctx.requireProject(slug)
  const layout = resolveProjectLayout(ctx.root, project.slug)
  const parsed = parseVirtualMemoryPath(virtualPath)

  let raw: string | null
  if (parsed.scope === 'account') {
    if (!project.useAccountMemory) {
      throw new Error(
        `Account memory is disabled for project "${project.slug}" (useAccountMemory is false).`,
      )
    }
    const filePath = assertContainedPath(
      ctx.root.accountMemoryDir,
      join(ctx.root.accountMemoryDir, parsed.filename),
    )
    raw = await readFileNoFollow(filePath, {
      rootBoundary: ctx.root.accountMemoryDir,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
  } else if (parsed.scope === 'managed') {
    raw =
      parsed.filename === MANAGED_INSTRUCTIONS_FILENAME
        ? await readManagedInstructions(layout)
        : await readFileNoFollow(
            assertContainedPath(
              layout.managedMemoryDir,
              join(layout.managedMemoryDir, parsed.filename),
            ),
            { rootBoundary: layout.memoryDir, maxBytes: MEMORY_MAX_READ_BYTES },
          )
  } else {
    raw = await readFileNoFollow(
      assertContainedPath(
        layout.memoryDir,
        join(layout.memoryDir, parsed.filename),
      ),
      { rootBoundary: layout.memoryDir, maxBytes: MEMORY_MAX_READ_BYTES },
    )
  }

  if (raw === null) return null
  return {
    path: parsed.virtualPath,
    content: raw,
    version: computeMemoryVersion(raw),
    sizeBytes: Buffer.byteLength(raw, 'utf8'),
    readOnly: parsed.readOnly,
  }
}

export async function virtualWriteMemory(
  ctx: VirtualMemoryHostContext,
  slug: string,
  input: VirtualMemoryWriteInput,
): Promise<ProjectMemoryReadResult> {
  const parsed = assertWritableVirtualPath(input.path)
  const ifVersion = assertMemoryIfVersion(input.ifVersion, { allowNew: true })
  const validated = validateVirtualMemoryContent(parsed, input.content)

  return await ctx.withProjectLayerLock(slug, async (loc) => {
    const filePath = assertContainedPath(
      loc.memoryDir,
      join(loc.memoryDir, parsed.filename),
    )
    if (ifVersion === 'new') {
      const existing = await readFileNoFollow(filePath, {
        rootBoundary: loc.memoryDir,
        maxBytes: MEMORY_MAX_READ_BYTES,
      })
      if (existing !== null) {
        throw new MemoryVersionConflictError({
          path: parsed.virtualPath,
          expectedVersion: 'new',
          currentVersion: computeMemoryVersion(existing),
          currentContent: existing,
        })
      }
    } else {
      await readExistingAndAssertVersionLocked(loc, parsed, ifVersion)
    }
    return await commitVirtualWriteLocked(loc, parsed, filePath, validated)
  })
}

export async function virtualAppendMemory(
  ctx: VirtualMemoryHostContext,
  slug: string,
  input: VirtualMemoryAppendInput,
): Promise<ProjectMemoryReadResult> {
  const parsed = assertWritableVirtualPath(input.path)
  const ifVersion = assertMemoryIfVersion(input.ifVersion, { allowNew: false })
  if (
    typeof input.content !== 'string' ||
    input.content.includes('\0') ||
    !input.content.trim()
  ) {
    throw new Error(
      `Invalid append content for "${parsed.virtualPath}": expected a non-empty UTF-8 string without NUL bytes.`,
    )
  }
  const addition = normalizeMemoryRaw(input.content)

  return await ctx.withProjectLayerLock(slug, async (loc) => {
    const { filePath, existing } = await readExistingAndAssertVersionLocked(
      loc,
      parsed,
      ifVersion,
    )
    const base = normalizeMemoryRaw(existing)
    const nextRaw = base.endsWith('\n')
      ? `${base}${addition}`
      : `${base}\n${addition}`
    const validated = validateVirtualMemoryContent(parsed, nextRaw)
    return await commitVirtualWriteLocked(loc, parsed, filePath, validated)
  })
}

export async function virtualStrReplaceMemory(
  ctx: VirtualMemoryHostContext,
  slug: string,
  input: VirtualMemoryStrReplaceInput,
): Promise<ProjectMemoryReadResult> {
  const parsed = assertWritableVirtualPath(input.path)
  const ifVersion = assertMemoryIfVersion(input.ifVersion, { allowNew: false })
  if (
    typeof input.oldStr !== 'string' ||
    !input.oldStr ||
    input.oldStr.includes('\0')
  ) {
    throw new Error(
      `Invalid oldStr for "${parsed.virtualPath}": expected a non-empty string without NUL bytes.`,
    )
  }
  if (typeof input.newStr !== 'string' || input.newStr.includes('\0')) {
    throw new Error(
      `Invalid newStr for "${parsed.virtualPath}": expected a string without NUL bytes.`,
    )
  }
  const oldNorm = normalizeMemoryRaw(input.oldStr)
  const newNorm = normalizeMemoryRaw(input.newStr)

  return await ctx.withProjectLayerLock(slug, async (loc) => {
    const { filePath, existing } = await readExistingAndAssertVersionLocked(
      loc,
      parsed,
      ifVersion,
    )
    const base = normalizeMemoryRaw(existing)
    const firstIdx = base.indexOf(oldNorm)
    if (firstIdx === -1) {
      throw new Error(
        `String replacement failed on "${parsed.virtualPath}": oldStr matched 0 times.`,
      )
    }
    if (base.indexOf(oldNorm, firstIdx + 1) !== -1) {
      throw new Error(
        `String replacement failed on "${parsed.virtualPath}": oldStr matched multiple times; provide more surrounding context for a unique match.`,
      )
    }
    const nextRaw =
      base.slice(0, firstIdx) + newNorm + base.slice(firstIdx + oldNorm.length)
    const validated = validateVirtualMemoryContent(parsed, nextRaw)
    return await commitVirtualWriteLocked(loc, parsed, filePath, validated)
  })
}

export async function virtualDeleteMemory(
  ctx: VirtualMemoryHostContext,
  slug: string,
  input: VirtualMemoryDeleteInput,
): Promise<VirtualMemoryDeleteResult> {
  const parsed = assertWritableVirtualPath(input.path)
  if (parsed.isIndex) {
    throw new Error(
      `Cannot delete reserved memory index "${parsed.virtualPath}".`,
    )
  }
  const ifVersion = assertMemoryIfVersion(input.ifVersion, { allowNew: false })

  return await ctx.withProjectLayerLock(slug, async (loc) => {
    const { filePath } = await readExistingAndAssertVersionLocked(
      loc,
      parsed,
      ifVersion,
    )
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(
        `Refusing to delete non-regular memory entry at ${filePath}.`,
      )
    }
    await unlink(filePath)
    await rebuildProjectIndexLocked(loc)
    return { path: parsed.virtualPath, deleted: true }
  })
}
