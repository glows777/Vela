import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { DesktopInstallation } from '../shared/desktop-installation.ts'
import { entryEnvironment } from '../shared/environment.ts'
import { getAppVersion } from '../shared/version.ts'
import type { UpdateStatus } from '../updates/coordinator.ts'
import { errorMessage } from './error.ts'
import {
  type CliInstallation,
  currentCliInstallation,
  installUpdate,
  newer,
  release,
} from './update-install.ts'

interface UI {
  print(text: string): void
  confirm(question: string): Promise<boolean>
}

export interface UpdateApi {
  currentDesktopInstallation(): DesktopInstallation | undefined
  currentInstallation(): CliInstallation | undefined
  readUpdate(installationId: string): UpdateStatus | undefined
  installUpdate(
    owner: CliInstallation,
    target: string,
    digest: string,
  ): Promise<void>
}

async function defaultUpdateApi(): Promise<UpdateApi> {
  const [desktop, coordinator] = await Promise.all([
    import('../shared/desktop-installation.ts'),
    import('../updates/coordinator.ts'),
  ])
  return {
    currentDesktopInstallation: desktop.currentDesktopInstallation,
    currentInstallation: currentCliInstallation,
    readUpdate: coordinator.readUpdate,
    installUpdate,
  }
}

function offline() {
  return /^(1|true|yes)$/i.test(process.env.VELA_OFFLINE ?? '')
}

function instructions(path: string) {
  const pkg = '@glows777/vela'
  if (/\/(?:_npx|bunx-[^/]+|\.bunx)\//.test(path))
    return `Temporary installation. Run npx ${pkg}@latest or bunx ${pkg}@latest again.`
  if (/\/(?:pnpm|\.pnpm)\/global\//.test(path))
    return `pnpm global. Use pnpm add -g ${pkg}@latest with the owning prefix.`
  if (path.includes('/node_modules/'))
    return `Local or externally managed package. Update ${pkg} through its owning project or package manager.`
  return 'Source or externally managed installation. Update and rebuild the checkout or contact its owner.'
}

function describeDesktopStatus(status: UpdateStatus) {
  return [
    `Desktop update to ${status.targetVersion}: ${status.phase}. ${status.message}`,
    status.installed && `Installed: ${status.installed}.`,
    status.intervention,
  ]
    .filter(Boolean)
    .join(' ')
}

const desktopVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/

function desktopNewer(target: string, current: string): boolean {
  const left = desktopVersion.exec(target)
  const right = desktopVersion.exec(current)
  if (!left || !right || Boolean(left[4]) !== Boolean(right[4]))
    throw new Error(
      'Desktop returned an invalid version check. Check for updates in the app.',
    )
  const a = [left[1], left[2], left[3], left[4]]
  const b = [right[1], right[2], right[3], right[4]]
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === undefined || b[i] === undefined) continue
    const diff = BigInt(a[i]!) - BigInt(b[i]!)
    if (diff !== 0n) return diff > 0n
  }
  return false
}

async function desktopCheck(desktop: DesktopInstallation) {
  const { stdout } = await promisify(execFile)(
    desktop.executable,
    [join(dirname(desktop.cli), 'desktop-update.mjs'), '--check'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15000 },
  )
  const result = JSON.parse(stdout)
  if (
    result.version !== desktop.version ||
    (result.target !== undefined && typeof result.target !== 'string')
  )
    throw new Error(
      'Desktop returned an invalid version check. Check for updates in the app.',
    )
  const target = result.target ?? (desktop.version as string)
  desktopNewer(target, desktop.version)
  return target
}

async function openDesktop(desktop: DesktopInstallation) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const app = spawn(desktop.executable, ['--vela-desktop-update'], {
    env,
    detached: true,
    stdio: 'ignore',
  })
  await once(app, 'spawn')
  app.unref()
}

async function cachedTarget(
  agentDir: string,
  id: string,
  check: () => Promise<string>,
) {
  const file = join(agentDir, 'cli-update.json')
  try {
    const entry = JSON.parse(await readFile(file, 'utf8'))
    const age = Date.now() - entry.time
    if (
      entry.id === id &&
      age >= 0 &&
      age < 24 * 60 * 60 * 1000 &&
      typeof entry.target === 'string'
    )
      return entry.target as string
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
      !(error instanceof SyntaxError)
    )
      throw error
  }
  const target = await check()
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ id, time: Date.now(), target }), {
    flag: 'wx',
    mode: 0o600,
  })
  await rename(tmp, file)
  return target
}

export async function runUpdateCommand(
  ui: UI,
  checkOnly: boolean,
  autoDir?: string,
  api?: UpdateApi,
) {
  const path = fileURLToPath(import.meta.url).replaceAll('\\', '/')
  const automatic = autoDir !== undefined
  if (
    automatic &&
    (offline() || process.env.VELA_SKIP_VERSION_CHECK || process.env.CI)
  )
    return 0
  if (entryEnvironment && entryEnvironment.name !== 'Vela') {
    if (!automatic)
      ui.print(
        entryEnvironment.name +
          ' · Source build. Update and rebuild the checkout. Release updates are disabled.',
      )
    return checkOnly ? 0 : 1
  }
  if (!api && !process.versions.electron && !path.includes('/node_modules/')) {
    if (!automatic) ui.print(`Vela ${getAppVersion()} · ${instructions(path)}`)
    return checkOnly ? 0 : 1
  }
  const bindings = api ?? (await defaultUpdateApi())
  const desktop = bindings.currentDesktopInstallation()
  if (!desktop && process.versions.electron)
    throw new Error(
      'Cannot identify this Desktop build. Check for updates in the app.',
    )
  const owner = desktop ? undefined : bindings.currentInstallation()
  if (!desktop && !owner) {
    if (!automatic) ui.print(`Vela ${getAppVersion()} · ${instructions(path)}`)
    return checkOnly ? 0 : 1
  }
  const id = desktop?.resources ?? owner!.id
  const current = desktop?.version ?? owner!.version
  const source = desktop
    ? `Desktop (Core ${desktop.coreVersion})`
    : `${owner!.kind} global`
  const label = `Vela ${current} · ${source} · ${id}`
  if (!automatic) ui.print(label)
  const status = desktop ? bindings.readUpdate(id) : undefined
  const pending = status && !['completed', 'cancelled'].includes(status.phase)
  if (status && (!automatic || pending)) ui.print(describeDesktopStatus(status))
  if (offline())
    throw new Error('VELA_OFFLINE is set. Unset it to check for updates.')
  if (desktop && !checkOnly) {
    await openDesktop(desktop)
    ui.print('Review and confirm the update in Vela Desktop.')
    return 0
  }
  const isNewer = desktop ? desktopNewer : newer
  if (autoDir) {
    const target = await cachedTarget(autoDir, id, async () =>
      desktop ? desktopCheck(desktop) : (await release(owner!.kind)).version,
    )
    if (isNewer(target, current))
      ui.print(`${label} → ${target}. Run /update to review.`)
    return 0
  }
  const candidate = desktop ? undefined : await release(owner!.kind)
  const target = candidate?.version ?? (await desktopCheck(desktop!))
  ui.print(`Target: ${target}`)
  if (!isNewer(target, current)) {
    ui.print(
      pending
        ? 'No newer package. The previous Desktop update did not finish.'
        : 'Installation is up to date.',
    )
    return pending ? 1 : 0
  }
  if (checkOnly) return 0
  if (
    !(await ui.confirm(
      `Update ${source} from ${current} to ${target} using ${owner!.kind}?`,
    ))
  ) {
    ui.print('Update cancelled.')
    return 0
  }
  await bindings.installUpdate(owner!, target, candidate!.integrity)
  ui.print(`Updated Vela ${source} to ${target}.`)
  return 0
}

export async function cliUpdate(checkOnly: boolean) {
  try {
    return await runUpdateCommand(
      {
        print: (text) => console.log(text),
        async confirm(question) {
          if (!process.stdin.isTTY || !process.stdout.isTTY)
            throw new Error(
              'Run vela update in an interactive terminal to confirm.',
            )
          const rl = createInterface({
            input: process.stdin,
            output: process.stdout,
          })
          try {
            return /^(y|yes)$/i.test(
              (await rl.question(`${question} [y/N] `)).trim(),
            )
          } finally {
            rl.close()
          }
        },
      },
      checkOnly,
    )
  } catch (error) {
    console.error(`Vela update failed: ${errorMessage(error)}`)
    return 1
  }
}
