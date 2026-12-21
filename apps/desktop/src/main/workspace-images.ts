/**
 * Safe main-process reader for local workspace / temp raster images referenced in
 * Projects / native Vela assistant Markdown replies.
 * Electron-free so unit tests exercise containment and magic-byte validation directly.
 */

import { homedir } from 'node:os'
import type { VelaRuntime } from '@glows777/vela'
import { parseAssistantImagePath } from '../shared/assistant-images.ts'
import type { ReadWorkspaceImageInput } from '../shared/images.ts'
import {
  collectSystemTempRoots,
  readBoundedFd,
  resolveContainedLocalImagePath,
  withLocalImageFd,
} from './herdr/image-cache.ts'
import { rasterDataUrl } from './image-data.ts'
import { historyOwner } from './message-search.ts'

type AuthorizedImageResolver = (
  identity: string,
  load: () => Promise<string | undefined>,
) => Promise<string | undefined>

export type ReadWorkspaceImageOptions = {
  home?: string
  env?: Record<string, string | undefined>
  extraTempRoots?: readonly string[]
}

export async function readWorkspaceImage(
  rt: VelaRuntime,
  input: ReadWorkspaceImageInput,
  pinned: readonly string[],
  resolve?: AuthorizedImageResolver,
  options?: ReadWorkspaceImageOptions,
): Promise<string | undefined> {
  if (
    !input ||
    typeof input.sessionId !== 'string' ||
    !input.sessionId ||
    typeof input.path !== 'string' ||
    !input.path
  ) {
    return undefined
  }
  const parsed = parseAssistantImagePath(input.path)
  if (!parsed) return undefined

  const [session, owner] = await Promise.all([
    rt.sessions.get(input.sessionId),
    historyOwner(rt, pinned),
  ])
  const owned = session && (await owner(session))
  if (!session || !owned || owned.ownership.channel !== 'local') {
    return undefined
  }

  // Fail closed for non-local execution environments (e.g. Docker containers).
  if (
    session.location?.environment &&
    session.location.environment !== 'local'
  ) {
    return undefined
  }

  const allowedRoots: string[] = []
  const addRoot = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim()
    if (trimmed) allowedRoots.push(trimmed)
  }

  if (session.worktreeId) {
    const tree = await rt.worktrees.get(session.worktreeId).catch(() => null)
    if (tree && tree.status === 'active') {
      if (tree.environment && tree.environment !== 'local') return undefined
      addRoot(tree.path)
      addRoot(tree.workspaceCwd)
      addRoot(tree.repoRoot)
    }
  }
  addRoot(session.location?.cwd)
  addRoot(owned.workspaceCwd)

  if (session.projectId) {
    const project = await rt.projects.get(session.projectId).catch(() => null)
    if (!project || project.archived) return undefined
    if (project.defaultLocation) {
      if (
        project.defaultLocation.environment &&
        project.defaultLocation.environment !== 'local'
      ) {
        if (allowedRoots.length === 0) return undefined
      } else {
        addRoot(project.defaultLocation.cwd)
      }
    }
    addRoot(project.cwd)
  }

  const env = options?.env ?? process.env
  const home = options?.home ?? (env.HOME || env.USERPROFILE || homedir())
  allowedRoots.push(...collectSystemTempRoots(env, options?.extraTempRoots))

  const targetPath = resolveContainedLocalImagePath(
    parsed.path,
    allowedRoots,
    home,
  )
  if (!targetPath) return undefined

  return withLocalImageFd(targetPath, async (fd, st) => {
    const load = async () => {
      const bytes = readBoundedFd(fd)
      return bytes ? rasterDataUrl(bytes) : undefined
    }
    if (!resolve) return load()
    const identity = JSON.stringify([
      'workspace-img',
      input.sessionId,
      targetPath,
      st.mtimeMs,
      st.size,
      st.ino,
    ])
    return resolve(identity, load)
  })
}
