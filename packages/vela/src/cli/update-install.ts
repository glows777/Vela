import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { entryEnvironment } from '../shared/environment.ts'

const exec = promisify(execFile)
const pkg = '@glows777/vela'
const cliEntry = 'dist/cli/main.js'
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const transient =
  /[/\\](?:_npx|bunx-[^/\\]*|AppTranslocation|\.mount_[^/\\]*|Volumes)[/\\]/

export interface CliInstallation {
  id: string
  root: string
  kind: 'npm' | 'bun'
  version: string
}

export function newer(target: string, current: string): boolean {
  if (!stable.test(target) || !stable.test(current.split('-')[0]!))
    throw new Error('Expected a stable Vela release version.')
  const installed = current.split('-')[0]!.split('.')
  for (const [index, part] of target.split('.').entries()) {
    const diff = BigInt(part) - BigInt(installed[index]!)
    if (diff !== 0n) return diff > 0n
  }
  return current.includes('-')
}

/** Identifies a global npm or bun `@glows777/vela` CLI installation; returns undefined for source/local/ephemeral runs. */
export function currentCliInstallation(): CliInstallation | undefined {
  if (entryEnvironment && entryEnvironment.name !== 'Vela') return undefined
  if (process.versions.electron) return undefined
  const module = fileURLToPath(import.meta.url)
  const root = resolve(module, '../../..')
  const argv = process.argv[1]
  if (
    module !== join(root, 'dist/cli/update-install.js') ||
    !argv ||
    !existsSync(argv) ||
    transient.test(root) ||
    realpathSync(root) !== root
  ) {
    return undefined
  }
  if (realpathSync(argv) !== join(root, cliEntry)) return undefined
  const parent = resolve(root, '../../..')
  const kind =
    basename(parent) === 'lib'
      ? 'npm'
      : parent.endsWith(join('install', 'global'))
        ? 'bun'
        : undefined
  if (!kind || join(parent, 'node_modules/@glows777/vela') !== root) {
    return undefined
  }
  const bin = resolve(parent, kind === 'npm' ? '../bin/vela' : '../../bin/vela')
  if (!existsSync(bin) || realpathSync(bin) !== join(root, cliEntry)) {
    throw new Error(
      `Ambiguous global Vela installation at ${root}. Repair its launcher at ${bin}.`,
    )
  }
  const manifest = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  ) as {
    name?: string
    version?: string
    bin?: { vela?: string }
  }
  if (
    manifest.name !== pkg ||
    manifest.bin?.vela !== cliEntry ||
    typeof manifest.version !== 'string' ||
    !/^\d+\.\d+\.\d+([-+].+)?$/.test(manifest.version)
  ) {
    throw new Error(`Invalid global Vela installation at ${root}`)
  }
  return { id: root, root, kind, version: manifest.version }
}

function registryUrl(value: string) {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ))
  )
    throw new Error('Vela updates require an HTTPS package registry.')
  return url
}

function registry(kind: string) {
  const env = process.env
  return registryUrl(
    (kind === 'bun' && env.BUN_CONFIG_REGISTRY) ||
      env.npm_config_registry ||
      env.NPM_CONFIG_REGISTRY ||
      'https://registry.npmjs.org/',
  )
}

interface Release {
  version: string
  integrity: string
  tarball: string
}

export async function release(kind: string, tag = 'latest'): Promise<Release> {
  const base = registry(kind).href.replace(/\/$/, '')
  const response = await fetch(
    `${base}/@glows777%2fvela/${encodeURIComponent(tag)}`,
    {
      signal: AbortSignal.timeout(8000),
    },
  )
  if (!response.ok)
    throw new Error(`Vela registry check failed (HTTP ${response.status}).`)
  const data = (await response.json()) as {
    name?: string
    version?: string
    dist?: { integrity?: string; tarball?: string }
  }
  const { version, dist } = data
  if (
    data.name !== pkg ||
    !version ||
    !stable.test(version) ||
    (tag !== 'latest' && version !== tag) ||
    !dist?.tarball ||
    !dist.integrity ||
    !/^sha512-[a-zA-Z0-9+/]{86}==$/.test(dist.integrity)
  )
    throw new Error(`Missing or invalid Vela release metadata for ${tag}.`)
  return {
    version,
    integrity: dist.integrity,
    tarball: registryUrl(dist.tarball).href,
  }
}

function command(name: string): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const path = resolve(dir, name)
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue
    try {
      accessSync(path, constants.X_OK)
    } catch {
      continue
    }
    if (!isAbsolute(dir) || dir.includes('/node_modules/'))
      throw new Error(`Remove the local ${path} from PATH before updating.`)
    return realpathSync(path)
  }
  throw new Error(`Put the installation's ${name} on PATH before updating.`)
}

function checkBin(root: string, bin: string) {
  const expected = join(root, cliEntry)
  const selected = command('vela')
  if (selected !== expected || realpathSync(bin) !== expected)
    throw new Error(
      `PATH selects ${selected}. Put ${dirname(bin)} first to update ${root}.`,
    )
}

async function manager(installation: CliInstallation) {
  const { kind, root } = installation
  if (process.platform === 'win32')
    throw new Error('Use the installation owner to update Vela.')
  const exe = command(kind)
  const cwd = homedir()
  const bun = kind === 'bun'
  const binDir = bun
    ? (
        await exec(exe, ['pm', 'bin', '-g'], { cwd, timeout: 5000 })
      ).stdout.trim()
    : resolve(root, '../../../../bin')
  const prefix = dirname(realpathSync(binDir))
  const expected = join(
    prefix,
    bun ? 'install/global' : 'lib',
    'node_modules',
    pkg,
  )
  if (root !== expected || realpathSync(root) !== root)
    throw new Error(
      `The active ${kind} global directory does not own ${root}. Update it through its owner.`,
    )
  if (bun) {
    const listing = await exec(exe, ['pm', 'ls', '-g'], { cwd, timeout: 5000 })
    if (
      !listing.stdout.startsWith(
        `${join(prefix, 'install/global')} node_modules (`,
      )
    )
      throw new Error(
        'Bun uses another global directory. Update Vela with its owning Bun installation.',
      )
  }
  const bin = join(binDir, 'vela')
  checkBin(root, bin)
  for (const dir of [root, dirname(root), binDir])
    accessSync(dir, constants.W_OK)
  return { exe, bin, prefix, bun, cwd }
}

async function download(dir: string, candidate: Release) {
  const response = await fetch(candidate.tarball, {
    signal: AbortSignal.timeout(60000),
  })
  if (!response.ok)
    throw new Error(`Vela download failed (HTTP ${response.status}).`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (
    `sha512-${createHash('sha512').update(bytes).digest('base64')}` !==
    candidate.integrity
  )
    throw new Error(`Vela ${candidate.version} failed SHA-512 verification.`)
  const path = join(dir, `${candidate.version}.tgz`)
  await writeFile(path, bytes, { flag: 'wx' })
  return path
}

/** Updates a global npm or bun `@glows777/vela` CLI directly through its owning package manager. */
export async function installUpdate(
  owner: CliInstallation,
  target: string,
  digest: string,
): Promise<void> {
  const { kind, root, version: from } = owner
  if (!newer(target, from)) {
    throw new Error('The invoked installation changed. Run vela update again.')
  }
  const dir = await mkdtemp(join(tmpdir(), 'vela-upgrade-'))
  const installedVersion = async () => {
    const manifest = JSON.parse(
      await readFile(join(root, 'package.json'), 'utf8'),
    )
    if (manifest.name !== pkg || typeof manifest.version !== 'string')
      throw new Error(`Cannot verify Vela in ${root}.`)
    return manifest.version as string
  }
  try {
    const selected = await manager(owner)
    const candidate = await release(kind, target)
    if (candidate.integrity !== digest)
      throw new Error('The confirmed Vela release changed.')
    const previous = await release(kind, from)
    await download(dir, candidate)
    await download(dir, previous)

    const replace = async (rel: Release) => {
      const { exe, bin, prefix, bun, cwd } = selected
      const archive = join(dir, `${rel.version}.tgz`)
      const args = bun
        ? ['add', '-g', '--exact', `${pkg}@${rel.version}`]
        : [
            'install',
            '-g',
            '--prefix',
            prefix,
            '--no-audit',
            '--no-fund',
            archive,
          ]
      await exec(
        exe,
        [...args, '--ignore-scripts', `--registry=${registry(kind).href}`],
        { cwd },
      )
      checkBin(root, bin)
      if (bun) {
        const lock = await readFile(
          join(prefix, 'install/global/bun.lock'),
          'utf8',
        )
        const row = lock
          .split('\n')
          .find((line) => line.includes(`["${pkg}@${rel.version}",`))
        if (!row?.includes(`"${rel.integrity}"`))
          throw new Error('Bun did not lock the verified Vela tarball.')
      }
      if (
        (await installedVersion()) !== rel.version ||
        (
          await exec(bin, ['--version'], { cwd, timeout: 15000 })
        ).stdout.trim() !== rel.version
      ) {
        throw new Error(`Installed vela does not report ${rel.version}.`)
      }
    }

    if (
      (await manager(owner)).exe !== selected.exe ||
      (await installedVersion()) !== from
    ) {
      throw new Error(
        'The installation changed while verifying. Run vela update again.',
      )
    }

    try {
      await replace(candidate)
    } catch (error) {
      try {
        await replace(previous)
      } catch (rollbackErr) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}. Rollback to ${from} also failed: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        )
      }
      throw error
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
