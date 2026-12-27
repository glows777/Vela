import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  listDirectDrivers,
  listLocalVelaModelsDirect,
  readDirectModelsConfig,
  removeDirectProvider,
  saveDirectModelSetup,
  setDirectDefaultDriver,
  upsertDirectProvider,
} from '../src/main/settings/models-direct.ts'
import { MODELS_CONFIG_REQUEST } from '../src/shared/models-config.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const tempDirs: string[] = []
const activeServers: Array<{ stop(closeActiveConnections?: boolean): void }> =
  []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const server of activeServers.splice(0)) {
    server.stop(true)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice E1: Direct ~/.vela Settings > Models read/write (0 vela daemon)', () => {
  test('reads clean initial state, saves verified custom provider & model to 0600 files, preserves unrelated keys, and never leaks raw keys', async () => {
    const agentDir = makeTempDir('vela-models-agent-')
    const userDataDir = makeTempDir('vela-models-userdata-')

    // Seed unrelated config & auth fields to prove non-destructive atomic updates.
    writeFileSync(
      join(agentDir, 'config.json'),
      JSON.stringify(
        {
          lark: { appId: 'cli_keep_me', chats: ['oc_keep'] },
          limits: { maxSteps: 40 },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )
    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify(
        { openai: { type: 'api_key', key: 'sk-existing-openai-secret' } },
        null,
        2,
      ),
      { mode: 0o600 },
    )

    const initial = readDirectModelsConfig({
      agentDir,
      userDataDir,
      env: {},
    })
    expect(initial.folder).toBe(agentDir)
    expect(initial.defaultDriver).toBe('vela')
    expect(initial.setup).toEqual({ required: false }) // openai has key in auth.json
    const openai = initial.providers.find((p) => p.name === 'openai')
    expect(openai?.credential).toBe('auth.json')
    expect(JSON.stringify(initial)).not.toContain('sk-existing-openai-secret')

    // Spin up a REAL local HTTP server to test real provider verification without mocks
    let lastAuthHeader = ''
    let lastBody: Record<string, unknown> | null = null
    let rejectNext = false
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        lastAuthHeader = req.headers.get('authorization') ?? ''
        lastBody = (await req.json()) as Record<string, unknown>
        if (rejectNext) {
          return new Response('invalid api key', { status: 401 })
        }
        return Response.json({
          id: 'chatcmpl-ok',
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        })
      },
    })
    activeServers.push(server)

    // 1. Failed verification must NOT touch auth.json or config.json
    rejectNext = true
    await expect(
      saveDirectModelSetup(
        { agentDir, userDataDir, env: {} },
        {
          provider: 'local-lab',
          model: 'lab-mini',
          key: 'sk-wrong-key',
          custom: {
            api: 'openai-completions',
            baseUrl: `${server.url.origin}/v1`,
          },
        },
      ),
    ).rejects.toThrow(/401/)
    expect(readFileSync(join(agentDir, 'auth.json'), 'utf8')).not.toContain(
      'sk-wrong-key',
    )

    // 2. Successful verification writes config.json + auth.json atomically with 0600 perms
    rejectNext = false
    const saved = await saveDirectModelSetup(
      { agentDir, userDataDir, env: {} },
      {
        provider: 'local-lab',
        model: 'lab-mini',
        thinkingLevel: 'medium',
        key: 'sk-verified-lab-key',
        custom: {
          api: 'openai-completions',
          baseUrl: `${server.url.origin}/v1`,
        },
      },
    )
    expect(lastAuthHeader).toBe('Bearer sk-verified-lab-key')
    expect(lastBody?.model).toBe('lab-mini')
    expect(saved.model).toBe('local-lab/lab-mini')
    expect(saved.thinkingLevel).toBe('medium')
    expect(saved.setup).toEqual({ required: false })
    expect(JSON.stringify(saved)).not.toContain('sk-verified-lab-key')

    const configOnDisk = JSON.parse(
      readFileSync(join(agentDir, 'config.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(configOnDisk.model).toBe('local-lab/lab-mini')
    expect(configOnDisk.lark).toEqual({
      appId: 'cli_keep_me',
      chats: ['oc_keep'],
    })
    expect(configOnDisk.limits).toEqual({ maxSteps: 40 })
    expect(statSync(join(agentDir, 'config.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(agentDir, 'auth.json')).mode & 0o777).toBe(0o600)

    const authOnDisk = JSON.parse(
      readFileSync(join(agentDir, 'auth.json'), 'utf8'),
    ) as Record<string, { type: string; key: string }>
    expect(authOnDisk.openai?.key).toBe('sk-existing-openai-secret')
    expect(authOnDisk['local-lab']?.key).toBe('sk-verified-lab-key')

    // 3. Direct local Vela models list includes openai + local-lab only (credentialed providers)
    const velaModels = listLocalVelaModelsDirect({
      agentDir,
      userDataDir,
      env: {},
    })
    expect(velaModels.some((m) => m.id === 'local-lab/lab-mini')).toBe(true)
    expect(velaModels.some((m) => m.id === 'openai/gpt-5.5')).toBe(true)
    expect(velaModels.some((m) => m.id.startsWith('anthropic/'))).toBe(false)

    // 4. Upsert & remove custom provider cleanly updates config.json & auth.json
    const upserted = upsertDirectProvider(
      { agentDir, userDataDir, env: {} },
      {
        name: 'local-lab',
        api: 'openai-completions',
        baseUrl: `${server.url.origin}/v1`,
        models: [{ id: 'lab-mini' }, { id: 'lab-pro', reasoning: false }],
      },
    )
    const customEntry = upserted.providers.find((p) => p.name === 'local-lab')
    expect(customEntry?.models.map((m) => m.id)).toEqual([
      'lab-mini',
      'lab-pro',
    ])

    const afterRemove = removeDirectProvider(
      { agentDir, userDataDir, env: {} },
      'local-lab',
      { removeCredential: true },
    )
    expect(afterRemove.providers.some((p) => p.name === 'local-lab')).toBe(
      false,
    )
    expect(afterRemove.model).toBeUndefined()
    const authAfterRemove = JSON.parse(
      readFileSync(join(agentDir, 'auth.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(authAfterRemove['local-lab']).toBeUndefined()
    expect(authAfterRemove.openai).toBeDefined()
  })

  test('detects local engine availability from PATH, sets defaultDriver in isolated userDataDir, and rejects legacy v0.8 profiles', () => {
    const agentDir = makeTempDir('vela-models-dev-')
    const userDataDir = makeTempDir('vela-models-dev-ud-')
    const fakeBin = makeTempDir('vela-fake-bin-')

    for (const bin of ['claude', 'pi']) {
      const binPath = join(fakeBin, bin)
      writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      chmodSync(binPath, 0o755)
    }

    const env = { PATH: fakeBin }
    const drivers = listDirectDrivers({ env })
    expect(drivers.find((d) => d.id === 'vela')?.available).toBe(true)
    expect(drivers.find((d) => d.id === 'claude-code')?.available).toBe(true)
    expect(drivers.find((d) => d.id === 'pi')?.available).toBe(true)
    expect(drivers.find((d) => d.id === 'codex')?.available).toBe(false)

    const updated = setDirectDefaultDriver(
      { agentDir, userDataDir, env },
      'claude-code',
    )
    expect(updated.defaultDriver).toBe('claude-code')
    expect(existsSync(join(userDataDir, 'desktop-preferences.json'))).toBe(true)
    expect(existsSync(join(agentDir, 'desktop-preferences.json'))).toBe(false)

    expect(() =>
      setDirectDefaultDriver({ agentDir, userDataDir, env }, 'codex'),
    ).toThrow(/unavailable/)

    const legacyDir = makeTempDir('vela-legacy-v08-')
    writeFileSync(join(legacyDir, 'settings.json'), '{}')
    expect(() =>
      readDirectModelsConfig({ agentDir: legacyDir, env: {} }),
    ).toThrow(/legacy config/)
  })

  test('rejects malformed IPC boundary payloads in upsertDirectProvider, saveDirectModelSetup, and removeDirectProvider without writing', async () => {
    const agentDir = makeTempDir('vela-models-malformed-')
    const opts = { agentDir, env: {} }

    expect(() => upsertDirectProvider(opts, null)).toThrow(/Invalid provider/)
    expect(() => upsertDirectProvider(opts, 'not-an-object')).toThrow(
      /Invalid provider/,
    )
    expect(() =>
      upsertDirectProvider(opts, {
        name: '__proto__',
        api: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'm1' }],
      }),
    ).toThrow(/Invalid provider name/)
    expect(() =>
      upsertDirectProvider(opts, {
        name: 'bad/slash',
        api: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'm1' }],
      }),
    ).toThrow(/Invalid provider name/)
    expect(() =>
      upsertDirectProvider(opts, {
        name: 'demo',
        api: 'openai-completions',
        baseUrl: 123,
        models: [{ id: 'm1' }],
      }),
    ).toThrow(/base URL/)
    expect(() =>
      upsertDirectProvider(opts, {
        name: 'demo',
        api: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        models: 'not-an-array',
      }),
    ).toThrow(/list of models/)
    expect(() =>
      upsertDirectProvider(opts, {
        name: 'demo',
        api: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        models: [{ id: 'm1' }],
        apiKey: 42,
      }),
    ).toThrow(/API key must be text/)
    await expect(
      saveDirectModelSetup(opts, {
        provider: 'demo',
        model: 'm1',
        key: 'sk-1',
        custom: { api: 'openai-completions', baseUrl: { bad: true } },
      }),
    ).rejects.toThrow(/base URL/)
    expect(() => removeDirectProvider(opts, 'constructor')).toThrow(
      /Invalid provider name/,
    )
    expect(existsSync(join(agentDir, 'config.json'))).toBe(false)
    expect(existsSync(join(agentDir, 'auth.json'))).toBe(false)
  })

  test('preload modelsConfig proxy forwards all 7 methods over MODELS_CONFIG_REQUEST', async () => {
    const preloadPath = resolve(DESKTOP_ROOT, 'src/preload/models-config.ts')
    const script = `
      import { mock } from 'bun:test';
      const invoked = [];
      mock.module('electron', () => ({
        ipcRenderer: {
          invoke: async (channel, payload) => {
            invoked.push({ channel, payload });
            return payload;
          },
        },
      }));
      const { createModelsConfigBridge } = await import(${JSON.stringify(preloadPath)});
      const bridge = createModelsConfigBridge();
      await bridge.getState();
      await bridge.saveModel({ provider: 'openai', model: 'gpt-5.5' }, { verify: false });
      await bridge.removeProvider('custom-one', { removeCredential: true });
      await bridge.listDrivers();
      await bridge.setDefaultDriver('vela');
      await bridge.listVelaModels();
      console.log(JSON.stringify(invoked));
    `
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: DESKTOP_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    const invoked = JSON.parse(stdout.trim()) as Array<{
      channel: string
      payload: Record<string, unknown>
    }>
    expect(invoked).toEqual([
      { channel: MODELS_CONFIG_REQUEST, payload: { method: 'getState' } },
      {
        channel: MODELS_CONFIG_REQUEST,
        payload: {
          method: 'saveModel',
          input: { provider: 'openai', model: 'gpt-5.5' },
          verify: false,
        },
      },
      {
        channel: MODELS_CONFIG_REQUEST,
        payload: {
          method: 'removeProvider',
          provider: 'custom-one',
          removeCredential: true,
        },
      },
      { channel: MODELS_CONFIG_REQUEST, payload: { method: 'listDrivers' } },
      {
        channel: MODELS_CONFIG_REQUEST,
        payload: { method: 'setDefaultDriver', driver: 'vela' },
      },
      { channel: MODELS_CONFIG_REQUEST, payload: { method: 'listVelaModels' } },
    ])
  })
})
