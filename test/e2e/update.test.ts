import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { entry } from '../support/update-process.ts'

for (const [mode, scenario] of Object.entries({
  drafts:
    'a blocked Desktop snapshot after the idle wait leaves the original daemon accepting work',
  busy: 'drains two directories without stopping a background process or losing a late channel input',
  partial:
    'restores only the exited daemon when the second service rejects handoff',
  recovery:
    'reconciles an interrupted detached installer without repeating the install',
  rollback: 'restores a compatible original version after launch failure',
  newer: 'never rolls back across a database migration',
  'newer-live':
    'stops a live replacement without rolling back across a database migration (#954)',
  uncommitted:
    'stops a live replacement and reports accurate recovery when rollback is unavailable (#954)',
  'multi-rollback':
    'stops already-started replacements across multiple services before rollback (#954)',
  'unverified-owner':
    'refuses to kill an unverified daemon owner during restart failure (#954)',
  offline:
    'requires a configured channel connection before committing readiness and rolls back cleanly',
})) {
  test(scenario, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'v-update-')))
    try {
      const child = Bun.spawn([process.execPath, entry, mode], {
        env: { HOME: root, VELA_DIR: root, PATH: process.env.PATH },
        stderr: 'pipe',
      })
      const [code, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      expect(code, stderr).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)
}
