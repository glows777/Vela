import type { Installation } from '../daemon/installation.ts'

export type { UpdateStatus } from '../updates/coordinator.ts'
export type CliInstallation = Installation

/** Keep launch-time CLI imports lean while letting the Desktop bundler resolve each entry. */
export async function updateBindings() {
  const [installation, coordinator, desktop] = await Promise.all([
    import('../daemon/installation.ts'),
    import('../updates/coordinator.ts'),
    import('../shared/desktop-installation.ts'),
  ])
  return {
    currentDesktopInstallation: desktop.currentDesktopInstallation,
    currentInstallation: installation.currentInstallation,
    installationUpdateHooks: installation.installationUpdateHooks,
    readUpdate: coordinator.readUpdate,
    cancelUpdate: coordinator.cancelUpdate,
    runUpdate: coordinator.runUpdate,
  }
}

export type UpdateBindings = Awaited<ReturnType<typeof updateBindings>>
