import { expect, test } from 'bun:test'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import {
  containerOperations,
  dockerContainerId,
} from '../../../src/runtime/docker/container.ts'
import { withDockerCwd } from '../../../src/runtime/docker/operations.ts'
import type { EnvironmentBoundaryPolicy } from '../../../src/runtime/environment-types.ts'
import {
  createEnvironmentRegistryForTest,
  EnvironmentRegistry,
  updateEnvironmentRegistryConfig,
} from '../../../src/runtime/environments.ts'
import { envInstanceId } from '../../../src/shared/execution.ts'

const policy = {
  network: 'restricted',
  allow: ['example.com'],
  env: { REGION: '$OWNER_REGION' },
  credentials: {
    TOKEN: { value: '$OWNER_TOKEN', origins: ['https://example.com'] },
  },
  skills: ['review'],
  mcp: ['issues'],
  prompts: ['plan'],
} satisfies EnvironmentBoundaryPolicy

test('owner policy exposes only boundary fields and keeps host references unresolved', () => {
  const registry = new EnvironmentRegistry({
    dataDir: '/unused',
    environments: {
      dev: { image: 'fixture', ...policy },
      explicit: { type: 'docker', image: 'fixture' },
    },
  })
  expect(registry.policyFor('dev')).toEqual(policy)
  expect(registry.policyFor('explicit')?.network).toBe('on')
  expect(registry.policyFor('local')).toBeUndefined()
  expect(registry.policyFor('unknown')).toBeUndefined()
})

test('owner MCP and prompt policies require explicit names and allow an offline declaration', () => {
  const policyFor = (fields: object) =>
    new EnvironmentRegistry({
      dataDir: '/unused',
      environments: { dev: { image: 'fixture', network: 'off', ...fields } },
    }).policyFor('dev')
  const valid = { mcp: ['Issues_2-API'], prompts: ['review.v2'] }
  expect(policyFor(valid)).toEqual({ network: 'off', ...valid })
  for (const key of ['mcp', 'prompts']) {
    for (const name of [
      '',
      '*',
      'foo*',
      'a/b',
      'a\\b',
      'a..b',
      'a b',
      'a\n',
      'a\0b',
    ]) {
      expect(() => policyFor({ [key]: [name] })).toThrow(key)
    }
  }
  expect(() => policyFor({ mcp: ['server.v2'] })).toThrow('mcp')
})

test('JSON variable maps preserve valid names that also exist on Object.prototype', () => {
  const env = { ['__proto__']: 'legacy', constructor: 'build' }
  const registry = new EnvironmentRegistry({
    dataDir: '/unused',
    environments: { dev: { image: 'fixture', env } },
  })
  expect(Object.entries(registry.policyFor('dev')!.env!)).toEqual(
    Object.entries(env),
  )
})

const target = {
  sessionId: 's',
  location: { environment: 'dev', cwd: '/workspace' },
}

for (const [label, fields, error] of [
  ['missing host value', { env: { LOCALE: '$UNSET' } }, /UNSET.*unset/],
  ['invalid name', { env: { 'BAD-NAME': 'x' } }, /env/],
  ['non-string value', { env: { LANG: 1 } }, /env/],
  ['invalid map', { env: ['LANG'] }, /env/],
  ['NUL in literal', { env: { LANG: 'a\u0000b' } }, /NUL/],
  ['NUL in host value', { env: { LANG: '$BAD_VALUE' } }, /NUL/],
  [
    'guest credential collision',
    { credentials: policy.credentials, env: { TOKEN: 'x' } },
    /credential/,
  ],
  [
    'host credential reference',
    { credentials: policy.credentials, env: { ALIAS: '$OWNER_TOKEN' } },
    /credential/,
  ],
  ['wildcard skill', { skills: ['*'] }, /skill name/],
  ['skill path', { skills: ['nested/skill'] }, /skill name/],
  ['unknown backend', { type: 'other' }, /type/],
  ...[
    'HOME',
    'TMPDIR',
    'HTTP_PROXY',
    'https_proxy',
    'No_Proxy',
    'ALL_PROXY',
    'ftp_proxy',
  ].map((key) => [key, { env: { [key]: 'x' } }, /reserved/] as const),
  ...['skills', 'mcp', 'prompts'].map(
    (key) => [key, { [key]: [1] }, new RegExp(key)] as const,
  ),
] as const) {
  test(`rejects ${label} before opening Docker`, async () => {
    let calls = 0
    const registry = createEnvironmentRegistryForTest({
      dataDir: '/unused',
      environments: { dev: { image: 'fixture', ...fields } },
      hostEnv: { OWNER_TOKEN: 'synthetic', BAD_VALUE: 'a\u0000b' },
      openDocker: async () => {
        calls++
        throw Error('unexpected Docker open')
      },
    })
    await expect(registry.resolve(target)).rejects.toThrow(error)
    expect(calls).toBe(0)
    await registry.dispose()
  })
}

test('reload compares nested owner policy and ignores JSON object key order', async () => {
  const dev = {
    image: 'fixture',
    env: { A: '1', B: '2' },
    skills: ['s'],
    mcp: ['m'],
    prompts: ['p'],
  }
  const registry = createEnvironmentRegistryForTest({
    dataDir: '/unused',
    environments: { dev },
    openDocker: async () => createLocalExecutionEnv({ cwd: '/workspace' }),
  })
  try {
    await registry.resolve(target)
    updateEnvironmentRegistryConfig(registry, {
      dev: { ...dev, env: { B: '2', A: '1' } },
    })
    for (const change of [
      { env: { A: 'new', B: '2' } },
      { skills: [] },
      { mcp: ['x'] },
      { prompts: [] },
    ]) {
      expect(() =>
        updateEnvironmentRegistryConfig(registry, {
          dev: { ...dev, ...change },
        }),
      ).toThrow('explicit owner restart required')
    }
    expect(registry.policyFor('dev')?.skills).toEqual(['s'])
  } finally {
    await registry.dispose()
  }
})

test('a mock sandbox handle supplies the normalized cwd view, liveness and cleanup', async () => {
  const env = createLocalExecutionEnv({ cwd: '/workspace' })
  let probes = 0,
    closes = 0
  const registry = createEnvironmentRegistryForTest({
    dataDir: '/unused',
    environments: { dev: { image: 'fixture', ...policy } },
    provider: {
      async open(spec, ctx) {
        expect(spec).toEqual({ type: 'docker', image: 'fixture', policy })
        expect(ctx.cwd).toBe('/workspace')
        return {
          env,
          instanceId: 'mock-id',
          scopeToCwd: (cwd) => ({ ...env, cwd }),
          status: async () => {
            probes++
            return 'running'
          },
          cleanup: async () => {
            closes++
          },
        }
      },
    },
  })
  try {
    await registry.resolve(target)
    const view = await registry.resolve({
      ...target,
      location: { environment: 'dev', cwd: '/workspace/a/../b' },
    })
    expect(view?.cwd).toBe('/workspace/b')
    expect(probes).toBe(1)
  } finally {
    await registry.dispose()
  }
  expect(closes).toBe(1)
})

test('Docker base and cwd views carry the same instance identity under the legacy alias', async () => {
  const base = containerOperations('immutable-id', 'dev', '/workspace', '')
  expect(dockerContainerId).toBe(envInstanceId)
  const view = base[withDockerCwd]!('/workspace/sub')
  for (const env of [base, view]) {
    expect(env[envInstanceId]).toBe('immutable-id')
    expect(env[dockerContainerId]).toBe('immutable-id')
  }
  await base.cleanup()
})
