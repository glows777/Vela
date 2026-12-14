import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const scripts = {
  journeys: '../.skills/verify-vela/scripts/verify-journeys.ts',
  consumer: 'consumer-smoke.ts',
  eval: 'eval/run.ts',
  verify: '../apps/desktop/scripts/verify.ts',
  quit: '../apps/desktop/scripts/quit-journey.ts',
} as const

// Direct invocations use the same supervisor as package scripts, with no
// intermediate process to swallow signals or change the exit status.
export function managedScript(scope: keyof typeof scripts) {
  const {
    VELA_TEST_ROOT: root,
    VELA_TEST_RUN_ID: id,
    VELA_TEST_PARENT: parent,
  } = process.env
  if (
    root &&
    id &&
    Number(parent) === process.ppid &&
    readFileSync(join(root, 'run.id'), 'utf8') === id
  )
    return
  const runner = join(import.meta.dir, 'test.ts')
  process.execve!(
    process.execPath,
    [
      process.execPath,
      '--no-env-file',
      runner,
      scope,
      ...process.argv.slice(2),
    ],
    process.env,
  )
}
