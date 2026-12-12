import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

/** Inspect the daemon's filesystem only. Never start a login shell or consult the checkout. */
function searchPath(env: NodeJS.ProcessEnv) {
  const dirs = (env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : undefined
  if (home) {
    for (const bin of [
      '.local/bin',
      '.bun/bin',
      '.npm-global/bin',
      '.volta/bin',
      '.local/share/pnpm',
      'Library/pnpm',
    ])
      dirs.push(join(home, bin))
  }
  const nvm = env.NVM_DIR ?? (home && join(home, '.nvm'))
  if (nvm && isAbsolute(nvm)) {
    const root = join(nvm, 'versions/node')
    try {
      const versions = readdirSync(root)
        .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      for (const version of versions) dirs.push(join(root, version, 'bin'))
    } catch (error) {
      if (
        !['ENOENT', 'ENOTDIR', 'EACCES'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw error
    }
  }
  if (process.platform !== 'win32')
    dirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/usr/bin',
      '/bin',
    )
  return [...new Set(dirs)]
}

export function fileIdentity(path: string) {
  const { dev, ino, mtimeMs, ctimeMs, size } = statSync(path)
  return [path, dev, ino, mtimeMs, ctimeMs, size]
}

function find(name: string, dirs: string[]) {
  if (!isAbsolute(name) && /[\\/]/.test(name))
    throw Error('Use an absolute path or an executable name.')
  const names =
    process.platform === 'win32' && !/\.[^\\/]+$/.test(name)
      ? [`${name}.exe`, name]
      : [name]
  const candidates = isAbsolute(name)
    ? names
    : dirs.flatMap((dir) => names.map((file) => join(dir, file)))
  let broken = false
  for (const path of candidates) {
    try {
      const stat = statSync(path, { throwIfNoEntry: false })
      if (!stat) {
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
          broken = true
        continue
      }
      if (!stat.isFile()) continue
      accessSync(path, constants.X_OK)
      return path
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EACCES' || code === 'ELOOP') broken = true
      else if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }
  if (broken)
    throw Error('Repair the executable permissions or broken symlink.')
}

function interpreter(path: string) {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(256)
    const bytes = readSync(fd, head, 0, head.length, 0)
    const line = head.toString('utf8', 0, bytes).split('\n', 1)[0]!
    if (!line.startsWith('#!')) return
    const [command, ...args] = line.slice(2).trim().split(/\s+/)
    if (command === '/usr/bin/env' || command === '/bin/env')
      return args[0] === '-S' ? args[1] : args[0]
    return command
  } finally {
    closeSync(fd)
  }
}

export function executable(name: string, env: NodeJS.ProcessEnv) {
  const dirs = searchPath(env)
  const path = find(name, dirs)
  if (!path) return
  const identity = [fileIdentity(path)]
  const runtime = interpreter(path)
  if (runtime) {
    // npm links in NVM's bin directory need their own Node even on a GUI PATH.
    const program = find(runtime, [dirname(path), ...dirs])
    if (!program)
      throw Error(
        runtime === 'node'
          ? 'Install Node.js alongside the CLI.'
          : 'Check the interpreter in its shebang.',
      )
    identity.push(fileIdentity(program))
    if (!isAbsolute(runtime)) {
      env.PATH = [
        ...new Set([
          dirname(program),
          ...(env.PATH ?? '').split(delimiter).filter(isAbsolute),
        ]),
      ].join(delimiter)
    }
  }
  return { path, identity }
}
