/** Cut a component tag or publish the npm artifact from a verified tagged checkout. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import {
  nextVersion,
  releaseChangelog,
  releaseNotes,
  unreleasedEntries,
} from './changelog.ts'
import {
  bumpManifestVersion,
  packWorkspaces,
  publishMissing,
  readWorkspaces,
  registryVersion,
} from './workspaces.ts'

const ROOT = resolve(import.meta.dir, '..')
const releaseTargets = {
  core: { manifest: 'package.json', changelog: 'CHANGELOG.md', prefix: 'v' },
  desktop: {
    manifest: 'apps/desktop/package.json',
    changelog: 'apps/desktop/CHANGELOG.md',
    prefix: 'desktop-v',
  },
} as const
$.cwd(ROOT)
function fail(message: string): never {
  throw new Error(`release: ${message}`)
}
async function taggedCommit(expected: string, requireTagEnv = true) {
  if (requireTagEnv || process.env.TAG !== undefined) {
    if (process.env.TAG !== expected) fail(`expected tag ${expected}`)
  }
  const commit = (await $`git rev-parse HEAD`.quiet().text()).trim()
  const tagged = (
    await $`git rev-parse ${`refs/tags/${expected}^{commit}`}`.quiet().text()
  ).trim()
  if (commit !== tagged) fail('checkout is not the tagged release commit')
  return commit
}
async function main() {
  const args = process.argv.slice(2)
  // A single bump retains the original Core release command.
  if (args.length === 1 && !args[0]?.startsWith('--')) args.unshift('core')
  const [first, second] = args
  const firstFlag = first?.startsWith('--')
  const secondFlag = second?.startsWith('--')
  const internal = Boolean(firstFlag || secondFlag)
  const component = firstFlag ? second : first
  const command = firstFlag ? first : second
  if (
    args.length !== 2 ||
    !command ||
    (component !== 'core' && component !== 'desktop')
  )
    fail(
      'Usage: bun run release [core|desktop] <patch|minor|major|x.y.z|x.y.z-rc.N|--upload-macos>',
    )
  const { manifest, changelog, prefix } = releaseTargets[component]
  const text = await readFile(join(ROOT, manifest), 'utf8')
  const { version } = JSON.parse(text) as { version: string }
  const notes = await readFile(join(ROOT, changelog), 'utf8')
  const sdk = component === 'core' ? (await readWorkspaces(ROOT))[0] : undefined
  if (sdk && sdk.version !== version) fail('root and SDK versions must match')
  if (internal) {
    const tag = `${prefix}${version}`
    if (command === '--upload-macos') {
      if (component !== 'desktop')
        fail('--upload-macos is only supported for desktop')
      await taggedCommit(tag, false)
      await $`env TAG=${tag} bash apps/desktop/scripts/release-macos-local.sh`
      return
    }
    const commit = await taggedCommit(tag)
    if (command === '--notes') {
      console.log(releaseNotes(notes, version, tag, changelog))
      return
    }
    if (!sdk) fail('Desktop artifacts are built by Electron Forge')
    if (command === '--status') {
      const record = await registryVersion(sdk.name, version)
      if (record && record.gitHead !== commit)
        fail('registry has a different or unverified published commit')
      console.log(`version=${version}\npublished=${Boolean(record)}`)
      return
    }
    if (command !== '--publish') fail(`unknown release operation ${command}`)
    const work = await mkdtemp(join(tmpdir(), 'vela-release-'))
    try {
      await $`bun run build`
      const packages = await packWorkspaces(ROOT, work)
      await publishMissing(packages, commit, {
        lookup: registryVersion,
        publish: async (pkg) => {
          const distTag = version.includes('-') ? 'next' : 'latest'
          await $`npm publish ${pkg.tarball} --provenance --access public --tag ${distTag}`
        },
      })
    } finally {
      await rm(work, { recursive: true, force: true })
    }
    return
  }
  const next = nextVersion(version, command)
  const tag = `${prefix}${next}`
  if ((await $`git status --porcelain`.text()).trim())
    fail('the working tree has uncommitted changes')
  if ((await $`git branch --show-current`.text()).trim() !== 'main')
    fail('releases are cut from main')
  await $`git fetch origin main --tags`
  if (
    (await $`git rev-parse HEAD`.text()) !==
    (await $`git rev-parse origin/main`.text())
  )
    fail('main is not in sync with origin/main')
  if ((await $`git tag --list ${tag}`.text()).trim())
    fail(`tag ${tag} already exists`)
  if (!unreleasedEntries(notes))
    fail(`${changelog} has nothing under [Unreleased]`)
  const released = releaseChangelog(
    notes,
    next,
    new Date().toISOString().slice(0, 10),
  )
  const files: string[] = [manifest, 'bun.lock']
  if (sdk) {
    const path = join(sdk.dir, 'package.json')
    await writeFile(
      path,
      bumpManifestVersion(await readFile(path, 'utf8'), version, next),
    )
    files.push(path)
  }
  await writeFile(
    join(ROOT, manifest),
    bumpManifestVersion(text, version, next),
  )
  if (released !== notes) {
    await writeFile(join(ROOT, changelog), released)
    files.push(changelog)
  }
  await $`bun install --lockfile-only --ignore-scripts`
  if (component === 'desktop') {
    await $`bun run desktop:check`
  } else {
    await $`bun run core:check`
    await $`bun run cli:check`
  }
  await $`git add ${files}`
  await $`git commit -m ${`Release ${tag}`}`
  await $`git tag -a ${tag} -m ${tag}`
  await $`git push --atomic origin main ${tag}`
  console.log(`Pushed ${tag}`)
  if (
    component === 'desktop' &&
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    process.env.VELA_RELEASE_SKIP_MACOS_UPLOAD !== '1'
  ) {
    const remoteUrl = (
      await $`git remote get-url origin`.quiet().nothrow().text()
    ).trim()
    if (/github\.com[:/]glows777\/Vela(?:\.git)?$/.test(remoteUrl)) {
      try {
        await $`env TAG=${tag} bash apps/desktop/scripts/release-macos-local.sh`
      } catch (error) {
        console.error(
          `release: Tag ${tag} is already pushed to origin. Retry macOS upload with \`bun run release desktop --upload-macos\`, or dispatch Release Desktop with build_macos=true.`,
        )
        throw error
      }
    }
  }
}
if (import.meta.main) await main()
