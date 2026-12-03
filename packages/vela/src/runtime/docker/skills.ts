import { execFile } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  type MaterializedSkillLocation,
  resolveSkillBundles,
  type SkillBundleSource,
} from '../skill-materializer.ts'
import { ensureDockerDirectory } from './lifecycle.ts'

// Linux and macOS expose a single-operation swap for populated directories.
const exchangeScript = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    status = libc.renamex_np(a, b, 2)  # RENAME_SWAP
else:
    status = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
if status != 0:
    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))`
const invoke = promisify(execFile)
async function exchangeDirectories(
  staged: string,
  dest: string,
): Promise<void> {
  await invoke(
    '/usr/bin/python3',
    ['-IS', '-c', exchangeScript, staged, dest],
    { cwd: '/', env: {} },
  )
}

export async function publishDockerSkills(
  directory: string,
  names: readonly string[],
  bundles: readonly SkillBundleSource[],
  signal?: AbortSignal,
  exchange = exchangeDirectories,
): Promise<MaterializedSkillLocation[]> {
  signal?.throwIfAborted()
  for (const bundle of bundles)
    if (!names.includes(bundle.name))
      throw Error('Skill is outside the owner allowlist')
  const mount = join(directory, 'skills')
  const staging = join(directory, 'skills-tmp')
  await ensureDockerDirectory(staging)
  const selected = new Set(bundles.map((b) => b.name))
  const locations: MaterializedSkillLocation[] = []
  const work = await mkdtemp(join(staging, 'publish-'))
  try {
    for (const entry of await readdir(mount)) {
      if (selected.has(entry)) continue
      try {
        await rename(join(mount, entry), join(work, entry))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    for (const bundle of bundles) {
      signal?.throwIfAborted()
      const baseDir = `/vela/skills/${bundle.name}`
      locations.push({
        name: bundle.name,
        baseDir,
        filePath: `${baseDir}/SKILL.md`,
      })
      let current: SkillBundleSource | undefined
      try {
        current = (
          await resolveSkillBundles(directory, [bundle.name], signal)
        )[0]
      } catch {
        // A damaged published copy can be replaced from the validated owner snapshot.
        signal?.throwIfAborted()
      }
      if (current?.digest === bundle.digest) continue
      const staged = join(work, bundle.name)
      await mkdir(staged, { mode: 0o700 })
      for (const file of bundle.files) {
        signal?.throwIfAborted()
        if (
          file.path
            .split('/')
            .some((part) => !part || part === '.' || part === '..')
        )
          throw Error('Invalid bundle file path')
        const path = join(staged, file.path)
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        await writeFile(path, file.contents, {
          flag: 'wx',
          mode: file.executable ? 0o700 : 0o600,
          signal,
        })
      }
      signal?.throwIfAborted()
      const dest = join(mount, bundle.name)
      try {
        await rename(staged, dest)
      } catch (error) {
        if (
          !['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw error
        try {
          await exchange(staged, dest)
        } catch {
          signal?.throwIfAborted()
          const backup = join(await mkdtemp(join(work, '.backup-')), 'previous')
          await rename(dest, backup)
          try {
            await rename(staged, dest)
          } catch (installError) {
            await rename(backup, dest)
            throw installError
          }
        }
      }
    }
    return locations
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
