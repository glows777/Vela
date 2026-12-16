import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  access,
  constants,
  lstat,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { DesktopInstallation } from '@glows777/vela/internal/shared/desktop-installation'
import { extract, list } from 'tar'
import type { DesktopTarget, FeedFetcher } from './feed.ts'
import { verifyMacUpdate } from './macos.ts'

async function writeBoundedStream(
  source: AsyncIterable<Uint8Array>,
  expectedSize: number,
  file: string,
  signal: AbortSignal,
) {
  let size = 0
  await pipeline(
    source,
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length
        if (size > expectedSize)
          throw Error('Download exceeded its signed size.')
        yield chunk
      }
    },
    createWriteStream(file, { flags: 'wx', mode: 0o600 }),
    { signal },
  )
  if (size !== expectedSize)
    throw Error('Incomplete download. Retry the update.')
}

export async function download(
  target: DesktopTarget,
  file: string,
  signal: AbortSignal,
  fetcher: FeedFetcher = fetch,
) {
  const response = await fetcher(target.url, { signal })
  if (!response.ok || !response.body)
    throw Error(`Download failed (HTTP ${response.status}). Retry the update.`)
  await writeBoundedStream(response.body, target.size, file, signal)
}

/** Copies a controller-staged archive into the worker's private staging file without following symlinks. */
export async function copyStagedArtifact(
  target: DesktopTarget,
  sourcePath: string,
  file: string,
  signal: AbortSignal,
) {
  const handle = await open(
    sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  )
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== process.getuid?.()) {
      throw Error('Staged Desktop update must be a user-owned regular file.')
    }
    if (info.size > target.size) {
      throw Error('Download exceeded its signed size.')
    }
    await writeBoundedStream(
      handle.createReadStream({ autoClose: false }),
      target.size,
      file,
      signal,
    )
  } finally {
    await handle.close()
  }
}

// A signed archive may still contain packaging mistakes. Inspect all effective
// paths (including PAX overrides) before writing even the first entry.
export async function unpack(file: string, cwd: string, target: DesktopTarget) {
  const mac = target.platform === 'darwin'
  const root = mac ? 'Vela.app' : `Vela-linux-${target.arch}`
  const names = new Set<string>()
  const links = new Set<string>()
  let bytes = 0
  await list({
    file,
    strict: true,
    onEntry(entry) {
      const name = entry.path.replace(/\/$/, '')
      const key = name.normalize('NFC').toLowerCase()
      bytes += entry.size
      if (
        (name !== root && !name.startsWith(`${root}/`)) ||
        name
          .split('/')
          .some((part) => !part || part === '.' || part === '..') ||
        names.has(key) ||
        bytes > 2 ** 31 ||
        (entry.mode ?? 0) & 0o6000 ||
        !['Directory', 'File', 'SymbolicLink'].includes(entry.type)
      ) {
        throw Error(`Unsafe Desktop archive entry: ${name}`)
      }
      names.add(key)
      if (entry.type === 'SymbolicLink') {
        // Electron framework aliases always point down or across inside the bundle.
        const link = entry.linkpath
        if (
          !mac ||
          !link ||
          isAbsolute(link) ||
          link.split('/').includes('..')
        ) {
          throw Error(`Unsafe Desktop archive link: ${name}`)
        }
        links.add(key)
      }
    },
  })
  for (const name of names) {
    let parent = dirname(name)
    while (parent !== '.') {
      if (links.has(parent))
        throw Error(`Archive writes through a link: ${parent}`)
      parent = dirname(parent)
    }
  }
  await extract({ file, cwd, strict: true, preserveOwner: false })
  return join(cwd, root)
}

async function verifyLinux(executable: string) {
  const file = await open(executable, 'r')
  try {
    // ELF64, little-endian, EM_X86_64. Linux currently ships one architecture.
    const header = Buffer.alloc(20)
    await file.read(header)
    if (
      header.readUInt32BE() !== 0x7f454c46 ||
      header[4] !== 2 ||
      header[5] !== 1 ||
      header.readUInt16LE(18) !== 62
    ) {
      throw Error('The release does not contain a Linux x64 executable.')
    }
  } finally {
    await file.close()
  }
}

// Pin the extracted tree across an unbounded wait for idle services.
async function fingerprint(root: string) {
  const hash = createHash('sha256')
  async function visit(path: string) {
    const stat = await lstat(path)
    hash.update(JSON.stringify([relative(root, path), stat.mode, stat.size]))
    if (stat.isDirectory()) {
      for (const child of (await readdir(path)).sort())
        await visit(join(path, child))
    } else if (stat.isSymbolicLink()) hash.update(await readlink(path))
    else if (stat.isFile()) {
      for await (const chunk of createReadStream(path)) hash.update(chunk)
    } else throw Error(`Unexpected file in Desktop build: ${path}`)
  }
  await visit(root)
  return hash.digest('hex')
}

export async function stageDesktop(
  current: DesktopInstallation,
  target: DesktopTarget,
  signal: AbortSignal,
  deps: {
    resolve: (path: string) => DesktopInstallation | undefined
    download: typeof download
    verify: (target: DesktopTarget, file: string) => Promise<void>
  },
) {
  const { root, executable } = current
  const parent = dirname(root)
  const original = await lstat(root)
  const linux = target.platform === 'linux'
  if (
    (await realpath(root)) !== root ||
    !original.isDirectory() ||
    original.uid !== process.getuid?.() ||
    root === homedir() ||
    root === parent ||
    (linux && basename(root) !== `Vela-linux-${target.arch}`) ||
    (!linux && basename(root) !== 'Vela.app')
  ) {
    throw Error(
      'Use a dedicated, user-owned Vela.app or the original extracted Vela-linux-x64 directory.',
    )
  }
  await access(parent, constants.W_OK | constants.X_OK).catch((cause) => {
    throw Error(
      'Move Vela to a writable Applications or Linux application folder before updating.',
      { cause },
    )
  })
  const temp = await mkdtemp(join(parent, '.vela-update-'))
  const previous = join(temp, 'previous')
  let moved = false
  const read = (path = executable) => {
    const app = deps.resolve(path)
    if (!app || app.executable !== path)
      throw Error(`Unrecognized Desktop installation: ${path}`)
    return app
  }
  try {
    const file = join(temp, 'update.tar.gz')
    await deps.download(target, file, signal)
    await deps.verify(target, file)
    signal.throwIfAborted()
    const candidate = await unpack(file, temp, target)
    signal.throwIfAborted()
    const build = read(join(candidate, relative(root, executable)))
    if (
      build.root !== candidate ||
      build.version !== target.version ||
      build.coreVersion !== target.coreVersion
    ) {
      throw Error(
        'Desktop or bundled Core version does not match the signed release.',
      )
    }
    await access(build.executable, constants.X_OK)
    if (linux) await verifyLinux(build.executable)
    else await verifyMacUpdate(current, build)
    const digest = await fingerprint(candidate)
    signal.throwIfAborted()
    const originalInPlace = async () => {
      const stat = await lstat(root)
      return stat.ino === original.ino && stat.dev === original.dev
    }
    const verify = async () => {
      const live = read()
      if (
        !(await originalInPlace()) ||
        live.version !== current.version ||
        live.coreVersion !== current.coreVersion ||
        (await fingerprint(candidate)) !== digest
      )
        throw Error(
          'Installation or staged files changed. Check for updates again.',
        )
    }
    const rollback = async () => {
      if (!moved) return
      if (
        await lstat(root).catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
      ) {
        if ((await fingerprint(root)) !== digest)
          throw Error(`Desktop changed. Restore manually from ${previous}.`)
        await rename(root, candidate)
      }
      await rename(previous, root)
      moved = false
    }
    return {
      verify,
      originalInPlace,
      installedVersion: async () => read().coreVersion,
      isTargetInstalled: async () =>
        read().version === target.version &&
        read().coreVersion === target.coreVersion &&
        (await fingerprint(root)) === digest,
      async install() {
        await verify()
        await rename(root, previous)
        moved = true
        try {
          await rename(candidate, root)
        } catch (error) {
          await rollback()
          throw error
        }
      },
      rollback,
      async cleanup(completed: boolean) {
        if (moved && !completed)
          throw Error(
            `Check Desktop and service status. Previous files retained at ${previous}.`,
          )
        await rm(temp, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(temp, { recursive: true, force: true })
    throw error
  }
}
