import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { $ } from 'bun'
import {
  all,
  checkReport,
  required,
  type Suite,
  suites,
  verifyCases,
} from './required-suites.ts'

const [action, directory] = process.argv.slice(2)
if (!directory || !isAbsolute(directory))
  throw Error('Expected an absolute private report directory')
const dir = directory
const sha = (await $`git rev-parse HEAD`.text()).trim()
if (process.env.GITHUB_SHA && sha !== process.env.GITHUB_SHA)
  throw Error('Wrong checkout')
const base = process.env.VELA_TEST_BASE
const paths = base
  ? (await $`git diff --no-renames --name-only -z ${base} HEAD`.text())
      .split('\0')
      .filter(Boolean)
  : []
const selected = required(paths)

async function run(id: Suite) {
  const spec = suites[id]
  const report = {
    sha,
    id,
    pin: null as string | null,
    actual: null as string | null,
    executed: [] as string[],
    requests: {} as Record<string, number>,
    cleanup: undefined as
      | { test: number; cleanup: number; leaks: number }
      | undefined,
    status: 'not-required',
  }
  const temp = mkdtempSync(join(tmpdir(), `required-${id}-`))
  try {
    if (!selected.includes(id)) return
    report.status = 'required-but-missing'
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: temp,
      CI: process.env.CI,
    }
    for (const key of [
      'VELA_TEST_DOCKER_IMAGE',
      'VELA_TEST_DOCKER_VOLUME_IMAGE',
    ]) {
      if (!process.env[key]) throw Error(`Missing ${key}`)
      env[key] = process.env[key]
    }
    report.actual = env.VELA_TEST_DOCKER_IMAGE!
    report.status = 'failed'
    const junit = join(temp, 'results.xml')
    const metrics = join(temp, 'metrics.json')
    const pattern = Object.values(spec.files)
      .flat()
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|')
    const child = Bun.spawn(
      [
        process.execPath,
        'run',
        'test',
        ...Object.keys(spec.files).map((file) => `./${file}`),
        '-t',
        pattern,
        `--reporter-outfile=${junit}`,
      ],
      {
        env: {
          ...env,
          VELA_TEST_METRICS: metrics,
        },
        stdout: 'inherit',
        stderr: 'inherit',
      },
    )
    const status = await child.exited
    const xml = await Bun.file(junit).text()
    const cleanup = await Bun.file(metrics).json()
    report.cleanup = cleanup
    verifyCases(id, xml, report.executed)
    if (
      status ||
      cleanup.leaks !== 0 ||
      cleanup.junitHash !== Bun.SHA256.hash(xml, 'hex')
    )
      throw Error(`Failed or unverified managed run for ${id}`)
    report.status = 'passed'
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('skipped:'))
      report.status = 'skipped'
    console.error(error)
    process.exitCode = 1
  } finally {
    rmSync(temp, { recursive: true })
    console.log(JSON.stringify(report))
    await Bun.write(join(dir, `${id}.json`), JSON.stringify(report))
  }
}

if (action === 'install') {
  mkdirSync(dir, { recursive: true })
} else if (action === 'clients') {
  // Headless external CLI drivers were retired; client integration suites are no longer required.
  mkdirSync(dir, { recursive: true })
} else if (action === 'docker') {
  await run('docker')
} else if (action === 'check') {
  for (const id of all) {
    const report = await Bun.file(join(dir, `${id}.json`)).json()
    console.log(report)
    checkReport(id, sha, selected, report)
  }
} else if (action === 'plan') console.log(selected.join(','))
else throw Error('Expected plan, install, clients, docker or check')
