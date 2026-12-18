import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { $ } from 'bun'
import { clientEnv } from '../test/support/loopback.ts'
import {
  all,
  checkReport,
  matchesVersion,
  required,
  type Suite,
  suites,
  verifyCases,
  verifyRequests,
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
const clients = {
  codex: ['@openai/codex', 'vendor/x86_64-unknown-linux-musl/bin/codex'],
  claude: ['@anthropic-ai/claude-code-linux-x64', 'claude'],
  pi: ['@earendil-works/pi-coding-agent', 'dist/bundle/cli.js'],
} as const

const clientRoot = process.env.VELA_REQUIRED_CLIENTS_DIR ?? dir

async function provision() {
  mkdirSync(dir, { recursive: true })
  mkdirSync(clientRoot, { recursive: true })
  const targets = selected.filter(
    (id): id is Exclude<Suite, 'docker'> => id !== 'docker',
  )
  await Promise.all(
    targets.map(async (id) => {
      const [pkg, bin] = clients[id]
      const version = suites[id].version + (id === 'codex' ? '-linux-x64' : '')
      const prefix = join(clientRoot, id)
      const binPath = join(prefix, 'node_modules', pkg, bin)
      if (existsSync(binPath)) {
        const probe = Bun.spawnSync([binPath, '--version'], {
          cwd: prefix,
          env: clientEnv(prefix),
          timeout: 15_000,
        })
        if (
          probe.success &&
          matchesVersion(id, probe.stdout.toString().trim())
        ) {
          console.log(`Reusing cached ${id} (${suites[id].version})`)
          return
        }
        rmSync(prefix, { recursive: true, force: true })
      }
      mkdirSync(prefix, { recursive: true })
      const child = Bun.spawn(
        [
          'npm',
          'install',
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--prefix',
          prefix,
          `${pkg}@${version}`,
        ],
        {
          cwd: prefix,
          env: { HOME: prefix, PATH: process.env.PATH },
          stdout: 'inherit',
          stderr: 'inherit',
        },
      )
      if (await child.exited) {
        console.error(`Failed to install ${pkg}@${version}`)
        process.exitCode = 1
      }
    }),
  )
}

async function run(id: Suite) {
  const spec = suites[id]
  const pin = 'version' in spec ? spec.version : null
  const report = {
    sha,
    id,
    pin,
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
    if (id === 'docker') {
      for (const key of [
        'VELA_TEST_DOCKER_IMAGE',
        'VELA_TEST_DOCKER_VOLUME_IMAGE',
      ]) {
        if (!process.env[key]) throw Error(`Missing ${key}`)
        env[key] = process.env[key]
      }
      report.actual = env.VELA_TEST_DOCKER_IMAGE!
    } else {
      const key = `VELA_TEST_${id.toUpperCase()}`
      const [pkg, bin] = clients[id]
      const path =
        process.env[key] ?? join(clientRoot, id, 'node_modules', pkg, bin)
      if (!isAbsolute(path) || !existsSync(path))
        throw Error(`Missing ${key}: ${path}`)
      env[key] = path
      report.status = 'failed'
      const version = Bun.spawnSync([path, '--version'], {
        cwd: temp,
        env: clientEnv(temp),
        timeout: 15000,
      })
      report.actual = version.stdout.toString().trim()
      if (!version.success || !matchesVersion(id, report.actual))
        throw Error(`Expected ${id} ${pin}, got ${report.actual}`)
    }
    report.status = 'failed'
    const junit = join(temp, 'results.xml')
    const metrics = join(temp, 'metrics.json')
    const requests = join(temp, 'requests.jsonl')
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
          VELA_TEST_REQUESTS: requests,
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
    if (id !== 'docker')
      report.requests = verifyRequests(id, await Bun.file(requests).text())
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

if (action === 'install') await provision()
else if (action === 'clients') {
  await Promise.all(all.filter((id) => id !== 'docker').map((id) => run(id)))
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
