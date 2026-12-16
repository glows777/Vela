import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $ } from 'bun'

test('Desktop startup and reconnect keep a compatible daemon and recover its messages', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-desktop-ipc-'))
  const fixture = join(import.meta.dir, 'fixtures/runtime-connection.ts')
  try {
    const result = await $`${process.execPath} ${fixture}`
      .env({ PATH: process.env.PATH, HOME: agentDir, VELA_DIR: agentDir })
      .json()
    expect(result.reconnected).toBe(true)
    expect(result.messages).toContain('Saved reply')
    expect(result.running).toEqual(result.original)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('Desktop reconnect ignores stale onDisconnect, backs off in background, and cancels on restart/dispose (#941)', async () => {
  const fixture = join(
    import.meta.dir,
    'fixtures/runtime-connection-hardening.ts',
  )
  const result = await $`${process.execPath} ${fixture}`
    .env({ PATH: process.env.PATH })
    .json()
  expect(result.ok).toBe(true)
})
