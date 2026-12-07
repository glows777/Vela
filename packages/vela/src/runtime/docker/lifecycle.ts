import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export interface DockerOptions {
  dataDir: string
  name: string
  image: string
  network?: 'on' | 'off' | 'restricted'
  allow?: readonly string[]
  env?: readonly { name: string; source: string; value: string }[]
  skills?: readonly string[]
  mcp?: readonly string[]
  prompts?: readonly string[]
}
const hash = (fields: unknown[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex')

export async function ensureDockerDirectory(path: string) {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!(await lstat(path)).isDirectory())
    throw Error('Invalid Docker workspace directory')
}

export function validateImage(image: string) {
  if (
    typeof image !== 'string' ||
    !image.trim() ||
    image.startsWith('-') ||
    /\s/u.test(image) ||
    image.includes('\0')
  )
    throw Error('A Docker image is required')
}

export const restrictedGuestDir = '/vela-egress'

export async function restrictedDirectory(
  o: DockerOptions,
  allow: readonly string[],
) {
  if (
    process.platform !== 'linux' ||
    !process.getuid?.() ||
    !process.getgid?.()
  )
    throw Error('Docker restricted networking requires a non-root Linux host')
  if (!o.name?.trim() || !isAbsolute(o.dataDir))
    throw Error(
      'A named environment and absolute owner data directory are required',
    )
  validateImage(o.image)
  await mkdir(o.dataDir, { recursive: true, mode: 0o700 })
  const directory = join(
    '/tmp',
    `vela-egress-${hash([await realpath(o.dataDir), o.name, o.image, allow]).slice(0, 32)}`,
  )
  try {
    await mkdir(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const entry = await lstat(directory)
  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid() ||
    (entry.mode & 0o777) !== 0o700
  )
    throw Error('Docker restricted proxy directory is not owner-private')
  return directory
}

function ownedContainerLookup(owner: string) {
  return [
    'ps',
    '-aq',
    '--no-trunc',
    '--filter',
    `name=^/vela-${owner.slice(0, 32)}$`,
    '--filter',
    `label=org.vela.environment=${owner}`,
  ]
}

/** A previously prepared workspace can still have a container after daemon shutdown. */
export async function findOwnerContainer(
  dataDir: string,
  name: string,
  run: (args: string[]) => Promise<string>,
) {
  const data = await realpath(dataDir)
  const owner = hash([data, name])
  // prepareDocker creates this directory before creating a container. Unused definitions
  // remain editable on hosts without a Docker engine.
  if (!lstatSync(join(data, 'environments', owner), { throwIfNoEntry: false }))
    return
  const id = await run(ownedContainerLookup(owner))
  if (!id) return
  if (!/^[a-f0-9]{64}$/u.test(id))
    throw Error('Ambiguous Docker container identity')
  return id
}

/** Verify the selected immutable instance before removal. */
export async function removeOwnerContainer(
  dataDir: string,
  name: string,
  run: (args: string[]) => Promise<string>,
  expectedId?: string,
) {
  const id = expectedId
    ? await run(ownedContainerLookup(hash([await realpath(dataDir), name])))
    : await findOwnerContainer(dataDir, name, run)
  if (!id) return
  if (!/^[a-f0-9]{64}$/u.test(id) || (expectedId && expectedId !== id))
    throw Error('Selected Docker instance changed; retry the owner restart')
  await run(['rm', '-f', id])
}

// The workspace is allocated under the trusted owner data directory. There is no caller-supplied bind source.
export async function prepareDocker(
  o: DockerOptions,
  run: (args: string[]) => Promise<string>,
  restricted?: { directory: string; socket: string },
  prepareSkills?: (mount: string) => Promise<unknown>,
) {
  if (
    (process.platform !== 'linux' && process.platform !== 'darwin') ||
    !process.getuid?.() ||
    !process.getgid?.()
  )
    throw Error('Docker requires a non-root Linux or macOS host uid:gid')
  validateImage(o.image)
  if (
    o.network !== undefined &&
    o.network !== 'off' &&
    o.network !== 'on' &&
    o.network !== 'restricted'
  )
    throw Error('Invalid Docker network mode')
  if (
    (o.network === 'restricted') !== Boolean(restricted) ||
    (restricted && process.platform !== 'linux')
  )
    throw Error(
      'Docker restricted networking requires the Linux proxy transport',
    )
  if (!o.name?.trim() || !isAbsolute(o.dataDir))
    throw Error(
      'A named environment and absolute owner data directory are required',
    )
  if (
    Object.keys(o).some(
      (key) =>
        ![
          'dataDir',
          'name',
          'image',
          'network',
          'allow',
          'env',
          'skills',
          'mcp',
          'prompts',
        ].includes(key),
    )
  )
    throw Error('Unsupported Docker environment option')
  await mkdir(o.dataDir, { recursive: true, mode: 0o700 })
  const data = await realpath(o.dataDir)
  const owner = hash([data, o.name])
  const name = `vela-${owner.slice(0, 32)}`
  let workspace = data
  for (const part of ['environments', owner, 'workspace']) {
    workspace = join(workspace, part)
    await ensureDockerDirectory(workspace)
  }
  if (/[,"\n\r]/u.test(workspace)) throw Error('Unsupported Docker mount path')
  const user = `${process.getuid()}:${process.getgid()}`
  const network = o.network === 'off' || restricted ? 'none' : 'bridge'
  const skills = o.skills?.length
    ? join(data, 'environments', owner, 'skills')
    : undefined
  if (skills) await ensureDockerDirectory(skills)
  const mounts = [
    { Type: 'bind', Source: workspace, Destination: '/workspace', RW: true },
    ...(skills
      ? [
          {
            Type: 'bind',
            Source: skills,
            Destination: '/vela/skills',
            RW: false,
          },
        ]
      : []),
    ...(restricted
      ? [
          {
            Type: 'bind',
            Source: restricted.directory,
            Destination: restrictedGuestDir,
            RW: false,
          },
        ]
      : []),
  ]
  const config = hash([
    workspace,
    o.image,
    user,
    network,
    ...(restricted ? ['restricted-v1', restricted.directory, o.allow] : []),
    // Keep the original label for containers created before these policy fields existed.
    ...(o.env || o.skills || o.mcp || o.prompts
      ? [{ env: o.env, skills: o.skills, mcp: o.mcp, prompts: o.prompts }]
      : []),
  ])
  const ownerKey = 'org.vela.environment'
  const configKey = 'org.vela.configuration'
  const lookup = () => run(ownedContainerLookup(owner))
  let id = await lookup()
  let created = false
  if (!id) {
    try {
      id = await run([
        'create',
        '--pull=never',
        '--init',
        '--name',
        name,
        '--label',
        `${ownerKey}=${owner}`,
        '--label',
        `${configKey}=${config}`,
        '--user',
        user,
        '--network',
        network,
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        ...mounts.flatMap(({ Source, Destination, RW }) => [
          '--mount',
          `type=bind,src=${Source},dst=${Destination}${RW ? '' : ',readonly'}`,
        ]),
        '--workdir',
        '/workspace',
        '--env',
        'HOME=/tmp/vela-home',
        '--env',
        'TMPDIR=/tmp',
        ...(o.env ?? []).flatMap(({ name, value }) => [
          '--env',
          `${name}=${value}`,
        ]),
        '--entrypoint',
        'sleep',
        o.image,
        'infinity',
      ])
      created = true
    } catch (e) {
      // Another process might have prepared the same named container. Inspect its identity before use.
      id = await lookup()
      if (!id) throw e
    }
  }
  if (!/^[a-f0-9]{64}$/u.test(id))
    throw Error('Ambiguous Docker container identity')
  let restoreStopped = false
  try {
    const [object] = JSON.parse(
      await run(['inspect', '--type', 'container', id]),
    )
    const actual: typeof mounts = object?.Mounts ?? []
    const mountsMatch =
      actual.length === mounts.length &&
      mounts.every((expected) =>
        actual.some(
          (mount) =>
            mount.Type === expected.Type &&
            mount.Source === expected.Source &&
            mount.Destination === expected.Destination &&
            mount.RW === expected.RW,
        ),
      )
    if (
      object?.Id !== id ||
      object.Config?.Labels?.[ownerKey] !== owner ||
      object.Config.Labels[configKey] !== config ||
      object.Config.User !== user ||
      object.Config.Image !== o.image ||
      object.HostConfig?.NetworkMode !== network ||
      object.HostConfig.Privileged !== false ||
      !mountsMatch
    )
      throw Error(
        'Docker container ownership or configuration differs; explicit owner restart required',
      )
    if (skills) await prepareSkills?.(skills)
    if (!object.State.Running) {
      restoreStopped = true
      await run(['start', id])
    }
    const missingTools = await run([
      'exec',
      '--workdir',
      '/workspace',
      id,
      'node',
      '-e',
      `
      const {spawnSync} = require('node:child_process')
      const missing = ['rg','fd'].filter(tool =>
        spawnSync(tool,['--version'], {stdio:'ignore'}).status !== 0)
      if (missing.length) {
        // vela-boundary: allow
        console.log(missing.join(', '))
      } else {
        // vela-boundary: allow
        require('node:fs').mkdirSync(process.env.HOME, {recursive:true,mode:0o700})
      }
    `,
    ])
    if (missingTools)
      throw Error(`Missing required Docker tools: ${missingTools}`)
    if (restricted) {
      await run([
        'exec',
        id,
        'node',
        '-e',
        `
          const interfaces = Object.keys(require('node:os').networkInterfaces())
          if (interfaces.length !== 1 || interfaces[0] !== 'lo')
            throw Error('Docker guest network is not loopback-only')
          const socket = require('node:net').connect(process.argv[1])
          socket.setTimeout(3000, () => socket.destroy(Error('Restricted proxy is unavailable')))
          socket.once('connect', () => socket.end())
        `,
        '--',
        restricted.socket,
      ])
    }
  } catch (cause) {
    try {
      if (created) await run(['rm', '-fv', id])
      else if (restoreStopped) await run(['stop', '--timeout', '1', id])
    } catch (rollbackError) {
      throw new AggregateError(
        [cause, rollbackError],
        `${cause} (Docker rollback failed: ${rollbackError})`,
        { cause },
      )
    }
    throw cause
  }
  return { id, name, skills }
}
