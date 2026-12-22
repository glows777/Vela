import { once } from 'node:events'
import { constants, lstat, open, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'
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
import {
  checkDesktopFeed,
  verifyDesktopArtifact,
  verifyDesktopFeed,
} from './feed.ts'
import { copyStagedArtifact, download, stageDesktop } from './installer.ts'

const MAX_STAGED_ENVELOPE_BYTES = 1024 * 1024
const SWITCH_IN_PROGRESS_FALLBACK =
  'Switch in progress. Cancellation is no longer available.'
const UPDATE_CANCELLED_FALLBACK = 'Update cancelled.'
const workerSwitchInProgressMessage =
  process.env.VELA_UPDATE_MSG_SWITCHING || SWITCH_IN_PROGRESS_FALLBACK
const workerCancelledMessage =
  process.env.VELA_UPDATE_MSG_CANCELLED || UPDATE_CANCELLED_FALLBACK
delete process.env.VELA_UPDATE_MSG_SWITCHING
delete process.env.VELA_UPDATE_MSG_CANCELLED

function report(value: WorkerProgress) {
  if (process.connected) process.send?.(value)
}

async function readStagedEnvelope(filePath: string): Promise<unknown> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== process.getuid?.()) {
      throw Error('Staged update metadata must be a user-owned regular file.')
    }
    if (info.size > MAX_STAGED_ENVELOPE_BYTES) {
      throw Error('Staged update metadata exceeds the allowed size.')
    }
    return JSON.parse(await handle.readFile('utf8'))
  } finally {
    await handle.close()
  }
}

const STAGED_DIR_PREFIX = '.vela-update-stage-'
const STAGED_ENVELOPE_NAME = 'envelope.json'
const STAGED_ARCHIVE_NAME = 'update.tar.gz'

type StagedUpdatePaths = {
  dir: string
  envelope: string
  archive: string
}

function stagedDirFor(envelope: string, archive: string): string | undefined {
  if (
    !isAbsolute(envelope) ||
    !isAbsolute(archive) ||
    basename(envelope) !== STAGED_ENVELOPE_NAME ||
    basename(archive) !== STAGED_ARCHIVE_NAME
  ) {
    return undefined
  }
  const dir = dirname(envelope)
  if (dir !== dirname(archive) || !basename(dir).startsWith(STAGED_DIR_PREFIX))
    return undefined
  return dir
}

async function isOwnedStagedDirectory(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch(() => undefined)
  return Boolean(
    info &&
      !info.isSymbolicLink() &&
      info.isDirectory() &&
      info.uid === process.getuid?.(),
  )
}

async function validateStagedPaths(
  envelope: string,
  archive: string,
): Promise<StagedUpdatePaths> {
  const dir = stagedDirFor(envelope, archive)
  if (!dir || !(await isOwnedStagedDirectory(dir))) {
    throw Error('Invalid staged Desktop update paths. Check for updates again.')
  }
  return { dir, envelope, archive }
}

async function cleanupStagedInputs(staged: StagedUpdatePaths): Promise<void> {
  const dir = stagedDirFor(staged.envelope, staged.archive)
  if (!dir || dir !== staged.dir || !(await isOwnedStagedDirectory(dir))) return
  await rm(staged.envelope, { force: true }).catch(() => {})
  await rm(staged.archive, { force: true }).catch(() => {})
  await rmdir(dir).catch(() => {})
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
  const stagedEnvelope = process.env.VELA_UPDATE_STAGED_ENVELOPE
  const stagedArchive = process.env.VELA_UPDATE_STAGED_ARCHIVE
  delete process.env.VELA_UPDATE_STAGED_ENVELOPE
  delete process.env.VELA_UPDATE_STAGED_ARCHIVE
  if (
    mode === '--apply' &&
    Boolean(stagedEnvelope) !== Boolean(stagedArchive)
  ) {
    throw Error('Incomplete staged Desktop update. Check for updates again.')
  }
  const staged =
    mode === '--apply' && stagedEnvelope && stagedArchive
      ? await validateStagedPaths(stagedEnvelope, stagedArchive)
      : undefined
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
        message: workerSwitchInProgressMessage,
      })
    }
  })
  let stage: Awaited<ReturnType<typeof stageDesktop>>
  let target: NonNullable<Awaited<ReturnType<typeof checkDesktopFeed>>>
  try {
    const candidate = staged
      ? verifyDesktopFeed(await readStagedEnvelope(staged.envelope), {
          currentVersion: current.version,
          platform: process.platform,
          arch: process.arch,
        })
      : await checkDesktopFeed({
          currentVersion: current.version,
          platform: process.platform,
          arch: process.arch,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
        })
    if (mode === '--check') {
      console.log(
        JSON.stringify({
          version: current.version,
          target: candidate?.version,
          notes: candidate?.notesUrl,
        }),
      )
      return
    }
    if (
      mode !== '--apply' ||
      !process.connected ||
      !candidate ||
      candidate.sha256 !== digest
    ) {
      throw Error(
        'Release changed or confirmation was lost. Check for updates again.',
      )
    }
    target = candidate
    requireWritableDesktop(current)
    // Extract and hash app.asar as a physical file. This flag stays in the
    // detached worker, so the relaunched GUI can still load modules from ASAR.
    process.noAsar = true
    stage = await stageDesktop(
      current,
      target,
      AbortSignal.any([abort.signal, AbortSignal.timeout(900000)]),
      {
        resolve: resolveDesktopInstallation,
        download: staged
          ? (asset, file, signal) =>
              copyStagedArtifact(asset, staged.archive, file, signal)
          : download,
        verify: verifyDesktopArtifact,
      },
    )
  } finally {
    if (staged) await cleanupStagedInputs(staged)
  }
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
      message: cancelled ? workerCancelledMessage : message,
    })
    console.error(message)
    process.exitCode = 1
  })
  .finally(() => {
    if (process.connected) process.disconnect?.()
  })
