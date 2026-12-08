/** Shared workspace build/pack/release inventory. These are development tools, never SDK exports. */
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { $ } from 'bun'

export const WORKSPACE_ORDER = ['vela'] as const
export const releaseTargets = {
  core: { manifest: 'package.json', changelog: 'CHANGELOG.md', prefix: 'v' },
  cli: {
    manifest: 'apps/cli/package.json',
    changelog: 'apps/cli/CHANGELOG.md',
    prefix: 'cli-v',
  },
  desktop: {
    manifest: 'apps/desktop/package.json',
    changelog: 'apps/desktop/CHANGELOG.md',
    prefix: 'desktop-v',
  },
} as const

export function bumpManifestVersion(
  text: string,
  current: string,
  next: string,
): string {
  const parsed = JSON.parse(text) as Record<string, unknown>
  if (parsed.version !== current) {
    throw new Error(
      `manifest version ${String(parsed.version)} does not match expected ${current}`,
    )
  }
  const updated = text.replace(
    `"version": "${current}"`,
    `"version": "${next}"`,
  )
  if (JSON.parse(updated).version !== next) {
    throw new Error('failed to update manifest version')
  }
  return updated
}
export interface ReleasePackage {
  key: string
  name: string
  version: string
  dependencies?: Record<string, string | undefined>
}
export interface WorkspacePackage extends ReleasePackage {
  dir: string
  manifest: Record<string, unknown>
}
export async function readWorkspaces(
  root = resolve(import.meta.dir, '..'),
): Promise<WorkspacePackage[]> {
  const packages: WorkspacePackage[] = []
  for (const key of WORKSPACE_ORDER) {
    const dir = join(root, 'packages', key)
    const manifest = JSON.parse(
      await readFile(join(dir, 'package.json'), 'utf8'),
    )
    packages.push({
      key,
      dir,
      manifest,
      name: manifest.name,
      version: manifest.version,
      dependencies: manifest.dependencies,
    })
  }
  if (new Set(packages.map((p) => p.version)).size !== 1)
    throw new Error('workspace versions must remain lockstep')
  return packages
}
/** npm shows the packed README, so its repository links name the released tag, not main. */
export function releaseReadme(text: string, version: string, prefix = 'v') {
  return text.replaceAll(
    'github.com/glows777/Vela/tree/main/',
    `github.com/glows777/Vela/tree/${prefix}${version}/`,
  )
}
export async function packWorkspaces(
  root: string,
  work: string,
  target: 'core' | 'cli' = 'core',
) {
  const packages = await readWorkspaces(root)
  // Both distributions use the compiled runtime. The CLI ships the exact code at its tag.
  const sdkVersion = packages[0]!.version
  if (target === 'cli') {
    const sdk = packages[0]!
    const cli = JSON.parse(
      await readFile(join(root, releaseTargets.cli.manifest), 'utf8'),
    )
    const {
      main: _main,
      types: _types,
      exports: _exports,
      ...shared
    } = sdk.manifest
    const manifest = {
      ...shared,
      name: cli.name,
      version: cli.version,
      description: cli.description,
      bin: { vela: 'dist/cli/main.js' },
    }
    packages[0] = {
      ...sdk,
      key: 'cli',
      name: cli.name,
      version: cli.version,
      manifest,
    }
  }
  const known = new Map(packages.map((p) => [p.name, p.version]))
  const packed = []
  const commit = (await $`git rev-parse HEAD`.cwd(root).quiet().text()).trim()
  const packDir = join(work, 'pack')
  await mkdir(packDir, { recursive: true })
  for (const pkg of packages) {
    const dir = join(work, 'stage', pkg.key)
    await mkdir(dir, { recursive: true })
    const manifest = structuredClone(pkg.manifest)
    for (const field of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      const dependencies = manifest[field] as Record<string, string> | undefined
      for (const [name, value] of Object.entries(dependencies ?? {}))
        if (value.startsWith('workspace:')) {
          const version = known.get(name)
          if (!version) throw new Error(`unknown workspace ${name}`)
          dependencies![name] = version
        }
    }
    manifest.gitHead = commit
    for (const file of manifest.files as string[]) {
      await cp(join(pkg.dir, file), join(dir, file), { recursive: true })
    }
    if (target === 'cli') {
      await cp(
        join(root, releaseTargets.cli.changelog),
        join(dir, 'CHANGELOG.md'),
      )
      // Daemon compatibility follows the embedded SDK version, even when the CLI advances alone.
      await writeFile(
        join(dir, 'dist/package.json'),
        JSON.stringify({
          name: '@glows777/vela',
          version: sdkVersion,
          type: 'module',
        }),
      )
    }
    const readme = join(dir, 'README.md')
    await writeFile(
      readme,
      releaseReadme(
        await readFile(readme, 'utf8'),
        pkg.version,
        releaseTargets[target].prefix,
      ),
    )
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    )
    await $`bun pm pack --destination ${packDir} --quiet`.cwd(dir)
    const tarball = join(
      packDir,
      `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`,
    )
    const contents = await $`tar -tzf ${tarball}`.quiet().text()
    const members = new Set(
      contents
        .split(/\r?\n/)
        .map((line) => line.replace(/^\.\//, ''))
        .filter((line) => line.length > 0),
    )
    if (
      [...members].some(
        (member) =>
          member.startsWith('package/src/') ||
          member.startsWith('package/test/'),
      )
    )
      throw new Error(`${pkg.name} ships source or tests`)
    for (const file of [
      'package/LICENSE',
      'package/README.md',
      'package/CHANGELOG.md',
      'package/dist/index.js',
      'package/dist/index.d.ts',
      ...(target === 'cli'
        ? [
            'package/dist/package.json',
            'package/dist/cli/main.js',
            'package/dist/docker/guest.cjs',
          ]
        : []),
      ...(pkg.key === 'vela'
        ? [
            'package/dist/cli/main.js',
            'package/dist/extension-api.js',
            'package/dist/extension-api.d.ts',
            'package/dist/testing/index.js',
            'package/dist/testing/index.d.ts',
            'package/dist/runtime/docker/adapter.js',
            'package/dist/docker/guest.cjs',
          ]
        : []),
    ])
      if (!members.has(file)) throw new Error(`${pkg.name} missing ${file}`)
    const actual = JSON.parse(
      await $`tar -xOf ${tarball} package/package.json`.quiet().text(),
    )
    for (const field of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
    ])
      for (const [name, value] of Object.entries(actual[field] ?? {}))
        if (known.has(name) && value !== known.get(name))
          throw new Error(
            `${pkg.name} has invalid packed dependency ${name}: ${value}`,
          )
    const integrity =
      'sha512-' +
      createHash('sha512')
        .update(await readFile(tarball))
        .digest('base64')
    packed.push({ ...pkg, manifest: actual, tarball, integrity })
  }
  return packed
}
interface RegistryVersion {
  gitHead?: string
}
export async function registryVersion(
  name: string,
  version: string,
  registry = 'https://registry.npmjs.org',
): Promise<RegistryVersion | undefined> {
  const response = await fetch(
    `${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
  )
  if (response.status === 404) return undefined
  if (!response.ok)
    throw new Error(
      `registry lookup ${name}@${version} failed: HTTP ${response.status}`,
    )
  return response.json() as Promise<RegistryVersion>
}
// After `npm publish` succeeds the registry may not serve the version for several minutes
const VISIBILITY_INTERVAL_MS = 15_000
const VISIBILITY_CHECKS = 60
export async function publishMissing<T extends ReleasePackage>(
  packages: T[],
  commit: string,
  io: {
    lookup(name: string, version: string): Promise<RegistryVersion | undefined>
    publish(pkg: T): Promise<void>
    /** Pause between visibility checks; npm can take minutes to serve a new version. */
    sleep?(ms: number): Promise<void>
  },
): Promise<void> {
  const sleep = io.sleep ?? ((ms: number) => Bun.sleep(ms))
  const known = new Set(packages.map((p) => p.name))
  const same = (pkg: ReleasePackage, record: RegistryVersion) => {
    if (record.gitHead !== commit)
      throw new Error(
        `${pkg.name}@${pkg.version} belongs to a different or unverified release commit`,
      )
  }
  for (const pkg of packages) {
    const existing = await io.lookup(pkg.name, pkg.version)
    if (existing) {
      same(pkg, existing)
      continue
    }
    for (const name of Object.keys(pkg.dependencies ?? {}))
      if (known.has(name)) {
        const record = await io.lookup(name, pkg.version)
        if (!record)
          throw new Error(
            `required dependency ${name}@${pkg.version} is not published`,
          )
        same({ key: name, name, version: pkg.version }, record)
      }
    await io.publish(pkg)
    let published = await io.lookup(pkg.name, pkg.version)
    for (let i = 0; !published && i < VISIBILITY_CHECKS; i++) {
      await sleep(VISIBILITY_INTERVAL_MS)
      published = await io.lookup(pkg.name, pkg.version)
    }
    if (!published)
      throw new Error(
        `${pkg.name}@${pkg.version} is not visible after publishing`,
      )
    same(pkg, published)
  }
}
