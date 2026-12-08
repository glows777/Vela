/** Run the unit and end-to-end suites owned by one release component. */
import { $ } from 'bun'

const component = process.argv[2]
if (component !== 'cli' && component !== 'core')
  throw new Error('Expected cli or core')
const cliE2E = /^(?:cli|commands|tui(?:-.*)?|.*setup(?:-.*)?)\.test\.ts$/
const files = []
for (const path of (
  await $`git ls-files -z --cached --others --exclude-standard -- '*.test.ts'`.text()
).split('\0')) {
  if (
    !/^(?:packages\/[^/]+\/test|test\/(?:unit|e2e)|scripts\/eval)\//.test(path)
  )
    continue
  if (path === 'test/unit/desktop-drafts.test.ts') continue
  const isCli =
    path.startsWith('packages/vela/test/unit/cli/') ||
    (path.startsWith('test/e2e/') &&
      cliE2E.test(path.slice('test/e2e/'.length)))
  if (isCli === (component === 'cli')) files.push(`./${path}`)
}
if (!files.length) throw new Error(`No tests found for ${component}`)
const tests = Bun.spawn([process.execPath, 'test', '--isolate', ...files], {
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
})
process.exitCode = await tests.exited
