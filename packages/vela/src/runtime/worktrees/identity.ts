import { posix, resolve } from 'node:path'
import type { ExecutionEnv, Result } from '../../shared/execution.ts'

function unwrap<T>(result: Result<T, Error>) {
  if (!result.ok) throw result.error
  return result.value
}

/** Read reciprocal Git pointers in the checkout namespace. Used before inheriting trust or writing to the admin directory. */
export async function checkoutAdmin(
  env: ExecutionEnv,
  environment: string,
  repo: string,
  checkout: string,
) {
  const absolute = environment === 'local' ? resolve : posix.resolve
  async function real(path: string) {
    return unwrap(await env.canonicalPath(path))
  }
  async function pointer(path: string) {
    if (unwrap(await env.fileInfo(path)).kind !== 'file')
      throw Error(`Expected regular Git pointer at ${path}`)
    return unwrap(await env.readTextFile(path)).replace(/\r?\n$/, '')
  }
  if ((await real(checkout)) !== checkout || (await real(repo)) !== repo)
    throw Error('Managed checkout location changed')
  const dot = absolute(checkout, '.git')
  const ref = await pointer(dot)
  if (!ref.startsWith('gitdir: '))
    throw Error(`Invalid linked checkout: ${checkout}`)
  const admin = absolute(checkout, ref.slice(8))
  const common = await real(
    absolute(admin, await pointer(absolute(admin, 'commondir'))),
  )
  const mainDot = absolute(repo, '.git')
  const mainInfo = unwrap(await env.fileInfo(mainDot))
  let expected = mainDot
  if (mainInfo.kind === 'file') {
    const ref = await pointer(mainDot)
    if (!ref.startsWith('gitdir: '))
      throw Error('Invalid main checkout Git directory')
    expected = absolute(repo, ref.slice(8))
  }
  if (
    (await real(expected)) !== common ||
    (await real(admin)) !== admin ||
    absolute(admin, '..') !== absolute(common, 'worktrees') ||
    absolute(admin, await pointer(absolute(admin, 'gitdir'))) !== dot ||
    (environment !== 'local' &&
      ![admin, checkout, common].every((path) =>
        path.startsWith('/workspace/'),
      ))
  )
    throw Error(`Managed checkout does not belong to ${repo}: ${checkout}`)
  return admin
}
