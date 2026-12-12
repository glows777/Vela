import { isPidAlive } from '../daemon/probe.ts'
import { journal, type UpdateReceipt } from '../daemon/update-fence.ts'
import { errorMessage } from '../shared/logger.ts'
import {
  Cancelled,
  claim,
  fence,
  grant,
  record,
  type UpdateStatus,
} from './operation.ts'
import {
  assertStopped,
  checkRollback,
  drain,
  ready,
  release,
  stopIdle,
  type UpdateService,
  validate,
} from './services.ts'

export { cancelUpdate, readUpdate, type UpdateStatus } from './operation.ts'
export type { UpdateService }

export interface UpdatePlan {
  installationId: string
  candidateId: string
  fromVersion: string
  targetVersion: string
  verify(): Promise<void>
  inventory(): Promise<UpdateService[]>
  /** Last cancellable check after admission closes, while all services are still alive. */
  beforeStop?(): Promise<void>
  install(): Promise<void>
  installedVersion(): Promise<string>
  isTargetInstalled?(): Promise<boolean>
  restart(service: UpdateService, token: string, version: string): Promise<void>
  commit?(services: UpdateService[], version: string): Promise<void>
  rollback?(): Promise<void>
  waitMs?: number
  readyMs?: number
  pollMs?: number
}

async function startOne(
  plan: UpdatePlan,
  op: UpdateReceipt,
  s: UpdateService,
  version: string,
) {
  if (!op.running.includes(s.agentDir)) {
    const old = op.required[s.agentDir]
    if (!old || isPidAlive(old.pid))
      throw Error(`Cannot verify old process exit at ${s.agentDir}`)
    assertStopped(s)
    await plan.restart(s, grant(op, s.agentDir), version)
  }
  await ready(s, op, version, plan.readyMs ?? 30000)
  if (!op.running.includes(s.agentDir)) op.running.push(s.agentDir)
}

async function restart(
  plan: UpdatePlan,
  op: UpdateReceipt,
  services: UpdateService[],
  version: string,
) {
  record(op, 'restarting', `Checking Vela ${version}`)
  // Recovery inventory describes the current listeners. Restart and commit
  // must preserve the set that was running before the interrupted switch.
  const original = services.map((s) =>
    s.running === op.previous.includes(s.agentDir)
      ? s
      : { ...s, running: op.previous.includes(s.agentDir) },
  )
  for (const s of original) {
    if (s.running) await startOne(plan, op, s, version)
  }
  await plan.commit?.(original, version)
}

// A later daemon can decline the handoff after earlier peers exited. Their
// original files and ownership pins are intact. Never relaunch a live peer.
async function restoreStopped(
  plan: UpdatePlan,
  op: UpdateReceipt,
  services: UpdateService[],
) {
  op.installed = await plan.installedVersion()
  if (op.installed !== op.fromVersion)
    throw Error('Original installation changed during shutdown')
  op.running = services
    .filter((s) => s.hello && isPidAlive(s.hello.pid))
    .map((s) => s.agentDir)
  const errors: string[] = []
  for (const s of services) {
    if (op.running.includes(s.agentDir) || !op.previous.includes(s.agentDir))
      continue
    try {
      if (!op.required[s.agentDir])
        throw Error('Missing prior instance identity')
      checkRollback([s], true)
      await startOne(plan, op, s, op.fromVersion)
    } catch (error) {
      errors.push(errorMessage(error))
    }
  }
  if (errors.length) throw Error(errors.join(', '))
}

function revoke(op: UpdateReceipt) {
  journal((db) =>
    db
      .prepare('UPDATE fences SET grant_id=NULL WHERE installation=?')
      .run(op.installationId),
  )
}

async function verifyTarget(plan: UpdatePlan, op: UpdateReceipt) {
  op.installed = await plan.installedVersion()
  if (
    op.installed !== plan.targetVersion ||
    (plan.isTargetInstalled && !(await plan.isTargetInstalled()))
  )
    throw Error(
      `Expected the verified release of ${plan.targetVersion}. Found Core ${op.installed}.`,
    )
}

// Run in the adapter's detached one-shot helper. All executable operations
// come from that trusted entry point, never from a receipt or service record.
export async function runUpdate(plan: UpdatePlan): Promise<UpdateStatus> {
  const { op, recover, duplicate } = claim(plan)
  if (duplicate) return duplicate
  let services: UpdateService[] = []
  const running = () => services.filter((s) => s.running)
  const finish = (phase: UpdateStatus['phase'], message: string) => {
    record(op, phase, message)
    return op
  }
  try {
    if (!recover) {
      await plan.verify()
      op.installed = await plan.installedVersion()
      if (op.installed !== plan.fromVersion)
        throw Error('The installed version changed. Check for updates again.')
      // Fence new launches under this installation before enumerating it.
      record(op, 'waiting', 'Checking service inventory')
    }
    const inventory = await plan.inventory()
    validate(inventory, op, recover)
    services = inventory
    op.running = running().map((s) => s.agentDir)
    if (recover) {
      revoke(op)
      // A dead helper does not prove that an installer failed. Only resume
      // activation when the adapter can identify the exact installed build.
      if (
        op.phase === 'stopping' ||
        (op.targetVersion === op.fromVersion && !plan.isTargetInstalled)
      )
        throw Error(
          'Cannot prove the interrupted installation completed. Inspect the installation before retrying.',
        )
      await verifyTarget(plan, op)
    } else {
      op.previous = [...op.running]
      fence(
        op,
        services.map((s) => s.agentDir),
      )
      await drain(running(), op, plan.waitMs ?? 3600000, plan.pollMs ?? 1000)
      const latest = await plan.inventory()
      validate(latest, op, false)
      if (
        latest.length !== services.length ||
        services.some(
          (s) =>
            !latest.some(
              (t) =>
                s.agentDir === t.agentDir &&
                s.socketPath === t.socketPath &&
                s.hello?.instanceId === t.hello?.instanceId,
            ),
        )
      )
        throw Error('Service inventory changed. Retry the update.')
      if ((await plan.installedVersion()) !== plan.fromVersion)
        throw Error('Installation changed while waiting. Retry the update.')
      await plan.beforeStop?.()
      record(op, 'stopping', 'Waiting for idle daemons to exit')
      for (const s of running()) {
        await stopIdle(s, op, plan.readyMs ?? 30000)
        op.running = op.running.filter((dir) => dir !== s.agentDir)
      }
      for (const s of services) assertStopped(s)
      op.installed = undefined
      record(op, 'installing', 'Installing the verified release')
      await plan.install()
      await verifyTarget(plan, op)
    }
    await restart(plan, op, services, plan.targetVersion)
    return finish('completed', 'Installation and service readiness verified')
  } catch (error) {
    let message = errorMessage(error)
    if (op.phase === 'waiting' || op.phase === 'stopping') {
      try {
        await release(
          running().filter((s) => s.hello && isPidAlive(s.hello.pid)),
          op.id,
        )
      } catch (e) {
        message += ` Gate release will retry on lease expiry: ${errorMessage(e)}`
      }
    }
    if (error instanceof Cancelled)
      return finish('cancelled', 'Update cancelled')
    if (op.phase === 'stopping') {
      try {
        if (!services.length && op.previous.length)
          throw Error('Cannot verify the original service inventory')
        await restoreStopped(plan, op, services)
        const current = await plan.inventory()
        validate(current, op, true)
        if (
          op.previous.some(
            (dir) =>
              !current.some(
                (s) =>
                  s.agentDir === dir && s.hello?.appVersion === op.fromVersion,
              ),
          )
        )
          throw Error('Unable to confirm all original services are running')
        return finish(
          'failed',
          `${message} Original services retained or restored.`,
        )
      } catch (e) {
        message += ` Original services need attention: ${errorMessage(e)}`
      }
    } else if (
      !recover &&
      (op.phase === 'installing' || op.phase === 'restarting')
    ) {
      revoke(op)
      try {
        op.installed = undefined
        op.installed = await plan.installedVersion()
      } catch (e) {
        message += ` Installed version unknown: ${errorMessage(e)}`
      }
      if (
        plan.rollback ||
        (op.installed === plan.fromVersion &&
          plan.fromVersion !== plan.targetVersion)
      ) {
        try {
          checkRollback(services)
          await plan.rollback?.()
          op.installed = await plan.installedVersion()
          if (op.installed !== plan.fromVersion)
            throw Error('Previous version not restored')
          await restart(plan, op, services, plan.fromVersion)
          return finish('failed', `${message} Previous installation restored.`)
        } catch (e) {
          message += ` Cannot safely restore all services: ${errorMessage(e)}`
        }
      }
    }
    if (
      recover ||
      ['installing', 'stopping', 'restarting'].includes(op.phase)
    ) {
      op.intervention =
        'Check installed files, daemon status and database compatibility before retrying.'
      try {
        op.running = (await plan.inventory())
          .filter((s) => s.running)
          .map((s) => s.agentDir)
      } catch (e) {
        message += ` Running services unknown: ${errorMessage(e)}`
      }
    }
    return finish('failed', message)
  }
}
