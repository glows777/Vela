import { homedir } from 'node:os'
import {
  currentInstallation,
  daemonEntry,
  type Installation,
  verifyInstallation,
} from './installation-identity.ts'
import {
  assertManaged,
  launchProof,
  registeredService,
  type ServiceRecord,
} from './installation-registry.ts'
import { type DaemonPaths, resolveDaemonPaths } from './paths.ts'
import { DAEMON_PROTOCOL_VERSION } from './protocol.ts'
import { assertUpdateAllowed } from './update-fence.ts'

export interface Replacement {
  previous: ServiceRecord
  target: Installation
  token?: string
  protocolVersion?: number
}

export function servicePaths(
  agentDir: string,
  socketPath: string | undefined,
  env: NodeJS.ProcessEnv,
): DaemonPaths {
  const paths = resolveDaemonPaths(agentDir, socketPath, env)
  if (!socketPath && !env.VELA_DAEMON_SOCKET) {
    const service = registeredService(paths.agentDir)
    if (service) return resolveDaemonPaths(paths.agentDir, service.socketPath)
  }
  return paths
}

/** Called with daemon.lock held, after checking for an existing daemon. */
export function selectInstallation(
  paths: DaemonPaths,
  replacement?: Replacement,
): Installation | undefined {
  const service = registeredService(paths.agentDir)
  if (service) {
    assertManaged(service)
    if (!replacement && service.protocolVersion !== DAEMON_PROTOCOL_VERSION) {
      throw new Error(
        `Incompatible daemon protocol ${service.protocolVersion} at ${service.owner.root}. Update the client or transfer to a compatible installation.`,
      )
    }
  }
  if (
    replacement &&
    (!service ||
      service.owner.fingerprint !== replacement.previous.owner.fingerprint ||
      service.instanceId !== replacement.previous.instanceId)
  ) {
    throw new Error(
      'Vela ownership changed during transfer. Check "vela daemon status" and retry.',
    )
  }
  if (replacement && !replacement.token)
    assertUpdateAllowed(paths.agentDir, service?.owner.id)
  const owner = replacement?.target ?? service?.owner
  const installation = owner
    ? verifyInstallation(owner)
    : currentInstallation('launch')
  assertUpdateAllowed(paths.agentDir, installation?.id, replacement?.token)
  return installation
}

export function installationCommand(
  paths: DaemonPaths,
  installation: Installation,
  env: NodeJS.ProcessEnv,
  replacement?: Replacement,
) {
  const desktop = installation.kind === 'desktop'
  const args = [daemonEntry(installation), '--agent-dir', paths.agentDir]
  if (!desktop) args.push('daemon', 'run')
  // A caller's preload flags, cwd, runtime switches and custom command are
  // intentionally not part of a persistent launch.
  for (const key of [
    'NODE_OPTIONS',
    'NODE_PATH',
    'BUN_OPTIONS',
    'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
    'ELECTRON_RUN_AS_NODE',
  ])
    delete env[key]
  if (desktop) env.ELECTRON_RUN_AS_NODE = '1'
  env.HOME = homedir()
  env.VELA_DIR = paths.agentDir
  env.VELA_DAEMON_SOCKET = paths.socketPath
  env.VELA_INSTALLATION_PROOF = launchProof(
    paths,
    installation,
    Boolean(replacement),
    replacement?.token,
  )
  if (replacement?.token) env.VELA_UPDATE_TOKEN = replacement.token
  return { command: installation.executable, args }
}

export function assertProtocolVersion(value: number, label = 'target'): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${label} daemon protocol version: ${value}`)
  }
  return value
}

export function checkConstraints(
  installation: Installation,
  app?: string,
  protocol?: number,
  expectedProtocol = DAEMON_PROTOCOL_VERSION,
): void {
  assertProtocolVersion(expectedProtocol)
  if (
    (app !== undefined && app !== installation.version) ||
    (protocol !== undefined && protocol !== expectedProtocol)
  ) {
    throw new Error(
      `Incompatible Vela owner ${installation.root} (installed core ${installation.version}). Check "vela daemon status" and update the client or owner.`,
    )
  }
}
