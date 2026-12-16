import { assertProtocolVersion } from '../daemon/installation-launch.ts'
import { isPidAlive } from '../daemon/probe.ts'
import { DAEMON_PROTOCOL_VERSION } from '../daemon/protocol.ts'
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
  stopReplacements,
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
  targetProtocolVersion?: number
  verify(): Promise<void>
  inventory(): Promise<UpdateService[]>
  /** Last cancellable check after admission closes, while all services are still alive. */
  beforeStop?(): Promise<void>
  install(): Promise<void>
  installedVersion(): Promise<string>
  installedProtocolVersion?(): Promise<number>
  isTargetInstalled?(): Promise<boolean>
  restart(
    service: UpdateService,
    token: string,
    version: string,
    protocolVersion?: number,
  ): Promise<void>
  commit?(
    services: UpdateService[],
    version: string,
    protocolVersion?: number,
  ): Promise<void>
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
  protocolVersion: number,
) {
  if (!op.running.includes(s.agentDir)) {
    const old = op.required[s.agentDir]
    if (!old || isPidAlive(old.pid))
      throw Error(`Cannot verify old process exit at ${s.agentDir}`)
    assertStopped(s)
    await plan.restart(s, grant(op, s.agentDir), version, protocolVersion)
  }
  await ready(s, op, version, plan.readyMs ?? 30000, protocolVersion)
  if (!op.running.includes(s.agentDir)) op.running.push(s.agentDir)
}

async function restart(
  plan: UpdatePlan,
  op: UpdateReceipt,
  services: UpdateService[],
  version: string,
  protocolVersion: number,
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
    if (s.running) await startOne(plan, op, s, version, protocolVersion)
  }
  await plan.commit?.(original, version, protocolVersion)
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
      await startOne(plan, op, s, op.fromVersion, DAEMON_PROTOCOL_VERSION)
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

type DbRollbackState = 'unknown' | 'ok' | 'newer' | 'error'

const NEWER_SCHEMA =
  /schema version \d+, which is newer than supported version \d+/

function classifyRollbackError(error: unknown): 'newer' | 'error' {
  return NEWER_SCHEMA.test(errorMessage(error)) ? 'newer' : 'error'
}

function interventionMessage(state: {
  phase: UpdateStatus['phase']
  targetVersion: string
  installed?: string
  targetVerified: boolean
  rolledBack: boolean
  rollbackThrew: boolean
  stopFailed: boolean
  dbState: DbRollbackState
}): string {
  if (state.phase === 'restarting') {
    if (state.stopFailed) {
      return 'Check "vela daemon status" and stop any running daemon before running "vela daemon transfer --confirm" from the installed build.'
    }
    if (state.dbState === 'newer') {
      return `Keep Vela ${state.installed ?? state.targetVersion} installed because the database schema was upgraded. Run "vela daemon transfer --confirm" from the new installation and check "vela daemon status".`
    }
    if (
      state.dbState === 'ok' &&
      state.targetVerified &&
      !state.rolledBack &&
      !state.rollbackThrew &&
      state.installed === state.targetVersion
    ) {
      return `Vela ${state.targetVersion} is installed and the database is intact, but service registration was not committed. Run "vela daemon transfer --confirm" from the installed build or check "vela daemon status".`
    }
  }
  return 'Check installed files, daemon status and database compatibility before retrying.'
}

// Run in the adapter's detached one-shot helper. All executable operations
// come from that trusted entry point, never from a receipt or service record.
export async function runUpdate(plan: UpdatePlan): Promise<UpdateStatus> {
  const pinnedProtocol =
    plan.targetProtocolVersion === undefined
      ? undefined
      : assertProtocolVersion(plan.targetProtocolVersion, 'target')
  const { op, recover, duplicate } = claim(plan)
  if (duplicate) return duplicate
  let targetProtocol = pinnedProtocol ?? DAEMON_PROTOCOL_VERSION
  let targetVerified = false
  let services: UpdateService[] = []
  const resolveTargetProtocol = async () => {
    if (!plan.installedProtocolVersion) return
    const installed = assertProtocolVersion(
      await plan.installedProtocolVersion(),
      'installed',
    )
    if (pinnedProtocol !== undefined && installed !== pinnedProtocol)
      throw Error(
        `Expected daemon protocol ${pinnedProtocol}. Found installed protocol ${installed}.`,
      )
    targetProtocol = installed
  }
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
    const recoverTarget = recover && op.phase !== 'stopping'
    if (recoverTarget) await resolveTargetProtocol()
    const inventory = await plan.inventory()
    validate(
      inventory,
      op,
      recover,
      recoverTarget
        ? { version: op.targetVersion, protocolVersion: targetProtocol }
        : {},
    )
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
      await resolveTargetProtocol()
      targetVerified = true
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
      await resolveTargetProtocol()
      targetVerified = true
    }
    await restart(plan, op, services, plan.targetVersion, targetProtocol)
    return finish('completed', 'Installation and service readiness verified')
  } catch (error) {
    let message = errorMessage(error)
    let stopFailed = false
    let rolledBack = false
    let rollbackThrew = false
    let dbState: DbRollbackState = 'unknown'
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
    } else if (op.phase === 'installing' || op.phase === 'restarting') {
      revoke(op)
      if (op.phase === 'restarting') {
        try {
          await stopReplacements(services, op, plan.readyMs ?? 30000)
        } catch (e) {
          stopFailed = true
          message += ` Cannot stop replacement services: ${errorMessage(e)}`
        }
      }
      if (!recover) {
        try {
          op.installed = undefined
          op.installed = await plan.installedVersion()
        } catch (e) {
          message += ` Installed version unknown: ${errorMessage(e)}`
        }
        if (
          !stopFailed &&
          (plan.rollback ||
            (op.installed === plan.fromVersion &&
              plan.fromVersion !== plan.targetVersion))
        ) {
          try {
            checkRollback(services)
            dbState = 'ok'
            if (plan.rollback) {
              try {
                await plan.rollback()
              } catch (rollbackErr) {
                rollbackThrew = true
                throw rollbackErr
              }
            }
            op.installed = await plan.installedVersion()
            if (op.installed !== plan.fromVersion)
              throw Error('Previous version not restored')
            rolledBack = true
            await restart(
              plan,
              op,
              services,
              plan.fromVersion,
              DAEMON_PROTOCOL_VERSION,
            )
            return finish(
              'failed',
              `${message} Previous installation restored.`,
            )
          } catch (e) {
            if (dbState === 'unknown') dbState = classifyRollbackError(e)
            message += ` Cannot safely restore all services: ${errorMessage(e)}`
            if (rolledBack) {
              revoke(op)
              try {
                await stopReplacements(services, op, plan.readyMs ?? 30000)
              } catch (stopErr) {
                stopFailed = true
                message += ` Cannot stop restored services: ${errorMessage(stopErr)}`
              }
            }
          }
        }
      }
    }
    if (
      recover ||
      ['installing', 'stopping', 'restarting'].includes(op.phase)
    ) {
      if (op.phase === 'restarting' && !stopFailed && dbState === 'unknown') {
        try {
          checkRollback(services)
          dbState = 'ok'
        } catch (e) {
          dbState = classifyRollbackError(e)
        }
      }
      op.intervention = interventionMessage({
        phase: op.phase,
        targetVersion: plan.targetVersion,
        installed: op.installed,
        targetVerified,
        rolledBack,
        rollbackThrew,
        stopFailed,
        dbState,
      })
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
