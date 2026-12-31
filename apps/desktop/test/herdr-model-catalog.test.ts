import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeSlashChange } from '../src/main/herdr/model-apply.ts'
import {
  CATALOG_MISS_TTL_MS,
  CATALOG_SUCCESS_TTL_MS,
  CODEX_REMOTE_CATALOG_SCRIPT,
  HerdrModelCatalog,
  parseAgyModels,
  parseClaudeInitializeModels,
  parseCodexCatalogModels,
  parseCodexConfigCatalogPath,
  parsePiModels,
  sortEfforts,
} from '../src/main/herdr/model-catalog.ts'
import {
  assembleHerdrModelState,
  resolveCodexModelId,
} from '../src/main/herdr/model-match.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrModelChoice,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { makeTerminal } from './support/fixtures.ts'

function makeExecResult(
  overrides: Partial<HerdrExecResult> = {},
): HerdrExecResult {
  const stdout = overrides.stdout ?? ''
  const stderr = overrides.stderr ?? ''
  return {
    stdout,
    stderr,
    stdoutBytes: Buffer.from(stdout, 'utf8'),
    stderrBytes: Buffer.from(stderr, 'utf8'),
    stdoutBase64: Buffer.from(stdout, 'utf8').toString('base64'),
    stderrBase64: Buffer.from(stderr, 'utf8').toString('base64'),
    code: overrides.code ?? 0,
    signal: null,
    truncated: false,
    timed_out: overrides.timed_out ?? false,
    ms: 12,
  }
}

describe('sortEfforts', () => {
  test('orders known effort levels canonically including ultra/persistent and deduplicates case-insensitively', () => {
    expect(
      sortEfforts([
        'persistent',
        'High',
        'ultra',
        'xhigh',
        'low',
        'MEDIUM',
        'high',
        'off',
      ]),
    ).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'])
  })
})

describe('parseCodexCatalogModels & parseCodexConfigCatalogPath', () => {
  test('filters visibility, dedupes slugs, rejects unsafe slugs, and sorts Codex reasoning levels', () => {
    const json = JSON.stringify({
      models: [
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3-Astra',
          visibility: 'list',
          default_reasoning_level: 'LOW',
          supported_reasoning_levels: [
            { effort: 'persistent' },
            { effort: 'medium' },
            { effort: 'ultra' },
            { effort: 'low' },
            { effort: 'high' },
            { effort: 'xhigh' },
            { effort: 'max' },
          ],
        },
        {
          slug: 'gpt-reserve',
          display_name: 'GPT-Reserve',
          visibility: 'hide',
          supported_reasoning_levels: [{ effort: 'medium' }],
        },
        {
          slug: 'gpt-no-vis',
          supported_reasoning_levels: [],
          default_reasoning_level: 'medium',
        },
        {
          slug: 'gpt-custom-unlisted-efforts',
          display_name: 'Custom Model',
        },
        {
          slug: 'gpt-6.3-astra',
          display_name: 'Duplicate Ignored',
          visibility: 'list',
        },
        { slug: '-bad-flag', display_name: 'Bad Flag', visibility: 'list' },
        { slug: 'has space', display_name: 'Bad Space', visibility: 'list' },
      ],
    })

    expect(parseCodexCatalogModels(json)).toEqual([
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        efforts: [
          'low',
          'medium',
          'high',
          'xhigh',
          'max',
          'ultra',
          'persistent',
        ],
        defaultEffort: 'low',
      },
      {
        id: 'gpt-no-vis',
        label: 'gpt-no-vis',
        efforts: [],
      },
      {
        id: 'gpt-custom-unlisted-efforts',
        label: 'Custom Model',
      },
    ])
  })

  test('resolves active profile model_catalog_json over top-level and ignores unrelated sections', () => {
    const withProfile = [
      'profile = "work" # active profile',
      'model_catalog_json = "top.json"',
      '',
      '[mcp_servers.foo]',
      'model_catalog_json = "ignored.json"',
      '',
      '[[array_section]]',
      'model_catalog_json = "ignored-array.json"',
      '',
      '[profiles.work]',
      'model_catalog_json = "~/dir#1/work-catalog.json" # inline comment',
      '',
      '[profiles.other]',
      "model_catalog_json = 'other.json'",
    ].join('\n')
    expect(parseCodexConfigCatalogPath(withProfile)).toBe(
      '~/dir#1/work-catalog.json',
    )

    const fallbackTop = [
      'profile = "work"',
      "model_catalog_json = 'top-only.json'",
      '[profiles.work]',
      'model = "gpt-6.2-astra"',
    ].join('\n')
    expect(parseCodexConfigCatalogPath(fallbackTop)).toBe('top-only.json')
  })
})

describe('parseClaudeInitializeModels', () => {
  test('skips default, dedupes Magpie/Flashway gateway aliases by resolvedModel, and sorts efforts', () => {
    const stdout = [
      'Warning: ignoring unused experimental flag',
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'vela-models',
          response: {
            models: [
              {
                value: 'default',
                resolvedModel: 'flashway/claude-opus-5-5',
                displayName: 'Default (recommended)',
                supportsEffort: true,
                supportedEffortLevels: [
                  'low',
                  'medium',
                  'high',
                  'xhigh',
                  'max',
                ],
              },
              {
                value: 'flashway/claude-fable-5-2[1m]',
                resolvedModel: 'flashway/claude-fable-5-2',
                displayName: 'Claude Fable 5.2 · Flashway',
                supportsEffort: true,
                supportedEffortLevels: [
                  'high',
                  'low',
                  'medium',
                  'max',
                  'xhigh',
                ],
              },
              {
                value: 'flashway/claude-opus-5-5[1m]',
                resolvedModel: 'flashway/claude-opus-5-5',
                displayName: 'Claude Opus 5.5 · Flashway',
                supportsEffort: true,
                supportedEffortLevels: [
                  'low',
                  'medium',
                  'high',
                  'xhigh',
                  'max',
                ],
              },
              {
                value: 'opus',
                resolvedModel: 'flashway/claude-opus-5-5',
                displayName: 'Claude Opus 5.5 · Flashway (Opus)',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
              {
                value: 'sonnet',
                resolvedModel: 'flashway/claude-opus-5-5',
                displayName: 'Claude Opus 5.5 · Flashway (Sonnet)',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
              {
                value: 'haiku',
                resolvedModel: 'flashway/claude-opus-5-5',
                displayName: 'Claude Opus 5.5 · Flashway (Haiku)',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
            ],
          },
        },
      }),
    ].join('\n')

    expect(parseClaudeInitializeModels(stdout)).toEqual([
      {
        id: 'flashway/claude-fable-5-2',
        label: 'Claude Fable 5.2 · Flashway',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'flashway/claude-opus-5-5',
        label: 'Claude Opus 5.5 · Flashway',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    ])
  })

  test('prefers canonical entry even if bare alias without suffix appears first and handles supportsEffort: false', () => {
    const stdout = JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'vela-models',
        response: {
          models: [
            {
              value: 'opus',
              resolvedModel: 'flashway/claude-opus-5-5',
              displayName: 'Opus',
              supportedEffortLevels: ['low', 'high'],
            },
            {
              value: 'flashway/claude-opus-5-5[1m]',
              resolvedModel: 'flashway/claude-opus-5-5',
              displayName: 'Claude Opus 5.5 · Flashway',
              supportedEffortLevels: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
            },
            {
              value: 'claude-haiku-4-5',
              displayName: 'Haiku 4.5',
              supportsEffort: false,
            },
          ],
        },
      },
    })

    expect(parseClaudeInitializeModels(stdout)).toEqual([
      {
        id: 'flashway/claude-opus-5-5',
        label: 'Claude Opus 5.5 · Flashway',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      {
        id: 'claude-haiku-4-5',
        label: 'Haiku 4.5',
        efforts: [],
      },
    ])
  })
})

describe('parseAgyModels', () => {
  test('groups effort variants under shared base slug, orders efforts, and keeps standalone models', () => {
    const stdout = [
      '\r⠋ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-neon-extra-low\tGemini 4 Neon (Extra Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      'claude-opus-5-5-high          Claude Opus 5.5 (High)',
      'claude-opus-5-5-low           Claude Opus 5.5 (Low)',
    ].join('\n')

    expect(parseAgyModels(stdout)).toEqual([
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        efforts: ['extra-low', 'low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        efforts: [],
      },
      {
        id: 'gemini-pro-orchestrator',
        label: 'Orchestrator (Carbon)',
        efforts: [],
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        efforts: ['low', 'high'],
      },
    ])
  })

  test('drops ambiguous slug/label collisions', () => {
    const stdout = [
      // Colliding standalone + grouped base slug
      'foo-model\tFoo Model',
      'foo-model-high\tFoo Model (High)',
      // Conflicting labels under same base slug
      'bar-model-low\tBar Alpha (Low)',
      'bar-model-high\tBar Beta (High)',
      // Two distinct slugs sharing the exact same display label
      'dup-a-low\tShared Label (Low)',
      'dup-b-low\tShared Label (Low)',
      // Clean model survives
      'clean-model-medium\tClean Model (Medium)',
      'clean-model-high\tClean Model (High)',
    ].join('\n')

    expect(parseAgyModels(stdout)).toEqual([
      {
        id: 'clean-model',
        label: 'Clean Model',
        efforts: ['medium', 'high'],
      },
    ])
  })
})

describe('parsePiModels', () => {
  test('parses provider/model preserving slashes inside model and thinking capabilities', () => {
    const stdout = [
      'Loading providers...',
      'provider  model                       context  max-out  thinking  images',
      'magpie    codex/gpt-6.3-astra         272K     128K     yes       yes   ',
      'magpie    flashway/claude-opus-5-5    1M       128K     yes       yes   ',
      'openai    gpt-4o-mini                 128K     16K      no        yes   ',
      'magpie    codex/gpt-6.3-astra         272K     128K     yes       yes   ',
    ].join('\n')

    expect(parsePiModels(stdout)).toEqual([
      {
        id: 'magpie/codex/gpt-6.3-astra',
        label: 'magpie/codex/gpt-6.3-astra',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'magpie/flashway/claude-opus-5-5',
        label: 'magpie/flashway/claude-opus-5-5',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'openai/gpt-4o-mini',
        label: 'openai/gpt-4o-mini',
        efforts: [],
      },
    ])
  })

  test('parses 4-column vela --list-models output including unspecified thinking ("-")', () => {
    const stdout = [
      'provider    model                       context  thinking',
      'anthropic   claude-sonnet-4-5           200K     yes     ',
      'openai      gpt-4o-mini                 128K     no      ',
      'openrouter  anthropic/claude-opus-4-5   1M       -       ',
    ].join('\n')

    expect(parsePiModels(stdout)).toEqual([
      {
        id: 'anthropic/claude-sonnet-4-5',
        label: 'anthropic/claude-sonnet-4-5',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'openai/gpt-4o-mini',
        label: 'openai/gpt-4o-mini',
        efforts: [],
      },
      {
        id: 'openrouter/anthropic/claude-opus-4-5',
        label: 'openrouter/anthropic/claude-opus-4-5',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
    ])
  })
})

describe('HerdrModelCatalog', () => {
  test('caches successes for 10m and misses for 30s, isolated by (machine, engine), with refresh bypass', async () => {
    let clock = 1_000_000
    const calls: HerdrExecOptions[] = []
    let agyShouldFail = false

    const catalog = new HerdrModelCatalog({
      client: {
        machineExec: async (opts) => {
          calls.push(opts)
          const bin = opts.argv?.[0] ?? ''
          if (bin.endsWith('agy')) {
            if (agyShouldFail) {
              return makeExecResult({ code: 1, stderr: 'agy server down' })
            }
            return makeExecResult({
              stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\n',
            })
          }
          return makeExecResult({
            stdout:
              'provider model context max-out thinking images\nmagpie codex/gpt-6.3-astra 272K 128K yes yes\n',
          })
        },
      },
      now: () => clock,
      resolveBinary: (cmd) => `/opt/custom/bin/${cmd}`,
      buildSpawnPath: (bin) => `${bin.slice(0, bin.lastIndexOf('/'))}:/usr/bin`,
      localEnv: {
        ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-local',
        PI_CODING_AGENT_DIR: '/tmp/pi-local',
      },
    })

    // Local probe resolves binary + PATH + local config env
    const first = await catalog.get(null, 'agy')
    expect(first.models).toEqual([
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high'] },
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.on).toBeUndefined()
    expect(calls[0]!.argv).toEqual(['/opt/custom/bin/agy', 'models'])
    expect(calls[0]!.env).toEqual({
      PATH: '/opt/custom/bin:/usr/bin',
      ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-local',
    })

    // Cached within 10m TTL
    clock += CATALOG_SUCCESS_TTL_MS - 1_000
    await catalog.get(null, 'agy')
    expect(calls).toHaveLength(1)

    // Remote machine uses separate cache key and bare argv with `on` (never leaks local env)
    await catalog.get('buildbox', 'agy')
    expect(calls).toHaveLength(2)
    expect(calls[1]!.on).toBe('buildbox')
    expect(calls[1]!.argv).toEqual(['agy', 'models'])
    expect(calls[1]!.env).toBeUndefined()

    // Local codex reads local filesystem without calling machineExec
    const missingHome = mkdtempSync(join(tmpdir(), 'vela-codex-empty-'))
    try {
      const localCatalog = new HerdrModelCatalog({
        client: {
          machineExec: async (opts) => {
            calls.push(opts)
            return makeExecResult()
          },
        },
        localEnv: {},
        localHomeDir: missingHome,
      })
      const codexRes = await localCatalog.get(null, 'codex')
      expect(codexRes.models).toEqual([])
      expect(codexRes.error).toContain('models_cache.json')
      expect(calls).toHaveLength(2)
    } finally {
      rmSync(missingHome, { recursive: true, force: true })
    }

    // Force refresh bypasses TTL and caches misses for 30s
    agyShouldFail = true
    const miss = await catalog.get(null, 'agy', true)
    expect(miss.models).toEqual([])
    expect(miss.error).toContain('agy server down')
    expect(calls).toHaveLength(3)

    clock += CATALOG_MISS_TTL_MS - 1_000
    await catalog.get(null, 'agy')
    expect(calls).toHaveLength(3)

    // After 30s miss TTL expires, re-probes
    agyShouldFail = false
    clock += 2_000
    const recovered = await catalog.get(null, 'agy')
    expect(recovered.models).toHaveLength(1)
    expect(calls).toHaveLength(4)
  })

  test('ignores stale slow probe completions after newer refresh or clear()', async () => {
    const resolvers: Array<(res: HerdrExecResult) => void> = []
    const catalog = new HerdrModelCatalog({
      client: {
        machineExec: () =>
          new Promise<HerdrExecResult>((resolve) => {
            resolvers.push(resolve)
          }),
      },
      resolveBinary: () => null,
    })

    // Start slow probe #1, then trigger refresh #2 which resolves first
    const slowP1 = catalog.get(null, 'agy')
    const fastP2 = catalog.get(null, 'agy', true)
    expect(resolvers).toHaveLength(2)

    resolvers[1]!(
      makeExecResult({ stdout: 'fresh-model-high\tFresh Model (High)\n' }),
    )
    expect((await fastP2).models[0]?.id).toBe('fresh-model')

    // Now resolve slow probe #1 with stale data; cache must retain fresh-model
    resolvers[0]!(
      makeExecResult({ stdout: 'stale-model-low\tStale Model (Low)\n' }),
    )
    await slowP1
    expect((await catalog.get(null, 'agy')).models[0]?.id).toBe('fresh-model')

    // Start probe #3, call clear(), then resolve #3; cache must stay empty (not repopulated)
    const p3 = catalog.get(null, 'pi')
    catalog.clear()
    resolvers[2]!(
      makeExecResult({
        stdout:
          'provider model context max-out thinking images\nmagpie x 100K 10K yes yes\n',
      }),
    )
    await p3
    const p4 = catalog.get(null, 'pi')
    expect(resolvers).toHaveLength(4)
    resolvers[3]!(
      makeExecResult({
        stdout:
          'provider model context max-out thinking images\nmagpie y 100K 10K yes yes\n',
      }),
    )
    expect((await p4).models[0]?.id).toBe('magpie/y')
  })

  test('probes vela locally via listLocalVelaModels callback, local CLI fallback with VELA_DIR, and remote machineExec', async () => {
    const execCalls: HerdrExecOptions[] = []
    let localCallbackCalls = 0
    const withCallback = new HerdrModelCatalog({
      client: {
        machineExec: async (opts) => {
          execCalls.push(opts)
          return makeExecResult({
            stdout: [
              'provider   model              context  thinking',
              'anthropic  claude-sonnet-4-5  200K     yes',
              'openai     gpt-4o-mini        128K     no',
            ].join('\n'),
          })
        },
      },
      listLocalVelaModels: async () => {
        localCallbackCalls++
        return [
          {
            id: 'anthropic/claude-opus-4-6',
            label: 'Claude Opus 4.6 · anthropic',
            efforts: ['off', 'minimal', 'low', 'medium', 'high', 'max'],
          },
        ]
      },
      resolveBinary: (cmd) => `/opt/vela/bin/${cmd}`,
      buildSpawnPath: (bin) => `${bin.slice(0, bin.lastIndexOf('/'))}:/usr/bin`,
      localEnv: { VELA_DIR: '/tmp/vela-local-dir' },
    })

    // Local uses callback without spawning subprocess
    const localRes = await withCallback.get(null, 'vela')
    expect(localRes.models).toEqual([
      {
        id: 'anthropic/claude-opus-4-6',
        label: 'Claude Opus 4.6 · anthropic',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'max'],
      },
    ])
    expect(localCallbackCalls).toBe(1)
    expect(execCalls).toHaveLength(0)

    // Remote uses machineExec with bare vela --list-models and never leaks local VELA_DIR
    const remoteRes = await withCallback.get('buildbox', 'vela')
    expect(remoteRes.models).toEqual([
      {
        id: 'anthropic/claude-sonnet-4-5',
        label: 'anthropic/claude-sonnet-4-5',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'openai/gpt-4o-mini',
        label: 'openai/gpt-4o-mini',
        efforts: [],
      },
    ])
    expect(execCalls).toHaveLength(1)
    expect(execCalls[0]!.on).toBe('buildbox')
    expect(execCalls[0]!.argv).toEqual(['vela', '--list-models'])
    expect(execCalls[0]!.env).toBeUndefined()

    // Local CLI fallback honors VELA_DIR when listLocalVelaModels callback is omitted
    const fallbackCalls: HerdrExecOptions[] = []
    const withoutCallback = new HerdrModelCatalog({
      client: {
        machineExec: async (opts) => {
          fallbackCalls.push(opts)
          return makeExecResult({
            stdout:
              'provider model context thinking\nanthropic claude-sonnet-4-5 200K yes\n',
          })
        },
      },
      resolveBinary: (cmd) => `/opt/vela/bin/${cmd}`,
      buildSpawnPath: (bin) => `${bin.slice(0, bin.lastIndexOf('/'))}:/usr/bin`,
      localEnv: { VELA_DIR: '/tmp/vela-local-dir' },
    })
    const fallbackRes = await withoutCallback.get(null, 'vela')
    expect(fallbackRes.models).toHaveLength(1)
    expect(fallbackCalls[0]!.on).toBeUndefined()
    expect(fallbackCalls[0]!.argv).toEqual([
      '/opt/vela/bin/vela',
      '--list-models',
    ])
    expect(fallbackCalls[0]!.env).toEqual({
      PATH: '/opt/vela/bin:/usr/bin',
      VELA_DIR: '/tmp/vela-local-dir',
    })
  })

  test('discovers local Codex catalog with active profile precedence, tilde expansion, containment, and models_cache fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-codex-local-'))
    const home = join(root, 'home')
    const codexHome = join(home, '.codex')
    const customDir = join(home, 'custom')
    const outsideDir = join(root, 'outside')
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(customDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    try {
      const cachePayload = JSON.stringify({
        models: [
          {
            slug: 'gpt-6.3-astra',
            display_name: 'GPT-6.3-Astra',
            visibility: 'list',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [
              { effort: 'low' },
              { effort: 'high' },
              { effort: 'ultra' },
            ],
          },
          { slug: 'gpt-hidden', visibility: 'hide' },
        ],
      })
      const customPayload = JSON.stringify({
        models: [
          {
            slug: 'gpt-custom-pro',
            display_name: 'GPT Custom Pro',
            visibility: 'list',
            supported_reasoning_levels: [{ effort: 'medium' }],
          },
        ],
      })
      writeFileSync(join(codexHome, 'models_cache.json'), cachePayload)
      writeFileSync(join(customDir, 'models.json'), customPayload)
      writeFileSync(
        join(outsideDir, 'secret.json'),
        JSON.stringify({ models: [{ slug: 'escaped', visibility: 'list' }] }),
      )

      const noopExec = async () => makeExecResult()

      // 1. Default ~/.codex/models_cache.json
      const c1 = new HerdrModelCatalog({
        client: { machineExec: noopExec },
        localEnv: {},
        localHomeDir: home,
      })
      expect((await c1.get(null, 'codex')).models).toEqual([
        {
          id: 'gpt-6.3-astra',
          label: 'GPT-6.3-Astra',
          efforts: ['low', 'high', 'ultra'],
          defaultEffort: 'low',
        },
      ])

      // 2. Active profile model_catalog_json with ~/ expansion beats models_cache.json
      writeFileSync(
        join(codexHome, 'config.toml'),
        [
          'profile = "work"',
          'model_catalog_json = "missing.json"',
          '[profiles.work]',
          'model_catalog_json = "~/custom/models.json"',
        ].join('\n'),
      )
      const c2 = new HerdrModelCatalog({
        client: { machineExec: noopExec },
        localEnv: {},
        localHomeDir: home,
      })
      expect((await c2.get(null, 'codex')).models).toEqual([
        {
          id: 'gpt-custom-pro',
          label: 'GPT Custom Pro',
          efforts: ['medium'],
        },
      ])

      // 3. Traversal outside HOME & CODEX_HOME and symlink escape are rejected and fall back to models_cache.json
      writeFileSync(
        join(codexHome, 'config.toml'),
        `model_catalog_json = "${join(outsideDir, 'secret.json')}"\n`,
      )
      const c3 = new HerdrModelCatalog({
        client: { machineExec: noopExec },
        localEnv: {},
        localHomeDir: home,
      })
      expect((await c3.get(null, 'codex')).models.map((m) => m.id)).toEqual([
        'gpt-6.3-astra',
      ])

      symlinkSync(
        join(outsideDir, 'secret.json'),
        join(codexHome, 'escape-link.json'),
      )
      writeFileSync(
        join(codexHome, 'config.toml'),
        'model_catalog_json = "escape-link.json"\n',
      )
      const c4 = new HerdrModelCatalog({
        client: { machineExec: noopExec },
        localEnv: {},
        localHomeDir: home,
      })
      expect((await c4.get(null, 'codex')).models.map((m) => m.id)).toEqual([
        'gpt-6.3-astra',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('discovers remote SSH Codex catalog in 1-RTT via argv-only POSIX /bin/sh -c without leaking config.toml', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-codex-remote-'))
    const remoteHome = join(root, 'rhome')
    const remoteCodex = join(remoteHome, '.codex')
    const outsideDir = join(root, 'outside')
    mkdirSync(remoteCodex, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    try {
      writeFileSync(
        join(remoteCodex, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.2-astra',
              display_name: 'GPT-6.2-Astra',
              visibility: 'list',
              default_reasoning_level: 'medium',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
              ],
            },
          ],
        }),
      )
      writeFileSync(
        join(remoteCodex, 'custom.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-remote-profile',
              display_name: 'GPT Remote Profile',
              visibility: 'list',
              supported_reasoning_levels: [{ effort: 'xhigh' }],
            },
          ],
        }),
      )
      writeFileSync(
        join(outsideDir, 'secret.json'),
        JSON.stringify({ models: [{ slug: 'escaped', visibility: 'list' }] }),
      )
      writeFileSync(
        join(remoteCodex, 'config.toml'),
        [
          'profile = "prod"',
          '[mcp_servers.secret.env]',
          'API_TOKEN = "SUPER_SECRET_DO_NOT_LEAK"',
          '[profiles.prod]',
          'model_catalog_json = "custom.json"',
        ].join('\n'),
      )

      const calls: HerdrExecOptions[] = []
      const runRemoteSh = (opts: HerdrExecOptions): HerdrExecResult => {
        calls.push(opts)
        expect(opts.on).toBe('gpu-box')
        expect(opts.argv).toEqual([
          '/bin/sh',
          '-c',
          CODEX_REMOTE_CATALOG_SCRIPT,
        ])
        const proc = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: remoteHome },
        })
        const stdoutBytes = Buffer.from(proc.stdout ?? Buffer.alloc(0))
        const stderrBytes = Buffer.from(proc.stderr ?? Buffer.alloc(0))
        return {
          stdout: stdoutBytes.toString('utf8'),
          stderr: stderrBytes.toString('utf8'),
          stdoutBytes,
          stderrBytes,
          stdoutBase64: stdoutBytes.toString('base64'),
          stderrBase64: stderrBytes.toString('base64'),
          code: proc.status,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 5,
        }
      }

      const catalog = new HerdrModelCatalog({
        client: {
          machineExec: async (opts) => {
            const res = runRemoteSh(opts)
            expect(res.stdout).not.toContain('SUPER_SECRET_DO_NOT_LEAK')
            return res
          },
        },
      })

      // Active profile custom.json selected in 1 RTT
      const res1 = await catalog.get('gpu-box', 'codex')
      expect(calls).toHaveLength(1)
      expect(res1.models).toEqual([
        {
          id: 'gpt-remote-profile',
          label: 'GPT Remote Profile',
          efforts: ['xhigh'],
        },
      ])

      // Outside path in remote config.toml is rejected and falls back to models_cache.json in 1 RTT
      writeFileSync(
        join(remoteCodex, 'config.toml'),
        `model_catalog_json = "${join(outsideDir, 'secret.json')}"\n`,
      )
      const res2 = await catalog.get('gpu-box', 'codex', true)
      expect(calls).toHaveLength(2)
      expect(res2.models).toEqual([
        {
          id: 'gpt-6.2-astra',
          label: 'GPT-6.2-Astra',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ])

      // Missing remote catalog fails cleanly
      rmSync(remoteCodex, { recursive: true, force: true })
      const res3 = await catalog.get('gpu-box', 'codex', true)
      expect(res3.models).toEqual([])
      expect(res3.error).toContain('not found on remote host')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('matches short Codex slugs to gateway-prefixed catalog entries (preferring active config model) so reasoning effort switching works behind gateways', async () => {
    const singleGateway: HerdrModelChoice[] = [
      {
        id: 'gate/gpt-5.4',
        label: 'gate/gpt-5.4',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ]
    expect(resolveCodexModelId('gpt-5.4', singleGateway)).toBe('gate/gpt-5.4')
    expect(resolveCodexModelId('GPT-5.4', singleGateway)).toBe('gate/gpt-5.4')

    const multiGateway: HerdrModelChoice[] = [
      {
        id: 'gate-a/gpt-5.4',
        label: 'gate-a/gpt-5.4',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: 'gate-b/gpt-5.4',
        label: 'gate-b/gpt-5.4',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ]
    // Ambiguous without preferred config model leaves short slug untouched.
    expect(resolveCodexModelId('gpt-5.4', multiGateway)).toBe('gpt-5.4')

    const root = mkdtempSync(join(tmpdir(), 'vela-codex-gw-'))
    try {
      const codexDir = join(root, '.codex')
      mkdirSync(codexDir, { recursive: true })
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['profile = "gw"', '[profiles.gw]', 'model = "gate-b/gpt-5.4"'].join(
          '\n',
        ),
      )
      writeFileSync(
        join(codexDir, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gate-a/gpt-5.4',
              display_name: 'gate-a/gpt-5.4',
              visibility: 'list',
              supported_reasoning_levels: [{ effort: 'medium' }],
            },
            {
              slug: 'gate-b/gpt-5.4',
              display_name: 'gate-b/gpt-5.4',
              visibility: 'list',
              supported_reasoning_levels: [
                { effort: 'medium' },
                { effort: 'xhigh' },
              ],
            },
          ],
        }),
      )
      const catalog = new HerdrModelCatalog({
        client: { machineExec: async () => makeExecResult() },
        localHomeDir: root,
        localEnv: {},
      })
      const lookup = await catalog.get(null, 'codex')
      const term = makeTerminal({
        address: 't-codex-gw',
        engine: 'codex',
        argv: ['codex'],
        status: { state: 'idle', app: 'codex' },
      }) as HerdrTerminal
      const state = assembleHerdrModelState({
        terminal: term,
        via: 'codex',
        models: lookup.models,
        parsed: {
          model: 'gpt-5.4',
          modelLabel: 'gpt-5.4',
          effort: 'medium',
          mode: 'default',
        },
        meta: null,
        activeConfigModel: lookup.activeConfigModel,
      })
      expect(state.current.model).toBe('gate-b/gpt-5.4')
      expect(state.efforts).toEqual(['medium', 'xhigh'])

      // executeSlashChange('effort') resolves short slug to gateway-prefixed slug before issuing /model.
      const sentCommands: string[] = []
      const res = await executeSlashChange(
        {
          client: {
            get: async () => term,
            keys: async () => ({ turn: 1, status: 'idle' }),
            readScreen: async () => ({
              text: 'Model changed to gate/gpt-5.4 (high)\n› \ngpt-5.4 high · 100% left',
              cols: 80,
              rows: 24,
              cursor: [0, 0] as [number, number],
            }),
          },
          isDisposed: () => false,
          pollIntervalMs: 1,
          confirmTimeoutMs: 50,
          modeStepDelayMs: 1,
          modeStepPollMs: 10,
          sleep: async () => {},
          now: () => 1_000,
          safeReadTranscriptMeta: async () => null,
          buildState: async (_t, _v, opts) => ({
            ...state,
            models: singleGateway,
            current: {
              ...state.current,
              model: 'gate/gpt-5.4',
              ...opts?.overrideCurrent,
            },
          }),
          sendSlashCommand: async (_addr, cmd) => {
            sentCommands.push(cmd)
            return null
          },
          verifyLiveAndSafeScreen: async () => ({
            ok: true,
            live: term,
            via: 'codex',
            screen: '› \ngpt-5.4 medium · 100% left',
          }),
        },
        term,
        'codex',
        state.binding,
        'effort',
        'high',
        '› \ngpt-5.4 medium · 100% left',
        {
          ...state,
          models: singleGateway,
          current: { model: 'gpt-5.4', effort: 'medium', mode: 'default' },
        },
      )
      expect(res.ok).toBe(true)
      expect(sentCommands).toEqual(['/model gate/gpt-5.4 --reasoning=high'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
