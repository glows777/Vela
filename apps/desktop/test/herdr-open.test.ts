import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  findHerdrAppBinary,
  isHerdrAppAvailable,
  openTerminalInHerdr,
  validateHerdrAddress,
} from '../src/main/herdr/open-herdr.ts'
import {
  HerdrChatView,
  type HerdrChatViewProps,
  type HerdrDrawerTab,
} from '../src/renderer/herdr/herdr-chat-view.tsx'
import {
  TerminalPane,
  type TerminalPaneProps,
} from '../src/renderer/herdr/terminal-pane.tsx'
import {
  clampHerdrDrawerWidth,
  formatHerdrCwd,
  formatHerdrEngineLabel,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MAX_WIDTH,
  HERDR_DRAWER_MIN_WIDTH,
  herdrTerminalTitle,
  isPureShellTerminal,
  pathBasename,
  sanitizePutFilename,
} from '../src/renderer/herdr/view-helpers.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeExecutable(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n')
  chmodSync(filePath, 0o755)
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude-code',
    name: null,
    title: '',
    labels: {},
    argv: ['/bin/zsh', '-l'],
    cwd: '/Users/dev/project/vela',
    state: 'live',
    created_ms: 1000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 100,
    rows: 30,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: false,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-1',
    ...overrides,
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('herdr-app discovery and Open in Herdr', () => {
  test('discovers binary in priority order: ~/.local/bin -> /Applications -> PATH', () => {
    const root = makeTempDir('vela-herdr-bin-')
    const home = path.join(root, 'home')
    const appBin = path.join(
      root,
      'Herdr.app',
      'Contents',
      'MacOS',
      'herdr-app',
    )
    const pathBinDir = path.join(root, 'path-bin')
    const pathBin = path.join(pathBinDir, 'herdr-app')
    const localBin = path.join(home, '.local', 'bin', 'herdr-app')

    // None installed yet.
    expect(
      findHerdrAppBinary({
        home,
        appBinaryPath: appBin,
        env: { PATH: pathBinDir },
      }),
    ).toBeNull()
    expect(
      isHerdrAppAvailable({
        home,
        appBinaryPath: appBin,
        env: { PATH: pathBinDir },
      }),
    ).toBe(false)

    // PATH fallback.
    writeExecutable(pathBin)
    expect(
      findHerdrAppBinary({
        home,
        appBinaryPath: appBin,
        env: { PATH: pathBinDir },
      }),
    ).toBe(pathBin)

    // /Applications beats PATH.
    writeExecutable(appBin)
    expect(
      findHerdrAppBinary({
        home,
        appBinaryPath: appBin,
        env: { PATH: pathBinDir },
      }),
    ).toBe(appBin)

    // ~/.local/bin/herdr-app beats /Applications.
    writeExecutable(localBin)
    expect(
      findHerdrAppBinary({
        home,
        appBinaryPath: appBin,
        env: { PATH: pathBinDir },
      }),
    ).toBe(localBin)
  })

  test('validates terminal addresses strictly', () => {
    expect(validateHerdrAddress('t1')).toBe('t1')
    expect(validateHerdrAddress('rohan/t9x')).toBe('rohan/t9x')
    expect(() => validateHerdrAddress('')).toThrow(TypeError)
    expect(() => validateHerdrAddress('-flag')).toThrow(TypeError)
    expect(() => validateHerdrAddress('t1\nrm -rf /')).toThrow(TypeError)
    expect(() => validateHerdrAddress('t1\0')).toThrow(TypeError)
    expect(() => validateHerdrAddress('a'.repeat(257))).toThrow(TypeError)
  })

  test('invokes herdr-app with strict argv and 5s default timeout', async () => {
    const calls: { file: string; args: readonly string[]; timeout: number }[] =
      []
    await openTerminalInHerdr('rohan/t7', {
      binaryPath: '/opt/herdr-app',
      execFileFn: (file, args, opts, cb) => {
        calls.push({ file, args, timeout: opts.timeout })
        cb(null, '', '')
      },
    })
    expect(calls).toEqual([
      {
        file: '/opt/herdr-app',
        args: ['do', 'agent.focus', '--terminal', 'rohan/t7'],
        timeout: 5_000,
      },
    ])

    await expect(
      openTerminalInHerdr('t1', {
        home: makeTempDir('vela-herdr-empty-'),
        appBinaryPath: '/nonexistent/herdr-app',
        env: { PATH: '' },
      }),
    ).rejects.toThrow('Herdr.app is not installed')
  })
})

describe('HerdrChatView & TerminalPane helpers', () => {
  test('classifies pure shell vs agent terminals and formats labels', () => {
    const claude = makeTerminal({ engine: 'claude-code', title: 'Fix tests' })
    expect(isPureShellTerminal(claude)).toBe(false)
    expect(formatHerdrEngineLabel(claude)).toBe('claude · via herdr-core')
    expect(herdrTerminalTitle(claude)).toBe('Fix tests')

    const shell = makeTerminal({
      engine: null,
      status: null,
      argv: ['/bin/zsh', '-l'],
      foreground: { pid: 10, name: 'zsh', argv: ['-zsh'], cwd: '/tmp/work' },
    })
    expect(isPureShellTerminal(shell)).toBe(true)
    expect(herdrTerminalTitle(shell)).toBe('work')
  })

  test('clamps drawer width, sanitizes filenames, and exposes view components', () => {
    expect(clampHerdrDrawerWidth(100)).toBe(HERDR_DRAWER_MIN_WIDTH)
    expect(clampHerdrDrawerWidth(999)).toBe(HERDR_DRAWER_MAX_WIDTH)
    expect(clampHerdrDrawerWidth(Number.NaN)).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    // Wide stage (1280px window - 248px sidebar = 1032px) keeps 416-480px band.
    expect(clampHerdrDrawerWidth(448, 1032)).toBe(448)
    // Narrow stage (800px window - 220px sidebar = 580px) shrinks drawer to 280px leaving >= 300px main pane.
    expect(clampHerdrDrawerWidth(448, 580)).toBe(280)
    expect(sanitizePutFilename('../../secret/img\x00.png')).toBe('img_.png')
    expect(sanitizePutFilename('..')).toBe('attachment')
    expect(pathBasename('/a/b/c/')).toBe('c')
    expect(formatHerdrCwd('/Users/dev/repos/vela')).toBe('…/repos/vela')

    // Verify component exports are wired cleanly.
    const _tab: HerdrDrawerTab = 'changes'
    const _viewProps: Partial<HerdrChatViewProps> = { herdrAppAvailable: true }
    const _termProps: Partial<TerminalPaneProps> = { defaultMode: 'observe' }
    expect(_tab).toBe('changes')
    expect(_viewProps.herdrAppAvailable).toBe(true)
    expect(_termProps.defaultMode).toBe('observe')
    expect(typeof HerdrChatView).toBe('function')
    expect(typeof TerminalPane).toBe('function')
  })
})
