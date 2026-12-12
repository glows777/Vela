import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { entryEnvironment } from '../shared/environment.ts'
import {
  currentInstallation,
  type Installation,
  verifyInstallation,
} from './installation-identity.ts'
import { type DaemonPaths, resolveDaemonPaths } from './paths.ts'
import {
  assertDaemonStopped,
  probeReachableDaemon,
  readPidRecord,
} from './probe.ts'
import { DAEMON_PROTOCOL_VERSION, type DaemonHello } from './protocol.ts'
import { assertUpdateAllowed, registerUnderFence } from './update-fence.ts'

export interface InstallationService {
  agentDir: string
  socketPath: string
  installationId: string
  manager: 'vela' | 'external'
  running: boolean
  hello?: DaemonHello
}

export interface ServiceRecord {
  agentDir: string
  socketPath: string
  owner: Installation
  protocolVersion: number
  manager: InstallationService['manager']
  instanceId?: string
}

// Never look up the executable in VELA_DIR, cwd, PATH or client-supplied hostEnv.
function registry(): string {
  let path = homedir()
  for (const component of ['.local', 'state', 'vela', 'installations']) {
    path = join(path, component)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    const forbidden = component === 'installations' ? 0o077 : 0o022
    if (
      stat &&
      (!stat.isDirectory() ||
        (process.getuid &&
          (stat.uid !== process.getuid() || stat.mode & forbidden)))
    ) {
      throw new Error(
        `Vela service registry must be a private directory owned by this user: ${path}`,
      )
    }
  }
  return path
}

function recordPath(agentDir: string, pending = false): string {
  const key = createHash('sha256').update(agentDir).digest('hex')
  return join(registry(), key + (pending ? '.pending' : '.json'))
}

// Sign the entire binding, including the canonical service path. Copying a
// service record or editing the file pins cannot redirect another launch.
function seal(value: unknown, create = false): string {
  const dir = registry()
  const key = join(dir, 'key')
  if (create && !existsSync(key)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = join(dir, randomUUID())
    writeFileSync(tmp, randomBytes(32), { flag: 'wx', mode: 0o600 })
    try {
      linkSync(tmp, key)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      rmSync(tmp)
    }
  }
  const stat = lstatSync(key)
  if (
    !stat.isFile() ||
    stat.size !== 32 ||
    (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
  ) {
    throw new Error(`Invalid private Vela registry key at ${key}`)
  }
  return createHmac('sha256', readFileSync(key))
    .update(JSON.stringify(value))
    .digest('hex')
}

function readRecord(path: string, pending = false): ServiceRecord | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  try {
    if (!stat.isFile()) throw new Error('Expected a regular file')
    const envelope = JSON.parse(readFileSync(path, 'utf8'))
    if (Object.keys(envelope).length !== 2)
      throw new Error('Unexpected service record fields')
    const { record, signature } = envelope
    if (
      seal({ record, pending }) !== signature ||
      path !== recordPath(record.agentDir, pending)
    ) {
      throw new Error('Service signature or directory does not match')
    }
    return record
  } catch (error) {
    throw new Error(
      `Invalid Vela service record at ${path}: ${String(error)}. Restore the private registry from a trusted backup.`,
    )
  }
}

export function registeredService(
  agentDir: string,
  pending = false,
): ServiceRecord | undefined {
  if (entryEnvironment && entryEnvironment.name !== 'Vela') return
  return readRecord(recordPath(agentDir, pending), pending)
}

export function saveService(record: ServiceRecord, pending = false): void {
  const path = recordPath(record.agentDir, pending)
  const signature = seal({ record, pending }, true)
  const tmp = `${path}.${randomUUID()}`
  try {
    writeFileSync(tmp, JSON.stringify({ record, signature }), {
      mode: 0o600,
      flag: 'wx',
    })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
  if (!pending) rmSync(recordPath(record.agentDir, true), { force: true })
}

export function launchProof(
  paths: DaemonPaths,
  installation: Installation,
  pending: boolean,
  token?: string,
  pid = process.pid,
): string {
  const signature = seal(
    {
      pending,
      token,
      pid,
      agentDir: paths.agentDir,
      socketPath: paths.socketPath,
      installation,
    },
    true,
  )
  return pending ? `pending:${signature}` : signature
}

export function assertManaged(record: ServiceRecord): void {
  if (record.manager === 'external') {
    throw new Error(
      `Vela at ${record.agentDir} is externally managed. Start or repair it through its service manager.`,
    )
  }
}

/** Called under daemon.owner, before opening the database. Publish only after recovery. */
export function prepareRegistration(
  paths: DaemonPaths,
  env: NodeJS.ProcessEnv,
  instanceId: string,
): (hello: DaemonHello) => void {
  const previous = registeredService(paths.agentDir)
  const proof = env.VELA_INSTALLATION_PROOF
  const transient = proof === 'transient'
  const pending = proof?.startsWith('pending:') === true
  const owner = currentInstallation('launch')
  // A registered service requires a signed launch bound to this grant.
  // Unregistered foreground servers still consume their directory grant.
  const token =
    pending || (!owner && !proof && !previous)
      ? env.VELA_UPDATE_TOKEN || undefined
      : undefined
  delete env.VELA_INSTALLATION_PROOF
  delete env.VELA_UPDATE_TOKEN
  if (!owner || transient) {
    assertUpdateAllowed(paths.agentDir, owner?.id, token, instanceId)
    if (previous || (proof && !transient))
      throw new Error(
        'Cannot open this service from an unidentified Vela installation. Use "vela daemon start".',
      )
    return () => {}
  }
  if (
    proof &&
    launchProof(paths, owner, pending, token, process.ppid) !== proof
  ) {
    throw new Error(
      'Vela installation changed during launch. Verify the installation and retry.',
    )
  }
  const managed =
    !proof &&
    Boolean(
      env.INVOCATION_ID ||
        env.JOURNAL_STREAM ||
        (env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== '0'),
    )
  if (previous && !token && previous.owner.id !== owner.id) {
    assertUpdateAllowed(paths.agentDir, previous.owner.id)
  }
  if (previous && !managed) {
    assertManaged(previous)
    if (!proof && previous.owner.fingerprint !== owner.fingerprint) {
      throw new Error(
        'Another installation owns this service. Use "vela daemon start" or "vela daemon transfer --confirm".',
      )
    }
  }
  if (!isAbsolute(paths.socketPath))
    throw new Error('Persistent Vela services require an absolute socket path.')
  assertUpdateAllowed(paths.agentDir, owner.id, token, instanceId)
  return (hello) => {
    if (
      hello.appVersion !== owner.version ||
      hello.protocolVersion !== DAEMON_PROTOCOL_VERSION ||
      !hello.instanceId
    ) {
      throw new Error(
        'Vela daemon did not match its installation or protocol. Repair the installation.',
      )
    }
    registerUnderFence(
      paths.agentDir,
      owner.id,
      token ? instanceId : undefined,
      () =>
        saveService(
          {
            agentDir: paths.agentDir,
            socketPath: paths.socketPath,
            manager: managed ? 'external' : 'vela',
            protocolVersion: hello.protocolVersion,
            owner,
            instanceId: hello.instanceId,
          },
          pending,
        ),
    )
  }
}

export async function inspectService(
  record: ServiceRecord,
): Promise<InstallationService> {
  const { agentDir, socketPath, manager, owner } = record
  const paths = resolveDaemonPaths(agentDir, socketPath)
  const hello = await probeReachableDaemon(paths, true)
  const pid = readPidRecord(paths.pidPath)
  if (!hello) assertDaemonStopped(paths)
  if (
    paths.agentDir !== agentDir ||
    (hello &&
      (hello.instanceId !== record.instanceId ||
        hello.pid !== pid?.pid ||
        hello.instanceId !== pid.instanceId ||
        hello.appVersion !== owner.version ||
        hello.protocolVersion !== record.protocolVersion))
  ) {
    throw new Error(
      `Ambiguous daemon identity at ${agentDir}. Verify the owner and socket with "vela daemon status".`,
    )
  }
  return {
    agentDir,
    socketPath,
    installationId: owner.id,
    manager,
    running: Boolean(hello),
    hello,
  }
}

export async function listInstallationServices(
  installationId: string,
): Promise<InstallationService[]> {
  const dir = registry()
  if (!existsSync(dir)) return []
  const services: InstallationService[] = []
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue
    const record = readRecord(join(dir, name))
    if (record?.owner.id !== installationId) continue
    // Recovery can find the replacement already running before commit.
    const pending = registeredService(record.agentDir, true)
    const live =
      pending?.owner.id === installationId &&
      pending.instanceId ===
        readPidRecord(join(record.agentDir, 'daemon.pid'))?.instanceId
    services.push(await inspectService(live ? pending : record))
  }
  return services
}

export function installationStatus(agentDir: string): string {
  const lines: string[] = []
  try {
    const source = currentInstallation()
    lines.push(
      source
        ? `Command: ${source.kind} ${source.root} (installed core ${source.version})`
        : 'Command: source, temporary or project-local (no persistent ownership)',
    )
    const record = registeredService(agentDir)
    if (!record) lines.push('Owner: unregistered')
    else {
      const { manager, owner, socketPath } = record
      lines.push(
        `Owner: ${manager} / ${owner.kind} ${owner.root} (recorded core ${owner.version}, socket ${socketPath})`,
      )
      lines.push(`Installed owner core: ${verifyInstallation(owner).version}`)
      lines.push(
        manager === 'external'
          ? 'Use the external service manager to restart or repair.'
          : 'To switch, run "vela daemon transfer --confirm" from the desired installation.',
      )
    }
  } catch (error) {
    lines.push(String(error))
  }
  return `${lines.join('\n')}\n`
}
