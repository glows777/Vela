import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const desktopRoot = resolve(import.meta.dir, '..')
const moduleDir = resolve(desktopRoot, 'native/screen-host')
const outDir = resolve(moduleDir, 'bin')
const outPath = resolve(outDir, 'vela-screen-host')
const desktopPkg = JSON.parse(
  readFileSync(resolve(desktopRoot, 'package.json'), 'utf8'),
) as { version: string }
const versionFlag = `-X github.com/glows777/vela/apps/desktop/native/screen-host/internal/host.Version=${desktopPkg.version}`

if (process.platform !== 'darwin') {
  console.log(
    `Skipping vela-screen-host build on ${process.platform} (macOS-only native binary).`,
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

if (!goArch) {
  throw new Error(
    `Unsupported macOS GOARCH "${String(rawArch)}"; expected arm64 or amd64.`,
  )
}

mkdirSync(outDir, { recursive: true })

const result = spawnSync(
  'go',
  [
    'build',
    '-trimpath',
    `-ldflags=-s -w ${versionFlag}`,
    '-o',
    outPath,
    './cmd/vela-screen-host',
  ],
  {
    cwd: moduleDir,
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: 'darwin',
      GOARCH: goArch,
    },
    stdio: 'inherit',
  },
)

if (result.error) {
  throw new Error(
    `Failed to invoke Go toolchain for vela-screen-host: ${result.error.message}`,
  )
}
if (result.status !== 0) {
  throw new Error(
    `vela-screen-host Go build failed with exit code ${String(result.status)}`,
  )
}
if (!existsSync(outPath)) {
  throw new Error(`Expected built binary at ${outPath}, but file is missing`)
}

chmodSync(outPath, 0o755)
console.log(`Built ${outPath} (darwin/${goArch}, CGO_ENABLED=0)`)
