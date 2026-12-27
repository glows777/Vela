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
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  listDirectDrivers,
  listLocalVelaModelsDirect,
  readDirectModelsConfig,
  removeDirectProvider,
  saveDirectModelSetup,
  setDirectDefaultDriver,
  upsertDirectProvider,
} from '../src/main/settings/models-direct.ts'
import { I18nProvider } from '../src/renderer/i18n.tsx'
import { ModelsActiveSection } from '../src/renderer/settings/models.tsx'
import type { SettingsState } from '../src/shared/bridge.ts'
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
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'lab-mini',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 4,
            completion_tokens: 1,
            total_tokens: 5,
          },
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
    ).rejects.toThrow(/401|Unauthorized/i)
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

    // 3. Direct local Vela models list derives from the full @glows777/vela catalog
    // (including built-in catalog models like openai/gpt-4.1, not a truncated list)
    const velaModels = listLocalVelaModelsDirect({
      agentDir,
      userDataDir,
      env: {},
    })
    expect(velaModels.some((m) => m.id === 'local-lab/lab-mini')).toBe(true)
    expect(velaModels.some((m) => m.id === 'openai/gpt-5.4')).toBe(true)
    expect(velaModels.some((m) => m.id === 'openai/gpt-4.1')).toBe(true)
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

  test('verifies OpenAI Sign in with ChatGPT OAuth using chatGPTRequests rules and persists refreshed OAuth tokens', async () => {
    const agentDir = makeTempDir('vela-models-oauth-')
    const userDataDir = makeTempDir('vela-models-oauth-ud-')

    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify(
        {
          openai: {
            type: 'oauth',
            access: 'expired-access-token',
            refresh: 'old-refresh-token',
            expires: Date.now() - 60_000,
            clientId: 'client-chatgpt-1',
            scopes: [
              'openid',
              'profile',
              'email',
              'offline_access',
              'resource.invoke',
              'chatgpt.tokens.use.direct',
            ],
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )

    const seenRequests: Array<{
      url: string
      auth: string | null
      body: Record<string, unknown> | string
    }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const headers = new Headers(init?.headers)
      if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
        const bodyText = String(init?.body ?? '')
        seenRequests.push({ url, auth: null, body: bodyText })
        return Response.json({
          access_token: 'rotated-access-token',
          refresh_token: 'rotated-refresh-token',
          expires_in: 3600,
          scope:
            'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        })
      }
      if (url === 'https://api.openai.com/v1/responses') {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >
        seenRequests.push({
          url,
          auth: headers.get('authorization'),
          body: parsedBody,
        })
        const ssePayload = `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_oauth_1',
            created_at: 1_700_000_000,
            model: 'gpt-4.1',
            output: [
              {
                type: 'message',
                id: 'msg_oauth_1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'OK', annotations: [] }],
              },
            ],
            usage: {
              input_tokens: 4,
              output_tokens: 1,
              total_tokens: 5,
            },
          },
        })}\n\n`
        return new Response(ssePayload, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      throw new Error(`Unexpected fetch URL in OAuth test: ${url}`)
    }) as typeof globalThis.fetch

    try {
      const saved = await saveDirectModelSetup(
        { agentDir, userDataDir, env: {} },
        { provider: 'openai', model: 'gpt-4.1' },
      )
      expect(saved.model).toBe('openai/gpt-4.1')
      expect(saved.providers.find((p) => p.name === 'openai')?.credential).toBe(
        'OAuth (auth.json)',
      )

      expect(seenRequests.length).toBe(2)
      expect(seenRequests[0]?.url).toBe(
        'https://auth.openai.com/api/accounts/oauth/token',
      )
      expect(String(seenRequests[0]?.body)).toContain(
        'grant_type=refresh_token',
      )

      const responsesCall = seenRequests[1]
      expect(responsesCall?.url).toBe('https://api.openai.com/v1/responses')
      expect(responsesCall?.auth).toBe('Bearer rotated-access-token')
      const reqBody = responsesCall?.body as Record<string, unknown>
      expect(reqBody.store).toBe(false)
      expect(reqBody.stream).toBe(true)
      expect(reqBody.max_output_tokens).toBeUndefined()

      const persistedAuth = JSON.parse(
        readFileSync(join(agentDir, 'auth.json'), 'utf8'),
      ) as Record<string, { access?: string; refresh?: string }>
      expect(persistedAuth.openai?.access).toBe('rotated-access-token')
      expect(persistedAuth.openai?.refresh).toBe('rotated-refresh-token')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('ModelsActiveSection surfaces config load errors distinctly and hides stale active model rows', () => {
    const agentDir = makeTempDir('vela-models-corrupt-')
    writeFileSync(join(agentDir, 'config.json'), '{ invalid json', {
      mode: 0o600,
    })
    let loadError = ''
    try {
      readDirectModelsConfig({ agentDir, env: {} })
    } catch (error) {
      loadError = error instanceof Error ? error.message : String(error)
    }
    expect(loadError).toMatch(/Invalid JSON in config\.json/)

    const staleSettings: SettingsState = {
      folder: agentDir,
      logPath: join(agentDir, 'logs', 'daemon.log'),
      files: {
        config: join(agentDir, 'config.json'),
        auth: join(agentDir, 'auth.json'),
      },
      model: 'openai/stale-model-should-hide',
      setup: { required: false },
      lark: {
        appId: '',
        appSecretSaved: false,
        chats: [],
        envExpression: false,
        enabled: false,
        loaded: false,
      },
      providers: [
        {
          name: 'openai',
          credential: 'auth.json',
          custom: false,
          models: [{ id: 'stale-model-should-hide' }],
        },
      ],
      theme: 'system',
    }

    const errorHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(ModelsActiveSection, {
          loadError,
          onRetry: () => {},
          effectiveSettings: staleSettings,
          provider: staleSettings.providers[0],
          customProviders: [],
          keySource: 'auth.json',
          hasDirectBridge: true,
          removingProvider: undefined,
          onRemoveProvider: () => {},
        }),
      ),
    )
    expect(errorHtml).toContain('data-models-load-error="true"')
    expect(errorHtml).toContain('role="alert"')
    expect(errorHtml).toContain('Invalid JSON in config.json')
    expect(errorHtml).not.toContain('openai/stale-model-should-hide')

    const okHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(ModelsActiveSection, {
          loadError: '',
          onRetry: () => {},
          effectiveSettings: staleSettings,
          provider: staleSettings.providers[0],
          customProviders: [],
          keySource: 'auth.json',
          hasDirectBridge: true,
          removingProvider: undefined,
          onRemoveProvider: () => {},
        }),
      ),
    )
    expect(okHtml).not.toContain('data-models-load-error="true"')
    expect(okHtml).toContain('openai/stale-model-should-hide')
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
