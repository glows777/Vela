import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

declare const __VELA_APP_VERSION__: string | undefined
declare const __VELA_SDK_VERSION__: string | undefined

function canonicalFile(path: string) {
  return (
    statSync(path, { throwIfNoEntry: false })?.isFile() &&
    realpathSync(path) === path
  )
}

export interface DesktopInstallation {
  root: string
  resources: string
  executable: string
  cli: string
  daemon: string
  version: string
  coreVersion: string
}

/** Derive siblings only from the real executable. Never take launch paths from the manifest. */
export function resolveDesktopInstallation(
  execPath: string,
  platform = process.platform,
): DesktopInstallation | undefined {
  if (platform !== 'darwin' && platform !== 'linux') return
  if (!existsSync(execPath)) return
  const executable = realpathSync(execPath)
  const mac = platform === 'darwin'
  const root = mac ? resolve(dirname(executable), '../..') : dirname(executable)
  if (mac && !root.endsWith('.app')) return
  if (executable !== join(root, mac ? 'Contents/MacOS/Vela' : 'Vela')) return
  const resources = join(root, mac ? 'Contents/Resources' : 'resources')
  const build = join(resources, 'app.asar.unpacked/.vite/build')
  const cli = join(build, 'cli.mjs')
  const daemon = join(build, 'daemon.mjs')
  const manifest = join(build, 'desktop.json')
  if (![executable, cli, daemon, manifest].every(canonicalFile)) return
  const archive = join(resources, 'app.asar')
  // Electron exposes the archive as a directory in the GUI.
  if (!existsSync(archive) || realpathSync(archive) !== archive) return
  const { version, coreVersion } = JSON.parse(readFileSync(manifest, 'utf8'))
  if (
    ![version, coreVersion].every(
      (v) => typeof v === 'string' && /^\d+\.\d+\.\d+([+-][\w.-]+)?$/.test(v),
    )
  ) {
    throw new Error(`Invalid Desktop versions in ${manifest}. Reinstall Vela.`)
  }
  return { root, resources, executable, cli, daemon, version, coreVersion }
}

export function currentDesktopInstallation(): DesktopInstallation | undefined {
  if (!process.versions.electron) return
  const app = resolveDesktopInstallation(process.execPath)
  if (!app) return
  const entry = fileURLToPath(import.meta.url)
  const main = join(app.resources, 'app.asar/.vite/build/main.mjs')
  if (entry !== main) {
    const update = join(dirname(app.cli), 'desktop-update.mjs')
    if (
      entry !== app.cli &&
      entry !== app.daemon &&
      !(entry === update && canonicalFile(update))
    )
      return
    if (!process.argv[1] || realpathSync(process.argv[1]) !== entry) return
  }
  if (
    (typeof __VELA_SDK_VERSION__ === 'string' &&
      app.coreVersion !== __VELA_SDK_VERSION__) ||
    (typeof __VELA_APP_VERSION__ === 'string' &&
      app.version !== __VELA_APP_VERSION__)
  ) {
    throw new Error(
      'Desktop files have changed. Reopen Vela or reinstall the app.',
    )
  }
  return app
}

export function isTransientDesktop(root: string): boolean {
  return /^\/(?:private\/)?(?:tmp|var\/(?:tmp|folders))\/|^\/(?:Volumes|run\/user)\/|\/(?:AppTranslocation|\.Trash)\/|\/\.mount_/.test(
    root,
  )
}

export function requireWritableDesktop({ root }: DesktopInstallation): void {
  if (isTransientDesktop(root)) {
    throw new Error(`Move ${root} to a permanent folder and reopen Vela.`)
  }
  try {
    accessSync(root, constants.W_OK)
    accessSync(dirname(root), constants.W_OK)
  } catch (cause) {
    throw new Error(`Move ${root} to a writable folder and reopen Vela.`, {
      cause,
    })
  }
}

/** Keep cold starts and explicit reconnects on the same entry used by the GUI. */
export function desktopDaemonCommand() {
  if (!process.versions.electron) return
  const app = currentDesktopInstallation()
  if (!app || app.cli !== fileURLToPath(import.meta.url)) {
    throw new Error(
      'Cannot locate the bundled Vela CLI and service. Reinstall Vela Desktop.',
    )
  }
  return {
    command: app.executable,
    args: [app.daemon],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}
