/**
 * Filesystem walkers, private managed writes, linked-folder health & containment
 * checks, and read-target resolution for `ProjectLibraryService`.
 */

import type { Stats } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  LibraryArtifactProvenance,
  LibraryLinkedFolder,
  LibraryManifest,
  LibraryNode,
} from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  writeFileAtomic,
} from './atomic-fs.ts'
import {
  classifyLibraryFile,
  extractProvenanceFields,
  makeErrnoError,
} from './library-content.ts'
import {
  formatLinkedNodePath,
  isIgnoredLinkedEntry,
  isIgnoredManagedEntry,
  normalizeManagedLibraryPath,
  normalizeRelativePosixPath,
  parseLinkedPath,
} from './library-manifest.ts'
import {
  assertContainedPath,
  hasLinuxDeletedSegment,
  isPathStrictlyInside,
  type ProjectLayout,
  resolveContainedPath,
} from './paths.ts'

export type LinkedFolderHealth =
  | { ok: true; canonicalRoot: string; mtimeMs: number }
  | { ok: false; reason: string }

export async function ensurePrivateNestedDir(
  rootBoundary: string,
  segments: readonly string[],
): Promise<string> {
  let cur = rootBoundary
  for (let i = 0; i < segments.length; i++) {
    cur = resolveContainedPath(rootBoundary, ...segments.slice(0, i + 1))
    const info = await lstat(cur).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (info) {
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link inside project library: ${cur}`)
      }
      if (!info.isDirectory()) {
        throw new Error(
          `Cannot create directory "${segments.join('/')}": "${segments.slice(0, i + 1).join('/')}" already exists as a file.`,
        )
      }
    }
    await ensurePrivateDir(cur, { rootBoundary, mode: PRIVATE_DIR_MODE })
  }
  return cur
}

export async function statManagedTargetOrNull(
  layout: ProjectLayout,
  segments: readonly string[],
  relativePath: string,
  action: string,
): Promise<{
  absPath: string
  info: Stats | null
}> {
  const absPath = resolveContainedPath(layout.libraryDir, ...segments)
  const info = await lstat(absPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (info?.isSymbolicLink()) {
    throw new Error(`Refusing to ${action} symbolic link at "${relativePath}".`)
  }
  if (info?.isFile() && info.nlink > 1) {
    throw new Error(
      `Refusing to ${action} hard-linked file at "${relativePath}".`,
    )
  }
  return { absPath, info }
}

export async function writeManagedBufferLocked(
  layout: ProjectLayout,
  segments: readonly string[],
  relativePath: string,
  buffer: Buffer,
  options: { overwrite: boolean; maxBytes: number },
): Promise<{ sizeBytes: number; updatedAt: number }> {
  if (buffer.length > options.maxBytes) {
    throw new Error(
      `File "${relativePath}" exceeds maximum library file size of ${options.maxBytes} bytes (got ${buffer.length}).`,
    )
  }
  if (segments.length > 1) {
    await ensurePrivateNestedDir(layout.libraryDir, segments.slice(0, -1))
  }
  const { absPath: targetAbs, info: existing } = await statManagedTargetOrNull(
    layout,
    segments,
    relativePath,
    'write over',
  )
  if (existing) {
    if (!existing.isFile()) {
      throw new Error(
        `Cannot write file "${relativePath}": path already exists as a directory or non-regular file.`,
      )
    }
    if (!options.overwrite) {
      throw new Error(
        `Library file "${relativePath}" already exists (pass overwrite: true to replace).`,
      )
    }
  }

  await writeFileAtomic(targetAbs, buffer, {
    rootBoundary: layout.libraryDir,
    mode: PRIVATE_FILE_MODE,
    dirMode: PRIVATE_DIR_MODE,
  })
  const finalStat = await lstat(targetAbs)
  return { sizeBytes: finalStat.size, updatedAt: Math.trunc(finalStat.mtimeMs) }
}

export async function inspectLinkedFolder(
  folder: LibraryLinkedFolder,
): Promise<LinkedFolderHealth> {
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(folder.hostPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ok: false,
        reason: `Linked folder does not exist at ${folder.hostPath}.`,
      }
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ok: false,
        reason: `Permission denied accessing linked folder at ${folder.hostPath}.`,
      }
    }
    return {
      ok: false,
      reason: `Cannot access linked folder at ${folder.hostPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  if (info.isSymbolicLink()) {
    return {
      ok: false,
      reason: `Linked folder path is a symbolic link and cannot be trusted: ${folder.hostPath}.`,
    }
  }
  if (!info.isDirectory()) {
    return {
      ok: false,
      reason: `Linked path is not a directory: ${folder.hostPath}.`,
    }
  }

  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(folder.hostPath)
  } catch (error) {
    return {
      ok: false,
      reason: `Cannot resolve canonical path for linked folder ${folder.hostPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (canonicalRoot !== folder.hostPath) {
    return {
      ok: false,
      reason: `Linked folder canonical path changed from ${folder.hostPath} to ${canonicalRoot}.`,
    }
  }

  try {
    await readdir(canonicalRoot)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ok: false,
        reason: `Permission denied reading linked folder at ${canonicalRoot}.`,
      }
    }
    return {
      ok: false,
      reason: `Cannot read linked folder at ${canonicalRoot}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  return { ok: true, canonicalRoot, mtimeMs: Math.trunc(info.mtimeMs) }
}

async function resolveLinkedFileContained(
  folder: LibraryLinkedFolder,
  canonicalRoot: string,
  segments: readonly string[],
): Promise<string> {
  const subpath = segments.join('/')
  let cur = canonicalRoot
  for (let i = 0; i < segments.length; i++) {
    const next = join(cur, segments[i]!)
    const info = await lstat(next).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!info) {
      throw makeErrnoError(
        `Library file not found in linked folder "${folder.name}": "${subpath}".`,
        'ENOENT',
      )
    }
    let resolved: string
    try {
      resolved = await realpath(next)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (!info.isSymbolicLink() && code === 'ENOENT') {
        throw makeErrnoError(
          `Library file not found in linked folder "${folder.name}": "${subpath}".`,
          'ENOENT',
        )
      }
      throw new Error(
        `Refusing dangling or unresolvable symbolic link inside linked folder "${folder.name}": "${subpath}"${code ? ` (${code})` : ''}.`,
      )
    }
    if (!info.isSymbolicLink() && hasLinuxDeletedSegment(next, resolved)) {
      throw makeErrnoError(
        `Library file not found in linked folder "${folder.name}": "${subpath}".`,
        'ENOENT',
      )
    }
    if (!isPathStrictlyInside(canonicalRoot, resolved)) {
      const kind = info.isSymbolicLink() ? 'symbolic link' : 'path'
      throw new Error(
        `Refusing ${kind} escaping linked folder "${folder.name}": "${subpath}" -> "${resolved}".`,
      )
    }
    if (i < segments.length - 1) {
      const targetInfo = info.isSymbolicLink() ? await stat(resolved) : info
      if (!targetInfo.isDirectory()) {
        throw new Error(
          `Expected directory in linked folder "${folder.name}" along "${subpath}".`,
        )
      }
    }
    cur = resolved
  }
  const finalReal = await realpath(cur)
  if (!isPathStrictlyInside(canonicalRoot, finalReal)) {
    throw new Error(
      `Resolved path escapes linked folder "${folder.name}": "${subpath}" -> "${finalReal}".`,
    )
  }
  return finalReal
}

export function buildManagedFileNode(
  path: string,
  name: string,
  sizeBytes: number,
  updatedAt: number,
  provenance: LibraryArtifactProvenance | undefined,
): LibraryNode {
  const classified = classifyLibraryFile(name)
  return {
    path,
    name,
    kind: 'file',
    sizeBytes,
    updatedAt,
    mimeType: classified.mimeType,
    fileCategory: classified.category,
    ...extractProvenanceFields(provenance),
  }
}

async function listDirEntriesSafe(
  dirAbs: string,
  isIgnored: (name: string, info: Stats) => boolean,
): Promise<Array<{ name: string; entryAbs: string; info: Stats }>> {
  const names = await readdir(dirAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!names) return []
  const items: Array<{ name: string; entryAbs: string; info: Stats }> = []
  for (const name of names) {
    const entryAbs = join(dirAbs, name)
    const info = await lstat(entryAbs).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!info || isIgnored(name, info)) continue
    items.push({ name, entryAbs, info })
  }
  return items
}

function summarizeFolderChildren(
  children: readonly LibraryNode[],
  dirMtimeMs: number,
): { sizeBytes: number; updatedAt: number } {
  let sizeBytes = 0
  let updatedAt = Math.trunc(dirMtimeMs)
  for (const child of children) {
    sizeBytes += child.sizeBytes
    if (child.updatedAt > updatedAt) updatedAt = child.updatedAt
  }
  return { sizeBytes, updatedAt }
}

export async function walkManagedDir(
  libraryDir: string,
  currentAbs: string,
  relSegments: readonly string[],
  manifest: LibraryManifest,
  depth: number,
  maxDepth: number,
): Promise<LibraryNode[]> {
  const entries = await listDirEntriesSafe(currentAbs, isIgnoredManagedEntry)
  const nodes: LibraryNode[] = []
  for (const { name, entryAbs, info } of entries) {
    const entrySegments = [...relSegments, name]
    const entryRel = entrySegments.join('/')
    if (info.isSymbolicLink()) {
      throw new Error(
        `Refusing symbolic link inside project library: ${entryAbs}`,
      )
    }
    assertContainedPath(libraryDir, entryAbs)

    if (info.isDirectory()) {
      const children =
        depth < maxDepth
          ? await walkManagedDir(
              libraryDir,
              entryAbs,
              entrySegments,
              manifest,
              depth + 1,
              maxDepth,
            )
          : []
      const { sizeBytes, updatedAt } = summarizeFolderChildren(
        children,
        info.mtimeMs,
      )
      nodes.push({
        path: entryRel,
        name,
        kind: 'directory',
        sizeBytes,
        updatedAt,
        children,
      })
    } else if (info.isFile()) {
      if (info.nlink > 1) {
        throw new Error(
          `Refusing hard-linked file inside project library: ${entryAbs}`,
        )
      }
      nodes.push(
        buildManagedFileNode(
          entryRel,
          name,
          info.size,
          Math.trunc(info.mtimeMs),
          manifest.artifacts[entryRel],
        ),
      )
    }
  }
  return nodes
}

async function walkLinkedDir(
  linkedFolderId: string,
  canonicalRoot: string,
  currentAbs: string,
  subSegments: readonly string[],
  visited: Set<string>,
  depth: number,
  maxDepth: number,
): Promise<LibraryNode[]> {
  const entries = await listDirEntriesSafe(currentAbs, (name, info) =>
    isIgnoredLinkedEntry(name, { isDirectory: info.isDirectory() }),
  )
  const nodes: LibraryNode[] = []
  for (const { name, entryAbs, info } of entries) {
    const nextSegments = [...subSegments, name]
    const nodePath = formatLinkedNodePath(linkedFolderId, nextSegments)
    if (info.isSymbolicLink()) {
      const realTarget = await realpath(entryAbs).catch(() => null)
      if (!realTarget || !isPathStrictlyInside(canonicalRoot, realTarget)) {
        continue
      }
      const targetInfo = await stat(realTarget).catch(() => null)
      if (!targetInfo?.isFile()) continue
      const classified = classifyLibraryFile(name)
      nodes.push({
        path: nodePath,
        name,
        kind: 'file',
        sizeBytes: targetInfo.size,
        updatedAt: Math.trunc(targetInfo.mtimeMs),
        mimeType: classified.mimeType,
        fileCategory: classified.category,
        linkedFolderId,
        readOnly: true,
      })
      continue
    }

    if (info.isDirectory()) {
      const key = `${info.dev}:${info.ino}`
      if (visited.has(key)) continue
      visited.add(key)
      let children: LibraryNode[] = []
      let broken = false
      let brokenReason: string | undefined
      if (depth < maxDepth) {
        try {
          children = await walkLinkedDir(
            linkedFolderId,
            canonicalRoot,
            entryAbs,
            nextSegments,
            visited,
            depth + 1,
            maxDepth,
          )
        } catch (error) {
          broken = true
          brokenReason = `Cannot read linked directory "${nextSegments.join('/')}": ${error instanceof Error ? error.message : String(error)}`
        }
      }
      const { sizeBytes, updatedAt } = summarizeFolderChildren(
        children,
        info.mtimeMs,
      )
      nodes.push({
        path: nodePath,
        name,
        kind: 'directory',
        sizeBytes,
        updatedAt,
        linkedFolderId,
        readOnly: true,
        ...(broken ? { broken: true, brokenReason } : {}),
        children,
      })
    } else if (info.isFile()) {
      const classified = classifyLibraryFile(name)
      nodes.push({
        path: nodePath,
        name,
        kind: 'file',
        sizeBytes: info.size,
        updatedAt: Math.trunc(info.mtimeMs),
        mimeType: classified.mimeType,
        fileCategory: classified.category,
        linkedFolderId,
        readOnly: true,
      })
    }
  }
  return nodes
}

export async function buildLinkedRootNodes(
  linkedFolders: readonly LibraryLinkedFolder[],
  options: { includeLinkedContents: boolean; maxDepth: number },
): Promise<{ nodes: LibraryNode[]; brokenCount: number }> {
  const nodes: LibraryNode[] = []
  let brokenCount = 0
  for (const folder of linkedFolders) {
    const health = await inspectLinkedFolder(folder)
    const rootPath = formatLinkedNodePath(folder.id)
    if (!health.ok) {
      brokenCount++
      nodes.push({
        path: rootPath,
        name: folder.name,
        kind: 'linked_folder',
        sizeBytes: 0,
        updatedAt: folder.addedAt,
        linkedHostPath: folder.hostPath,
        linkedFolderId: folder.id,
        readOnly: true,
        broken: true,
        brokenReason: health.reason,
        children: [],
      })
      continue
    }
    const rootInfo = await stat(health.canonicalRoot)
    const visited = new Set<string>([`${rootInfo.dev}:${rootInfo.ino}`])
    const children = options.includeLinkedContents
      ? await walkLinkedDir(
          folder.id,
          health.canonicalRoot,
          health.canonicalRoot,
          [],
          visited,
          0,
          options.maxDepth,
        )
      : []
    const { sizeBytes, updatedAt } = summarizeFolderChildren(
      children,
      health.mtimeMs,
    )
    nodes.push({
      path: rootPath,
      name: folder.name,
      kind: 'linked_folder',
      sizeBytes,
      updatedAt,
      linkedHostPath: folder.hostPath,
      linkedFolderId: folder.id,
      readOnly: true,
      broken: false,
      children,
    })
  }
  return { nodes, brokenCount }
}

export async function resolveLibraryReadTarget(
  layout: ProjectLayout,
  manifest: LibraryManifest,
  targetPath: string,
  linkedFolderIdOption?: string,
): Promise<{
  fileAbsPath: string
  displayPath: string
  fileName: string
  source: 'managed' | 'linked'
  linkedFolderId?: string
  provenance?: LibraryArtifactProvenance
}> {
  const parsedLinked = parseLinkedPath(targetPath)
  if (linkedFolderIdOption !== undefined || parsedLinked !== null) {
    if (linkedFolderIdOption !== undefined && parsedLinked !== null) {
      throw new Error(
        `Pass either linkedFolderId or a "@linked/<id>/..." path, not both ("${targetPath}").`,
      )
    }
    const folderId = linkedFolderIdOption ?? parsedLinked!.linkedFolderId
    const sub =
      linkedFolderIdOption !== undefined
        ? normalizeRelativePosixPath(targetPath, {
            pathKind: 'linked folder file path',
          })
        : { path: parsedLinked!.relativePath, segments: parsedLinked!.segments }
    if (sub.segments.length === 0) {
      throw new Error(`Cannot read linked folder "${folderId}" as a file.`)
    }
    const folder = manifest.linkedFolders.find((entry) => entry.id === folderId)
    if (!folder) {
      throw new Error(
        `Linked folder "${folderId}" is not registered in project "${layout.slug}".`,
      )
    }
    const health = await inspectLinkedFolder(folder)
    if (!health.ok) throw new Error(health.reason)
    const fileAbsPath = await resolveLinkedFileContained(
      folder,
      health.canonicalRoot,
      sub.segments,
    )
    return {
      fileAbsPath,
      displayPath: formatLinkedNodePath(folder.id, sub.segments),
      fileName: sub.segments[sub.segments.length - 1]!,
      source: 'linked',
      linkedFolderId: folder.id,
    }
  }

  const normalized = normalizeManagedLibraryPath(targetPath)
  return {
    fileAbsPath: resolveContainedPath(
      layout.libraryDir,
      ...normalized.segments,
    ),
    displayPath: normalized.path,
    fileName: normalized.segments[normalized.segments.length - 1]!,
    source: 'managed',
    provenance: manifest.artifacts[normalized.path],
  }
}
