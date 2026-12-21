import { describe, expect, test } from 'bun:test'
import {
  ADAPTER_REGISTRY,
  getHerdrEngineAdapter,
} from '../src/main/herdr/adapters/registry.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'

const stubIO: TranscriptIO = {
  homeDir: '/Users/test',
  isLocal: (on) => on === null,
  readLocalFile: async () => null,
  readLines: async () => ({
    text: '',
    first: 0,
    last: 0,
    lines: 0,
  }),
  exec: async () => ({
    stdout: '',
    stderr: '',
    code: 0,
    truncated: false,
    timed_out: false,
  }),
}

describe('HerdrEngineAdapter registry & reference vela adapter', () => {
  test('exposes vela reference adapter capabilities, launch argv, commands, and binding', async () => {
    const adapter = getHerdrEngineAdapter('vela')
    expect(adapter).toBeDefined()
    expect(ADAPTER_REGISTRY.get('vela')).toBe(adapter)
    expect(adapter!.capabilities).toEqual({
      liveStreamMode: 'daemon-rpc',
      modelControlMode: 'slash',
      supportsSideChat: true,
      supportsBypassPermissions: false,
      closesMention: false,
      supportsModes: false,
      supportsModelSwitch: true,
      supportsEffortSwitch: true,
    })
    expect(adapter!.buildLaunchArgv('')).toEqual(['vela'])
    expect(adapter!.buildLaunchArgv('Check tests')).toEqual([
      'vela',
      'Check tests',
    ])
    expect(adapter!.buildLaunchArgv('--help')).toEqual(['vela', '--', '--help'])
    expect(adapter!.builtinCommands.some((cmd) => cmd.name === 'compact')).toBe(
      true,
    )
    expect(adapter!.argvHint?.(['vela', '--session', 's-1'])).toEqual({
      sessionId: 's-1',
    })

    const bound = await adapter!.resolveBinding({
      terminal: {
        address: 't1',
        machine: null,
        engine: 'vela',
        title: 'Vela',
        labels: {},
        argv: ['vela', '--session', 's-1'],
        cwd: '/tmp',
        pid: 1,
        foreground: null,
        status: null,
      },
      cwd: '/tmp',
      on: null,
      io: stubIO,
      isLive: true,
      isGuiLaunch: false,
      argv: ['vela', '--session', 's-1'],
      probePid: 1,
    })
    expect(bound).toEqual({
      kind: 'vela-rpc',
      engine: 'vela',
      sessionId: 's-1',
      source: 'argv',
    })
  })

  test('exposes claude and pi adapters with capabilities, argv hints, and path parsing', () => {
    const claude = getHerdrEngineAdapter('claude-code')
    expect(claude?.id).toBe('claude')
    expect(claude?.capabilities.supportsBypassPermissions).toBe(true)
    expect(claude?.capabilities.closesMention).toBe(true)
    expect(claude?.buildLaunchArgv('Review PR')).toEqual([
      'claude',
      '--',
      'Review PR',
    ])
    expect(
      claude?.argvHint?.([
        'claude',
        '--session-id',
        '11111111-1111-4111-8111-111111111111',
      ]),
    ).toEqual({ sessionId: '11111111-1111-4111-8111-111111111111' })
    expect(
      claude?.idFromPath?.(
        '/tmp/.claude/projects/proj/11111111-1111-4111-8111-111111111111.jsonl',
      ),
    ).toBe('11111111-1111-4111-8111-111111111111')

    const pi = getHerdrEngineAdapter('pi')
    expect(pi?.id).toBe('pi')
    expect(pi?.capabilities.supportsBypassPermissions).toBe(false)
    expect(pi?.capabilities.supportsModes).toBe(false)
    expect(pi?.prefixDiscoveredSkills).toBe(true)
    expect(pi?.buildLaunchArgv('Fix bug')).toEqual(['pi', '--', 'Fix bug'])
    expect(
      pi?.idFromPath?.(
        '/tmp/.pi/agent/sessions/proj/2026-01-01_11111111-1111-4111-8111-111111111111.jsonl',
      ),
    ).toBe('11111111-1111-4111-8111-111111111111')
  })
})
