// Runs in the checkout's filesystem namespace (host locally, bundled guest for Docker).
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readFile,
  realpath,
  rmdir,
  symlink,
  unlink,
} from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import type { WorktreeHydration } from '../../shared/execution.ts'

const exec = promisify(execFile)
const defaultLimits = { bytes: 2 * 1024 ** 3, files: 50_000 }

function relativeEntry(path: string) {
  if (
    /[\\:]/u.test(path) ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32) ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /^\.git(?:[. ]*)$/i.test(part),
      )
  )
    throw Error(`Invalid relative worktree entry: ${path}`)
  return path
}

async function absent(path: string) {
  try {
    await lstat(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

async function canonical(path: string) {
  if ((await realpath(path)) !== path)
    throw Error(`Refusing symlink in worktree path: ${path}`)
}

async function directory(path: string) {
  if (await absent(path)) {
    await directory(dirname(path))
    await mkdir(path, { mode: 0o700 })
  }
  await canonical(path)
  if (!(await lstat(path)).isDirectory())
    throw Error(`Expected a directory: ${path}`)
}

async function ignoredRoot(repo: string, entry: string) {
  const git = (...args: string[]) =>
    exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo })
  if ((await git('--literal-pathspecs', 'ls-files', '-z', '--', entry)).stdout)
    throw Error(`Tracked worktree entry: ${entry}`)
  await git('check-ignore', '-q', '--', entry).catch((cause) => {
    throw Error(`Expected an ignored worktree entry: ${entry}`, { cause })
  })
}

async function copyPrivate(
  source: string,
  destination: string,
  staging: string,
  size: number,
) {
  await canonical(source)
  const handle = await open(
    source,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size !== size)
      throw Error(`Worktree source changed: ${source}`)
    const temporary = join(staging, 'file')
    let cloned = false
    if (
      process.platform === 'darwin' &&
      before.dev === (await lstat(staging)).dev
    ) {
      try {
        await exec('/bin/cp', ['-c', '-P', source, temporary])
        cloned = true
      } catch {
        if (!(await absent(temporary))) await unlink(temporary)
      }
    }
    if (!cloned) {
      const output = await open(temporary, 'wx', 0o600)
      try {
        const buffer = Buffer.allocUnsafe(Math.min(size, 128 * 1024))
        let offset = 0
        while (offset < size) {
          const { bytesRead } = await handle.read(
            buffer,
            0,
            Math.min(buffer.length, size - offset),
            offset,
          )
          if (!bytesRead) throw Error(`Worktree source shrank: ${source}`)
          await output.writeFile(buffer.subarray(0, bytesRead))
          offset += bytesRead
        }
      } finally {
        await output.close()
      }
    }
    const after = await lstat(source)
    const copy = await lstat(temporary)
    if (
      !copy.isFile() ||
      copy.size !== size ||
      after.ino !== before.ino ||
      after.dev !== before.dev ||
      after.ctimeMs !== before.ctimeMs
    )
      throw Error(`Worktree source changed: ${source}`)
    await chmod(temporary, before.mode & 0o100 ? 0o700 : 0o600)
    await canonical(dirname(destination))
    await link(temporary, destination)
    await unlink(temporary)
  } finally {
    await handle.close()
  }
}

export async function hydrateCheckout(
  repo: string,
  checkout: string,
  shared: readonly string[],
  setup?: { admin: string; script: string },
  limits = defaultLimits,
): Promise<WorktreeHydration> {
  await canonical(repo)
  await canonical(checkout)
  const include = join(repo, '.worktreeinclude')
  const includes: string[] = []
  if (!(await absent(include))) {
    await canonical(include)
    if (!(await lstat(include)).isFile())
      throw Error('Expected a regular .worktreeinclude file')
    for (const line of (await readFile(include, 'utf8')).split(/\r?\n/)) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue
      includes.push(relativeEntry(line.replace(/\/+$/, '')))
    }
  }
  const roots = [...includes, ...shared.map(relativeEntry)].sort()
  const present = new Set<string>()
  const seen = new Set<string>()
  for (const entry of roots) {
    const parts = entry.split('/')
    if (parts.some((_, i) => seen.has(parts.slice(0, i + 1).join('/'))))
      throw Error(`Overlapping worktree entry: ${entry}`)
    seen.add(entry)
    const source = join(repo, entry)
    if (await absent(source)) continue
    await canonical(source)
    if (checkout === source || checkout.startsWith(`${source}${sep}`))
      throw Error(`Worktree entry contains the new checkout: ${entry}`)
    await ignoredRoot(repo, entry)
    if (!(await absent(join(checkout, entry))))
      throw Error(`Worktree destination exists: ${entry}`)
    present.add(entry)
  }
  const privateRoots = includes.filter((entry) => present.has(entry))
  const sharedRoots = shared.filter((entry) => present.has(entry))
  const files = new Map<string, number>()
  const directories: string[] = []
  let total = 0
  async function scan(entry: string) {
    const source = join(repo, entry)
    const info = await lstat(source)
    if (info.isDirectory()) {
      directories.push(entry)
      for await (const item of await opendir(source))
        await scan(`${entry}/${relativeEntry(item.name)}`)
    } else {
      if (!info.isFile())
        throw Error(`Expected a regular worktree file: ${entry}`)
      total += info.size
      files.set(entry, info.size)
      if (total > limits.bytes)
        throw Error(`Worktree hydration exceeds ${limits.bytes} bytes`)
      if (files.size > limits.files)
        throw Error(`Worktree hydration exceeds ${limits.files} files`)
    }
  }
  for (const entry of privateRoots) await scan(entry)
  for (const entry of sharedRoots)
    if (!(await lstat(join(repo, entry))).isDirectory())
      throw Error(`Shared path must be a directory: ${entry}`)
  for (const entry of directories) await directory(join(checkout, entry))
  if (files.size) {
    const staging = await mkdtemp(join(checkout, '.vela-hydrate-'))
    try {
      for (const [entry, size] of files) {
        const destination = join(checkout, entry)
        await directory(dirname(destination))
        await copyPrivate(join(repo, entry), destination, staging, size)
      }
    } finally {
      const partial = join(staging, 'file')
      if (!(await absent(partial))) await unlink(partial)
      await rmdir(staging)
    }
  }
  if (setup) {
    await canonical(setup.admin)
    const privateDir = join(setup.admin, 'vela')
    await mkdir(privateDir, { mode: 0o700 })
    const runner = await open(join(privateDir, 'setup-runner.sh'), 'wx', 0o700)
    try {
      await runner.writeFile(setup.script)
    } finally {
      await runner.close()
    }
  }
  const registeredLinks: WorktreeHydration['registeredLinks'] = []
  for (const entry of sharedRoots) {
    const target = join(repo, entry)
    const path = join(checkout, entry)
    await directory(dirname(path))
    await canonical(target)
    await symlink(target, path, 'dir')
    const info = await lstat(path, { bigint: true })
    registeredLinks.push({
      path: entry,
      target,
      inode: info.ino.toString(),
      ctimeNs: info.ctimeNs.toString(),
    })
  }
  return { privateRoots, registeredLinks }
}
