import { posix } from 'node:path'
import type { ExecutionEnv } from '../execution/types.ts'

/** Resolve a POSIX environment path through its adapter, canonicalizing deepest existing ancestor. */
export async function canonicalEnvironmentPath(
  env: ExecutionEnv,
  targetPath: string,
  signal?: AbortSignal,
): Promise<string> {
  let cur = posix.resolve('/', targetPath)
  const missing: string[] = []
  for (;;) {
    const res = await env.canonicalPath(cur, signal)
    if (res.ok) {
      return missing.length
        ? posix.join(res.value, ...missing.reverse())
        : res.value
    }
    if (res.error.code !== 'not_found') throw res.error
    const parent = posix.dirname(cur)
    if (parent === cur) return posix.resolve('/', targetPath)
    missing.push(posix.basename(cur))
    cur = parent
  }
}
