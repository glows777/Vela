/**
 * Single-layer filesystem primitives for `ProjectMemoryService`:
 * directory initialization (`0700`/`0600`), symlink-safe topic scanning,
 * collision-safe filename selection, and atomic topic + `MEMORY.md` writes.
 */

import { createHash } from 'node:crypto'
import { access, chmod, lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  PROJECT_MEMORY_INDEX_FILE,
  type ProjectMemoryEntry,
  type ProjectMemoryFileSummary,
  type ProjectMemoryLayer,
  type ProjectMemoryType,
} from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
} from './atomic-fs.ts'
import {
  assertSafeMemoryFilename,
  buildMemoryIndexContent,
  memorySlug,
  mergeSources,
  parseMemoryFrontmatter,
  serializeMemoryEntry,
  sortMemoryEntries,
} from './memory-format.ts'
import {
  assertContainedPath,
  resolveProjectLayout,
  type VelaProjectsRootLayout,
} from './paths.ts'

export const MEMORY_MAX_READ_BYTES = 512 * 1024

function expandHomePath(candidate: string, homeDir?: string): string {
  if (
    candidate === '~' ||
    candidate.startsWith('~/') ||
    candidate.startsWith('~\\')
  ) {
    const home = homeDir?.trim() || homedir()
    return candidate === '~' ? home : join(home, candidate.slice(2))
  }
  return candidate
}

export async function localPathExists(
  candidate: string,
  baseDir: string,
  homeDir?: string,
): Promise<boolean> {
  const expanded = expandHomePath(candidate, homeDir)
  const abs = isAbsolute(expanded) ? expanded : join(baseDir, expanded)
  try {
    await access(abs)
    return true
  } catch {
    return false
  }
}

export type MemoryLayerLocation = {
  layer: ProjectMemoryLayer
  memoryDir: string
  managedMemoryDir?: string
  instructionsFile?: string
  indexFile: string
  lockFile: string
  lockBoundary: string
  boundary: string
}

export function resolveMemoryLayerLocation(
  root: VelaProjectsRootLayout,
  target: { layer: 'project'; slug: string } | { layer: 'account' },
): MemoryLayerLocation {
  if (target.layer === 'account') {
    const memoryDir = root.accountMemoryDir
    return {
      layer: 'account',
      memoryDir,
      indexFile: root.accountMemoryIndexFile,
      lockFile: assertContainedPath(memoryDir, join(memoryDir, '.memory.lock')),
      lockBoundary: memoryDir,
      boundary: root.agentDir,
    }
  }
  const layout = resolveProjectLayout(root, target.slug)
  return {
    layer: 'project',
    memoryDir: layout.memoryDir,
    managedMemoryDir: layout.managedMemoryDir,
    instructionsFile: layout.instructionsFile,
    indexFile: layout.memoryIndexFile,
    lockFile: layout.memoryLockFile,
    lockBoundary: layout.projectsRoot,
    boundary: layout.projectDir,
  }
}

/**
 * Ensures private `0700` directories exist for a memory layer.
 * For project layers, MUST only be called after verifying `project.json` exists inside
 * `loc.lockFile` so concurrent `deleteProject` never resurrects a deleted project dir.
 */
export async function ensureMemoryLayerDirs(
  root: VelaProjectsRootLayout,
  loc: MemoryLayerLocation,
): Promise<void> {
  if (loc.layer === 'account') {
    await ensurePrivateDir(root.agentDir, { mode: PRIVATE_DIR_MODE })
  }
  await ensurePrivateDir(loc.memoryDir, {
    rootBoundary: loc.boundary,
    mode: PRIVATE_DIR_MODE,
  })
}

/**
 * Ensures `MEMORY.md` exists and has strict `0600` permissions.
 * MUST only be called while holding `loc.lockFile` to prevent concurrent
 * writers from overwriting a populated `MEMORY.md` back to an empty header.
 */
export async function ensureMemoryIndexLocked(
  loc: MemoryLayerLocation,
): Promise<void> {
  const indexStat = await lstat(loc.indexFile).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!indexStat) {
    await writeFileAtomic(loc.indexFile, '# Memory Index\n', {
      rootBoundary: loc.memoryDir,
      mode: PRIVATE_FILE_MODE,
    })
  } else if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
    throw new Error(`Refusing non-regular memory index at ${loc.indexFile}.`)
  } else {
    await chmod(loc.indexFile, PRIVATE_FILE_MODE)
  }
}

/**
 * Scans a memory directory safely for regular non-hidden `*.md` files,
 * rejecting any symbolic link and returning sorted `{ filename, filePath, raw }` records.
 */
export async function readDirectoryMarkdownFiles(params: {
  dirPath: string
  rootBoundary: string
  includeIndex: boolean
  skipFilenames?: ReadonlySet<string>
}): Promise<Array<{ filename: string; filePath: string; raw: string }>> {
  assertContainedPath(params.rootBoundary, params.dirPath, { allowEqual: true })
  const dirEntries = await readdir(params.dirPath, {
    withFileTypes: true,
  }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!dirEntries) return []

  const results: Array<{ filename: string; filePath: string; raw: string }> = []
  const sortedNames = dirEntries
    .map((item) => item.name)
    .sort((a, b) => a.localeCompare(b))

  for (const filename of sortedNames) {
    if (filename.startsWith('.') || !filename.endsWith('.md')) continue
    if (params.skipFilenames?.has(filename)) continue
    if (
      !params.includeIndex &&
      filename.toLowerCase() === PROJECT_MEMORY_INDEX_FILE.toLowerCase()
    ) {
      continue
    }
    const filePath = assertContainedPath(
      params.rootBoundary,
      join(params.dirPath, filename),
    )
    const info = await lstat(filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!info) continue
    if (info.isSymbolicLink()) {
      throw new Error(
        `Refusing symbolic link inside memory directory: ${filePath}`,
      )
    }
    if (!info.isFile()) continue
    const raw = await readFileNoFollow(filePath, {
      rootBoundary: params.rootBoundary,
      maxBytes: MEMORY_MAX_READ_BYTES,
    })
    if (raw === null) continue
    results.push({ filename, filePath, raw })
  }
  return results
}

export async function scanMemoryLayerTopicFiles(
  loc: MemoryLayerLocation,
): Promise<{
  entries: ProjectMemoryEntry[]
  malformed: Array<{ filename: string; filePath: string; error: string }>
  sizeBytesByFilename: Map<string, number>
}> {
  const files = await readDirectoryMarkdownFiles({
    dirPath: loc.memoryDir,
    rootBoundary: loc.memoryDir,
    includeIndex: false,
  })
  const entries: ProjectMemoryEntry[] = []
  const malformed: Array<{
    filename: string
    filePath: string
    error: string
  }> = []
  const sizeBytesByFilename = new Map<string, number>()
  const defaultType: ProjectMemoryType =
    loc.layer === 'account' ? 'user' : 'project'

  for (const { filename, filePath, raw } of files) {
    sizeBytesByFilename.set(filename, Buffer.byteLength(raw, 'utf8'))
    const parsed = parseMemoryFrontmatter(raw, { defaultType })
    if (!parsed.ok) {
      malformed.push({ filename, filePath, error: parsed.error })
      continue
    }
    entries.push({ ...parsed.entry, filename, layer: loc.layer, filePath })
  }

  return { entries, malformed, sizeBytesByFilename }
}

export async function resolveMemoryFilenameForSave(
  loc: MemoryLayerLocation,
  entries: readonly ProjectMemoryEntry[],
  input: { name: string; type: ProjectMemoryType; filename?: string },
): Promise<string> {
  if (input.filename) return assertSafeMemoryFilename(input.filename)
  const existingSame = entries.find(
    (item) => item.type === input.type && item.name === input.name,
  )
  if (existingSame) return existingSame.filename

  const slug = memorySlug(input.name)
  const canonical = `${input.type}_${slug}.md`
  if (!entries.some((item) => item.filename === canonical)) {
    const canonicalPath = assertContainedPath(
      loc.memoryDir,
      join(loc.memoryDir, canonical),
    )
    const exists = await lstat(canonicalPath)
      .then(() => true)
      .catch(() => false)
    if (!exists) return canonical
  }

  const hash = createHash('sha256').update(input.name).digest('hex').slice(0, 8)
  const shortBase = slug.slice(0, 55).replace(/-+$/g, '') || 'note'
  let candidate = `${input.type}_${shortBase}-${hash}.md`
  let counter = 2
  const occupiedNames = new Set(entries.map((item) => item.filename))
  while (occupiedNames.has(candidate)) {
    candidate = `${input.type}_${shortBase}-${hash}-${counter++}.md`
  }
  return assertSafeMemoryFilename(candidate)
}

export async function writeMemoryEntryAndRebuildIndex(
  loc: MemoryLayerLocation,
  entries: ProjectMemoryEntry[],
  filename: string,
  record: {
    name: string
    description: string
    type: ProjectMemoryType
    content: string
    sourceThreadId?: string
    sources?: readonly string[]
    previous?: ProjectMemoryEntry
  },
): Promise<ProjectMemoryEntry> {
  const filePath = assertContainedPath(
    loc.memoryDir,
    join(loc.memoryDir, filename),
  )
  const now = Math.max(Date.now(), (record.previous?.lastWriteAt ?? 0) + 1)
  const sources = mergeSources(
    record.previous?.sources,
    record.sources,
    record.sourceThreadId,
  )
  const sourceThreadId =
    record.sourceThreadId?.trim() || record.previous?.sourceThreadId

  await writeFileAtomic(
    filePath,
    serializeMemoryEntry({
      name: record.name,
      description: record.description,
      type: record.type,
      content: record.content,
      lastWriteAt: now,
      lastReadAt: now,
      sourceThreadId,
      sources,
    }),
    { rootBoundary: loc.memoryDir, mode: PRIVATE_FILE_MODE },
  )

  const saved: ProjectMemoryEntry = {
    filename,
    layer: loc.layer,
    name: record.name,
    description: record.description,
    type: record.type,
    content: record.content,
    filePath,
    lastWriteAt: now,
    lastReadAt: now,
    ...(sourceThreadId ? { sourceThreadId } : {}),
    ...(sources ? { sources } : {}),
  }

  const nextEntries = entries.filter((item) => item.filename !== filename)
  nextEntries.push(saved)
  await writeFileAtomic(loc.indexFile, buildMemoryIndexContent(nextEntries), {
    rootBoundary: loc.memoryDir,
    mode: PRIVATE_FILE_MODE,
  })
  return saved
}

export async function listMemoryLayerFileSummaries(
  loc: MemoryLayerLocation,
): Promise<ProjectMemoryFileSummary[]> {
  const { entries } = await scanMemoryLayerTopicFiles(loc)
  const summaries: ProjectMemoryFileSummary[] = []

  const indexStat = await lstat(loc.indexFile).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (indexStat) {
    if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
      throw new Error(`Refusing non-regular memory index at ${loc.indexFile}.`)
    }
    summaries.push({
      filename: PROJECT_MEMORY_INDEX_FILE,
      layer: loc.layer,
      kind: 'index',
      name: PROJECT_MEMORY_INDEX_FILE,
      description: 'Memory index read by every thread',
      entryCount: entries.length,
      sizeBytes: indexStat.size,
      updatedAt: Math.round(indexStat.mtimeMs),
    })
  }

  for (const entry of sortMemoryEntries(entries)) {
    const info = await lstat(entry.filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!info) continue
    summaries.push({
      filename: entry.filename,
      layer: loc.layer,
      kind: 'topic',
      name: entry.name,
      description: entry.description,
      type: entry.type,
      sizeBytes: info.size,
      updatedAt: entry.lastWriteAt ?? Math.round(info.mtimeMs),
      ...(entry.sourceThreadId ? { sourceThreadId: entry.sourceThreadId } : {}),
    })
  }
  return summaries
}
