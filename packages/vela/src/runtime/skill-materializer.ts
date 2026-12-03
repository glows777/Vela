import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import { parseFrontmatter } from '../shared/frontmatter.ts'

export type SkillBundleSource = {
  name: string
  digest: string
  files: readonly { path: string; contents: Buffer; executable: boolean }[]
}
export interface MaterializedSkillLocation {
  name: string
  baseDir: string
  filePath: string
}

export const skillNamePattern = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/u
const excluded = (part: string) => part === '.git' || part === 'node_modules'
const maxBytes = 16 * 1024 * 1024
const maxFiles = 1024

/** Capture bytes once. The provider never follows a host path while copying a bundle. */
export async function resolveSkillBundles(
  agentDir: string,
  names: readonly string[],
  signal?: AbortSignal,
): Promise<SkillBundleSource[]> {
  const bundles: SkillBundleSource[] = []
  let bytes = 0,
    count = 0
  for (const name of [...new Set(names)].sort()) {
    signal?.throwIfAborted()
    if (!skillNamePattern.test(name)) throw Error('Invalid owner skill name')
    const skills = join(agentDir, 'skills')
    const root = join(skills, name)
    try {
      if (
        !(await lstat(skills)).isDirectory() ||
        !(await lstat(root)).isDirectory()
      )
        throw Error(
          `Skill ${name} must be a directory inside the owner skills root`,
        )
    } catch (error) {
      // Omitting a missing owner bundle lets the provider prune its published copy.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const canonical = join(await realpath(agentDir), 'skills', name)
    if ((await realpath(root)) !== canonical)
      throw Error(`Owner skill ${name} is outside the skills root`)
    const files: SkillBundleSource['files'][number][] = []
    const ancestors = new Set<string>()
    const visit = async (path: string, rel: string): Promise<void> => {
      signal?.throwIfAborted()
      const target = await realpath(path)
      const fromRoot = relative(canonical, target)
      const parts = fromRoot.split(sep)
      if (isAbsolute(fromRoot) || parts[0] === '..')
        throw Error(`Link outside owner skill ${name}`)
      if (parts.some(excluded)) return
      const info = await stat(target)
      if (info.isDirectory()) {
        if (ancestors.has(target))
          throw Error(`Directory cycle in skill ${name}`)
        ancestors.add(target)
        for (const entry of (await readdir(target)).sort()) {
          if (!excluded(entry))
            await visit(join(target, entry), join(rel, entry))
        }
        ancestors.delete(target)
        return
      }
      if (!info.isFile()) throw Error(`Unsupported file in skill ${name}`)
      bytes += info.size
      if (++count > maxFiles || bytes > maxBytes)
        throw Error('Owner skills exceed the 1024-file or 16 MiB size limit')
      const file = await open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const opened = await file.stat()
        if (
          opened.dev !== info.dev ||
          opened.ino !== info.ino ||
          (await realpath(path)) !== target
        )
          throw Error(`Skill ${name} changed during discovery`)
        const contents = Buffer.alloc(info.size)
        let offset = 0
        while (offset < contents.length) {
          const { bytesRead } = await file.read(
            contents,
            offset,
            contents.length - offset,
            offset,
          )
          if (!bytesRead) break
          offset += bytesRead
        }
        if (offset !== info.size || (await file.stat()).size !== info.size)
          throw Error(`Skill ${name} changed during discovery`)
        files.push({
          path: rel,
          contents,
          executable: Boolean(info.mode & 0o111),
        })
      } finally {
        await file.close()
      }
    }
    try {
      await visit(canonical, '')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (typeof code === 'string' && !signal?.aborted)
        throw Error(`Could not read owner skill ${name} (${code})`, {
          cause: error,
        })
      throw error
    }
    const definition = files.find((file) => file.path === 'SKILL.md')
    if (!definition) throw Error(`Missing SKILL.md in owner skill ${name}`)
    const declared = parseFrontmatter(definition.contents.toString())
      .frontmatter.name
    if (declared !== undefined && declared !== name)
      throw Error(`SKILL.md must declare the selected skill name ${name}`)
    const hash = createHash('sha256')
    for (const file of files)
      hash
        .update(
          JSON.stringify([file.path, file.contents.length, file.executable]),
        )
        .update('\0')
        .update(file.contents)
    bundles.push({ name, digest: hash.digest('hex'), files })
  }
  return bundles
}
