/**
 * Path containment validation, strict `.manifest.json` schema validation,
 * and tree filtering/sorting helpers for `ProjectLibraryService`.
 */

import { isAbsolute } from 'node:path'
import {
  LIBRARY_ARTIFACTS_DIR,
  LIBRARY_LINKED_PATH_PREFIX,
  LIBRARY_MANIFEST_FILE,
  type LibraryArtifactProvenance,
  type LibraryFileTypeFilter,
  type LibraryLinkedFolder,
  type LibraryManifest,
  type LibraryNode,
  type LibrarySortDirection,
  type LibrarySortField,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readJsonStrict,
  writeJsonAtomic,
} from './atomic-fs.ts'
import type { ProjectLayout } from './paths.ts'
import {
  assertFiniteTimestamp,
  assertNonEmptyString,
  isRecord,
} from './store-schemas.ts'

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const ATOMIC_TEMP_FILE_RE = /^\..+\.tmp\.\d+\./
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/
const LINKED_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const VALID_TYPE_FILTERS = new Set<LibraryFileTypeFilter>([
  'all',
  'folders',
  'markdown',
  'json',
  'code',
  'image',
  'other',
])
const VALID_SORT_FIELDS = new Set<LibrarySortField>([
  'name',
  'modifiedAt',
  'size',
])
const VALID_SORT_DIRS = new Set<LibrarySortDirection>(['asc', 'desc'])

export type NormalizedRelativePath = {
  path: string
  segments: string[]
}

export type ParsedLinkedPath = {
  linkedFolderId: string
  relativePath: string
  segments: string[]
}

export function isIgnoredManagedEntry(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower === LIBRARY_MANIFEST_FILE.toLowerCase() ||
    lower === '.ds_store' ||
    ATOMIC_TEMP_FILE_RE.test(name)
  )
}

const IGNORED_LINKED_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.cache',
  '.next',
  '.nuxt',
  '.turbo',
  'dist',
  'build',
  'target',
])

export function isIgnoredLinkedEntry(
  name: string,
  options?: { isDirectory?: boolean },
): boolean {
  if (name.toLowerCase() === '.ds_store' || name === '.git') return true
  return Boolean(options?.isDirectory && IGNORED_LINKED_DIR_NAMES.has(name))
}

function isReservedLibrarySegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  return (
    lower === LIBRARY_MANIFEST_FILE.toLowerCase() ||
    lower.startsWith(`${LIBRARY_MANIFEST_FILE.toLowerCase()}.`) ||
    ATOMIC_TEMP_FILE_RE.test(segment)
  )
}

/**
 * Validates and normalizes a relative POSIX path (for managed files or linked subpaths).
 * Rejects NUL bytes, backslashes, absolute paths, Windows drives, `.` and `..`, and empty segments.
 */
export function normalizeRelativePosixPath(
  rawPath: string,
  options?: { allowTrailingSlash?: boolean; pathKind?: string },
): NormalizedRelativePath {
  const pathKind = options?.pathKind ?? 'library path'
  if (typeof rawPath !== 'string') {
    throw new Error(`Invalid ${pathKind}: expected a string.`)
  }
  if (rawPath.includes('\0')) {
    throw new Error(`Invalid ${pathKind}: NUL bytes are not allowed.`)
  }
  if (rawPath.includes('\\')) {
    throw new Error(
      `Invalid ${pathKind} "${rawPath}": backslashes are not allowed; use POSIX "/" separators.`,
    )
  }
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new Error(`Invalid ${pathKind}: path cannot be empty.`)
  }
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    WINDOWS_DRIVE_PREFIX_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid ${pathKind} "${rawPath}": relative path required (absolute paths are not allowed).`,
    )
  }

  const stripped =
    options?.allowTrailingSlash && trimmed.endsWith('/')
      ? trimmed.slice(0, -1)
      : trimmed
  if (!stripped) {
    throw new Error(`Invalid ${pathKind} "${rawPath}": path cannot be empty.`)
  }

  const segments = stripped.split('/')
  for (const segment of segments) {
    if (!segment) {
      throw new Error(
        `Invalid ${pathKind} "${rawPath}": empty path segments ("//") or trailing slashes are not allowed.`,
      )
    }
    if (segment === '.' || segment === '..') {
      throw new Error(
        `Invalid ${pathKind} "${rawPath}": path traversal ("." or "..") is not allowed.`,
      )
    }
  }
  return { path: segments.join('/'), segments }
}

/**
 * Normalizes and validates a managed path inside `~/.vela/projects/<slug>/library/`.
 * Blocks reserved `.manifest.json`, atomic temp files, `@linked`, and wrong-case `artifacts`.
 */
export function normalizeManagedLibraryPath(
  rawPath: string,
  options?: { allowTrailingSlash?: boolean; allowArtifactsRoot?: boolean },
): NormalizedRelativePath {
  const normalized = normalizeRelativePosixPath(rawPath, {
    allowTrailingSlash: options?.allowTrailingSlash,
    pathKind: 'library path',
  })
  const first = normalized.segments[0]!
  const firstLower = first.toLowerCase()

  if (firstLower === LIBRARY_LINKED_PATH_PREFIX.toLowerCase()) {
    throw new Error(
      `Invalid library path "${rawPath}": "${LIBRARY_LINKED_PATH_PREFIX}" is reserved for linked local folders.`,
    )
  }
  for (const segment of normalized.segments) {
    if (isReservedLibrarySegment(segment)) {
      throw new Error(
        `Refusing access to reserved library metadata name "${segment}" in "${rawPath}".`,
      )
    }
  }
  if (
    firstLower === LIBRARY_ARTIFACTS_DIR.toLowerCase() &&
    first !== LIBRARY_ARTIFACTS_DIR
  ) {
    throw new Error(
      `Invalid library path "${rawPath}": use canonical "${LIBRARY_ARTIFACTS_DIR}" casing for the reserved Artifacts directory.`,
    )
  }
  if (
    !options?.allowArtifactsRoot &&
    normalized.segments.length === 1 &&
    first === LIBRARY_ARTIFACTS_DIR
  ) {
    throw new Error(
      `Cannot target the reserved "${LIBRARY_ARTIFACTS_DIR}" root directory directly.`,
    )
  }
  return normalized
}

/**
 * Normalizes an artifact path to canonical `Artifacts/<subpath>` inside `library/Artifacts/`.
 * Accepts either `<subpath>` (e.g. `report.md`) or `Artifacts/<subpath>`.
 */
export function normalizeArtifactsRelativePath(
  rawPath: string,
): NormalizedRelativePath & { subSegments: string[] } {
  const normalized = normalizeRelativePosixPath(rawPath, {
    pathKind: 'artifact path',
  })
  const first = normalized.segments[0]!
  const firstLower = first.toLowerCase()

  if (
    firstLower === LIBRARY_ARTIFACTS_DIR.toLowerCase() &&
    first !== LIBRARY_ARTIFACTS_DIR
  ) {
    throw new Error(
      `Invalid artifact path "${rawPath}": use canonical "${LIBRARY_ARTIFACTS_DIR}" casing.`,
    )
  }

  const subSegments =
    first === LIBRARY_ARTIFACTS_DIR
      ? normalized.segments.slice(1)
      : normalized.segments
  if (subSegments.length === 0) {
    throw new Error(
      `Invalid artifact path "${rawPath}": must specify a file inside "${LIBRARY_ARTIFACTS_DIR}/".`,
    )
  }
  for (const segment of subSegments) {
    if (
      isReservedLibrarySegment(segment) ||
      segment.toLowerCase() === LIBRARY_LINKED_PATH_PREFIX.toLowerCase()
    ) {
      throw new Error(
        `Refusing reserved segment "${segment}" in artifact path "${rawPath}".`,
      )
    }
  }
  const segments = [LIBRARY_ARTIFACTS_DIR, ...subSegments]
  return { path: segments.join('/'), segments, subSegments }
}

/**
 * Parses a virtual linked-folder path (`@linked/<id>` or `@linked/<id>/<subpath>`).
 * Returns `null` when `rawPath` does not start with `@linked`.
 */
export function parseLinkedPath(rawPath: string): ParsedLinkedPath | null {
  if (typeof rawPath !== 'string') return null
  if (rawPath.includes('\0')) {
    throw new Error('Invalid linked path: NUL bytes are not allowed.')
  }
  const trimmed = rawPath.trim()
  const prefix = LIBRARY_LINKED_PATH_PREFIX
  if (
    trimmed.toLowerCase() !== prefix.toLowerCase() &&
    !trimmed.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)
  ) {
    return null
  }
  if (!trimmed.startsWith(`${prefix}/`)) {
    throw new Error(
      `Invalid linked path "${rawPath}": expected "${prefix}/<linkedFolderId>" or "${prefix}/<linkedFolderId>/<relativePath>".`,
    )
  }
  const remainder = trimmed.slice(prefix.length + 1)
  if (!remainder || remainder.includes('\\')) {
    throw new Error(
      `Invalid linked path "${rawPath}": expected POSIX path "${prefix}/<linkedFolderId>[/<relativePath>]".`,
    )
  }
  const slashIdx = remainder.indexOf('/')
  const linkedFolderId =
    slashIdx === -1 ? remainder : remainder.slice(0, slashIdx)
  if (!LINKED_ID_RE.test(linkedFolderId)) {
    throw new Error(
      `Invalid linked folder identifier "${linkedFolderId}" in "${rawPath}".`,
    )
  }
  if (slashIdx === -1) {
    return { linkedFolderId, relativePath: '', segments: [] }
  }
  const sub = normalizeRelativePosixPath(remainder.slice(slashIdx + 1), {
    pathKind: 'linked folder subpath',
  })
  return {
    linkedFolderId,
    relativePath: sub.path,
    segments: sub.segments,
  }
}

export function formatLinkedNodePath(
  linkedFolderId: string,
  subSegments: readonly string[] = [],
): string {
  return subSegments.length === 0
    ? `${LIBRARY_LINKED_PATH_PREFIX}/${linkedFolderId}`
    : `${LIBRARY_LINKED_PATH_PREFIX}/${linkedFolderId}/${subSegments.join('/')}`
}

export function assertValidLinkedFolderName(
  rawName: string,
  filePath?: string,
): string {
  const name = assertNonEmptyString(rawName, 'linked folder name', filePath)
  if (name.includes('/') || name.includes('\\')) {
    throw new Error(
      `Invalid linked folder name "${name}"${filePath ? ` in ${filePath}` : ''}: path separators are not allowed.`,
    )
  }
  if (name === '.' || name === '..') {
    throw new Error(
      `Invalid linked folder name "${name}"${filePath ? ` in ${filePath}` : ''}: "." and ".." are not allowed.`,
    )
  }
  const lower = name.toLowerCase()
  if (
    lower === LIBRARY_ARTIFACTS_DIR.toLowerCase() ||
    lower === LIBRARY_LINKED_PATH_PREFIX.toLowerCase() ||
    isReservedLibrarySegment(name)
  ) {
    throw new Error(
      `Invalid linked folder name "${name}"${filePath ? ` in ${filePath}` : ''}: name is reserved.`,
    )
  }
  return name
}

function createEmptyLibraryManifest(now = Date.now()): LibraryManifest {
  return {
    schemaVersion: 1,
    updatedAt: now,
    linkedFolders: [],
    artifacts: {},
  }
}

export function validateLibraryManifest(
  raw: unknown,
  filePath: string,
): LibraryManifest {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid library manifest in ${filePath}: expected an object.`,
    )
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Unsupported library manifest schemaVersion in ${filePath}: expected 1.`,
    )
  }
  const updatedAt = assertFiniteTimestamp(raw.updatedAt, 'updatedAt', filePath)
  if (!Array.isArray(raw.linkedFolders)) {
    throw new Error(`Invalid linkedFolders in ${filePath}: expected an array.`)
  }

  const seenIds = new Set<string>()
  const seenNames = new Set<string>()
  const linkedFolders: LibraryLinkedFolder[] = raw.linkedFolders.map(
    (item, idx) => {
      const prefix = `linkedFolders[${idx}]`
      if (!isRecord(item)) {
        throw new Error(`Invalid ${prefix} in ${filePath}: expected an object.`)
      }
      const id = assertNonEmptyString(item.id, `${prefix}.id`, filePath)
      if (!LINKED_ID_RE.test(id)) {
        throw new Error(
          `Invalid ${prefix}.id "${id}" in ${filePath}: unsafe identifier.`,
        )
      }
      if (seenIds.has(id)) {
        throw new Error(`Duplicate linked folder id "${id}" in ${filePath}.`)
      }
      seenIds.add(id)
      const name = assertValidLinkedFolderName(
        assertNonEmptyString(item.name, `${prefix}.name`, filePath),
        filePath,
      )
      const lowerName = name.toLowerCase()
      if (seenNames.has(lowerName)) {
        throw new Error(
          `Duplicate linked folder name "${name}" in ${filePath}.`,
        )
      }
      seenNames.add(lowerName)
      const hostPath = assertNonEmptyString(
        item.hostPath,
        `${prefix}.hostPath`,
        filePath,
      )
      if (!isAbsolute(hostPath)) {
        throw new Error(
          `Invalid ${prefix}.hostPath in ${filePath}: expected an absolute path.`,
        )
      }
      const addedAt = assertFiniteTimestamp(
        item.addedAt,
        `${prefix}.addedAt`,
        filePath,
      )
      return { id, name, hostPath, addedAt }
    },
  )

  if (!isRecord(raw.artifacts)) {
    throw new Error(`Invalid artifacts map in ${filePath}: expected an object.`)
  }
  const artifacts: Record<string, LibraryArtifactProvenance> = {}
  for (const [entryKey, value] of Object.entries(raw.artifacts)) {
    const normalizedKey = normalizeManagedLibraryPath(entryKey).path
    if (entryKey !== normalizedKey) {
      throw new Error(
        `Non-canonical artifact key "${entryKey}" in ${filePath}; expected "${normalizedKey}".`,
      )
    }
    if (!isRecord(value)) {
      throw new Error(
        `Invalid artifact provenance "${entryKey}" in ${filePath}: expected an object.`,
      )
    }
    const relativePath = assertNonEmptyString(
      value.relativePath,
      `artifacts.${entryKey}.relativePath`,
      filePath,
    )
    if (relativePath !== normalizedKey) {
      throw new Error(
        `Mismatched artifact relativePath "${relativePath}" for key "${entryKey}" in ${filePath}.`,
      )
    }
    const sourceThreadId = assertNonEmptyString(
      value.sourceThreadId,
      `artifacts.${entryKey}.sourceThreadId`,
      filePath,
    )
    const sourceThreadTitle =
      value.sourceThreadTitle === undefined
        ? undefined
        : assertNonEmptyString(
            value.sourceThreadTitle,
            `artifacts.${entryKey}.sourceThreadTitle`,
            filePath,
          )
    const description =
      value.description === undefined
        ? undefined
        : assertNonEmptyString(
            value.description,
            `artifacts.${entryKey}.description`,
            filePath,
          )
    const createdAt = assertFiniteTimestamp(
      value.createdAt,
      `artifacts.${entryKey}.createdAt`,
      filePath,
    )
    artifacts[normalizedKey] = {
      relativePath: normalizedKey,
      sourceThreadId,
      ...(sourceThreadTitle !== undefined ? { sourceThreadTitle } : {}),
      ...(description !== undefined ? { description } : {}),
      createdAt,
    }
  }

  return { schemaVersion: 1, updatedAt, linkedFolders, artifacts }
}

export async function readLibraryManifest(
  layout: ProjectLayout,
): Promise<LibraryManifest> {
  const manifest = await readJsonStrict(
    layout.libraryManifestFile,
    validateLibraryManifest,
    { rootBoundary: layout.libraryDir, maxBytes: MAX_MANIFEST_BYTES },
  )
  return manifest ?? createEmptyLibraryManifest()
}

export async function writeLibraryManifest(
  layout: ProjectLayout,
  manifest: LibraryManifest,
): Promise<void> {
  await writeJsonAtomic(layout.libraryManifestFile, manifest, {
    rootBoundary: layout.libraryDir,
    mode: PRIVATE_FILE_MODE,
  })
}

export function assertValidTreeOptions(options?: {
  type?: LibraryFileTypeFilter
  sortBy?: LibrarySortField
  sortDir?: LibrarySortDirection
}): {
  type: LibraryFileTypeFilter
  sortBy: LibrarySortField
  sortDir: LibrarySortDirection
} {
  const type = options?.type ?? 'all'
  const sortBy = options?.sortBy ?? 'name'
  const sortDir = options?.sortDir ?? 'asc'
  if (!VALID_TYPE_FILTERS.has(type)) {
    throw new Error(`Invalid library type filter "${String(type)}".`)
  }
  if (!VALID_SORT_FIELDS.has(sortBy)) {
    throw new Error(`Invalid library sort field "${String(sortBy)}".`)
  }
  if (!VALID_SORT_DIRS.has(sortDir)) {
    throw new Error(`Invalid library sort direction "${String(sortDir)}".`)
  }
  return { type, sortBy, sortDir }
}

function compareNodes(
  a: LibraryNode,
  b: LibraryNode,
  sortBy: LibrarySortField,
  sortDir: LibrarySortDirection,
): number {
  const dir = sortDir === 'desc' ? -1 : 1
  if (sortBy === 'modifiedAt' && a.updatedAt !== b.updatedAt) {
    return (a.updatedAt - b.updatedAt) * dir
  }
  if (sortBy === 'size' && a.sizeBytes !== b.sizeBytes) {
    return (a.sizeBytes - b.sizeBytes) * dir
  }
  const byName = a.name.localeCompare(b.name, undefined, {
    numeric: true,
    sensitivity: 'base',
  })
  if (byName !== 0) return sortBy === 'name' ? byName * dir : byName
  const exact = a.name.localeCompare(b.name)
  if (exact !== 0) return sortBy === 'name' ? exact * dir : exact
  return a.path.localeCompare(b.path)
}

function isFolderNode(node: LibraryNode): boolean {
  return node.kind === 'directory' || node.kind === 'linked_folder'
}

function sortNodeLevel(
  nodes: LibraryNode[],
  sortBy: LibrarySortField,
  sortDir: LibrarySortDirection,
  pinArtifactsRoot: boolean,
): LibraryNode[] {
  let artifactsRoot: LibraryNode | undefined
  const folders: LibraryNode[] = []
  const files: LibraryNode[] = []

  for (const node of nodes) {
    if (
      pinArtifactsRoot &&
      node.kind === 'directory' &&
      node.path === LIBRARY_ARTIFACTS_DIR
    ) {
      artifactsRoot = node
    } else if (isFolderNode(node)) {
      folders.push(node)
    } else {
      files.push(node)
    }
  }

  folders.sort((a, b) => compareNodes(a, b, sortBy, sortDir))
  files.sort((a, b) => compareNodes(a, b, sortBy, sortDir))
  return [...(artifactsRoot ? [artifactsRoot] : []), ...folders, ...files]
}

function filterTreeLevel(
  nodes: readonly LibraryNode[],
  type: LibraryFileTypeFilter,
  sortBy: LibrarySortField,
  sortDir: LibrarySortDirection,
  isRoot: boolean,
): LibraryNode[] {
  const kept: LibraryNode[] = []
  for (const node of nodes) {
    if (isFolderNode(node)) {
      const filteredChildren = filterTreeLevel(
        node.children ?? [],
        type,
        sortBy,
        sortDir,
        false,
      )
      if (type === 'all' || type === 'folders') {
        kept.push({ ...node, children: filteredChildren })
      } else if (filteredChildren.length > 0) {
        const matchedBytes = filteredChildren.reduce(
          (sum, child) => sum + child.sizeBytes,
          0,
        )
        kept.push({
          ...node,
          sizeBytes: matchedBytes,
          children: filteredChildren,
        })
      }
    } else if (type === 'all' || node.fileCategory === type) {
      kept.push(node)
    }
  }
  return sortNodeLevel(kept, sortBy, sortDir, isRoot)
}

export function filterAndSortLibraryTree(
  nodes: readonly LibraryNode[],
  options: {
    type: LibraryFileTypeFilter
    sortBy: LibrarySortField
    sortDir: LibrarySortDirection
  },
): LibraryNode[] {
  return filterTreeLevel(
    nodes,
    options.type,
    options.sortBy,
    options.sortDir,
    true,
  )
}

export function countTreeNodes(nodes: readonly LibraryNode[]): {
  totalFiles: number
  totalFolders: number
} {
  let totalFiles = 0
  let totalFolders = 0
  const walk = (list: readonly LibraryNode[]) => {
    for (const node of list) {
      if (isFolderNode(node)) {
        totalFolders++
        if (node.children) walk(node.children)
      } else {
        totalFiles++
      }
    }
  }
  walk(nodes)
  return { totalFiles, totalFolders }
}

export function chooseLinkedFolderDisplayName(
  existingFolders: readonly LibraryLinkedFolder[],
  baseCandidate: string,
  explicitName: string | undefined,
  slug: string,
): string {
  const taken = new Set(existingFolders.map((e) => e.name.toLowerCase()))
  if (explicitName !== undefined) {
    if (taken.has(explicitName.toLowerCase())) {
      throw new Error(
        `A linked folder named "${explicitName}" already exists in project "${slug}".`,
      )
    }
    return explicitName
  }
  let baseName = 'linked-folder'
  try {
    baseName = assertValidLinkedFolderName(baseCandidate)
  } catch {
    baseName = 'linked-folder'
  }
  let displayName = baseName
  let suffix = 2
  while (taken.has(displayName.toLowerCase())) {
    displayName = `${baseName} (${suffix++})`
  }
  return displayName
}

export function pruneArtifactsForRemovedPath(
  artifacts: Readonly<Record<string, LibraryArtifactProvenance>>,
  removedPath: string,
): { next: Record<string, LibraryArtifactProvenance>; pruned: boolean } {
  const prefix = `${removedPath}/`
  const next: Record<string, LibraryArtifactProvenance> = {}
  let pruned = false
  for (const [key, entry] of Object.entries(artifacts)) {
    if (key === removedPath || key.startsWith(prefix)) pruned = true
    else next[key] = entry
  }
  return { next, pruned }
}
