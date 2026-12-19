/**
 * Electron main-process IPC handler and request validation for the Desktop
 * Workspace Inspector (`window.vela.workspaceInspector`).
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import {
  WORKSPACE_INSPECTOR_REQUEST,
  type WorkspaceDiffOptions,
  type WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import {
  listWorkspaceDir,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from './files.ts'
import {
  commitWorkspaceChanges,
  discardWorkspacePath,
  pushWorkspaceBranch,
  readWorkspaceCommitDetail,
  readWorkspaceCommitDiff,
  readWorkspaceGitDiff,
  readWorkspaceGitLog,
  readWorkspaceGitStatus,
  stageWorkspacePaths,
  unstageWorkspacePaths,
} from './git.ts'
import {
  resolveWorkspaceTarget,
  validateGitSha,
  validateOptionalRelativeDir,
  validateRelativePath,
  type WorkspaceResolverDeps,
} from './resolve.ts'

const MAX_IDENTIFIER_LENGTH = 256
const MAX_STAGE_PATHS = 2000
const MAX_COMMIT_MESSAGE_LENGTH = 64 * 1024
const MAX_SEARCH_QUERY_LENGTH = 512
const MAX_LOG_LIMIT = 200
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in identifiers
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export type WorkspaceInspectorIpcController = {
  dispose(): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertIdentifier(
  value: unknown,
  name: string,
  maxLen = MAX_IDENTIFIER_LENGTH,
): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`)
  }
  if (value.length === 0 || value.length > maxLen) {
    throw new RangeError(`${name} must be 1..${maxLen} characters`)
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`${name} contains forbidden control characters`)
  }
  return value
}

function assertOptionalBoolean(
  value: unknown,
  name: string,
): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`${name} must be a boolean`)
  }
  return value
}

function assertTarget(value: unknown): WorkspaceInspectorTarget {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw new TypeError('target must be a valid WorkspaceInspectorTarget')
  }
  if (value.kind === 'herdr') {
    return {
      kind: 'herdr',
      address: assertIdentifier(value.address, 'target.address'),
    }
  }
  if (value.kind === 'session') {
    return {
      kind: 'session',
      sessionId: assertIdentifier(value.sessionId, 'target.sessionId'),
    }
  }
  throw new TypeError(`Unsupported workspace target kind: ${value.kind}`)
}

function assertDiffOptions(value: unknown): WorkspaceDiffOptions {
  if (!isRecord(value)) {
    throw new TypeError('options must be an object')
  }
  const relPath = validateRelativePath(value.path, 'options.path')
  const origPath =
    value.origPath !== undefined
      ? validateRelativePath(value.origPath, 'options.origPath')
      : undefined
  if (typeof value.staged !== 'boolean') {
    throw new TypeError('options.staged must be a boolean')
  }
  const untracked = assertOptionalBoolean(value.untracked, 'options.untracked')
  return {
    path: relPath,
    ...(origPath !== undefined ? { origPath } : {}),
    staged: value.staged,
    ...(untracked !== undefined ? { untracked } : {}),
  }
}

function assertPathsOrAll(value: unknown): string[] | 'all' {
  if (value === 'all') return 'all'
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_STAGE_PATHS
  ) {
    throw new TypeError(
      `paths must be 'all' or a non-empty array of at most ${MAX_STAGE_PATHS} relative paths`,
    )
  }
  return value.map((item, i) => validateRelativePath(item, `paths[${i}]`))
}

function assertCommitMessage(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('message must be a string')
  }
  if (value.length > MAX_COMMIT_MESSAGE_LENGTH) {
    throw new RangeError(
      `message exceeds ${MAX_COMMIT_MESSAGE_LENGTH} characters`,
    )
  }
  if (value.includes('\0')) {
    throw new TypeError('message contains forbidden NUL byte')
  }
  if (value.trim().length === 0) {
    throw new Error('Commit message cannot be empty')
  }
  return value
}

function assertOptionalLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_LOG_LIMIT
  ) {
    throw new RangeError(`limit must be an integer in [1, ${MAX_LOG_LIMIT}]`)
  }
  return value
}

function assertSearchQuery(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('query must be a string')
  }
  if (value.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new RangeError(`query exceeds ${MAX_SEARCH_QUERY_LENGTH} characters`)
  }
  if (value.includes('\0')) {
    throw new TypeError('query contains forbidden NUL byte')
  }
  return value
}

/** Validates and executes a single Workspace Inspector IPC request. */
export async function dispatchWorkspaceInspectorRequest(
  request: unknown,
  deps: WorkspaceResolverDeps,
): Promise<unknown> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Workspace Inspector IPC request')
  }
  const target = assertTarget(request.target)

  switch (request.method) {
    case 'gitStatus': {
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await readWorkspaceGitStatus(resolved)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'gitDiff': {
      const options = assertDiffOptions(request.options)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await readWorkspaceGitDiff(resolved, options)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'stage': {
      const paths = assertPathsOrAll(request.paths)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await stageWorkspacePaths(resolved, paths)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'unstage': {
      const paths = assertPathsOrAll(request.paths)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await unstageWorkspacePaths(resolved, paths)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'discard': {
      const relPath = validateRelativePath(request.path, 'path')
      const untracked = assertOptionalBoolean(request.untracked, 'untracked')
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await discardWorkspacePath(resolved, relPath, untracked)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'commit': {
      const message = assertCommitMessage(request.message)
      const stageAll = assertOptionalBoolean(request.stageAll, 'stageAll')
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await commitWorkspaceChanges(resolved, message, {
          ...(stageAll !== undefined ? { stageAll } : {}),
        })
      } finally {
        await resolved.cleanup()
      }
    }
    case 'push': {
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await pushWorkspaceBranch(resolved)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'gitLog': {
      const limit = assertOptionalLimit(request.limit)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await readWorkspaceGitLog(resolved, limit)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'gitCommitDetail': {
      const sha = validateGitSha(request.sha)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await readWorkspaceCommitDetail(resolved, sha)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'gitCommitDiff': {
      const sha = validateGitSha(request.sha)
      const relPath = validateRelativePath(request.path, 'path')
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await readWorkspaceCommitDiff(resolved, sha, relPath)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'listDir': {
      const dir = validateOptionalRelativeDir(request.dir)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await listWorkspaceDir(resolved, dir)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'searchFiles': {
      const query = assertSearchQuery(request.query)
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await searchWorkspaceFiles(resolved, query)
      } finally {
        await resolved.cleanup()
      }
    }
    case 'readFile': {
      const relPath = validateRelativePath(request.path, 'path')
      const resolved = await resolveWorkspaceTarget(target, deps)
      try {
        return await readWorkspaceFile(resolved, relPath)
      } finally {
        await resolved.cleanup()
      }
    }
    default:
      throw new Error(
        `Unsupported Workspace Inspector IPC method: ${request.method}`,
      )
  }
}

function isMainFrameSender(
  sender: WebContents,
  senderFrame: WebContents['mainFrame'] | null,
): boolean {
  return (
    Boolean(BrowserWindow.fromWebContents(sender)) &&
    senderFrame === sender.mainFrame
  )
}

/** Registers the Electron `ipcMain` handler for Workspace Inspector requests. */
export function setupWorkspaceInspectorIpc(
  deps: WorkspaceResolverDeps,
): WorkspaceInspectorIpcController {
  let disposed = false

  ipcMain.handle(WORKSPACE_INSPECTOR_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error(
        'Rejected Workspace Inspector IPC request from unauthorized frame',
      )
    }
    return dispatchWorkspaceInspectorRequest(request, deps)
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(WORKSPACE_INSPECTOR_REQUEST)
    },
  }
}
