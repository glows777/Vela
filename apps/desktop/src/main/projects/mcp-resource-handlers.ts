/**
 * Project metadata (`get_project_info`), Library (`library_list`, `library_read`,
 * `register_artifact`), Cross-Project P2P (`message_notify`, `message_ask`,
 * `message_reply`) MCP tool handlers, and Git `origin` -> `owner/repo` resolution
 * for `vela-project-mcp`.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import type { ProjectLibraryService } from './library-service.ts'
import { type McpToolCallResult, parseMcpToolArgs } from './mcp-tools.ts'
import type { ProjectP2PGateway } from './p2p-gateway.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import type { ProjectStore } from './store.ts'

const execFileAsync = promisify(execFile)
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const GIT_REMOTE_TIMEOUT_MS = 5_000

function okResult(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: false,
    _meta: { terminateTurn: false },
  }
}

function isValidOwnerRepoSlug(candidate: string): boolean {
  if (!GITHUB_REPO_RE.test(candidate)) return false
  const [owner, repo] = candidate.split('/')
  return (
    Boolean(owner && repo) &&
    owner !== '.' &&
    owner !== '..' &&
    repo !== '.' &&
    repo !== '..'
  )
}

/**
 * Extracts a GitHub `"owner/repo"` slug from common HTTPS, SSH, or `ssh://`
 * Git remote URLs (stripping trailing `.git` and slashes).
 */
export function parseGitRemoteOwnerRepo(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  if (isValidOwnerRepoSlug(trimmed)) return trimmed

  // SCP-style SSH: git@github.com:owner/repo(.git)
  const scpMatch = /^[^@\s]+@[^:\s/]+:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(
    trimmed,
  )
  if (scpMatch?.[1] && isValidOwnerRepoSlug(scpMatch[1])) {
    return scpMatch[1]
  }

  // URL-style: https://github.com/owner/repo(.git), ssh://git@github.com/owner/repo(.git)
  try {
    const parsed = new URL(trimmed)
    const segs = parsed.pathname
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean)
    if (segs.length === 2) {
      const candidate = `${segs[0]}/${segs[1]}`
      if (isValidOwnerRepoSlug(candidate)) return candidate
    }
  } catch {
    // Not a standard URL; fall through to null.
  }
  return null
}

/**
 * Resolves `subscribe_pr_activity`'s `repo` input (`"owner/repo"` or configured
 * project `repo_id`) by inspecting `git -C <repoPath> remote get-url origin`
 * (locally or via `machineExec` for SSH repos) and falling back to `repo.label`.
 */
export async function resolveProjectPrRepo(params: {
  store: ProjectStore
  projectSlug: string
  repoOrId: string
  machineExec?: ((opts: HerdrExecOptions) => Promise<HerdrExecResult>) | null
  runGitRemoteUrl?: (
    repoPath: string,
    machine: string | null,
  ) => Promise<string | null>
}): Promise<string> {
  const trimmed = params.repoOrId.trim()
  if (isValidOwnerRepoSlug(trimmed)) return trimmed

  const project = await params.store.getProject(params.projectSlug)
  const matched = project?.repos.find((r) => r.id === trimmed)
  if (!matched) {
    throw new Error(
      `Repository "${trimmed}" is not configured in project "${params.projectSlug}". Pass "owner/repo" or a configured repo_id from get_project_info.`,
    )
  }

  const fetchOriginUrl = async (): Promise<string | null> => {
    if (params.runGitRemoteUrl) {
      return await params.runGitRemoteUrl(matched.path, matched.machine)
    }
    if (matched.machine === null) {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['-C', matched.path, 'remote', 'get-url', 'origin'],
          { timeout: GIT_REMOTE_TIMEOUT_MS, encoding: 'utf8' },
        )
        return stdout.trim() || null
      } catch {
        return null
      }
    }
    if (params.machineExec) {
      try {
        const res = await params.machineExec({
          on: matched.machine,
          argv: ['git', '-C', matched.path, 'remote', 'get-url', 'origin'],
          timeout: Math.ceil(GIT_REMOTE_TIMEOUT_MS / 1000),
        })
        if (res.code === 0 && !res.timed_out) {
          return res.stdout.trim() || null
        }
      } catch {
        return null
      }
    }
    return null
  }

  const remoteUrl = await fetchOriginUrl()
  const fromRemote = remoteUrl ? parseGitRemoteOwnerRepo(remoteUrl) : null
  if (fromRemote) return fromRemote

  if (matched.label && isValidOwnerRepoSlug(matched.label.trim())) {
    return matched.label.trim()
  }

  throw new Error(
    `Repository id "${trimmed}" in project "${params.projectSlug}" could not be resolved to GitHub "owner/repo" from git remote origin; pass "owner/repo" explicitly.`,
  )
}

export async function handleProjectInfoToolCall(
  ports: { store: ProjectStore; libraryService?: ProjectLibraryService },
  claims: ProjectScopedTokenClaims,
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  parseMcpToolArgs('get_project_info', rawArgs)
  const slug = claims.projectSlug
  const project = await ports.store.getProject(slug)
  if (!project) {
    throw new Error(`Project "${slug}" does not exist.`)
  }
  const layout = ports.store.layoutFor(project.slug)
  const [threads, linkedFolders] = await Promise.all([
    ports.store.listThreads(project.slug),
    ports.libraryService
      ? ports.libraryService.listLinkedFolders(project.slug).catch(() => [])
      : Promise.resolve([]),
  ])
  const activeThreadsCount = threads.filter((t) => t.status !== 'done').length
  return okResult({
    ok: true,
    slug: project.slug,
    name: project.name,
    goal: project.goal,
    workspaceDir: layout.workspaceDir,
    repos: project.repos.map((r) => ({
      id: r.id,
      label: r.label,
      path: r.path,
      machine: r.machine,
      defaultBranch: r.defaultBranch,
    })),
    linkedFolders: linkedFolders.map((f) => ({
      id: f.id,
      name: f.name,
      hostPath: f.hostPath,
      exists: f.exists,
      ...(f.brokenReason ? { brokenReason: f.brokenReason } : {}),
    })),
    useAccountMemory: project.useAccountMemory === true,
    p2pEnabled: project.p2pEnabled === true,
    activeThreadsCount,
  })
}

export async function handleLibraryToolCall(
  ports: { store: ProjectStore; libraryService?: ProjectLibraryService },
  claims: ProjectScopedTokenClaims,
  toolName: 'library_list' | 'library_read' | 'register_artifact',
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  if (!ports.libraryService) {
    throw new Error(
      `Library service is not configured for project "${claims.projectSlug}".`,
    )
  }
  const slug = claims.projectSlug

  if (toolName === 'library_list') {
    const args = parseMcpToolArgs('library_list', rawArgs)
    const tree = await ports.libraryService.listTree(slug, {
      ...(args.type ? { type: args.type } : {}),
      ...(args.sort_by ? { sortBy: args.sort_by } : {}),
      ...(args.sort_dir ? { sortDir: args.sort_dir } : {}),
      ...(args.include_linked_contents !== undefined
        ? { includeLinkedContents: args.include_linked_contents }
        : {}),
      ...(args.max_depth !== undefined ? { maxDepth: args.max_depth } : {}),
    })
    return okResult({ ok: true, ...tree })
  }

  if (toolName === 'library_read') {
    const args = parseMcpToolArgs('library_read', rawArgs)
    const file = await ports.libraryService.readFile(slug, args.path, {
      ...(args.offset !== undefined ? { offset: args.offset } : {}),
      ...(args.max_bytes !== undefined ? { maxBytes: args.max_bytes } : {}),
      ...(args.linked_folder_id
        ? { linkedFolderId: args.linked_folder_id }
        : {}),
    })
    return okResult({ ok: true, ...file })
  }

  const args = parseMcpToolArgs('register_artifact', rawArgs)
  let sourceThreadTitle: string | undefined
  if (claims.role === 'main') {
    sourceThreadTitle = 'Coordinator'
  } else {
    const threads = await ports.store.listThreads(slug)
    sourceThreadTitle = threads.find((t) => t.id === claims.threadId)?.title
  }
  const artifact = await ports.libraryService.registerArtifact(slug, {
    relativePath: args.relative_path,
    ...(args.content !== undefined ? { content: args.content } : {}),
    sourceThreadId: claims.threadId,
    ...(sourceThreadTitle ? { sourceThreadTitle } : {}),
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.overwrite !== undefined ? { overwrite: args.overwrite } : {}),
  })
  return okResult({ ok: true, artifact })
}

export async function handleP2PMcpToolCall(
  ports: { p2pGateway?: ProjectP2PGateway },
  claims: ProjectScopedTokenClaims,
  toolName: 'message_notify' | 'message_ask' | 'message_reply',
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  if (!ports.p2pGateway) {
    throw new Error(
      `Cross-project P2P gateway is not configured for project "${claims.projectSlug}".`,
    )
  }
  if (toolName === 'message_notify') {
    const args = parseMcpToolArgs('message_notify', rawArgs)
    const receipt = await ports.p2pGateway.sendMessage({
      fromProjectSlug: claims.projectSlug,
      toProjectSlug: args.to_project_slug,
      mode: 'notify',
      body: args.body,
      correlationId: args.correlation_id,
      hop: args.hop,
      fromThreadId: claims.threadId,
    })
    return okResult({ ok: true, receipt })
  }
  if (toolName === 'message_ask') {
    const args = parseMcpToolArgs('message_ask', rawArgs)
    const receipt = await ports.p2pGateway.sendMessage({
      fromProjectSlug: claims.projectSlug,
      toProjectSlug: args.to_project_slug,
      mode: 'ask',
      body: args.body,
      correlationId: args.correlation_id,
      hop: args.hop,
      timeoutMs: args.timeout_ms,
      fromThreadId: claims.threadId,
    })
    return okResult({ ok: true, receipt })
  }
  const args = parseMcpToolArgs('message_reply', rawArgs)
  const result = await ports.p2pGateway.replyMessage({
    fromProjectSlug: claims.projectSlug,
    correlationId: args.correlation_id,
    body: args.body,
    fromThreadId: claims.threadId,
  })
  return okResult({ ok: true, result })
}
