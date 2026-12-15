const installed = 'test/e2e/installed-drivers.test.ts'
const codex = 'packages/vela/test/unit/runtime/codex/installed.test.ts'
const image = 'test/e2e/docker-image.test.ts'

export const suites = {
  codex: {
    version: '0.177.4',
    files: {
      [codex]: [
        'installed App Server probes without inference, persists, forks at an earlier turn and resumes cold',
        'installed Codex honors trusted workspace, approval policy, network and tmp restrictions and confirms mode changes',
        'installed native Codex probes and opens with no account or configuration',
        'installed Codex isolates permission lookup from WebSocket prewarm and required MCP servers',
      ],
    },
    requests: {
      'codex-discovery': 0,
      'codex-turns': 15,
      'codex-restoration': 18,
      'codex-lookup': 0,
      'codex-policy': 0,
      'codex-native': 0,
    },
  },
  claude: {
    version: '2.1.346',
    files: { [installed]: ['installed claude probes, streams and resumes'] },
    requests: { 'claude-probe': 0, 'claude-turns': 2 },
  },
  pi: {
    version: '1.10.0',
    files: {
      [installed]: ['installed pi probes, streams and resumes'],
      'test/e2e/external-driver-regressions.test.ts': [
        'real pi CLI fork before first user entry produces an unflushed path accepted by verifyPiFile and reopenable',
      ],
    },
    requests: { 'pi-probe': 0, 'pi-turns': 2, 'pi-fork': 0 },
  },
  docker: {
    files: {
      [image]: [
        'runs the built adapter, survives reopen and isolates environments',
        'managed worktree keeps its Git admin pointers and private copy across container recreation',
        'managed worktree RPCs inspect a Docker checkout on demand and preserve its environment',
        'SDK owner env reaches guest commands and a changed host value refuses reuse',
        'removing a stopped sandbox after exec disconnects interrupts its job without a failure wake',
        'the installed adapter starts credential mediation and offers only a guest placeholder',
        'the installed restricted adapter mediates allowed HTTPS, denies unlisted destinations and survives reopen',
        'restricted mode refuses an existing off container without changing it',
        'credential setup failure does not start an owned container',
        'the host owner can edit a file created in the isolated workspace',
        'a failed Docker client call identifies the attempted local socket',
        'a callback error after command exit returns the readable spill file',
        'failed preflight preserves an existing container and its prior running state',
        'failed preflight removes a newly created owned container',
        'rejecting an image volume removes only the new container and its anonymous volume',
      ],
      'test/e2e/environment-skills.test.ts': [
        'Docker SDK lists and expands trusted workspace skills alongside allowlisted owner bundles',
      ],
      'test/e2e/owner-environment-restart.test.ts': [
        'daemon replaces only the selected Docker instance and preserves its workspace',
      ],
    },
    requests: {},
  },
}
export type Suite = keyof typeof suites
export const all = Object.keys(suites) as Suite[]

export function required(paths: string[]): Suite[] {
  if (!paths.length) return all
  const result = new Set<Suite>()
  for (const path of paths) {
    if (/^(?:docs\/|README\.md$|CHANGELOG\.md$|LICENSE$)/.test(path)) continue
    const external = 'packages/vela/src/driver/external/'
    if (
      path.startsWith(`${external}codex/`) ||
      path === codex ||
      path === 'packages/vela/test/unit/runtime/codex/peer.test.ts'
    )
      result.add('codex')
    else if (
      path.startsWith(`${external}claude/`) ||
      path === 'scripts/claude-history.ts' ||
      path === 'packages/vela/test/unit/runtime/claude-native.test.ts'
    )
      result.add('claude')
    else if (
      path.startsWith('packages/vela/pi/') ||
      /^packages\/vela\/src\/driver\/external\/pi(?:-file|-wire)?\.ts$/.test(
        path,
      )
    )
      result.add('pi')
    else if (
      path.startsWith('packages/vela/src/runtime/docker/') ||
      Object.hasOwn(suites.docker.files, path)
    )
      result.add('docker')
    else return all
  }
  return all.filter((s) => result.has(s))
}

function expectedTests(suite: Suite) {
  return Object.entries(suites[suite].files).flatMap(([file, names]) =>
    names.map((name) => `${file} / ${name}`),
  )
}

export function verifyCases(
  suite: Suite,
  xml: string,
  executed: string[] = [],
) {
  const root = Bun.XML.parse(xml, { compact: false })
  if (root.name !== 'testsuites' || root.attributes.failures !== '0')
    throw Error('Invalid or failed JUnit report')
  const expected = new Set(expectedTests(suite))
  const skipped: string[] = []
  function visit(node: Bun.XML.Node) {
    if (node.name === 'testcase') {
      const { file, name, assertions } = node.attributes
      const key = `${file} / ${name}`
      if (expected.delete(key)) {
        if (
          node.children.some(
            (child) =>
              typeof child !== 'string' &&
              'name' in child &&
              child.name === 'skipped',
          )
        ) {
          skipped.push(key)
          return
        }
        if (node.children.some((child) => typeof child !== 'string'))
          throw Error(`Failed test: ${key}`)
        if (!(Number(assertions) > 0)) throw Error(`Missing assertions: ${key}`)
        executed.push(key)
      }
    } else
      for (const child of node.children)
        if (typeof child !== 'string' && 'name' in child) visit(child)
  }
  visit(root)
  if (skipped.length) throw Error(`skipped: ${skipped.join(', ')}`)
  if (expected.size) throw Error(`Missing tests: ${[...expected].join(', ')}`)
  return executed
}

export function verifyRequests(suite: Suite, input: string) {
  const remaining = new Map(Object.entries(suites[suite].requests))
  const counts: Record<string, number> = {}
  for (const line of input.trim().split('\n')) {
    const { test, count } = JSON.parse(line)
    if (!remaining.has(test) || count !== remaining.get(test))
      throw Error(`Unexpected request count: ${line}`)
    remaining.delete(test)
    counts[test] = count
  }
  if (remaining.size)
    throw Error(`Missing request counts: ${[...remaining.keys()]}`)
  return counts
}

export function matchesVersion(id: Exclude<Suite, 'docker'>, actual: string) {
  const pin = suites[id].version
  return (
    actual ===
    (id === 'codex'
      ? `codex-cli ${pin}`
      : id === 'claude'
        ? `${pin} (Claude Code)`
        : pin)
  )
}

export function checkReport(
  id: Suite,
  sha: string,
  selected: Suite[],
  report: {
    id: string
    sha: string
    pin: string | null
    actual: string
    cleanup: { test: number; cleanup: number; leaks: number }
    status: string
    requests: Record<string, number>
    executed: string[]
  },
) {
  if (
    report.id !== id ||
    report.sha !== sha ||
    report.status !== (selected.includes(id) ? 'passed' : 'not-required')
  )
    throw Error(`Invalid report for ${id}`)
  if (!selected.includes(id)) return
  if (
    !report.actual ||
    report.cleanup?.leaks !== 0 ||
    !(report.cleanup.test > 0) ||
    !(report.cleanup.cleanup >= 0)
  )
    throw Error(`Missing or leaking managed run for ${id}`)
  if (
    id !== 'docker' &&
    (report.pin !== suites[id].version || !matchesVersion(id, report.actual))
  )
    throw Error(`Wrong ${id} version`)
  const expected = expectedTests(id).sort()
  if (
    !Array.isArray(report.executed) ||
    JSON.stringify(report.executed.sort()) !== JSON.stringify(expected)
  )
    throw Error(`Incomplete tests for ${id}`)
  if (id !== 'docker')
    verifyRequests(
      id,
      Object.entries(report.requests)
        .map(([test, count]) => JSON.stringify({ test, count }))
        .join('\n'),
    )
}
