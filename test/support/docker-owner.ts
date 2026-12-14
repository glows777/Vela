import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { createDockerRunner } from '../../packages/vela/src/runtime/docker/container.ts'

export function dockerOwner(dir: string, name: string) {
  return createHash('sha256')
    .update(JSON.stringify([dir, name]))
    .digest('hex')
}

// Register before create so a dead worker cannot strand a container. Recompute
// ownership from the supervisor's private root even during stale-run recovery.
export function trackDocker(dir: string, name: string) {
  const root = process.env.VELA_TEST_ROOT!
  const key = dockerOwner(dir, name)
  mkdirSync(join(root, 'docker'), { recursive: true })
  const file = join(root, 'docker', key)
  if (!existsSync(file))
    writeFileSync(file, JSON.stringify({ dir, name }), { flag: 'wx' })
  return key
}

// The restricted proxy uses a short Unix socket path outside TMPDIR. Reserve
// the exact directory exclusively and retain its inode through worker failure.
function proxyPath(dir: string, name: string, image: string) {
  const hash = createHash('sha256')
    .update(JSON.stringify([dir, name, image, ['allowed.test']]))
    .digest('hex')
  return join('/tmp', `vela-egress-${hash.slice(0, 32)}`)
}

export function reserveProxy(dir: string, name: string, image: string) {
  const key = trackDocker(dir, name)
  const path = proxyPath(dir, name, image)
  mkdirSync(path, { mode: 0o700 })
  const inode = lstatSync(path).ino
  writeFileSync(
    join(process.env.VELA_TEST_ROOT!, 'docker', key),
    JSON.stringify({ dir, name, image, inode }),
  )
}

export async function lookupDocker(key: string) {
  const id = await createDockerRunner()([
    'ps',
    '-aq',
    '--no-trunc',
    '--filter',
    `name=^/vela-${key.slice(0, 32)}$`,
    '--filter',
    `label=org.vela.environment=${key}`,
  ])
  if (id && !/^[a-f0-9]{64}$/.test(id))
    throw Error(`Ambiguous Docker owner ${key}`)
  return id
}

export async function releaseDocker(
  key: string,
  root = process.env.VELA_TEST_ROOT!,
) {
  const file = join(root, 'docker', key)
  const { dir, name, image, inode } = JSON.parse(readFileSync(file, 'utf8'))
  if (
    !resolve(dir).startsWith(join(root, 'tmp') + sep) ||
    dockerOwner(dir, name) !== key
  )
    throw Error(`Unverified Docker owner ${key}`)
  const id = await lookupDocker(key)
  if (id) {
    const docker = createDockerRunner()
    const mounts = JSON.parse(
      await docker(['inspect', '--format', '{{json .Mounts}}', id]),
    )
    const workspace = join(dir, 'environments', key, 'workspace')
    if (
      !mounts.some(
        (m: { Source: string; Destination: string; Type: string }) =>
          m.Type === 'bind' &&
          m.Source === workspace &&
          m.Destination === '/workspace',
      )
    )
      throw Error(`Unverified Docker workspace for ${id}`)
    await docker(['rm', '-fv', id])
    if (await lookupDocker(key))
      throw Error(`Leaked Docker container for ${key}`)
  }
  if (inode !== undefined) {
    const path = proxyPath(dir, name, image)
    const info = lstatSync(path)
    if (!info.isDirectory() || info.ino !== inode)
      throw Error(`Changed Docker proxy directory ${path}`)
    rmdirSync(path)
  }
  unlinkSync(file)
}

export async function recoverDocker(root: string) {
  const dir = join(root, 'docker')
  if (!existsSync(dir)) return 0
  const owners = readdirSync(dir)
  for (const key of owners) {
    console.error(`Leaked Docker test owner ${key} at ${root}`)
    await releaseDocker(key, root)
  }
  return owners.length
}
