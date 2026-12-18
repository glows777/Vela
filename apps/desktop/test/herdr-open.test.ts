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
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHerdrAppDoc } from '../src/main/herdr/model.ts'
import {
  findHerdrAppBinary,
  isHerdrAppAvailable,
  openTerminalInHerdr,
  renameHerdrSpace,
  renameHerdrTerminal,
  sanitizeHerdrTitle,
  validateHerdrAddress,
  validateHerdrSpaceId,
} from '../src/main/herdr/open-herdr.ts'
import {
  agentDisplayName,
  isKnownAgentIconEngine,
  normalizeAgentIconEngine,
  stripAgentTitlePrefix,
} from '../src/renderer/components/agent-icon.tsx'
import {
  HerdrChatView,
  type HerdrChatViewProps,
  type HerdrDrawerTab,
} from '../src/renderer/herdr/herdr-chat-view.tsx'
import {
  buildPendingTranscriptState,
  enqueueOptimisticEntry,
  filterPendingOptimisticEntries,
  HerdrLiveStatusRow,
  rollbackOptimisticEntry,
} from '../src/renderer/herdr/herdr-transcript.tsx'
import {
  TerminalPane,
  type TerminalPaneProps,
} from '../src/renderer/herdr/terminal-pane.tsx'
import {
  clampHerdrDrawerWidth,
  detectHerdrTerminalEngine,
  formatHerdrCwd,
  formatHerdrEngineLabel,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MIN_WIDTH,
  herdrTerminalTitle,
  isPureShellTerminal,
  maxHerdrDrawerWidth,
  pathBasename,
  sanitizePutFilename,
} from '../src/renderer/herdr/view-helpers.ts'
import type { Message } from '../src/shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'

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

  test('parseHerdrAppDoc captures paneId and node.title, and renameHerdrTerminal writes vela.title + best-effort pane.rename', async () => {
    const parsed = parseHerdrAppDoc(
      'rohan',
      {
        spaces: [
          {
            id: 'sp1',
            name: 'api',
            folder: '/srv/api',
            tabs: [
              {
                id: 'tab1',
                name: 'work',
                root: {
                  type: 'row',
                  children: [
                    {
                      id: 'pane-1',
                      title: '  Auth API  ',
                      content: { terminal: 't7' },
                    },
                    {
                      id: 'pane-2',
                      title: '   ',
                      content: { terminal: 'rohan/t8' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      2,
    )
    expect(parsed.spaces[0]!.tabs[0]).toEqual({
      id: 'tab1',
      name: 'work',
      terminals: ['rohan/t7', 'rohan/t8'],
      panes: {
        'rohan/t7': { paneId: 'pane-1', title: 'Auth API' },
        'rohan/t8': { paneId: 'pane-2' },
      },
    })

    expect(sanitizeHerdrTitle('  Line1\nLine2\x00\tEnd  ')).toBe(
      'Line1 Line2 End',
    )
    expect(sanitizeHerdrTitle('   ')).toBe('')

    const labelWrites: Array<[string, Record<string, string>]> = []
    const execCalls: Array<{
      file: string
      args: readonly string[]
      timeout: number
    }> = []
    const fakeClient = {
      getSnapshot: () => ({
        herdrAppAvailable: true,
        docs: {
          '': parseHerdrAppDoc(
            null,
            {
              spaces: [
                {
                  id: 's1',
                  name: 'vela',
                  folder: '/work/vela',
                  tabs: [
                    {
                      id: 'tab-local',
                      name: '1',
                      root: {
                        id: 'pane-local-1',
                        title: 'Old',
                        content: { terminal: 't1' },
                      },
                    },
                  ],
                },
              ],
            },
            1,
          ),
        },
      }),
      label: async (terminal: string, labels: Record<string, string>) => {
        labelWrites.push([terminal, labels])
        return makeTerminal({ address: terminal, labels })
      },
    }

    const updated = await renameHerdrTerminal(
      fakeClient,
      't1',
      '  Fix sidebar\nlayout  ',
      {
        binaryPath: '/opt/herdr-app',
        execFileFn: (file, args, opts, cb) => {
          execCalls.push({ file, args, timeout: opts.timeout })
          cb(null, '', '')
        },
      },
    )
    expect(updated.labels[HERDR_TITLE_LABEL]).toBe('Fix sidebar layout')
    expect(labelWrites).toEqual([
      ['t1', { [HERDR_TITLE_LABEL]: 'Fix sidebar layout' }],
    ])
    expect(execCalls).toEqual([
      {
        file: '/opt/herdr-app',
        args: [
          'do',
          'pane.rename',
          JSON.stringify({ pane: 'pane-local-1', name: 'Fix sidebar layout' }),
        ],
        timeout: 3_000,
      },
    ])

    // Titles starting with `-` or JSON literals (`true`, `null`, `123`) pass safely inside single JSON payload.
    execCalls.length = 0
    await renameHerdrTerminal(fakeClient, 't1', '-flag true', {
      binaryPath: '/opt/herdr-app',
      execFileFn: (file, args, opts, cb) => {
        execCalls.push({ file, args, timeout: opts.timeout })
        cb(null, '', '')
      },
    })
    expect(execCalls).toEqual([
      {
        file: '/opt/herdr-app',
        args: [
          'do',
          'pane.rename',
          JSON.stringify({ pane: 'pane-local-1', name: '-flag true' }),
        ],
        timeout: 3_000,
      },
    ])

    // Remote terminal present ONLY in `docs['rohan']` (NOT local `docs['']`) must NEVER invoke local `pane.rename`
    // even if `rohan`'s pane ID collides with a local pane ID (`pane-local-1`).
    const remoteOnlyClient = {
      getSnapshot: () => ({
        herdrAppAvailable: true,
        docs: {
          '': parseHerdrAppDoc(
            null,
            {
              spaces: [
                {
                  id: 's1',
                  name: 'vela',
                  folder: '/work/vela',
                  tabs: [
                    {
                      id: 'tab-local',
                      name: '1',
                      root: {
                        id: 'p1',
                        title: 'Local pane',
                        content: { terminal: 't1' },
                      },
                    },
                  ],
                },
              ],
            },
            1,
          ),
          rohan: parseHerdrAppDoc(
            'rohan',
            {
              spaces: [
                {
                  id: 'sp-rohan',
                  name: 'api',
                  folder: '/srv/api',
                  tabs: [
                    {
                      id: 'tab-r1',
                      name: '1',
                      root: {
                        id: 'p1',
                        title: 'Remote pane',
                        content: { terminal: 't7' },
                      },
                    },
                  ],
                },
              ],
            },
            1,
          ),
        },
      }),
      label: async (terminal: string, labels: Record<string, string>) =>
        makeTerminal({ address: terminal, labels }),
    }
    execCalls.length = 0
    const remoteRenamed = await renameHerdrTerminal(
      remoteOnlyClient,
      'rohan/t7',
      'Remote Title',
      {
        binaryPath: '/opt/herdr-app',
        execFileFn: (file, args, opts, cb) => {
          execCalls.push({ file, args, timeout: opts.timeout })
          cb(null, '', '')
        },
      },
    )
    expect(remoteRenamed.labels[HERDR_TITLE_LABEL]).toBe('Remote Title')
    expect(execCalls).toEqual([])

    // Clearing title writes empty label and does NOT fail even if herdr-app exits with error or is missing!
    const cleared = await renameHerdrTerminal(fakeClient, 't1', '   ', {
      binaryPath: '/opt/herdr-app',
      execFileFn: (_file, _args, _opts, cb) => {
        cb(new Error('Herdr.app not running'), '', 'not running')
      },
    })
    expect(cleared.labels[HERDR_TITLE_LABEL]).toBe('')

    // renameHerdrSpace strictly validates space IDs and passes JSON argv to `herdr-app do space.rename`.
    expect(validateHerdrSpaceId('sp-1')).toBe('sp-1')
    expect(validateHerdrSpaceId('buildbox/sp_2')).toBe('buildbox/sp_2')
    expect(() => validateHerdrSpaceId('')).toThrow(TypeError)
    expect(() => validateHerdrSpaceId('-flag')).toThrow(TypeError)
    expect(() => validateHerdrSpaceId('sp\n1')).toThrow(TypeError)

    execCalls.length = 0
    await renameHerdrSpace('buildbox/sp-1', '  API\nCluster  ', {
      binaryPath: '/opt/herdr-app',
      execFileFn: (file, args, opts, cb) => {
        execCalls.push({ file, args, timeout: opts.timeout })
        cb(null, '', '')
      },
    })
    expect(execCalls).toEqual([
      {
        file: '/opt/herdr-app',
        args: [
          'do',
          'space.rename',
          JSON.stringify({ id: 'buildbox/sp-1', name: 'API Cluster' }),
        ],
        timeout: 5_000,
      },
    ])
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

    // Strips redundant OSC CLI/brand prefixes while never emptying standalone titles or corrupting kebab-case names.
    const agyOsc = makeTerminal({
      engine: 'agy',
      status: { state: 'idle', app: 'agy' },
      title: 'Antigravity CLI · Desktop UI Bug Fixes',
    })
    expect(herdrTerminalTitle(agyOsc)).toBe('Desktop UI Bug Fixes')
    expect(stripAgentTitlePrefix('Claude Code · Fix tests')).toBe('Fix tests')
    expect(stripAgentTitlePrefix('✳ Fix tests')).toBe('Fix tests')
    expect(stripAgentTitlePrefix('✳ Claude Code · Fix tests')).toBe('Fix tests')
    expect(stripAgentTitlePrefix('Codex · Refactor watch')).toBe(
      'Refactor watch',
    )
    expect(
      stripAgentTitlePrefix('Antigravity CLI · Vela - desktop polish'),
    ).toBe('Vela - desktop polish')
    expect(stripAgentTitlePrefix('Antigravity CLI · ')).toBe(
      'Antigravity CLI ·',
    )
    expect(stripAgentTitlePrefix('Antigravity')).toBe('Antigravity')
    // Kebab-case repo/branch titles must remain intact.
    expect(stripAgentTitlePrefix('vela-leader')).toBe('vela-leader')
    expect(stripAgentTitlePrefix('vela-website')).toBe('vela-website')
    expect(stripAgentTitlePrefix('pi-mono')).toBe('pi-mono')
    expect(stripAgentTitlePrefix('claude-code')).toBe('claude-code')
    expect(stripAgentTitlePrefix('codex-cli')).toBe('codex-cli')
    // Pure shell terminals preserve their literal OSC title without brand stripping.
    const shellWithBrandLikeTitle = makeTerminal({
      engine: null,
      status: null,
      title: 'vela - dev shell',
      argv: ['/bin/zsh', '-l'],
      foreground: { pid: 10, name: 'zsh', argv: ['-zsh'], cwd: '/tmp/work' },
    })
    expect(herdrTerminalTitle(shellWithBrandLikeTitle)).toBe('vela - dev shell')

    expect(normalizeAgentIconEngine('antigravity')).toBe('agy')
    expect(normalizeAgentIconEngine('claude-code')).toBe('claude')
    expect(normalizeAgentIconEngine('codex')).toBe('codex')
    expect(normalizeAgentIconEngine('pi')).toBe('pi')
    expect(normalizeAgentIconEngine('vela')).toBe('vela')
    expect(normalizeAgentIconEngine('zsh')).toBe('shell')
    expect(isKnownAgentIconEngine('agy')).toBe(true)
    expect(isKnownAgentIconEngine('zsh')).toBe(false)
    expect(agentDisplayName('agy')).toBe('Antigravity')
    expect(agentDisplayName('claude')).toBe('Claude Code')
    expect(agentDisplayName('kimi')).toBe('kimi')
    expect(agentDisplayName('qwen')).toBe('qwen')
    expect(agentDisplayName('reviewer')).toBe('reviewer')
    expect(agentDisplayName('zsh')).toBe('Terminal')
    expect(agentDisplayName('')).toBe('Terminal')
    expect(detectHerdrTerminalEngine(agyOsc)).toBe('agy')
    expect(
      detectHerdrTerminalEngine(
        makeTerminal({
          engine: null,
          status: null,
          argv: ['codex', '--no-daemon'],
        }),
      ),
    ).toBe('codex')

    // HerdrLiveStatusRow renders ThinkingMark + Thinking · <stripped title> when msg is absent.
    const workingTitleOnly = renderToStaticMarkup(
      createElement(HerdrLiveStatusRow, {
        terminal: makeTerminal({
          engine: 'agy',
          status: {
            state: 'working',
            app: 'agy',
            title: 'Antigravity CLI · Refactor tokens',
          },
        }),
      }),
    )
    expect(workingTitleOnly).toContain('data-thinking-mark="active"')
    expect(workingTitleOnly).toContain('Thinking · Refactor tokens')
    const workingFallback = renderToStaticMarkup(
      createElement(HerdrLiveStatusRow, {
        terminal: makeTerminal({
          engine: 'claude',
          status: { state: 'working', app: 'claude' },
        }),
      }),
    )
    expect(workingFallback).toContain('data-thinking-mark="active"')
    expect(workingFallback).toContain('data-status-mark="thinking"')
    expect(workingFallback).toContain('Thinking…')
    // Concrete tool/command msg or numeric progress renders the `working` hairline arc (NOT 3x3 matrix).
    const workingToolMsg = renderToStaticMarkup(
      createElement(HerdrLiveStatusRow, {
        terminal: makeTerminal({
          engine: 'claude',
          status: {
            state: 'working',
            app: 'claude',
            msg: 'Running bun test',
          },
        }),
      }),
    )
    expect(workingToolMsg).toContain('data-status-mark="working"')
    expect(workingToolMsg).not.toContain('data-thinking-mark')
    expect(workingToolMsg).toContain('Running bun test')
  })

  test('clamps drawer width dynamically without 480px cap, sanitizes filenames, and exposes view components', () => {
    expect(HERDR_DRAWER_MIN_WIDTH).toBe(280)
    expect(HERDR_DRAWER_DEFAULT_WIDTH).toBe(448)
    expect(clampHerdrDrawerWidth(100)).toBe(HERDR_DRAWER_MIN_WIDTH)
    expect(clampHerdrDrawerWidth(720)).toBe(720)
    expect(clampHerdrDrawerWidth(9999)).toBe(maxHerdrDrawerWidth())
    expect(clampHerdrDrawerWidth(Number.NaN)).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    // Wide stage (1280px window - 248px sidebar = 1032px) drags past 480px while preserving >= 300px main pane.
    expect(clampHerdrDrawerWidth(448, 1032)).toBe(448)
    expect(clampHerdrDrawerWidth(680, 1032)).toBe(680)
    expect(clampHerdrDrawerWidth(900, 1032)).toBe(732)
    // Ultrawide stage (1920px - 240px = 1680px) caps at ~80% (1344px).
    expect(clampHerdrDrawerWidth(1500, 1680)).toBe(1344)
    // Narrow stage (800px window - 220px sidebar = 580px) shrinks drawer to 280px leaving >= 300px main pane.
    expect(clampHerdrDrawerWidth(448, 580)).toBe(280)
    expect(sanitizePutFilename('../../secret/img\x00.png')).toBe('img_.png')
    expect(sanitizePutFilename('..')).toBe('attachment')
    expect(pathBasename('/a/b/c/')).toBe('c')
    expect(formatHerdrCwd('/Users/dev/repos/vela')).toBe('…/repos/vela')

    // Verify component exports are wired cleanly.
    const _tab: HerdrDrawerTab = 'changes'
    const _viewProps: Partial<HerdrChatViewProps> = { herdrAppAvailable: true }
    const _termProps: Partial<TerminalPaneProps> = { autoFocus: true }
    expect(_tab).toBe('changes')
    expect(_viewProps.herdrAppAvailable).toBe(true)
    expect(_termProps.autoFocus).toBe(true)
    expect(typeof HerdrChatView).toBe('function')
    expect(typeof TerminalPane).toBe('function')
  })

  test('buildPendingTranscriptState supports local and remote vela and optimistic helpers handle concurrent rollback and Load earlier prepends', () => {
    const localVela = makeTerminal({
      address: 't-vela-local',
      machine: null,
      engine: 'vela',
      argv: ['vela'],
      status: { state: 'idle', app: 'vela' },
      labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })
    expect(buildPendingTranscriptState(localVela)?.binding).toEqual({
      kind: 'pending',
      engine: 'vela',
      reason: 'awaiting_transcript',
    })

    const remoteVela = makeTerminal({
      address: 'buildbox/t-vela-remote',
      machine: 'buildbox',
      engine: 'vela',
      argv: ['vela'],
      status: { state: 'idle', app: 'vela' },
      labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
    })
    expect(buildPendingTranscriptState(remoteVela)?.binding).toEqual({
      kind: 'pending',
      engine: 'vela',
      reason: 'awaiting_transcript',
    })

    const mkUser = (id: string, text: string): Message => ({
      id,
      sessionId: 't1',
      role: 'user',
      text,
      createdAt: '2026-12-17T00:00:00Z',
    })

    // Concurrent send failure: Msg 1 fails and rolls back -> Msg 2 shifts down so 1 echoed user msg clears it cleanly.
    const base = [mkUser('u10', 'Earlier')]
    let entries = enqueueOptimisticEntry([], base, {
      id: 'opt-1',
      text: 'Msg 1',
      createdAt: '2026-12-17T00:01:00Z',
    })
    entries = enqueueOptimisticEntry(entries, base, {
      id: 'opt-2',
      text: 'Msg 2',
      createdAt: '2026-12-17T00:01:01Z',
    })
    entries = rollbackOptimisticEntry(entries, 'opt-1')
    expect(entries.map((e) => [e.id, e.expectedAfterAnchor])).toEqual([
      ['opt-2', 1],
    ])
    expect(
      filterPendingOptimisticEntries(entries, [
        ...base,
        mkUser('u11', 'Msg 2'),
      ]),
    ).toEqual([])

    // Load earlier prepends historical user messages without prematurely hiding an in-flight optimistic send.
    const withPending = enqueueOptimisticEntry([], [mkUser('u10', 'Recent')], {
      id: 'opt-3',
      text: 'New ask',
      createdAt: '2026-12-17T00:02:00Z',
    })
    const afterLoadEarlier = [
      mkUser('u1', 'Old 1'),
      mkUser('u2', 'Old 2'),
      mkUser('u10', 'Recent'),
    ]
    expect(
      filterPendingOptimisticEntries(withPending, afterLoadEarlier).map(
        (e) => e.id,
      ),
    ).toEqual(['opt-3'])
    // Once the new message actually arrives after u10, the optimistic bubble clears.
    expect(
      filterPendingOptimisticEntries(withPending, [
        ...afterLoadEarlier,
        mkUser('u11', 'New ask'),
      ]),
    ).toEqual([])
  })
})
