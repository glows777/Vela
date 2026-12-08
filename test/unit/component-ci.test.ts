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

test('PR and main push filters select the affected CI workflows and each can be run manually', () => {
  const all = ['CI Core', 'CI CLI', 'CI Desktop']
  const cases: [string, string[]][] = [
    ['apps/desktop/src/main/index.ts', ['CI Desktop']],
    ['apps/cli/package.json', ['CI CLI']],
    ['packages/vela/src/cli/main.ts', ['CI CLI']],
    ['test/e2e/setup-wizard.test.ts', ['CI CLI']],
    ['packages/vela/test/unit/daemon/server.test.ts', ['CI Core']],
    ['packages/vela/src/daemon/server.ts', all],
    ['CONTRIBUTING.md', ['CI Core']],
    ['.github/actions/verify-linux-desktop/action.yml', ['CI Desktop']],
    ['bun.lock', all],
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
