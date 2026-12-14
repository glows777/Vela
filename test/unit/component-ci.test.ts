import { expect, test } from 'bun:test'
import { parse } from 'yaml'

const workflows = await Promise.all(
  ['ci', 'ci-cli', 'ci-desktop'].map(async (file) =>
    parse(
      await Bun.file(
        new URL(`../../.github/workflows/${file}.yml`, import.meta.url),
      ).text(),
    ),
  ),
)

test('every main push runs the full offline command and PRs select it by runner paths', async () => {
  const workflow = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-offline.yml', import.meta.url),
    ).text(),
  )
  expect(workflow.on.push).toEqual({ branches: ['main'] })
  const selected = (path: string) =>
    workflow.on.pull_request.paths.some((pattern: string) =>
      new Bun.Glob(pattern).match(path),
    )
  expect(selected('scripts/test.ts')).toBe(true)
  expect(selected('README.md')).toBe(false)
  const job = workflow.jobs.offline
  expect(job['runs-on']).toStartWith('ubuntu-')
  for (const workflow of workflows) {
    const mac =
      workflow.jobs['macos-runner'] ?? workflow.jobs['desktop-package']
    expect(mac['runs-on']).toStartWith('macos-')
  }
  const run = job.steps.map((step: { run?: string }) => step.run).join('\n')
  expect(run).toMatch(/\bbun run test$/m)
  expect(run).toContain('-lt 180000')
})

test('PR and main push filters select the affected CI workflows and each can be run manually', () => {
  const all = ['CI Core', 'CI CLI', 'CI Desktop']
  const cases: [string, string[]][] = [
    ['apps/desktop/src/main/index.ts', ['CI Desktop']],
    ['docs/cli.md', ['CI CLI']],
    ['packages/vela/src/cli/main.ts', ['CI CLI']],
    ['test/e2e/setup-wizard.test.ts', ['CI CLI']],
    ['packages/vela/test/unit/daemon/server.test.ts', ['CI Core']],
    ['packages/vela/src/daemon/server.ts', all],
    ['CONTRIBUTING.md', ['CI Core']],
    ['.github/actions/verify-linux-desktop/action.yml', ['CI Desktop']],
    ['bun.lock', all],
    ['bunfig.toml', all],
    ['scripts/test.ts', all],
    ['scripts/test-args.ts', all],
    ['scripts/managed-script.ts', all],
    ['test/unit/desktop-drafts.test.ts', ['CI Desktop']],
    ['apps/desktop/test/macos-update.test.ts', ['CI Desktop']],
  ]
  for (const workflow of workflows)
    expect(workflow.on).toHaveProperty('workflow_dispatch')
  for (const event of ['pull_request', 'push']) {
    for (const [path, expected] of cases) {
      const selected = workflows.filter((workflow) => {
        let matches = false
        for (const pattern of workflow.on[event].paths as string[]) {
          const exclude = pattern.startsWith('!')
          if (new Bun.Glob(exclude ? pattern.slice(1) : pattern).match(path))
            matches = !exclude
        }
        return matches
      })
      expect(selected.map((workflow) => workflow.name)).toEqual(expected)
    }
  }
})
