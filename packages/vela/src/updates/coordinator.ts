import { errorMessage } from '../shared/logger.ts'
import {
  Cancelled,
  claim,
  record,
  switching,
  type UpdateReceipt,
  type UpdateStatus,
} from './journal.ts'

export { cancelUpdate, readUpdate, type UpdateStatus } from './journal.ts'

export interface UpdatePlan {
  installationId: string
  candidateId: string
  fromVersion: string
  targetVersion: string
  verify(): Promise<void>
  /** Last cancellable check before stopping/replacing the app (for example, saving drafts). */
  beforeStop?(): Promise<void>
  install(): Promise<void>
  installedVersion(): Promise<string>
  isTargetInstalled?(): Promise<boolean>
  rollback?(): Promise<void>
}

async function verifyTarget(plan: UpdatePlan, op: UpdateReceipt) {
  op.installed = await plan.installedVersion()
  if (
    op.installed !== plan.targetVersion ||
    (plan.isTargetInstalled && !(await plan.isTargetInstalled()))
  ) {
    throw Error(
      `Expected the verified release of ${plan.targetVersion}. Found Core ${op.installed}.`,
    )
  }
}

/**
 * Single-app self-update transaction coordinator backed by `operations.db`.
 * Executes `verify -> beforeStop -> install -> verifyTarget` with optional rollback.
 */
export async function runUpdate(plan: UpdatePlan): Promise<UpdateStatus> {
  const { op, recover, duplicate } = claim(plan)
  if (duplicate) return duplicate
  const finish = (phase: UpdateStatus['phase'], message: string) => {
    record(op, phase, message)
    return op
  }
  try {
    if (recover) {
      if (
        op.phase === 'stopping' ||
        (op.targetVersion === op.fromVersion && !plan.isTargetInstalled)
      ) {
        throw Error(
          'Cannot prove the interrupted installation completed. Inspect the installation before retrying.',
        )
      }
      await verifyTarget(plan, op)
    } else {
      await plan.verify()
      op.installed = await plan.installedVersion()
      if (op.installed !== plan.fromVersion) {
        throw Error('The installed version changed. Check for updates again.')
      }
      record(op, 'waiting', 'Preparing to install update')
      await plan.beforeStop?.()
      op.installed = undefined
      record(op, 'installing', 'Installing the verified release')
      await plan.install()
      await verifyTarget(plan, op)
    }
    return finish('completed', 'Installation verified')
  } catch (error) {
    if (error instanceof Cancelled) {
      return finish('cancelled', 'Update cancelled')
    }
    let message = errorMessage(error)
    if (op.phase === 'installing' && !recover) {
      try {
        op.installed = undefined
        op.installed = await plan.installedVersion()
      } catch (readErr) {
        message += ` Installed version unknown: ${errorMessage(readErr)}`
      }
      if (plan.rollback) {
        try {
          await plan.rollback()
          op.installed = await plan.installedVersion()
          if (op.installed !== plan.fromVersion) {
            throw Error('Previous version not restored')
          }
          return finish('failed', `${message} Previous installation restored.`)
        } catch (rollbackErr) {
          message += ` Cannot restore previous installation: ${errorMessage(rollbackErr)}`
        }
      }
    }
    if (recover || switching(op)) {
      op.intervention =
        'Check the installed files and reinstall from a trusted release if needed.'
    }
    return finish('failed', message)
  }
}
