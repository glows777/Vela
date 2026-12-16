import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { DesktopInstallation } from '@glows777/vela/internal/shared/desktop-installation'
import type { UpdateStatus } from '@glows777/vela/internal/updates/coordinator'
import type { DesktopTarget } from './feed.ts'
import type { stageDesktop } from './installer.ts'

// The coordinator owns admission and the idle wait. The worker saves drafts in
// beforeStop, then requests GUI exit only when installation is authorized.
export function desktopPlan(
  current: DesktopInstallation,
  target: DesktopTarget,
  stage: Awaited<ReturnType<typeof stageDesktop>>,
  quit: () => Promise<void>,
) {
  return {
    installationId: current.resources,
    fromVersion: current.coreVersion,
    targetVersion: target.coreVersion,
    targetProtocolVersion: target.protocolVersion,
    candidateId: target.sha256,
    verify: stage.verify,
    installedVersion: stage.installedVersion,
    isTargetInstalled: stage.isTargetInstalled,
    rollback: stage.rollback,
    async install() {
      await quit()
      await stage.install()
    },
  }
}

export async function waitForExit(pid: number) {
  for (let i = 0; i < 300; i++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    await delay(100)
  }
  throw Error('Desktop is still running. Quit Vela and retry.')
}

export async function relaunch(executable: string, digest: string) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VELA_UPDATE_TOKEN
  const app = spawn(executable, [`--vela-relaunch=${digest}`], {
    env,
    stdio: 'ignore',
    detached: true,
    cwd: '/',
  })
  await once(app, 'spawn')
  app.unref()
}

// A completed file transaction alone does not prove the new GUI is live.
export function activationResult(
  expected: Pick<DesktopTarget, 'version' | 'coreVersion' | 'sha256'>,
  current: DesktopInstallation | undefined,
  status: UpdateStatus | undefined,
  relaunched: boolean,
  ready: boolean,
) {
  if (
    !status ||
    status.candidateId !== expected.sha256 ||
    status.phase !== 'completed' ||
    status.installed !== expected.coreVersion
  ) {
    throw Error(
      `Check service status before retrying. ${status?.intervention ?? status?.message ?? 'Update interrupted.'}`,
    )
  }
  if (
    current?.version !== expected.version ||
    current.coreVersion !== expected.coreVersion ||
    !ready ||
    !relaunched
  ) {
    throw Error(
      `Installed Desktop ${expected.version}. Automatic relaunch or service connection was not confirmed. Reopen Vela and check Runtime.`,
    )
  }
  return `Desktop ${expected.version} is active. Managed services ready · ${status.running.length}.`
}
