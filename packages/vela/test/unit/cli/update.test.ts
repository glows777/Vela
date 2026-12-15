import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startTui, stopTuis } from '../../../../../test/support/terminal.ts'
import { createTestVela, tempDir } from '../../../../../test/support/vela.ts'
import { parseArgs } from '../../../src/cli/setup.ts'
import { runUpdateCommand } from '../../../src/cli/update.ts'
import type { UpdateBindings } from '../../../src/cli/update-bindings.ts'
import { newer } from '../../../src/cli/update-install.ts'

test('only the two exact update forms bypass prompts', () => {
  expect(parseArgs(['update']).update).toBe('install')
  expect(parseArgs(['update', '--check']).update).toBe('check')
  for (const args of [
    ['update', 'docs'],
    ['update the README'],
    ['-p', 'update'],
    ['update', '--mode', 'json'],
    ['/update'],
    [],
  ]) {
    expect(parseArgs(args).update).toBeUndefined()
  }
  expect(parseArgs(['--mode', 'json', 'update']).messages).toEqual(['update'])
  expect(() => parseArgs(['update', '--check', 'extra'])).toThrow(
    'Unknown option',
  )
  expect(newer('1.10.0', '1.9.9')).toBe(true)
  expect(newer('1.9.9', '1.10.0')).toBe(false)
  expect(() => newer('latest', '1.9.9')).toThrow('stable')
})

test('check and source instructions work with an unreachable daemon and no agent directory', async () => {
  const home = tempDir()
  try {
    const agent = join(home.path, 'agent')
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, '../../../src/cli/main.ts'),
        'update',
        '--check',
      ],
      {
        cwd: home.path,
        env: {
          PATH: process.env.PATH,
          HOME: home.path,
          VELA_DIR: agent,
          VELA_TEST_ROOT: home.path,
          VELA_DAEMON_SOCKET: join(home.path, 'missing.sock'),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, out, err] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ])
    expect(code, err).toBe(0)
    expect(out).toContain('Source')
    expect(existsSync(agent)).toBe(false)
  } finally {
    home.cleanup()
  }
}, 20000)

test('only editor submissions can invoke the local TUI update flow', async () => {
  const t = createTestVela()
  try {
    expect(await t.dispatch('/update')).toBe(false)
    const tui = await startTui(t)
    await tui.started
    tui.submit('/update')
    await tui.until('Update and rebuild')
    tui.terminal.type('unsent draft')
    await tui.until('unsent draft')
    expect(t.eventsIn('tui').some((e) => e.type === 'run_started')).toBe(false)
  } finally {
    await stopTuis()
    await t.cleanup()
  }
})

test.skipIf(process.platform === 'win32')(
  'bundled check uses the headless entry and update delegates one GUI confirmation',
  async () => {
    const home = tempDir()
    try {
      const executable = join(home.path, 'Vela')
      const log = join(home.path, 'calls')
      writeFileSync(
        executable,
        `#!/bin/sh
printf '%s|%s|%s\\n' "$ELECTRON_RUN_AS_NODE" "$1" "$2" >> "$(dirname "$0")/calls"
echo '{"version":"2.0.0","target":"2.1.0"}'
`,
        { mode: 0o755 },
      )
      const unexpected = (): never => {
        throw new Error('Standalone update invoked')
      }
      const api: UpdateBindings = {
        currentDesktopInstallation: () => ({
          executable,
          root: home.path,
          daemon: join(home.path, 'daemon.mjs'),
          cli: join(home.path, 'cli.mjs'),
          resources: home.path,
          version: '2.0.0',
          coreVersion: '1.0.0',
        }),
        currentInstallation: unexpected,
        runUpdate: unexpected,
        installationUpdateHooks: unexpected,
        cancelUpdate: unexpected,
        readUpdate: () => ({
          id: '1',
          installationId: home.path,
          candidateId: 'confirmed-release',
          targetVersion: '2.1.0',
          phase: 'failed',
          message: 'restart failed',
          installed: '1.0.1',
          running: [],
          intervention: 'repair the service',
        }),
      }
      const lines: string[] = []
      const ui = { print: (s: string) => lines.push(s), confirm: unexpected }
      await runUpdateCommand(ui, true, undefined, api)
      expect(lines.join(' ')).toContain('restart failed')
      expect(lines.join(' ')).toContain('Target: 2.1.0')
      const first = `1|${join(home.path, 'desktop-update.mjs')}|--check\n`
      expect(readFileSync(log, 'utf8')).toBe(first)
      await runUpdateCommand(ui, false, undefined, api)
      for (let i = 0; i < 200 && readFileSync(log, 'utf8') === first; i++)
        await Bun.sleep(10)
      expect(readFileSync(log, 'utf8')).toBe(
        `${first}|--vela-desktop-update|\n`,
      )
    } finally {
      home.cleanup()
    }
  },
)

test.skipIf(process.platform === 'win32')(
  'bundled Desktop RC checks compare prerelease versions on the same channel',
  async () => {
    const home = tempDir()
    const savedEnv = {
      CI: process.env.CI,
      VELA_SKIP_VERSION_CHECK: process.env.VELA_SKIP_VERSION_CHECK,
      VELA_OFFLINE: process.env.VELA_OFFLINE,
    }
    delete process.env.CI
    delete process.env.VELA_SKIP_VERSION_CHECK
    delete process.env.VELA_OFFLINE
    try {
      const executable = join(home.path, 'Vela')
      const unexpected = (): never => {
        throw new Error('Standalone update invoked')
      }
      const makeApi = (version: string): UpdateBindings => ({
        currentDesktopInstallation: () => ({
          executable,
          root: home.path,
          daemon: join(home.path, 'daemon.mjs'),
          cli: join(home.path, 'cli.mjs'),
          resources: home.path,
          version,
          coreVersion: '0.13.0-rc.1',
        }),
        currentInstallation: unexpected,
        runUpdate: unexpected,
        installationUpdateHooks: unexpected,
        cancelUpdate: unexpected,
        readUpdate: () => undefined,
      })
      const writeWorker = (payload: Record<string, unknown>) =>
        writeFileSync(
          executable,
          `#!/bin/sh\necho '${JSON.stringify(payload)}'\n`,
          { mode: 0o755 },
        )

      // 1. Up-to-date RC: worker omits target when no newer RC exists
      writeWorker({ version: '0.13.0-rc.2' })
      const upToDateLines: string[] = []
      const upToDateCode = await runUpdateCommand(
        { print: (s) => upToDateLines.push(s), confirm: unexpected },
        true,
        undefined,
        makeApi('0.13.0-rc.2'),
      )
      expect(upToDateCode).toBe(0)
      expect(upToDateLines).toContain('Target: 0.13.0-rc.2')
      expect(upToDateLines).toContain('Installation is up to date.')

      // 2. Newer RC target (including multi-digit rc.10 > rc.2) for both --check and autoDir
      writeWorker({ version: '0.13.0-rc.2', target: '0.13.0-rc.10' })
      const availableLines: string[] = []
      const checkCode = await runUpdateCommand(
        { print: (s) => availableLines.push(s), confirm: unexpected },
        true,
        undefined,
        makeApi('0.13.0-rc.2'),
      )
      expect(checkCode).toBe(0)
      expect(availableLines).toContain('Target: 0.13.0-rc.10')
      expect(availableLines).not.toContain('Installation is up to date.')

      const autoLines: string[] = []
      const autoCode = await runUpdateCommand(
        { print: (s) => autoLines.push(s), confirm: unexpected },
        true,
        home.path,
        makeApi('0.13.0-rc.2'),
      )
      expect(autoCode).toBe(0)
      expect(autoLines.join(' ')).toContain(
        '→ 0.13.0-rc.10. Run /update to review.',
      )

      // 3. Stale cached RC target after upgrading to rc.3 stays silent in autoDir
      writeFileSync(
        join(home.path, 'cli-update.json'),
        JSON.stringify({
          id: home.path,
          time: Date.now(),
          target: '0.13.0-rc.2',
        }),
      )
      const staleAutoLines: string[] = []
      const staleAutoCode = await runUpdateCommand(
        { print: (s) => staleAutoLines.push(s), confirm: unexpected },
        true,
        home.path,
        makeApi('0.13.0-rc.3'),
      )
      expect(staleAutoCode).toBe(0)
      expect(staleAutoLines).toEqual([])

      // 4. Cross-channel target from worker is rejected
      writeWorker({ version: '0.13.0-rc.2', target: '0.13.0' })
      await expect(
        runUpdateCommand(
          { print: () => {}, confirm: unexpected },
          true,
          undefined,
          makeApi('0.13.0-rc.2'),
        ),
      ).rejects.toThrow('Desktop returned an invalid version check')
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      home.cleanup()
    }
  },
)
