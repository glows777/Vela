const image = 'test/e2e/docker-image.test.ts'

export const suites = {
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
  },
}
export type Suite = keyof typeof suites
export const all = Object.keys(suites) as Suite[]

/**
 * Paths that cannot affect the real Docker runtime or its guest/daemon integration suites.
 * Any path outside this allowlist fails closed and selects `docker`.
 */
const NON_DOCKER_PATH =
  /^(?:docs\/|examples\/|apps\/desktop\/|apps\/mobile\/|packages\/vela\/src\/cli\/|packages\/vela\/test\/|packages\/vela\/(?:README|CHANGELOG)\.md$|test\/unit\/|README\.md$|CHANGELOG\.md$|CONTRIBUTING\.md$|AGENTS\.md$|CLAUDE\.md$|LICENSE$|\.github\/(?:ISSUE_TEMPLATE\/|pull_request_template\.md$|workflows\/(?:audit|ci|ci-cli|ci-desktop|ci-docs|ci-macos|ci-offline|release|release-desktop)\.yml$|actions\/(?:setup-xvfb|verify-linux-desktop)\/))/

export function required(paths: string[]): Suite[] {
  if (!paths.length) return all
  const result = new Set<Suite>()
  for (const path of paths) {
    if (NON_DOCKER_PATH.test(path)) continue
    if (
      path.startsWith('packages/vela/src/runtime/docker/') ||
      path.startsWith('packages/vela/src/driver/execution/') ||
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
  const expected = expectedTests(id).sort()
  if (
    !Array.isArray(report.executed) ||
    JSON.stringify(report.executed.sort()) !== JSON.stringify(expected)
  )
    throw Error(`Incomplete tests for ${id}`)
}
