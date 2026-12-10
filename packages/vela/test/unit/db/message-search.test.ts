import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(
  new URL('../../../../../test/fixtures/message-search.mjs', import.meta.url),
)

for (const runner of [process.execPath, 'node']) {
  test(`v3 migration and literal message search with ${runner}`, () => {
    expect(execFileSync(runner, [fixture], { encoding: 'utf8' })).toContain(
      'assertions passed',
    )
  })
}
