import { once } from 'node:events'
import { installationUpdateHooks } from '@glows777/vela/internal/daemon/installation'
import {
  currentDesktopInstallation,
  requireWritableDesktop,
  resolveDesktopInstallation,
} from '@glows777/vela/internal/shared/desktop-installation'
import { selectEnvironment } from '@glows777/vela/internal/shared/environment'
import {
  cancelUpdate,
  readUpdate,
  runUpdate,
} from '@glows777/vela/internal/updates/coordinator'
import type { WorkerProgress } from '../../shared/update.ts'
import { desktopPlan, relaunch, waitForExit } from './activation.ts'
import { checkDesktopFeed, verifyDesktopArtifact } from './feed.ts'
import { download, stageDesktop } from './installer.ts'

function report(value: WorkerProgress) {
  if (process.connected) process.send?.(value)
}

async function main() {
  if (selectEnvironment(process.env).name !== 'Vela')
    throw Error('Release updates are disabled for development and test builds.')
  const current = currentDesktopInstallation()
  if (!current) throw Error('Run updates from an installed Vela Desktop build.')
  const [mode, digest] = process.argv.slice(2)
  if (
    mode !== '--check' &&
    (mode !== '--apply' || !digest || !process.connected)
  )
    throw Error('Open Desktop to confirm the update.')
  delete process.env.VELA_UPDATE_TOKEN
  const abort = new AbortController()
  const parent = process.ppid
  const id = current.resources
  let coordinating = false
  let exited = false
  process.on('message', (message) => {
    if (message !== 'cancel') return
    if (!coordinating) return abort.abort()
    const status = readUpdate(id)
    if (
      status &&
      status.candidateId === digest &&
      !cancelUpdate(id, status.id)
    ) {
      report({
        phase: 'switching',
        message: 'Switch in progress. Cancellation is no longer available.',
      })
    }
  })
  const target = await checkDesktopFeed({
    currentVersion: current.version,
    platform: process.platform,
    arch: process.arch,
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
  })
  if (mode === '--check') {
    console.log(
      JSON.stringify({
        version: current.version,
        target: target?.version,
        notes: target?.notesUrl,
      }),
    )
    return
  }
  if (
    mode !== '--apply' ||
    !process.connected ||
    !target ||
    target.sha256 !== digest
  ) {
    throw Error(
      'Release changed or confirmation was lost. Check for updates again.',
    )
  }
  requireWritableDesktop(current)
  // Extract and hash app.asar as a physical file. This flag stays in the
  // detached worker, so the relaunched GUI can still load modules from ASAR.
  process.noAsar = true
  const stage = await stageDesktop(
    current,
    target,
    AbortSignal.any([abort.signal, AbortSignal.timeout(900000)]),
    {
      resolve: resolveDesktopInstallation,
      download,
      verify: verifyDesktopArtifact,
    },
  )
  let completed = false
  const restart = async () => {
    const installed = resolveDesktopInstallation(current.executable)
    const original =
      installed?.version === current.version && (await stage.originalInPlace())
    if (
      !installed ||
      installed.resources !== id ||
      (!original && !(await stage.isTargetInstalled()))
    ) {
      throw Error(
        'Cannot verify installed Desktop. Reinstall from a trusted release.',
      )
    }
    await relaunch(current.executable, digest)
  }
  let last = ''
  const timer = setInterval(() => {
    let status: ReturnType<typeof readUpdate>
    try {
      status = readUpdate(id)
    } catch (error) {
      report({
        phase: 'switching',
        message: `Cannot read update progress: ${String(error)}`,
      })
      return
    }
    if (
      !status ||
      status.candidateId !== digest ||
      status.phase + status.message === last
    )
      return
    last = status.phase + status.message
    const phase =
      status.phase === 'waiting' || status.phase === 'preparing'
        ? status.phase
        : 'switching'
    report({ phase, message: status.message })
  }, 500)
  try {
    abort.signal.throwIfAborted()
    coordinating = true
    const result = await runUpdate({
      ...installationUpdateHooks(id),
      async beforeStop() {
        if (!process.connected)
          throw Error(
            'Desktop disconnected before saving drafts. Reopen Vela and retry.',
          )
        report({ snapshot: true })
        const [answer] = await once(process, 'message', {
          signal: AbortSignal.timeout(30000),
        })
        if (answer === 'storage-error')
          throw Error(
            'Could not protect saved drafts. Check secure storage and free space, then retry.',
          )
        if (answer !== 'saved')
          throw Error('Could not save drafts. Finish editing and retry.')
      },
      ...desktopPlan(current, target, stage, async () => {
        if (!process.connected)
          throw Error('Desktop disconnected before restart.')
        report({ quit: true })
        await waitForExit(parent)
        exited = true
      }),
    })
    completed =
      result.phase === 'completed' &&
      result.candidateId === digest &&
      (await stage.isTargetInstalled())
    if (!completed)
      report({
        phase: result.phase === 'cancelled' ? 'cancelled' : 'failed',
        message: result.intervention ?? result.message,
      })
  } finally {
    clearInterval(timer)
    let relaunched = false
    try {
      if (exited) {
        await restart()
        relaunched = true
      }
    } finally {
      await stage.cleanup(completed && relaunched)
    }
  }
}

main()
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    const cancelled = error instanceof Error && error.name === 'AbortError'
    report({
      phase: cancelled ? 'cancelled' : 'failed',
      message: cancelled ? 'Update cancelled.' : message,
    })
    console.error(message)
    process.exitCode = 1
  })
  .finally(() => {
    if (process.connected) process.disconnect?.()
  })
