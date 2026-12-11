import { readlink } from 'node:fs/promises'
import hostPath, { posix } from 'node:path'
import type { ExecutionEnv } from '../../shared/execution.ts'
import { git, runGit } from './git-ops.ts'
import type { GitDiffFile, SessionDiff, SessionDiffOptions } from './types.ts'

const maxBytes = 64 * 1024
const maxLines = 1000
const diffArgs = [
  '-c',
  'core.quotepath=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
]
const readArgs = ['--no-optional-locks', '--literal-pathspecs']

async function comparison(env: ExecutionEnv, cwd: string, baseRef?: string) {
  if (baseRef) {
    const tip = await git(
      env,
      cwd,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${baseRef}^{commit}`,
    )
    return git(env, cwd, 'merge-base', tip, 'HEAD')
  }
  const head = await runGit(env, cwd, [
    'rev-parse',
    '--verify',
    '--quiet',
    'HEAD',
  ])
  if (head.code === 0) return head.stdout.trim()
  if (head.code !== 1) throw Error(`Cannot resolve HEAD: ${head.stderr.trim()}`)
  // Hash the empty tree in the repository's object format without writing an object.
  return git(env, cwd, 'hash-object', '-t', 'tree', '/dev/null')
}

function stats(path: string, record: string, untracked: boolean): GitDiffFile {
  const [added, deleted] = record.split('\t', 2)
  const binary = added === '-' && deleted === '-'
  if (!binary && (!/^\d+$/.test(added ?? '') || !/^\d+$/.test(deleted ?? '')))
    throw Error(`Cannot read Git line counts for ${path}`)
  return {
    path,
    untracked,
    binary,
    additions: binary ? null : Number(added),
    deletions: binary ? null : Number(deleted),
  }
}

function noIndex(path: string) {
  return ['--no-index', '--', '/dev/null', path === '-' ? './-' : path]
}

interface DiffEntry {
  file: GitDiffFile
  linkTarget?: string
  originalBlob?: string
}

async function linkTarget(env: ExecutionEnv, path: string) {
  if (env.id === 'node:local') return readlink(path)
  let stdout = '',
    stderr = ''
  const result = await env.exec(['readlink', path], {
    timeout: 60,
    onOutput(text, _signal, { stream }) {
      if (stream === 'stdout') stdout += text
      else stderr = (stderr + text).slice(-4096)
    },
  })
  if (!result.ok) throw result.error
  if (result.value.exitCode !== 0)
    throw Error(
      `Cannot inspect symlink ${path}: ${stderr.trim() || `exit ${result.value.exitCode}`}`,
    )
  // readlink appends one newline, even if the link value itself ends in a newline.
  return stdout.replace(/\n$/, '')
}

function linkPatch(path: string, target: string, additions: number) {
  const header = (prefix: string) => {
    const name = prefix + path
    const quoted = JSON.stringify(name)
    return quoted === `"${name}"` ? name : quoted
  }
  const destination = header('b/')
  const lines = [
    `diff --git ${header('a/')} ${destination}`,
    'new file mode 120000',
    '--- /dev/null',
    `+++ ${destination}`,
    `@@ -0,0 +${additions === 1 ? '1' : `1,${additions}`} @@`,
    ...target
      .replace(/\n$/, '')
      .split('\n')
      .map((line) => `+${line}`),
  ]
  if (!target.endsWith('\n')) lines.push('\\ No newline at end of file')
  const buffer = new PatchBuffer()
  buffer.append(`${lines.join('\n')}\n`)
  return { text: buffer.text, truncated: buffer.truncated, binary: false }
}

async function untrackedStat(
  env: ExecutionEnv,
  root: string,
  path: string,
  replacementBase?: string,
): Promise<DiffEntry | undefined> {
  const paths = env.id === 'node:local' ? hostPath : posix
  const absolute = paths.join(root, path)
  const parent = paths.dirname(absolute)
  const real = await env.canonicalPath(parent)
  if (!real.ok) throw real.error
  if (real.value !== parent) throw Error(`Path changed while reading ${path}`)
  const entry = await env.fileInfo(absolute)
  if (!entry.ok) throw entry.error
  if (entry.value.kind === 'directory')
    throw Error(`File changed into a directory: ${path}`)
  if (entry.value.kind === 'symlink') {
    const target = await linkTarget(env, absolute)
    const additions = target.replace(/\n$/, '').split('\n').length
    return {
      file: { path, additions, deletions: 0, untracked: true, binary: false },
      linkTarget: target,
    }
  }
  // Read the type from the base tree. A gitlink's commit can live only in the submodule.
  const original =
    replacementBase &&
    (await git(
      env,
      root,
      ...readArgs,
      'ls-tree',
      '-z',
      replacementBase,
      '--',
      path,
    ))
  const originalBlob = original?.match(/^\d+ blob ([0-9a-f]+)\t/)?.[1]
  const args = originalBlob ? [originalBlob, '--', path] : noIndex(path)
  const result = await runGit(env, root, [
    ...readArgs,
    ...diffArgs,
    '--numstat',
    '-z',
    ...args,
  ])
  if (
    result.code !== (originalBlob ? 0 : 1) ||
    (!originalBlob && (!result.stdout || result.stderr.trim()))
  )
    throw Error(
      `Cannot inspect ${path}: ${result.stderr.trim() || 'Git returned no usable file statistics'}`,
    )
  return result.stdout
    ? { file: stats(path, result.stdout, !originalBlob), originalBlob }
    : undefined
}

class PatchBuffer {
  text = ''
  truncated = false
  private bytes = 0
  private lines = 0

  append(chunk: string) {
    // Keep whole Unicode characters when the cap falls inside a long line.
    for (const char of chunk) {
      this.bytes += Buffer.byteLength(char)
      if (this.bytes <= maxBytes) this.text += char
      if (char === '\n') this.lines++
      if (this.bytes >= maxBytes || this.lines >= maxLines) {
        this.truncated = true
        break
      }
    }
  }
}

async function patch(
  env: ExecutionEnv,
  cwd: string,
  args: string[],
  untracked: boolean,
) {
  const buffer = new PatchBuffer()
  const controller = new AbortController()
  let stderr = ''
  let binary = false
  const result = await env.exec(
    ['git', ...readArgs, ...diffArgs, '--patch', ...args],
    {
      cwd,
      timeout: 60,
      onOutput(chunk, _signal, { stream }) {
        if (stream === 'stderr') {
          stderr = (stderr + chunk).slice(-4096)
          return
        }
        if (buffer.truncated) return
        if (chunk.includes('\0')) binary = true
        if (binary) return
        buffer.append(chunk)
        if (buffer.truncated) controller.abort()
      },
    },
    controller.signal,
  )
  if (!result.ok) {
    if (!(controller.signal.aborted && result.error.code === 'aborted'))
      throw result.error
  } else if (
    result.value.exitCode !== 0 &&
    !(
      untracked &&
      result.value.exitCode === 1 &&
      (buffer.text || binary) &&
      !stderr.trim()
    )
  )
    throw Error(
      `Cannot read Git patch: ${stderr.trim() || `exit ${result.value.exitCode}`}`,
    )
  return {
    text: binary ? '' : buffer.text,
    binary,
    truncated: buffer.truncated,
  }
}

export async function readSessionDiff(
  env: ExecutionEnv,
  cwd: string,
  options: SessionDiffOptions,
  hiddenLinks: ReadonlySet<string>,
  baseRef?: string,
): Promise<SessionDiff> {
  const root = await git(env, cwd, 'rev-parse', '--show-toplevel')
  const base = await comparison(env, root, baseRef)
  const paths = options.path === undefined ? [] : [options.path]
  const [tracked, others] = await Promise.all([
    git(
      env,
      root,
      ...readArgs,
      ...diffArgs,
      '--numstat',
      '-z',
      base,
      '--',
      ...paths,
    ),
    git(
      env,
      root,
      ...readArgs,
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...paths,
    ),
  ])
  const trackedFiles = tracked
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const path = record.slice(
        record.indexOf('\t', record.indexOf('\t') + 1) + 1,
      )
      return stats(path, record, false)
    })
    .filter((file) => !hiddenLinks.has(file.path))
  const untracked = others
    .split('\0')
    .filter((path) => path && !hiddenLinks.has(path) && !path.endsWith('/'))
  const byPath = new Map<string, DiffEntry>(
    trackedFiles.map((file) => [file.path, { file }]),
  )
  for (let i = 0; i < untracked.length; i += 8) {
    await Promise.all(
      untracked.slice(i, i + 8).map(async (path) => {
        const entry = await untrackedStat(
          env,
          root,
          path,
          byPath.has(path) ? base : undefined,
        )
        if (entry) byPath.set(path, entry)
        else byPath.delete(path)
      }),
    )
  }
  if (options.path === undefined) {
    const files = [...byPath.values()].map((entry) => entry.file)
    return { files: files.sort((a, b) => a.path.localeCompare(b.path)) }
  }
  const entry = byPath.get(options.path)
  if (!entry) throw Error(`File is no longer in this diff: ${options.path}`)
  const { file, originalBlob, linkTarget } = entry
  const detail =
    linkTarget !== undefined
      ? linkPatch(file.path, linkTarget, file.additions!)
      : file.binary
        ? { binary: true, truncated: false, text: '' }
        : await patch(
            env,
            root,
            file.untracked
              ? noIndex(file.path)
              : [originalBlob ?? base, '--', file.path],
            file.untracked,
          )
  return { files: [file], patch: { path: file.path, ...detail } }
}
