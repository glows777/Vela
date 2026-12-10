import { dirname, join } from 'node:path'
import type { ExecutionEnv } from '../../shared/execution.ts'
import { git, runGit } from './git-ops.ts'
import type { GitDiffFile, SessionDiff, SessionDiffOptions } from './types.ts'

const maxBytes = 64 * 1024
const maxLines = 1000
const diffArgs = [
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

async function untrackedStat(
  env: ExecutionEnv,
  root: string,
  path: string,
  originalBlob?: string,
) {
  const parent = dirname(join(root, path))
  const real = await env.canonicalPath(parent)
  if (!real.ok) throw real.error
  if (real.value !== parent) throw Error(`Path changed while reading ${path}`)
  const entry = await env.fileInfo(join(root, path))
  if (!entry.ok) throw entry.error
  if (entry.value.kind === 'directory')
    throw Error(`File changed into a directory: ${path}`)
  // A staged deletion can leave an untracked replacement at the same path.
  // Git can compare the original blob directly with that working file.
  const args = originalBlob ? [originalBlob, '--', path] : noIndex(path)
  const result = await runGit(env, root, [
    ...readArgs,
    ...diffArgs,
    '--numstat',
    '-z',
    ...args,
  ])
  if (result.code !== (originalBlob ? 0 : 1))
    throw Error(
      `Cannot inspect ${path}: ${result.stderr.trim() || 'File changed'}`,
    )
  return result.stdout ? stats(path, result.stdout, !originalBlob) : undefined
}

async function patch(
  env: ExecutionEnv,
  cwd: string,
  args: string[],
  untracked: boolean,
) {
  let text = '',
    bytes = 0,
    lines = 0,
    stderr = ''
  let binary = false,
    truncated = false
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
        if (chunk.includes('\0')) binary = true
        if (binary || truncated) return
        // Retain whole Unicode characters, including when the byte limit cuts a long line.
        for (const char of chunk) {
          const size = Buffer.byteLength(char)
          if (bytes + size > maxBytes || lines >= maxLines) {
            truncated = true
            break
          }
          text += char
          bytes += size
          if (char === '\n') lines++
        }
      },
    },
  )
  if (!result.ok) throw result.error
  if (
    result.value.exitCode !== 0 &&
    !(untracked && result.value.exitCode === 1)
  )
    throw Error(
      `Cannot read Git patch: ${stderr.trim() || `exit ${result.value.exitCode}`}`,
    )
  return { text: binary ? '' : text, binary, truncated: !binary && truncated }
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
  const byPath = new Map(trackedFiles.map((file) => [file.path, file]))
  const originals = new Map<string, string>()
  for (let i = 0; i < untracked.length; i += 8) {
    await Promise.all(
      untracked.slice(i, i + 8).map(async (path) => {
        if (byPath.has(path))
          originals.set(
            path,
            await git(env, root, 'rev-parse', '--verify', `${base}:${path}`),
          )
        const file = await untrackedStat(env, root, path, originals.get(path))
        if (file) byPath.set(path, file)
        else byPath.delete(path)
      }),
    )
  }
  const files = [...byPath.values()]
  files.sort((a, b) => a.path.localeCompare(b.path))
  if (options.path === undefined) return { files }
  const file = files.find((file) => file.path === options.path)
  if (!file) throw Error(`File is no longer in this diff: ${options.path}`)
  const detail = file.binary
    ? { binary: true, truncated: false, text: '' }
    : await patch(
        env,
        root,
        file.untracked
          ? noIndex(file.path)
          : [originals.get(file.path) ?? base, '--', file.path],
        file.untracked,
      )
  return { files: [file], patch: { path: file.path, ...detail } }
}
