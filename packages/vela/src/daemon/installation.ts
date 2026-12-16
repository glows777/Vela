import {
  currentInstallation,
  type Installation,
  inspectInstallation,
} from './installation-identity.ts'
import { assertProtocolVersion } from './installation-launch.ts'
import {
  assertManaged,
  type InstallationService,
  inspectService,
  listInstallationServices,
  registeredService,
  type ServiceRecord,
  saveService,
} from './installation-registry.ts'
import { launchDaemon } from './launcher.ts'
import { DAEMON_PROTOCOL_VERSION } from './protocol.ts'
import { registerUnderFence } from './update-fence.ts'

export {
  currentInstallation,
  type Installation,
  type InstallationService,
  listInstallationServices,
}

function previousOwner(service: InstallationService): ServiceRecord {
  const record = registeredService(service.agentDir)
  if (
    !record ||
    record.owner.id !== service.installationId ||
    record.socketPath !== service.socketPath
  ) {
    throw new Error(
      `Vela ownership changed at ${service.agentDir}. Refresh service inventory before switching.`,
    )
  }
  assertManaged(record)
  return record
}

export async function replaceService(
  service: InstallationService,
  target: Installation,
  token?: string,
  protocolVersion = DAEMON_PROTOCOL_VERSION,
) {
  assertProtocolVersion(protocolVersion)
  const previous = previousOwner(service)
  const hello = await launchDaemon(
    {
      agentDir: service.agentDir,
      socketPath: service.socketPath,
      appVersion: target.version,
      protocolVersion,
    },
    { previous, target, token, protocolVersion },
  )
  const ready = registeredService(service.agentDir, true)
  if (
    !ready ||
    ready.owner.fingerprint !== target.fingerprint ||
    ready.instanceId !== hello.instanceId ||
    ready.protocolVersion !== protocolVersion ||
    !(await inspectService(ready)).running
  ) {
    throw new Error(
      `Could not verify replacement identity and readiness at ${service.agentDir}.`,
    )
  }
  if (!token)
    registerUnderFence(service.agentDir, target.id, undefined, () =>
      saveService(ready),
    )
}

// A successful hello alone is insufficient. The actual server publishes its
// signed pending identity only after startup recovery has finished.
export async function commitReady(
  services: InstallationService[],
  resolve: (old: Installation) => Installation,
  protocolVersion = DAEMON_PROTOCOL_VERSION,
) {
  assertProtocolVersion(protocolVersion)
  const records: ServiceRecord[] = []
  for (const service of services) {
    const previous = previousOwner(service)
    const target = resolve(previous.owner)
    if (!service.running) {
      if ((await inspectService(previous)).running)
        throw new Error(
          `Stopped service started during update at ${service.agentDir}`,
        )
      records.push({
        ...previous,
        owner: target,
        protocolVersion,
        instanceId: undefined,
      })
      continue
    }
    const pending = registeredService(service.agentDir, true) ?? previous
    if (
      !pending.instanceId ||
      pending.owner.fingerprint !== target.fingerprint ||
      pending.socketPath !== service.socketPath ||
      pending.protocolVersion !== protocolVersion ||
      !(await inspectService(pending)).running
    ) {
      throw new Error(
        `Missing verified replacement at ${service.agentDir}. Check "vela daemon status" before recovery.`,
      )
    }
    records.push(pending)
  }
  for (const record of records) {
    if (record.instanceId) {
      registerUnderFence(
        record.agentDir,
        record.owner.id,
        record.instanceId,
        () => saveService(record),
      )
    } else saveService(record)
  }
}

/** Internal to the trusted installer, which verifies the package before restart and commit. */
export function installationUpdateHooks(installationId: string) {
  const installed = (previous: Installation, version: string) => {
    const target = inspectInstallation(previous)
    if (
      target.id !== installationId ||
      target.version !== version ||
      (previous.kind !== 'desktop' && target.runtime !== previous.runtime)
    ) {
      throw new Error(
        `Expected ${installationId} core ${version}, found ${target.id} core ${target.version}`,
      )
    }
    return target
  }
  return {
    inventory: () => listInstallationServices(installationId),
    async restart(
      service: InstallationService,
      token: string,
      version: string,
      protocolVersion?: number,
    ) {
      if (!token || !service.running)
        throw new Error(
          'Restart requires an authorized, previously running service.',
        )
      await replaceService(
        service,
        installed(previousOwner(service).owner, version),
        token,
        protocolVersion,
      )
    },
    async commit(
      services: InstallationService[],
      version: string,
      protocolVersion?: number,
    ) {
      await commitReady(
        services,
        (previous) => installed(previous, version),
        protocolVersion,
      )
    },
  }
}
