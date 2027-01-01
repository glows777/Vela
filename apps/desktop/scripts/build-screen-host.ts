import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs'
import { resolve } from 'node:path'

const desktopRoot = resolve(import.meta.dir, '..')
const hostModuleDir = resolve(desktopRoot, 'native/screen-host')
const hostOutDir = resolve(hostModuleDir, 'bin')
const hostOutPath = resolve(hostOutDir, 'vela-screen-host')

const controlModuleDir = resolve(desktopRoot, 'native/screen-control')
const controlOutDir = resolve(controlModuleDir, 'bin')
const controlOutPath = resolve(controlOutDir, 'vela-screen-control')

const desktopPkg = JSON.parse(
  readFileSync(resolve(desktopRoot, 'package.json'), 'utf8'),
) as { version: string }
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
if (
  typeof desktopPkg.version !== 'string' ||
  !SEMVER_RE.test(desktopPkg.version)
) {
  throw new Error(
    `Invalid semver version in apps/desktop/package.json: "${String(desktopPkg.version)}"`,
  )
}
const versionFlag = `-X github.com/glows777/vela/apps/desktop/native/screen-host/internal/host.Version=${desktopPkg.version}`

if (process.platform !== 'darwin') {
  console.log(
    `Skipping vela-screen-host & vela-screen-control build on ${process.platform} (macOS-only native binaries).`,
  )
  process.exit(0)
}

const archArgIdx = process.argv.indexOf('--arch')
const rawArch =
  archArgIdx >= 0
    ? process.argv[archArgIdx + 1]
    : (process.env.GOARCH ?? process.arch)
const goArch =
  rawArch === 'x64' || rawArch === 'amd64'
    ? 'amd64'
    : rawArch === 'arm64'
      ? 'arm64'
      : null
const swiftArch =
  goArch === 'amd64' ? 'x86_64' : goArch === 'arm64' ? 'arm64' : null

if (!goArch || !swiftArch) {
  throw new Error(
    `Unsupported macOS arch "${String(rawArch)}"; expected arm64 or amd64/x64.`,
  )
}

// 1. Build Go `vela-screen-host` (CGO_ENABLED=0)
mkdirSync(hostOutDir, { recursive: true })
const goResult = spawnSync(
  'go',
  [
    'build',
    '-trimpath',
    `-ldflags=-s -w ${versionFlag}`,
    '-o',
    hostOutPath,
    './cmd/vela-screen-host',
  ],
  {
    cwd: hostModuleDir,
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: 'darwin',
      GOARCH: goArch,
    },
    stdio: 'inherit',
  },
)

if (goResult.error) {
  throw new Error(
    `Failed to invoke Go toolchain for vela-screen-host: ${goResult.error.message}`,
  )
}
if (goResult.status !== 0) {
  throw new Error(
    `vela-screen-host Go build failed with exit code ${String(goResult.status)}`,
  )
}
if (!existsSync(hostOutPath)) {
  throw new Error(
    `Expected built binary at ${hostOutPath}, but file is missing`,
  )
}

chmodSync(hostOutPath, 0o755)
console.log(`Built ${hostOutPath} (darwin/${goArch}, CGO_ENABLED=0)`)

// 2. Build Swift `vela-screen-control` (release, zero external SPM deps)
const swiftVersionMacro = `-DVELA_SCREEN_CONTROL_VERSION="${desktopPkg.version}"`
const swiftBuildArgs = [
  'build',
  '-c',
  'release',
  '--arch',
  swiftArch,
  '-Xcc',
  swiftVersionMacro,
]
const swiftResult = spawnSync('swift', swiftBuildArgs, {
  cwd: controlModuleDir,
  env: process.env,
  stdio: 'inherit',
})

if (swiftResult.error) {
  throw new Error(
    `Failed to invoke Swift toolchain for vela-screen-control: ${swiftResult.error.message}`,
  )
}
if (swiftResult.status !== 0) {
  throw new Error(
    `vela-screen-control Swift build failed with exit code ${String(swiftResult.status)}`,
  )
}

const binPathResult = spawnSync(
  'swift',
  ['build', '-c', 'release', '--arch', swiftArch, '--show-bin-path'],
  {
    cwd: controlModuleDir,
    env: process.env,
    encoding: 'utf8',
  },
)
if (binPathResult.error || binPathResult.status !== 0) {
  throw new Error(
    `Failed to locate built vela-screen-control binary path: ${binPathResult.stderr || binPathResult.error?.message || String(binPathResult.status)}`,
  )
}

const builtControlPath = resolve(
  binPathResult.stdout.trim(),
  'vela-screen-control',
)
if (!existsSync(builtControlPath)) {
  throw new Error(
    `Expected built Swift binary at ${builtControlPath}, but file is missing`,
  )
}

mkdirSync(controlOutDir, { recursive: true })
copyFileSync(builtControlPath, controlOutPath)
chmodSync(controlOutPath, 0o755)
console.log(`Built ${controlOutPath} (darwin/${swiftArch}, release)`)
