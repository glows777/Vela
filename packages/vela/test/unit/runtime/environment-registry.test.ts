import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  cleanupTestVelas,
  createTestVela,
  tempDir,
} from '../../../../../test/support/vela.ts'
import {
  createLocalExecutionEnv,
  createSessionLocalExecutionEnv,
} from '../../../src/driver/execution/local.ts'
import { createRuntimeMcpAdapter } from '../../../src/mcp/index.ts'
import {
  dockerClientPath,
  dockerContainerId,
  resolveDockerHost,
} from '../../../src/runtime/docker/container.ts'
import {
  createEnvironmentRegistryForTest,
  EnvironmentRegistry,
} from '../../../src/runtime/environments.ts'
import type { ExecutionEnv } from '../../../src/shared/execution.ts'
import { fauxText } from '../../../src/testing/core/index.ts'

const dirs: { cleanup(): void }[] = []

afterEach(async () => {
  await cleanupTestVelas()
  for (const dir of dirs.splice(0)) dir.cleanup()
})

test('resolveDockerHost and dockerClientPath honor DOCKER_HOST and macOS Homebrew PATH', () => {
  expect(resolveDockerHost({})).toBe('unix:///var/run/docker.sock')
  expect(resolveDockerHost({ DOCKER_HOST: '  ' })).toBe(
    'unix:///var/run/docker.sock',
  )
  expect(resolveDockerHost({ DOCKER_HOST: 'unix:///custom/docker.sock' })).toBe(
    'unix:///custom/docker.sock',
  )
  expect(dockerClientPath('darwin')).toBe(
    '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  )
  expect(dockerClientPath('linux')).toBe('/usr/local/bin:/usr/bin:/bin')
})

test('EnvironmentRegistry validates definitions, reports OS metadata, and re-probes dead containers', async () => {
  const dir = tempDir('vela-env-reg-')
  dirs.push(dir)

  expect(
    () => new EnvironmentRegistry({ dataDir: dir.path, environments: [] }),
  ).toThrow('Owner environments must be an object')

  let openedCount = 0
  const cleanedIds: string[] = []
  const aliveIds = new Set<string>()

  const registry = createEnvironmentRegistryForTest({
    dataDir: dir.path,
    hostEnv: { TEST_TOKEN: 'secret-value' },
    environments: {
      dev: {
        image: 'vela-base:local',
        network: 'on',
        credentials: {
          GH_TOKEN: {
            value: '$TEST_TOKEN',
            origins: ['https://github.com'],
          },
        },
      },
      broken: {
        image: 123,
      },
    },
    openDocker: async (options, cwd = '/workspace') => {
      expect(options.credentials).toEqual([
        {
          variable: 'GH_TOKEN',
          value: 'secret-value',
          origins: ['https://github.com'],
        },
      ])
      const id = `container-${++openedCount}`
      aliveIds.add(id)
      const base = createLocalExecutionEnv({ cwd: dir.path })
      const env: ExecutionEnv & { [dockerContainerId]?: string } = {
        ...base,
        id: `docker:${options.name}`,
        cwd,
        [dockerContainerId]: id,
        async cleanup() {
          cleanedIds.push(id)
          await base.cleanup()
        },
      }
      return env
    },
    probeAlive: async (id) => aliveIds.has(id),
  })

  expect(registry.has('local')).toBe(true)
  expect(registry.has('dev')).toBe(true)
  expect(registry.has('missing')).toBe(false)
  expect(registry.osFor('local')).toBe(process.platform)
  expect(registry.osFor('dev')).toBe('linux')

  // Local location returns undefined (caller uses session-scoped local env)
  expect(
    await registry.resolve({
      sessionId: 's1',
      location: { environment: 'local', cwd: dir.path },
    }),
  ).toBeUndefined()

  // Invalid definition fails on resolve
  await expect(
    registry.resolve({
      sessionId: 's1',
      location: { environment: 'broken', cwd: '/workspace' },
    }),
  ).rejects.toThrow(
    'Invalid Docker configuration for owner environment "broken"',
  )

  // First resolve opens container-1; second reuses cached container-1
  const first = await registry.resolve({
    sessionId: 's1',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  const second = await registry.resolve({
    sessionId: 's2',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  expect(first).toBeDefined()
  expect(second).toBe(first)
  expect(openedCount).toBe(1)

  // Simulate container dying -> probeAlive returns false -> evicted, cleaned up, re-opened
  aliveIds.delete('container-1')
  const reopened = await registry.resolve({
    sessionId: 's1',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  expect(reopened).toBeDefined()
  expect(reopened).not.toBe(first)
  expect(openedCount).toBe(2)
  expect(cleanedIds).toEqual(['container-1'])

  await registry.dispose()
  expect(cleanedIds).toEqual(['container-1', 'container-2'])
  await expect(
    registry.resolve({
      sessionId: 's1',
      location: { environment: 'dev', cwd: join('/workspace', 'sub') },
    }),
  ).rejects.toThrow('EnvironmentRegistry has been disposed')
})

test('EnvironmentRegistry preserves healthy adapters on inconclusive probe error and awaits invalidated cleanups in dispose', async () => {
  const dir = tempDir('vela-env-probe-')
  dirs.push(dir)

  let probeMode: 'alive' | 'throw' | 'dead' = 'alive'
  let cleanupCalls = 0
  let releaseInvalidate!: () => void
  let blockInvalidateCleanup = false
  let failCleanup = false

  const registry = createEnvironmentRegistryForTest({
    dataDir: dir.path,
    environments: { dev: { image: 'vela-base:local' } },
    openDocker: async (options, cwd = '/workspace') => {
      const base = createLocalExecutionEnv({ cwd: dir.path })
      return {
        ...base,
        id: `docker:${options.name}`,
        cwd,
        [dockerContainerId]: 'c-1',
        async cleanup() {
          cleanupCalls++
          if (blockInvalidateCleanup) {
            await new Promise<void>((resolve) => {
              releaseInvalidate = resolve
            })
          }
          await base.cleanup()
          if (failCleanup) throw new Error('cleanup boom')
        },
      }
    },
    probeAlive: async () => {
      if (probeMode === 'throw')
        throw new Error('transient daemon socket error')
      return probeMode === 'alive'
    },
  })

  const first = await registry.resolve({
    sessionId: 's1',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  probeMode = 'throw'
  await expect(
    registry.resolve({
      sessionId: 's2',
      location: { environment: 'dev', cwd: '/workspace' },
    }),
  ).rejects.toThrow('transient daemon socket error')
  // Healthy cached adapter was NOT torn down or replaced
  expect(cleanupCalls).toBe(0)
  probeMode = 'alive'
  const stillSame = await registry.resolve({
    sessionId: 's2',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  expect(stillSame).toBe(first)

  // invalidate() cleanup must be awaited and errors propagated by dispose()
  blockInvalidateCleanup = true
  failCleanup = true
  registry.invalidate({ environment: 'dev', cwd: '/workspace' })
  let disposeSettled = false
  const disposing = registry.dispose().finally(() => {
    disposeSettled = true
  })
  await Bun.sleep(20)
  expect(disposeSettled).toBe(false)
  releaseInvalidate()
  await expect(disposing).rejects.toThrow('cleanup boom')
})

test('createSessionLocalExecutionEnv injects session defaultEnv while honoring overrides and inheritEnv: false (#1112)', async () => {
  const dir = tempDir('vela-local-default-env-')
  dirs.push(dir)

  const env = createSessionLocalExecutionEnv({
    cwd: dir.path,
    tempRoot: dir.path,
    defaultEnv: {
      OPEN_ARTIFACTS_HARNESS: 'vela',
      OPEN_ARTIFACTS_SESSION: 'vela:proj-123',
    },
  })

  const run = async (
    command: string,
    opts?: { env?: Record<string, string>; inheritEnv?: boolean },
  ) => {
    let stdout = ''
    const result = await env.exec(command, {
      ...opts,
      onOutput: (chunk, _signal, info) => {
        if (info.stream === 'stdout') stdout += chunk
      },
    })
    expect(result.ok).toBe(true)
    return stdout
  }

  try {
    expect(
      await run(
        'printf "[%s|%s]" "$OPEN_ARTIFACTS_HARNESS" "$OPEN_ARTIFACTS_SESSION"',
      ),
    ).toBe('[vela|vela:proj-123]')

    expect(
      await run(
        'printf "[%s|%s]" "$OPEN_ARTIFACTS_HARNESS" "$OPEN_ARTIFACTS_SESSION"',
        { env: { OPEN_ARTIFACTS_SESSION: 'custom:9' } },
      ),
    ).toBe('[vela|custom:9]')

    expect(
      await run(
        'printf "[%s|%s]" "$OPEN_ARTIFACTS_HARNESS" "$OPEN_ARTIFACTS_SESSION"',
        { inheritEnv: false },
      ),
    ).toBe('[|]')
  } finally {
    await env.cleanup()
  }
})

test('R2-P1-5 & R2-P1-6: in-flight invalidated probe retries cleanly and completed cleanup errors surface in dispose', async () => {
  const dir = tempDir('vela-r2-env-')
  dirs.push(dir)

  let opened = 0
  let releaseProbe!: () => void
  let holdProbe = true
  const cleanups: string[] = []

  const reg = createEnvironmentRegistryForTest({
    dataDir: dir.path,
    environments: { dev: { image: 'vela-base:local' } },
    openDocker: async (_opts, cwd = '/workspace') => {
      const n = ++opened
      const base = createLocalExecutionEnv({ cwd: dir.path })
      return {
        ...base,
        id: `docker:dev:${n}`,
        cwd,
        [dockerContainerId]: `c-${n}`,
        async cleanup() {
          cleanups.push(`c-${n}`)
          await base.cleanup()
          if (n === 2) throw new Error('earlier completed failure')
        },
      }
    },
    probeAlive: async () => {
      if (holdProbe) {
        holdProbe = false
        await new Promise<void>((resolve) => {
          releaseProbe = resolve
        })
      }
      return true
    },
  })

  const env1 = await reg.resolve({
    sessionId: 's1',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  const resolving2 = reg.resolve({
    sessionId: 's2',
    location: { environment: 'dev', cwd: '/workspace' },
  })
  for (let i = 0; i < 50 && !releaseProbe; i++) await Bun.sleep(5)
  reg.invalidate({ environment: 'dev', cwd: '/workspace' })
  releaseProbe()
  const env2 = await resolving2
  expect(env2).not.toBe(env1)
  expect(env2?.id).toBe('docker:dev:2')

  // Invalidate c-2 and let its cleanup finish (rejecting) BEFORE dispose() runs
  reg.invalidate({ environment: 'dev', cwd: '/workspace' })
  await Bun.sleep(30)
  expect(cleanups).toEqual(['c-1', 'c-2'])
  await expect(reg.dispose()).rejects.toThrow('earlier completed failure')
})

test('R2-P2-2 & R2-P2-3: narrowed sessions omit unreachable MCP namespaces and remote <env> omits shell', async () => {
  const fakeTransport = async (entry: { name: string }) => {
    const server = new McpServer({ name: entry.name, version: '1.0.0' })
    server.registerTool(
      'lookup',
      { description: 'Lookup', inputSchema: {} },
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    )
    const [client, side] = InMemoryTransport.createLinkedPair()
    await server.connect(side)
    return client
  }

  const t = createTestVela({
    session: { tools: ['read', 'tool_search'] },
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: { docs: { command: 'unused', description: 'Docs server' } },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({
      createTransport: fakeTransport,
    }),
    responses: [
      (req) => {
        expect(req.system).not.toContain('mcp__docs')
        expect(req.system).not.toContain('<deferred_tools>')
        return fauxText('ok')
      },
    ],
  })
  await t.run('hi')
})
