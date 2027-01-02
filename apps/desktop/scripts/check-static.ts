import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const desktopRoot = resolve(import.meta.dir, '..')
const tsBuildInfoDir = resolve(desktopRoot, '.cache/tsbuildinfo')
mkdirSync(tsBuildInfoDir, { recursive: true })

interface CheckCommand {
  label: string
  cmd: string[]
}

const checks: CheckCommand[] = [
  {
    label: 'tokens --check',
    cmd: [process.execPath, 'scripts/tokens.ts', '--check'],
  },
  {
    label: 'i18n --check',
    cmd: [process.execPath, '../../scripts/i18n-status.ts', '--check'],
  },
  {
    label: 'licenses --check',
    cmd: [process.execPath, '../../scripts/generate-licenses.ts', '--check'],
  },
  {
    label: 'tsc main',
    cmd: [
      process.execPath,
      'x',
      '--no-install',
      'tsc',
      '-p',
      'tsconfig.main.json',
      '--incremental',
      '--tsBuildInfoFile',
      resolve(tsBuildInfoDir, 'main.tsbuildinfo'),
    ],
  },
  {
    label: 'tsc bridge',
    cmd: [
      process.execPath,
      'x',
      '--no-install',
      'tsc',
      '-p',
      'tsconfig.bridge.json',
      '--incremental',
      '--tsBuildInfoFile',
      resolve(tsBuildInfoDir, 'bridge.tsbuildinfo'),
    ],
  },
  {
    label: 'tsc renderer',
    cmd: [
      process.execPath,
      'x',
      '--no-install',
      'tsc',
      '-p',
      'tsconfig.json',
      '--incremental',
      '--tsBuildInfoFile',
      resolve(tsBuildInfoDir, 'renderer.tsbuildinfo'),
    ],
  },
  {
    label: 'tsc tools',
    cmd: [
      process.execPath,
      'x',
      '--no-install',
      'tsc',
      '-p',
      'tsconfig.tools.json',
      '--incremental',
      '--tsBuildInfoFile',
      resolve(tsBuildInfoDir, 'tools.tsbuildinfo'),
    ],
  },
  {
    label: 'boundaries & security',
    cmd: [process.execPath, 'scripts/check.ts'],
  },
]

const results = await Promise.all(
  checks.map(async ({ label, cmd }) => {
    const proc = Bun.spawn(cmd, {
      cwd: desktopRoot,
      env: process.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { label, exitCode, stdout, stderr }
  }),
)

let failed = false
for (const result of results) {
  if (result.stdout.trim()) process.stdout.write(`${result.stdout.trimEnd()}\n`)
  if (result.stderr.trim()) process.stderr.write(`${result.stderr.trimEnd()}\n`)
  if (result.exitCode !== 0) {
    console.error(
      `check:static failed (${result.label}, exit ${result.exitCode})`,
    )
    failed = true
  }
}

if (failed) process.exit(1)
