import type { ProjectRuntime } from '../projects/runtime.ts'
import type { ProjectSlugResolver } from './types.ts'

const PROJECT_ROOTS_TTL_MS = 10_000

type CachedProjectRoot = {
  slug: string
  host: string
  rootPath: string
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
): string | null {
  if (!cwd) return null
  const norm = normalizePosixRoot(cwd)
  if (!norm) return null
  let bestSlug: string | null = null
  let bestLen = -1
  for (const item of roots) {
    if (item.host !== host) continue
    if (
      norm === item.rootPath ||
      (item.rootPath !== '/' && norm.startsWith(`${item.rootPath}/`))
    ) {
      if (item.rootPath.length > bestLen) {
        bestLen = item.rootPath.length
        bestSlug = item.slug
      }
    }
  }
  return bestSlug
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
  ) {}

  resolve(cwd: string | null | undefined, host = 'local'): string | null {
    if (this.explicitResolver) return this.explicitResolver(cwd, host)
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
      for (const proj of projects) {
        for (const repo of proj.repos) {
          const rootPath = normalizePosixRoot(repo.path)
          if (!rootPath) continue
          next.push({
            slug: proj.slug,
            host: repo.machine ?? 'local',
            rootPath,
          })
        }
      }
      this.roots = next
      this.fetchedAt = nowMs
    } catch {
      // Best-effort attribution; never block usage queries.
    }
  }
}
