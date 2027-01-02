import { join } from 'node:path'
import type { ProjectRuntime } from '../projects/runtime.ts'
import type { ProjectRootMatch, ProjectSlugResolver } from './types.ts'

const PROJECT_ROOTS_TTL_MS = 10_000

const ROOT_PRIORITY_REPO = 1
const ROOT_PRIORITY_EXCLUSIVE = 2

type CachedProjectRoot = {
  slug: string
  host: string
  rootPath: string
  priority: number
}

function normalizePosixRoot(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed) return ''
  return trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '')
}

function matchProjectRoot(
  cwd: string | null | undefined,
  host: string,
  roots: readonly CachedProjectRoot[],
): ProjectRootMatch | null {
  if (!cwd) return null
  const norm = normalizePosixRoot(cwd)
  if (!norm) return null
  let bestSlug: string | null = null
  let bestPriority = -1
  let bestLen = -1
  for (const item of roots) {
    if (item.host !== host) continue
    if (
      norm === item.rootPath ||
      (item.rootPath !== '/' && norm.startsWith(`${item.rootPath}/`))
    ) {
      if (
        item.priority > bestPriority ||
        (item.priority === bestPriority && item.rootPath.length > bestLen)
      ) {
        bestPriority = item.priority
        bestLen = item.rootPath.length
        bestSlug = item.slug
      }
    }
  }
  return bestSlug !== null
    ? { slug: bestSlug, matchedRootLength: bestLen, priority: bestPriority }
    : null
}

function resolveProjectWorkspaceDir(
  runtime: ProjectRuntime,
  slug: string,
  fallbackAgentDir?: string,
): string | null {
  try {
    const layoutDir = runtime.store?.layoutFor?.(slug)?.workspaceDir
    if (layoutDir) return normalizePosixRoot(layoutDir)
  } catch {
    // Fall through to root/agentDir path derivation.
  }
  const projectsRoot = runtime.root?.projectsRoot
  if (projectsRoot) {
    return normalizePosixRoot(join(projectsRoot, slug, 'workspace'))
  }
  if (fallbackAgentDir) {
    return normalizePosixRoot(
      join(fallbackAgentDir, 'projects', slug, 'workspace'),
    )
  }
  return null
}

/** TTL-cached longest-prefix project attribution matcher for local and remote cwds. */
export class ProjectRootsCache {
  private roots: CachedProjectRoot[] = []
  private fetchedAt = 0

  constructor(
    private readonly getProjectRuntime:
      | (() => ProjectRuntime | undefined)
      | undefined,
    private readonly explicitResolver: ProjectSlugResolver | undefined,
    private readonly now: () => number,
    private readonly fallbackAgentDir?: string,
  ) {}

  hasAttributionSource(): boolean {
    return Boolean(this.explicitResolver) || this.roots.length > 0
  }

  resolve(cwd: string | null | undefined, host = 'local'): string | null {
    if (this.explicitResolver) return this.explicitResolver(cwd, host)
    return matchProjectRoot(cwd, host, this.roots)?.slug ?? null
  }

  resolveMatch(
    cwd: string | null | undefined,
    host = 'local',
  ): ProjectRootMatch | null {
    if (!cwd) return null
    const norm = normalizePosixRoot(cwd)
    if (!norm) return null
    if (this.explicitResolver) {
      const slug = this.explicitResolver(cwd, host)
      return slug
        ? { slug, matchedRootLength: norm.length, priority: ROOT_PRIORITY_REPO }
        : null
    }
    return matchProjectRoot(cwd, host, this.roots)
  }

  async ensureFresh(force = false): Promise<void> {
    if (this.explicitResolver || !this.getProjectRuntime) return
    const nowMs = this.now()
    if (!force && nowMs - this.fetchedAt < PROJECT_ROOTS_TTL_MS) return
    const runtime = this.getProjectRuntime()
    if (!runtime) return
    try {
      const projects = await runtime.listProjects({ includeArchived: true })
      const next: CachedProjectRoot[] = []
      const byKey = new Map<string, CachedProjectRoot>()
      const addRoot = (
        slug: string,
        host: string,
        rawPath: string,
        priority: number,
      ): void => {
        const rootPath = normalizePosixRoot(rawPath)
        if (!rootPath) return
        const key = `${host}\0${rootPath}\0${slug}`
        const existing = byKey.get(key)
        if (existing) {
          if (priority > existing.priority) existing.priority = priority
          return
        }
        const entry: CachedProjectRoot = { slug, host, rootPath, priority }
        byKey.set(key, entry)
        next.push(entry)
      }

      for (const proj of projects) {
        for (const repo of proj.repos) {
          addRoot(
            proj.slug,
            repo.machine ?? 'local',
            repo.path,
            ROOT_PRIORITY_REPO,
          )
        }

        const workspaceDir = resolveProjectWorkspaceDir(
          runtime,
          proj.slug,
          this.fallbackAgentDir,
        )
        if (workspaceDir) {
          addRoot(proj.slug, 'local', workspaceDir, ROOT_PRIORITY_EXCLUSIVE)
        }

        if (typeof runtime.listThreads === 'function') {
          try {
            const threads = await runtime.listThreads(proj.slug)
            for (const thread of threads) {
              if (!thread.worktreePath) continue
              addRoot(
                proj.slug,
                thread.machine ?? 'local',
                thread.worktreePath,
                ROOT_PRIORITY_EXCLUSIVE,
              )
            }
          } catch {
            // Best-effort per-project thread indexing; never block other projects.
          }
        }
      }
      this.roots = next
      this.fetchedAt = nowMs
    } catch {
      // Best-effort attribution; never block usage queries.
    }
  }
}
