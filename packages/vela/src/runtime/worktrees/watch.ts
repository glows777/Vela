import {
  type FSWatcher,
  lstatSync,
  readFileSync,
  realpathSync,
  watch,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { ExecutionEnv } from '../../shared/execution.ts'
import { checkoutAdmin } from './identity.ts'

interface Head {
  head: string | null
  currentBranch: string | null
}
const unknown: Head = { head: null, currentBranch: null }
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Git replaces loose refs and packed-refs by rename. Watch their directories and share handles across checkouts. */
export class WorktreeWatches {
  private readonly handles = new Map<
    string,
    { watcher: FSWatcher; ino: number; users: Set<string> }
  >()
  private readonly checkouts = new Map<
    string,
    { paths: Set<string>; readAt: number; value?: Head }
  >()
  private readonly commonDirs = new Set<string>()
  private disposed = false

  private directory(path: string, id: string) {
    if (realpathSync(path) !== path)
      throw Error('Git metadata directory changed')
    const info = lstatSync(path)
    if (!info.isDirectory()) throw Error('Expected Git metadata directory')
    let entry = this.handles.get(path)
    if (entry && entry.ino !== info.ino) {
      this.invalidate(path)
      entry.watcher.close()
      this.handles.delete(path)
      entry = undefined
    }
    if (!entry) {
      const watcher = watch(path, { persistent: false }, (_event, name) => {
        // The common directory watch only detects replacement of the three metadata roots.
        if (
          this.commonDirs.has(path) &&
          name &&
          !['packed-refs', 'refs', 'worktrees'].includes(String(name))
        )
          return
        this.invalidate(path)
      })
      watcher.on('error', () => {
        if (this.handles.get(path)?.watcher === watcher) {
          this.invalidate(path)
          this.handles.delete(path)
        }
        watcher.close()
      })
      entry = { watcher, ino: info.ino, users: new Set() }
      this.handles.set(path, entry)
    }
    entry.users.add(id)
    this.checkouts.get(id)!.paths.add(path)
  }
  private invalidate(path: string) {
    for (const id of this.handles.get(path)?.users ?? []) {
      const item = this.checkouts.get(id)
      if (item) item.value = undefined
    }
  }
  private unwatch(path: string, id: string) {
    const handle = this.handles.get(path)
    handle?.users.delete(id)
    if (!handle?.users.size) {
      handle?.watcher.close()
      this.handles.delete(path)
      this.commonDirs.delete(path)
    }
  }
  forget(id: string) {
    for (const path of this.checkouts.get(id)?.paths ?? [])
      this.unwatch(path, id)
    this.checkouts.delete(id)
  }
  close() {
    this.disposed = true
    for (const id of this.checkouts.keys()) this.forget(id)
  }

  async read(
    id: string,
    repo: string,
    path: string,
    env: ExecutionEnv,
  ): Promise<Head> {
    const cached = this.checkouts.get(id)
    // Some filesystems coalesce or lose rename notifications. Revalidate on the next read after a short cache window.
    if (cached?.value && Date.now() - cached.readAt < 250) return cached.value
    try {
      const admin = await checkoutAdmin(env, 'local', repo, path)
      if (this.disposed) return unknown
      const common = dirname(dirname(admin))
      const old = this.checkouts.get(id)?.paths ?? new Set<string>()
      const item: { paths: Set<string>; readAt: number; value?: Head } = {
        paths: new Set(),
        readAt: Date.now(),
      }
      this.checkouts.set(id, item)
      try {
        this.commonDirs.add(common)
        for (const dir of [common, dirname(admin), admin, join(common, 'refs')])
          this.directory(dir, id)
        const raw = regular(join(admin, 'HEAD'))?.trim()
        if (!raw) return unknown
        if (oid.test(raw)) {
          item.value = { currentBranch: null, head: raw }
          return item.value
        }
        const prefix = 'ref: refs/heads/'
        if (!raw.startsWith(prefix)) return unknown
        const branch = raw.slice(prefix.length)
        const parts = branch.split('/')
        if (
          parts.some(
            (part) =>
              !part ||
              part.startsWith('.') ||
              part.includes('\\') ||
              part.includes('\0'),
          )
        )
          return unknown
        const ref = `refs/heads/${branch}`
        const file = resolve(common, ref)
        if (!file.startsWith(join(common, 'refs', 'heads') + sep))
          return unknown
        let parent = join(common, 'refs')
        for (const part of ['heads', ...parts.slice(0, -1)]) {
          parent = join(parent, part)
          if (!lstatSync(parent, { throwIfNoEntry: false })) break
          this.directory(parent, id)
        }
        let head = regular(file)?.trim()
        if (!head)
          head = regular(join(common, 'packed-refs'))
            ?.split('\n')
            .find((line) => line.endsWith(` ${ref}`))
            ?.split(' ')[0]
        item.value = {
          currentBranch: branch,
          head: head && oid.test(head) ? head : null,
        }
        return item.value
      } finally {
        for (const dir of old) if (!item.paths.has(dir)) this.unwatch(dir, id)
      }
    } catch {
      this.forget(id)
      return unknown
    }
  }
}
function regular(file: string) {
  if (
    !lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
    realpathSync(file) !== file
  )
    return undefined
  return readFileSync(file, 'utf8')
}
