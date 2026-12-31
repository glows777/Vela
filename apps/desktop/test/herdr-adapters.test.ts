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
    expect(ADAPTER_REGISTRY.vela).toBe(adapter)
    expect(adapter!.capabilities).toEqual({
      liveStreamMode: 'osc-7599',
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
      claude?.transcript.idFromPath?.(
        '/tmp/.claude/projects/proj/11111111-1111-4111-8111-111111111111.jsonl',
      ),
    ).toBe('11111111-1111-4111-8111-111111111111')

    const pi = getHerdrEngineAdapter('pi')
    expect(pi?.id).toBe('pi')
    expect(pi?.capabilities.supportsBypassPermissions).toBe(true)
    expect(pi?.capabilities.supportsModes).toBe(false)
    expect(pi?.prefixDiscoveredSkills).toBe(true)
    expect(pi?.buildLaunchArgv('Fix bug')).toEqual(['pi', '--', 'Fix bug'])
    expect(
      pi?.transcript.idFromPath?.(
        '/tmp/.pi/agent/sessions/proj/2026-01-01_11111111-1111-4111-8111-111111111111.jsonl',
      ),
    ).toBe('11111111-1111-4111-8111-111111111111')
  })

  test('exposes codex and agy adapters and covers all 5 engines in registry', () => {
    expect(Object.keys(ADAPTER_REGISTRY).sort()).toEqual([
      'agy',
      'claude',
      'codex',
      'pi',
      'vela',
    ])

    const codex = getHerdrEngineAdapter('codex')
    expect(codex?.capabilities.supportsModelSwitch).toBe(true)
    expect(codex?.capabilities.supportsEffortSwitch).toBe(true)
    expect(codex?.capabilities.unsupportedModelHint).toBeUndefined()
    expect(codex?.capabilities.supportsModes).toBe(true)
    expect(codex?.capabilities.closesMention).toBe(true)
    expect(codex?.buildLaunchArgv('Audit tests')).toEqual([
      'codex',
      '--',
      'Audit tests',
    ])
    expect(
      codex?.argvHint?.([
        'codex',
        'resume',
        '22222222-2222-4222-8222-222222222222',
      ]),
    ).toEqual({ sessionId: '22222222-2222-4222-8222-222222222222' })
    expect(
      codex?.transcript.idFromPath?.(
        '/tmp/.codex/sessions/2026/04/rollout-2026-04-22222222-2222-4222-8222-222222222222.jsonl',
      ),
    ).toBe('22222222-2222-4222-8222-222222222222')
    expect(
      codex?.transcript.idFromPath?.(
        '/tmp/.codex/sessions/2026/12/rollout-2026-12-23T10-00-00-22222222-2222-4222-8222-222222222222_33333333-3333-4333-8333-333333333333.jsonl',
      ),
    ).toBe('22222222-2222-4222-8222-222222222222')

    const agy = getHerdrEngineAdapter('antigravity')
    expect(agy?.id).toBe('agy')
    expect(agy?.capabilities.supportsBypassPermissions).toBe(true)
    expect(agy?.capabilities.closesMention).toBe(false)
    expect(
      agy?.builtinCommands.find((cmd) => cmd.name === 'resume'),
    ).toMatchObject({
      name: 'resume',
      source: 'builtin',
      opensTerminal: true,
    })
    expect(agy?.buildLaunchArgv('Inspect logs')).toEqual([
      'agy',
      '--prompt-interactive=Inspect logs',
    ])
    expect(
      agy?.transcript.idFromPath?.(
        '/tmp/.gemini/antigravity/brain/33333333-3333-4333-8333-333333333333/.system_generated/logs/transcript.jsonl',
      ),
    ).toBe('33333333-3333-4333-8333-333333333333')
  })
})
