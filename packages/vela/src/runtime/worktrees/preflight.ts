import { lstat, readlink, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  type ExecutionEnv,
  type InternalExecutionEnv,
  inspectWorktreeLinks,
  type WorktreeHydration,
} from '../../shared/execution.ts'
import { git } from './git-ops.ts'

export async function intactLinks(
  checkout: string,
  links: WorktreeHydration['registeredLinks'],
) {
  const intact: string[] = []
  for (const link of links) {
    const path = join(checkout, link.path)
    try {
      const stat = await lstat(path, { bigint: true })
      if (
        stat.isSymbolicLink() &&
        (await realpath(dirname(path))) === dirname(path) &&
        stat.ino.toString() === link.inode &&
        stat.ctimeNs.toString() === link.ctimeNs &&
        (await readlink(path)) === link.target &&
        (await realpath(path)) === link.target
      )
        intact.push(link.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return intact
}

export async function intactSharedPaths(
  env: ExecutionEnv,
  environment: string,
  checkout: string,
  links: WorktreeHydration['registeredLinks'],
) {
  const inspect =
    environment === 'local'
      ? intactLinks
      : (env as InternalExecutionEnv)[inspectWorktreeLinks]
  if (!inspect)
    throw Error('Worktree inspection unavailable in this environment')
  return new Set(links.length ? await inspect(checkout, links) : [])
}

export async function changedPaths(
  env: ExecutionEnv,
  environment: string,
  checkout: string,
  links: WorktreeHydration['registeredLinks'],
) {
  const intact = await intactSharedPaths(env, environment, checkout, links)
  const dirty = new Set(
    links.map((link) => link.path).filter((path) => !intact.has(path)),
  )
  const records = (
    await git(
      env,
      checkout,
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    )
  ).split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (!record) continue
    const path = record.slice(3)
    const status = record.slice(0, 2)
    if (status !== '??' || !intact.has(path)) dirty.add(path)
    if (/[RC]/.test(status)) dirty.add(records[++i]!)
  }
  return [...dirty]
}
