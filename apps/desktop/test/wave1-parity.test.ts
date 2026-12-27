import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  type ExternalAppRunner,
  openFolderInExternalApp,
  readDatabaseSize,
} from '../src/main/desktop-maintenance.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import { ToolCard } from '../src/renderer/components/tool-card.tsx'
import { formatStorageBytes } from '../src/renderer/settings/logs-data.tsx'
import type { ExternalAppTarget } from '../src/shared/bridge.ts'
import { engineLabel } from '../src/shared/engine.ts'

const dirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('commandExecution RunningBashCard', () => {
  test('renders running commandExecution in RunningBashCard with stripped command and output tail', () => {
    const running = renderToStaticMarkup(
      createElement(ToolCard, {
        tool: {
          id: 'cmd-1',
          name: 'commandExecution',
          input: "/bin/zsh -lc 'bun test apps/desktop'",
          output: 'line 1\nline 2\n',
          status: 'running',
        },
        sessionId: 's1',
      }),
    )
    expect(running).toContain('<section')
    expect(running).toContain('data-tool-name="commandExecution"')
    expect(running).toContain('data-tool-status="running"')
    expect(running).toContain('bun test apps/desktop')
    expect(running).not.toContain('/bin/zsh -lc')
    expect(running).toContain('<pre')
    expect(running).toContain('line 2')

    const bash = renderToStaticMarkup(
      createElement(ToolCard, {
        tool: {
          id: 'cmd-bash',
          name: 'bash',
          input: { command: 'ls -la' },
          status: 'running',
        },
        sessionId: 's1',
      }),
    )
    expect(bash).toContain('<section')
    expect(bash).toContain('data-tool-name="bash"')

    const done = renderToStaticMarkup(
      createElement(ToolCard, {
        tool: {
          id: 'cmd-1',
          name: 'commandExecution',
          input: "/bin/zsh -lc 'bun test apps/desktop'",
          output: 'ok',
          status: 'done',
          durationMs: 420,
        },
        sessionId: 's1',
      }),
    )
    expect(done).not.toContain('<section')
    expect(done).toContain('data-tool-name="commandExecution"')
    expect(done).toContain('data-tool-status="done"')
    expect(done).toContain('aria-expanded="false"')
  })
})

describe('preferences persistence', () => {
  test('preferences persist notificationsMuted and defaultDriver and omit default values', () => {
    const dir = makeTempDir('vela-parity-prefs-')
    expect(loadPreferences(dir).notificationsMuted).toBeUndefined()
    expect(loadPreferences(dir).defaultDriver).toBeUndefined()

    savePreferences({ notificationsMuted: true, defaultDriver: 'codex' }, dir)
    expect(loadPreferences(dir)).toMatchObject({
      notificationsMuted: true,
      defaultDriver: 'codex',
    })

    savePreferences({ notificationsMuted: false, defaultDriver: 'vela' }, dir)
    const cleared = loadPreferences(dir)
    expect('notificationsMuted' in cleared).toBe(false)
    expect('defaultDriver' in cleared).toBe(false)

    writeFileSync(
      join(dir, 'desktop-preferences.json'),
      JSON.stringify({
        notificationsMuted: 'yes',
        defaultDriver: 'unknown-engine',
      }),
    )
    const sanitized = loadPreferences(dir)
    expect('notificationsMuted' in sanitized).toBe(false)
    expect('defaultDriver' in sanitized).toBe(false)
  })
})

describe('engine labels', () => {
  test('engineLabel formats known and custom engine identifiers', () => {
    expect(engineLabel('codex')).toBe('Codex')
    expect(engineLabel('custom')).toBe('custom')
  })
})

describe('database size and open-in-app validation', () => {
  test('readDatabaseSize handles missing, main-only, and WAL/SHM databases', async () => {
    const dir = makeTempDir('vela-parity-db-')
    expect(await readDatabaseSize(dir)).toEqual({
      path: join(dir, 'vela.db'),
      bytes: 0,
      includesWal: false,
      exists: false,
    })

    writeFileSync(join(dir, 'vela.db'), Buffer.alloc(1024))
    expect(await readDatabaseSize(dir)).toEqual({
      path: join(dir, 'vela.db'),
      bytes: 1024,
      includesWal: false,
      exists: true,
    })

    writeFileSync(join(dir, 'vela.db-wal'), Buffer.alloc(512))
    writeFileSync(join(dir, 'vela.db-shm'), Buffer.alloc(256))
    expect(await readDatabaseSize(dir)).toEqual({
      path: join(dir, 'vela.db'),
      bytes: 1792,
      includesWal: true,
      exists: true,
    })

    expect(formatStorageBytes(0)).toBe('0 B')
    expect(formatStorageBytes(512)).toBe('512 B')
    expect(formatStorageBytes(1536)).toBe('1.5 KB')
    expect(formatStorageBytes(4.2 * 1024 * 1024)).toBe('4.2 MB')
    expect(formatStorageBytes(1.25 * 1024 * 1024 * 1024)).toBe('1.25 GB')
  })

  test('openFolderInExternalApp passes argv arrays without shell interpolation and rejects invalid inputs', async () => {
    const calls: { command: string; args: readonly string[] }[] = []
    const weirdDir = '/fixture/dir with spaces; $(touch pwned)'
    const runner: ExternalAppRunner = async (command, args) => {
      calls.push({ command, args })
      if (args[0] === '-Ra' && args[1] !== 'Zed') {
        throw new Error('Unable to find application')
      }
    }

    const fakeAppsDir = makeTempDir('vela-parity-apps-')
    mkdirSync(join(fakeAppsDir, 'Terminal.app'))
    await openFolderInExternalApp(weirdDir, 'terminal', {
      platform: 'darwin',
      env: {},
      run: runner,
      terminalOptions: {
        home: fakeAppsDir,
        macAppDirs: [fakeAppsDir],
        readPlistFile: async () => null,
      },
    })
    expect(calls.at(-1)).toEqual({
      command: '/usr/bin/open',
      args: ['-b', 'com.apple.Terminal', weirdDir],
    })

    calls.length = 0
    await openFolderInExternalApp(weirdDir, 'editor', {
      platform: 'darwin',
      env: { VISUAL: '/usr/local/bin/zed --wait' },
      run: runner,
    })
    expect(calls).toEqual([
      { command: '/usr/bin/open', args: ['-Ra', 'Zed'] },
      { command: '/usr/bin/open', args: ['-a', 'Zed', weirdDir] },
    ])

    calls.length = 0
    await openFolderInExternalApp(weirdDir, 'editor', {
      platform: 'darwin',
      env: { EDITOR: 'rm -rf /' },
      run: runner,
    })
    expect(calls.some((c) => c.command.includes('rm'))).toBe(false)
    expect(calls.at(-1)).toEqual({
      command: '/usr/bin/open',
      args: ['-a', 'Zed', weirdDir],
    })

    await expect(
      openFolderInExternalApp(weirdDir, 'editor', {
        platform: 'darwin',
        env: {},
        run: async () => {
          throw new Error('not found')
        },
      }),
    ).rejects.toThrow(/No supported code editor/)

    await expect(
      openFolderInExternalApp('relative/path', 'terminal', {
        platform: 'darwin',
        run: runner,
      }),
    ).rejects.toThrow(/absolute/)
    await expect(
      openFolderInExternalApp('/fixture/\0bad', 'terminal', {
        platform: 'darwin',
        run: runner,
      }),
    ).rejects.toThrow(/absolute/)
    await expect(
      openFolderInExternalApp('/fixture', 'browser' as ExternalAppTarget, {
        platform: 'darwin',
        run: runner,
      }),
    ).rejects.toThrow(/Unsupported/)
    await expect(
      openFolderInExternalApp('/fixture', 'terminal', {
        platform: 'win32',
        run: runner,
      }),
    ).rejects.toThrow(/not supported/)
  })
})
