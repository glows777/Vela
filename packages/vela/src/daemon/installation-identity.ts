import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  currentDesktopInstallation,
  isTransientDesktop,
  resolveDesktopInstallation,
} from '../shared/desktop-installation.ts'
import { entryEnvironment } from '../shared/environment.ts'

export interface Installation {
  id: string
  root: string
  kind: 'npm' | 'bun' | 'desktop'
  version: string
  executable: string
  runtime: string
  fingerprint: string
}

const transient =
  /[/\\](?:_npx|bunx-[^/\\]*|AppTranslocation|\.mount_[^/\\]*|Volumes)[/\\]/
const cli = 'dist/cli/main.js'

export function daemonEntry(
  installation: Pick<Installation, 'kind' | 'root'>,
): string {
  return join(
    installation.root,
    installation.kind === 'desktop'
      ? 'app.asar.unpacked/.vite/build/daemon.mjs'
      : cli,
  )
}

// The installation's path is stable across upgrades. Its contents are not.
function fingerprint(files: string[]): string {
  const hash = createHash('sha256')
  for (const file of files) {
    if (realpathSync(file) !== file || !statSync(file).isFile()) {
      throw new Error(`Ambiguous Vela installation file: ${file}`)
    }
    hash
      .update(file)
      .update(createHash('sha256').update(readFileSync(file)).digest())
  }
  return hash.digest('hex')
}

export function inspectInstallation({
  kind,
  root,
  executable,
}: Pick<Installation, 'kind' | 'root' | 'executable'>): Installation {
  if (transient.test(root) || realpathSync(root) !== root) {
    throw new Error(`Transient or relocated Vela installation: ${root}`)
  }
  const entry = daemonEntry({ kind, root })
  let version: string
  let files: string[]
  if (kind === 'desktop') {
    const desktop = resolveDesktopInstallation(executable)
    if (
      !desktop ||
      isTransientDesktop(desktop.root) ||
      desktop.resources !== root ||
      desktop.executable !== executable ||
      desktop.daemon !== entry
    ) {
      throw new Error(`Cannot verify packaged Vela Desktop at ${root}`)
    }
    version = desktop.coreVersion
    files = [
      desktop.cli,
      join(root, 'app.asar.unpacked/.vite/build/desktop.json'),
    ]
  } else {
    const manifest = join(root, 'package.json')
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    if (
      pkg.name !== '@glows777/vela' ||
      pkg.bin?.vela !== cli ||
      !['node', 'bun', 'node.exe', 'bun.exe'].includes(basename(executable))
    ) {
      throw new Error(`Invalid global Vela installation at ${root}`)
    }
    version = pkg.version
    files = [manifest, join(root, 'dist/daemon/server.js')]
  }
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+([-+].+)?$/.test(version)
  ) {
    throw new Error(`Unknown Vela core version at ${root}`)
  }
  const stat = statSync(executable, { bigint: true })
  if (!stat.isFile() || realpathSync(executable) !== executable)
    throw new Error(`Invalid runtime: ${executable}`)
  const runtime = [
    executable,
    stat.dev,
    stat.ino,
    stat.size,
    stat.ctimeNs,
    stat.mtimeNs,
  ].join(':')
  return {
    runtime,
    id: root,
    root,
    kind,
    executable,
    version,
    fingerprint: createHash('sha256')
      .update(runtime)
      .update(fingerprint([entry, ...files]))
      .digest('hex'),
  }
}

/** Only the actual CLI or packaged app may establish ownership. SDK imports never qualify. */
export function currentInstallation(
  purpose: 'attribution' | 'launch' = 'attribution',
): Installation | undefined {
  if (entryEnvironment && entryEnvironment.name !== 'Vela') return
  const module = fileURLToPath(import.meta.url)
  const desktop = currentDesktopInstallation()
  if (desktop) {
    if (
      isTransientDesktop(desktop.root) ||
      (purpose === 'launch' && basename(module) === 'desktop-update.mjs')
    )
      return
    return inspectInstallation({
      kind: 'desktop',
      root: desktop.resources,
      executable: desktop.executable,
    })
  }
  const root = resolve(module, '../../..')
  const argv = process.argv[1]
  if (
    module !== join(root, 'dist/daemon/installation-identity.js') ||
    !argv ||
    !existsSync(argv) ||
    transient.test(root)
  )
    return
  const entry = realpathSync(argv)
  if (
    entry !== join(root, cli) &&
    !(
      purpose === 'attribution' &&
      entry === join(root, 'dist/cli/update-worker.js')
    )
  )
    return
  const parent = resolve(root, '../../..')
  const kind =
    basename(parent) === 'lib'
      ? 'npm'
      : parent.endsWith(join('install', 'global'))
        ? 'bun'
        : undefined
  if (!kind || join(parent, 'node_modules/@glows777/vela') !== root) return
  const bin = resolve(parent, kind === 'npm' ? '../bin/vela' : '../../bin/vela')
  if (!existsSync(bin) || realpathSync(bin) !== join(root, cli)) {
    throw new Error(
      `Ambiguous global Vela installation at ${root}. Repair its launcher at ${bin}.`,
    )
  }
  return inspectInstallation({
    kind,
    root,
    executable: realpathSync(process.execPath),
  })
}

export function verifyInstallation(owner: Installation): Installation {
  try {
    const actual = inspectInstallation(owner)
    if (
      actual.fingerprint !== owner.fingerprint ||
      actual.version !== owner.version ||
      actual.id !== owner.id
    ) {
      throw new Error(
        `Installation files changed (installed core ${actual.version})`,
      )
    }
    return actual
  } catch (error) {
    throw new Error(
      `Cannot verify ${owner.kind} owner ${owner.root} (core ${owner.version}): ${String(error)}. Repair the original installation or run "vela daemon transfer --confirm" from a trusted installation.`,
    )
  }
}
