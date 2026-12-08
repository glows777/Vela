import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { LocalProjectChecks } from '../shared/bridge.ts'

function hasValidGitMarker(dir: string): boolean {
  const gitPath = join(dir, '.git')
  if (!existsSync(gitPath)) return false
  try {
    const stat = statSync(gitPath)
    if (stat.isDirectory()) return true
    if (!stat.isFile()) return false
    const content = readFileSync(gitPath, 'utf-8').trim()
    if (!content.startsWith('gitdir: ')) return false
    const gitDir = resolve(dir, content.slice(8).trim())
    return existsSync(gitDir)
  } catch {
    return false
  }
}

function findContainingGitRoot(cwd: string): string | undefined {
  let dir = cwd
  while (true) {
    if (hasValidGitMarker(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function hasAgentsFile(cwd: string, gitRoot?: string): boolean {
  let dir = cwd
  while (true) {
    const candidate = join(dir, 'AGENTS.md')
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return true
    } catch {
      // Ignore unreadable candidate path
    }
    if (!gitRoot || dir === gitRoot) return false
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** Inspects a Local project folder once for ready-card guidance (directory, git repo, AGENTS.md). */
export function probeLocalProjectChecks(cwd: string): LocalProjectChecks {
  try {
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      return { folderExists: false, hasGit: false, hasAgentsMd: false }
    }
    const resolved = realpathSync(cwd)
    const gitRoot = findContainingGitRoot(resolved)
    return {
      folderExists: true,
      hasGit: Boolean(gitRoot),
      hasAgentsMd: hasAgentsFile(resolved, gitRoot),
    }
  } catch {
    return { folderExists: false, hasGit: false, hasAgentsMd: false }
  }
}
