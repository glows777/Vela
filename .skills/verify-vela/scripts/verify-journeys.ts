// Runs every offline journey script through vela-verify.sh exec, the isolated environment the scripts
// expect: own HOME, VELA_DIR, cwd, mock model and no network credentials. github-setup-journey.ts needs
// a package registry and stays out (run it by hand: see journeys.md).
//
//   bun run verify:journeys
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { managedScript } from '../../../scripts/managed-script.ts'

managedScript('journeys')
const HERE = import.meta.dir
const REPO = join(HERE, '../../..')
const HELPER = join(HERE, 'vela-verify.sh')
const RUN = `journeys-${process.pid}`
const EVIDENCE = join(process.env.VELA_EVIDENCE_ROOT!, RUN)
const SKIP = new Set([
  'github-setup-journey.ts',
  'verify-journeys.ts',
  'workspace.ts',
])

// Start the slowest real-clock journey (`lark-journeys.ts`) first so shorter scripts
// finish inside its wait window rather than adding to total wall time.
const scripts = readdirSync(HERE)
  .filter((name) => name.endsWith('.ts') && !SKIP.has(name))
  .sort()
const queue = [...scripts].sort((a, b) =>
  a === 'lark-journeys.ts'
    ? -1
    : b === 'lark-journeys.ts'
      ? 1
      : a.localeCompare(b),
)
const indexByScript = new Map(scripts.map((s, i) => [s, i]))

const MAX_CONCURRENCY = 4
const failures: string[] = []
const results = new Array<{
  script: string
  ok: boolean
  seconds: string
  tail: string
}>(scripts.length)

let nextIndex = 0
async function worker() {
  while (true) {
    const pos = nextIndex++
    if (pos >= queue.length) return
    const script = queue[pos]!
    const idx = indexByScript.get(script)!
    const name = script.replace(/\.ts$/, '')
    const scriptRun = `${RUN}-${name}`
    const scriptEvidence = join(process.env.VELA_EVIDENCE_ROOT!, scriptRun)
    const started = Date.now()
    let ok = false
    let tail = ''
    try {
      const proc = Bun.spawn(
        ['bash', HELPER, 'exec', scriptRun, name, 'bun', join(HERE, script)],
        {
          cwd: REPO,
          env: process.env,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          signal: AbortSignal.timeout(300_000),
        },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (code === 0) {
        ok = true
      } else {
        const captured = ['stdout', 'stderr'].map((stream) => {
          const file = join(scriptEvidence, `${name}.${stream}`)
          return existsSync(file) ? readFileSync(file, 'utf8') : ''
        })
        tail = [...captured, stderr, stdout]
          .map((text) => text.trim())
          .filter(Boolean)
          .join('\n')
          .split('\n')
          .slice(-40)
          .join('\n')
      }
    } finally {
      const cleanup = Bun.spawnSync(['bash', HELPER, 'cleanup', scriptRun], {
        cwd: REPO,
        stdout: 'ignore',
        stderr: 'inherit',
      })
      if (!cleanup.success) {
        ok = false
        tail = `${tail}\ncleanup failed for ${scriptRun}`.trim()
      }
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    results[idx] = { script, ok, seconds, tail }
  }
}

await Promise.all(
  Array.from({ length: Math.min(MAX_CONCURRENCY, scripts.length) }, () =>
    worker(),
  ),
)

for (const result of results) {
  if (result.ok) {
    console.log(`PASS ${result.script} (${result.seconds}s)`)
  } else {
    failures.push(result.script)
    console.error(`FAIL ${result.script} (${result.seconds}s)`)
    if (result.tail) console.error(result.tail)
  }
}

if (!EVIDENCE.startsWith(`${process.env.VELA_TEST_ROOT}/`))
  console.log(`Evidence: ${EVIDENCE}`)

if (failures.length) {
  console.error(
    `\n${failures.length} journey script(s) failed: ${failures.join(', ')}`,
  )
  process.exit(1)
}
console.log(`\nAll ${scripts.length} offline journey scripts passed.`)
