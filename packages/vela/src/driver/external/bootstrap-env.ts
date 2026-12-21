import { readdirSync } from 'node:fs'
import { isAbsolute, type join, posix, win32 } from 'node:path'

export interface DeterministicPathOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  agentDir?: string
  binDir?: string
  homeDir?: string
  nvmDir?: string
}

export interface BootstrapEnvOptions extends DeterministicPathOptions {
  hostEnv: NodeJS.ProcessEnv
  overrides?: NodeJS.ProcessEnv
}

function listNvmNodeBinDirs(
  nvmDir: string | undefined,
  joinPath: typeof join,
): string[] {
  if (!nvmDir || !isAbsolute(nvmDir)) return []
  const root = joinPath(nvmDir, 'versions/node')
  try {
    return readdirSync(root)
      .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((version) => joinPath(root, version, 'bin'))
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      return []
    throw error
  }
}

/**
 * Deterministic, shell-free filesystem search path assembly for daemon and
 * external driver spawns. Never spawns a login shell or consults `process.env`.
 */
export function collectDeterministicPathDirs(
  options: DeterministicPathOptions = {},
): string[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? {}
  const pathOps = platform === 'win32' ? win32 : posix
  const delimiter = platform === 'win32' ? ';' : ':'
  const isAbs = (value: string) =>
    pathOps.isAbsolute(value) || isAbsolute(value)
  const dirs: string[] = []

  const explicitBin = options.binDir?.trim()
  if (explicitBin && isAbs(explicitBin)) dirs.push(explicitBin)
  const agentDir = options.agentDir?.trim()
  if (agentDir && isAbs(agentDir)) dirs.push(pathOps.join(agentDir, 'bin'))

  const rawPath =
    env.PATH ??
    (platform === 'win32'
      ? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1]
      : undefined)
  if (rawPath) {
    for (const entry of rawPath.split(delimiter)) {
      const trimmed = entry.trim()
      if (trimmed && isAbs(trimmed)) dirs.push(trimmed)
    }
  }

  const homeCandidate = options.homeDir ?? env.HOME ?? env.USERPROFILE
  const home = homeCandidate && isAbs(homeCandidate) ? homeCandidate : undefined
  if (home && platform !== 'win32') {
    for (const rel of [
      '.local/bin',
      '.bun/bin',
      '.npm-global/bin',
      '.volta/bin',
      '.local/share/pnpm',
      ...(platform === 'darwin' ? ['Library/pnpm'] : []),
    ]) {
      dirs.push(pathOps.join(home, rel))
    }
    if (platform !== 'darwin') {
      dirs.push(pathOps.join(home, 'Library/pnpm'))
    }
  }

  const nvmCandidate =
    options.nvmDir ??
    env.NVM_DIR ??
    (home ? pathOps.join(home, '.nvm') : undefined)
  if (platform !== 'win32') {
    dirs.push(...listNvmNodeBinDirs(nvmCandidate, pathOps.join))
    dirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      '/usr/bin',
      '/bin',
    )
  }

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    unique.push(dir)
  }
  return unique
}

/**
 * Builds a deterministic, shell-free child process environment merging `hostEnv`,
 * optional `overrides`, optional `<agentDir>/bin` (`#1069`/`#1071`), and standard
 * filesystem search directories. Preserves explicit `undefined` deletions.
 */
export function buildBootstrapEnv(
  options: BootstrapEnvOptions,
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const delimiter = platform === 'win32' ? ';' : ':'
  const merged: NodeJS.ProcessEnv = { ...options.hostEnv }
  if (options.overrides) {
    for (const [key, value] of Object.entries(options.overrides)) {
      if (value === undefined) delete merged[key]
      else merged[key] = value
    }
  }
  const pathDirs = collectDeterministicPathDirs({
    env: merged,
    platform,
    agentDir: options.agentDir,
    binDir: options.binDir,
    homeDir: options.homeDir,
    nvmDir: options.nvmDir,
  })
  if (pathDirs.length > 0) {
    if (platform === 'win32') {
      for (const key of Object.keys(merged)) {
        if (key !== 'PATH' && key.toLowerCase() === 'path') {
          delete merged[key]
        }
      }
    }
    merged.PATH = pathDirs.join(delimiter)
  }
  return merged
}
