import { basename, join } from 'node:path'
import type { ExecutionEnv } from '../../shared/execution.ts'
import { git } from './git-ops.ts'

async function info(env: ExecutionEnv, path: string) {
  const result = await env.fileInfo(path)
  if (result.ok) return result.value
  if (result.error.code !== 'not_found') throw result.error
}

async function equal(
  env: ExecutionEnv,
  main: string,
  child: string,
): Promise<boolean> {
  const [a, b] = await Promise.all([info(env, main), info(env, child)])
  if (!a || !b) return a === b
  if (a.kind !== b.kind || a.kind === 'symlink') return false
  for (const path of [main, child]) {
    const canonical = await env.canonicalPath(path)
    if (!canonical.ok) throw canonical.error
    if (canonical.value !== path) return false
  }
  if (a.kind === 'directory') {
    const listings = await Promise.all([env.listDir(main), env.listDir(child)])
    const names = listings.map((result) => {
      if (!result.ok) throw result.error
      return result.value.map((item) => item.name).sort()
    })
    if (JSON.stringify(names[0]) !== JSON.stringify(names[1])) return false
    for (const name of names[0]!)
      if (!(await equal(env, join(main, name), join(child, name)))) return false
    return true
  }
  if (a.size !== b.size) return false
  const left = await env.openBinaryReader(main, { noFollow: true })
  if (!left.ok) throw left.error
  try {
    const right = await env.openBinaryReader(child, { noFollow: true })
    if (!right.ok) throw right.error
    try {
      for (let offset = 0; offset < a.size; offset += 65536) {
        const length = Math.min(a.size - offset, 65536)
        const [x, y] = await Promise.all([
          left.value.read(offset, length),
          right.value.read(offset, length),
        ])
        if (!x.ok) throw x.error
        if (!y.ok) throw y.error
        if (x.value.length !== length || !Buffer.from(x.value).equals(y.value))
          return false
      }
      return true
    } finally {
      await right.value.close()
    }
  } finally {
    await left.value.close()
  }
}

export async function privateChanges(
  env: ExecutionEnv,
  repo: string,
  path: string,
  roots: readonly string[],
) {
  const candidates = new Set(roots)
  const ignored = await git(
    env,
    path,
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    ':(glob)**/.env*',
  )
  for (const entry of ignored.split('\0'))
    if (entry && basename(entry).startsWith('.env')) candidates.add(entry)
  const changed: string[] = []
  for (const entry of candidates)
    if (!(await equal(env, join(repo, entry), join(path, entry))))
      changed.push(entry)
  return changed
}
