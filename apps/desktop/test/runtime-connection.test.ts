import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

test.skipIf(process.platform === 'win32')(
  'createManagedDaemonClient hydrates bare GUI PATH via login shell before connectRuntime (#1069)',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-gui-path-connect-'))
    const mockShell = join(dir, 'login-shell.sh')
    writeFileSync(
      mockShell,
      '#!/bin/sh\ncat >/dev/null\nprintf "__VELA_PATH_START__/opt/homebrew/bin:/Users/fixture/.bun/bin:/usr/bin:/bin__VELA_PATH_END__"\n',
    )
    chmodSync(mockShell, 0o755)
    const fixture = join(
      import.meta.dir,
      'fixtures/runtime-connection-hardening.ts',
    )
    try {
      const result = await $`${process.execPath} ${fixture}`
        .env({
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: dir,
          SHELL: mockShell,
        })
        .json()
      expect(result.ok).toBe(true)
      const parts = String(result.firstHostPath ?? '').split(':')
      expect(parts.indexOf('/opt/homebrew/bin')).toBe(0)
      expect(parts.indexOf('/Users/fixture/.bun/bin')).toBeLessThan(
        parts.indexOf('/usr/bin'),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'daemon.ts hydrates bare GUI PATH before snapshotting hostEnv and skips probe for non-bare PATH (#1090)',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-daemon-path-'))
    const probeMarker = join(dir, 'shell-probed')
    const mockShell = join(dir, 'login-shell.sh')
    writeFileSync(
      mockShell,
      `#!/bin/sh\ncat >/dev/null\n[ -z "\${ELECTRON_RUN_AS_NODE:-}" ] || exit 1\ntouch "${probeMarker}"\nprintf "__VELA_PATH_START__/opt/homebrew/bin:/Users/fixture/.bun/bin:/usr/bin:/bin__VELA_PATH_END__"\n`,
    )
    chmodSync(mockShell, 0o755)
    const fixture = join(import.meta.dir, 'fixtures/daemon-startup-path.ts')
    try {
      // 1. Bare POSIX GUI PATH -> daemon.ts hydrates process.env.PATH & hostEnv.PATH before startDaemonServer.
      const bareResult =
        await $`${process.execPath} ${fixture} --agent-dir ${dir}`
          .env({
            PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
            HOME: dir,
            SHELL: mockShell,
            ELECTRON_RUN_AS_NODE: '1',
          })
          .json()
      expect(await Bun.file(probeMarker).exists()).toBe(true)
      expect(bareResult.hasElectronRunAsNode).toBe(false)
      expect(bareResult.hostEnvPath).toBe(bareResult.processEnvPath)
      const parts = String(bareResult.hostEnvPath ?? '').split(':')
      expect(parts.indexOf('/opt/homebrew/bin')).toBe(0)
      expect(parts.indexOf('/Users/fixture/.bun/bin')).toBe(1)
      expect(parts.indexOf('/Users/fixture/.bun/bin')).toBeLessThan(
        parts.indexOf('/usr/bin'),
      )

      // 2. Non-bare terminal/test PATH -> 0ms no-op (no login-shell spawn, no mutation).
      rmSync(probeMarker, { force: true })
      const terminalPath = '/custom/terminal/bin:/usr/bin:/bin'
      const nonBareResult =
        await $`${process.execPath} ${fixture} --agent-dir ${dir}`
          .env({
            PATH: terminalPath,
            HOME: dir,
            SHELL: mockShell,
          })
          .json()
      expect(nonBareResult.hostEnvPath).toBe(terminalPath)
      expect(nonBareResult.processEnvPath).toBe(terminalPath)
      expect(await Bun.file(probeMarker).exists()).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
