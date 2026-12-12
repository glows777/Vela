import {
  commitReady,
  currentInstallation,
  type Installation,
  replaceService,
} from '../daemon/installation.ts'
import { verifyInstallation } from '../daemon/installation-identity.ts'
import {
  assertManaged,
  inspectService,
  registeredService,
} from '../daemon/installation-registry.ts'
import { assertUpdateAllowed } from '../daemon/update-fence.ts'
import type { runUpdate } from '../updates/coordinator.ts'

/** Only called by the exact, confirmed management command. */
export async function transferInstallation(
  agentDir: string,
  coordinate: typeof runUpdate,
): Promise<Installation> {
  const previous = registeredService(agentDir)
  if (!previous)
    throw new Error(
      'No registered Vela service. Start it from a persistent installation first.',
    )
  assertManaged(previous)
  const target = currentInstallation('launch')
  if (!target)
    throw new Error(
      'Transfer requires a global Vela CLI or packaged Desktop installation.',
    )
  const service = await inspectService(previous)
  if (!service.running) {
    await replaceService(service, target)
    return target
  }
  let selected = previous.owner
  const result = await coordinate({
    installationId: previous.owner.id,
    fromVersion: previous.owner.version,
    targetVersion: target.version,
    candidateId: `transfer:${agentDir}:${target.fingerprint}`,
    async verify() {
      verifyInstallation(previous.owner)
      verifyInstallation(target)
      assertUpdateAllowed(agentDir, target.id)
    },
    async inventory() {
      const live = await inspectService(previous)
      if (live.hello?.instanceId !== service.hello?.instanceId)
        throw new Error('Service changed during handoff. Retry transfer.')
      return [live]
    },
    async install() {
      selected = verifyInstallation(target)
    },
    async isTargetInstalled() {
      return verifyInstallation(selected).fingerprint === target.fingerprint
    },
    async installedVersion() {
      return verifyInstallation(selected).version
    },
    async restart(item, token) {
      await replaceService(item, selected, token)
    },
    async commit(items) {
      await commitReady(items, () => verifyInstallation(selected))
    },
    async rollback() {
      selected = verifyInstallation(previous.owner)
    },
  })
  if (
    result.phase !== 'completed' ||
    registeredService(agentDir)?.owner.fingerprint !== target.fingerprint
  ) {
    throw new Error(`Vela transfer did not complete: ${result.message}`)
  }
  return target
}
