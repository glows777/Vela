/** Build real workspace artifacts in dependency order; public imports resolve through export maps. */
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import {
  builtCheckout,
  checkoutBuild,
} from '../packages/vela/src/shared/environment.ts'
import { buildAgents } from './build-agents.ts'
import { buildDockerGuest } from './build-docker-guest.ts'

const root = resolve(import.meta.dir, '..')
const REPO_TREE_MAIN = 'https://github.com/glows777/Vela/tree/main'

export function renderPackageReadme(rootReadme: string): string {
  return rootReadme.replace(
    /\]\(((?:docs|examples|packages|apps)(?:\/[^)\s]*)?|(?:CONTRIBUTING\.md|LICENSE))\)/g,
    (_m, rel: string) => `](${REPO_TREE_MAIN}/${rel})`,
  )
}

export async function copyPackageAssets(
  root: string,
  dir: string,
  umbrella: boolean,
) {
  for (const file of ['LICENSE', 'CHANGELOG.md'])
    await cp(join(root, file), join(dir, file))
  if (umbrella) {
    const rootReadme = await readFile(join(root, 'README.md'), 'utf8')
    await writeFile(join(dir, 'README.md'), renderPackageReadme(rootReadme))
    for (const folder of ['docs', 'examples']) {
      await rm(join(dir, folder), { recursive: true, force: true })
      await cp(join(root, folder), join(dir, folder), { recursive: true })
    }
  }
}

if (import.meta.main) {
  const source = checkoutBuild(root).revision
  if (
    process.argv.includes('--if-needed') &&
    existsSync(join(root, 'packages/vela/dist/index.js')) &&
    existsSync(join(root, 'packages/vela/dist/agents/claude-history.mjs')) &&
    existsSync(join(root, 'packages/vela/dist/docker/guest.cjs')) &&
    existsSync(join(root, 'packages/vela/README.md')) &&
    existsSync(join(root, 'packages/vela/docs')) &&
    builtCheckout(root).revision === source
  ) {
    process.exit(0)
  }
  for (const name of ['vela']) {
    const dir = join(root, 'packages', name)
    await rm(join(dir, 'dist'), { recursive: true, force: true })
    await $`bunx --no-install tsc -p ${join(dir, 'tsconfig.build.json')}`.cwd(
      root,
    )
    await copyPackageAssets(root, dir, name === 'vela')
    if (name === 'vela') {
      await chmod(join(dir, 'dist/cli/main.js'), 0o755)
      await buildAgents(join(dir, 'dist/agents'))
    }
  }
  // Build into the clean package directory; development artifacts cannot enter the tarball.
  const docker = join(root, 'packages', 'vela', 'dist', 'docker')
  await buildDockerGuest(docker)
  const output = checkoutBuild(root, 'dist').revision
  const cache = join(root, 'packages/vela/.cache')
  await mkdir(cache, { recursive: true })
  await writeFile(
    join(cache, 'dev-build.json'),
    JSON.stringify({ source, output }),
  )
}
