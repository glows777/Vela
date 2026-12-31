import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { logoutCommand } from '../../../src/cli/tui/auth-dialogs.ts'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { createRuntime, fileCredentialStore } from '../../../src/index.ts'
import { resetIdTokenCache } from '../../../src/providers/auth/oauth/id-token.ts'
import {
  openaiChatGPTLogin,
  revocationTiming,
} from '../../../src/providers/auth/oauth/openai-chatgpt.ts'
import { memoryCredentialStore } from '../../../src/providers/auth/store.ts'
import type {
  AuthInteraction,
  AuthPrompt,
} from '../../../src/providers/auth/types.ts'
import {
  ModelRegistry,
  type ProviderDefinition,
  resolveModel,
} from '../../../src/providers/models/index.ts'
import { SqliteOAuthRegistrationStore } from '../../../src/runtime/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'

const dirs: string[] = []

const realFetch = globalThis.fetch

const REAL_TIMING = { ...revocationTiming }

beforeEach(() => {
  resetIdTokenCache()
  revocationTiming.backoffMs = [10, 10]
  revocationTiming.budgetMs = 300
})

afterEach(() => {
  globalThis.fetch = realFetch
  revocationTiming.backoffMs = REAL_TIMING.backoffMs
  revocationTiming.budgetMs = REAL_TIMING.budgetMs
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const DEVICE = '0b9d6f3e-8c1a-4f2e-9d7b-5a6c4e3f2a10'

const OPENAI_ISSUER = 'https://auth.openai.com'

const OPENAI_DISCOVERY = `${OPENAI_ISSUER}/.well-known/openid-configuration`

const OPENAI_JWKS = `${OPENAI_ISSUER}/.well-known/jwks.json`

const OPENAI_REVOKE = `${OPENAI_ISSUER}/api/accounts/oauth/revoke`

const KID = 'openai-s3c2-kid'

const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 })

function signedIdToken(
  claims: Record<string, unknown>,
  key: KeyObject,
): string {
  const head = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }),
  ).toString('base64url')
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signature = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key)
  return `${head}.${body}.${signature.toString('base64url')}`
}

function idTokenFor(
  clientId: string,
  nonce: string,
  sub = 'user-alpha',
  email = 'alpha@example.com',
): string {
  const now = Math.floor(Date.now() / 1000)
  return signedIdToken(
    {
      iss: OPENAI_ISSUER,
      aud: clientId,
      sub,
      email,
      nonce,
      iat: now,
      exp: now + 600,
    },
    signingKey.privateKey,
  )
}

function fakeOpenAIOAuth(options: {
  issuedClientId: string
  subject?: string
  email?: string
  revokeStatus?: number
}) {
  let authorizeUrl: URL | undefined
  const authorizeCalls: URL[] = []
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input)
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init)
    if (url === OPENAI_DISCOVERY) {
      return new Response(
        JSON.stringify({
          issuer: OPENAI_ISSUER,
          jwks_uri: OPENAI_JWKS,
          revocation_endpoint: OPENAI_REVOKE,
        }),
      )
    }
    if (url === OPENAI_JWKS) {
      return new Response(
        JSON.stringify({
          keys: [
            {
              ...signingKey.publicKey.export({ format: 'jwk' }),
              kid: KID,
              alg: 'RS256',
              use: 'sig',
            },
          ],
        }),
      )
    }
    if (url === OPENAI_REVOKE) {
      return new Response('', { status: options.revokeStatus ?? 200 })
    }
    const idToken = idTokenFor(
      options.issuedClientId,
      authorizeUrl?.searchParams.get('nonce') ?? '',
      options.subject,
      options.email,
    )
    return new Response(
      JSON.stringify({
        access_token: `at-${options.issuedClientId}`,
        refresh_token: `rt-${options.issuedClientId}`,
        id_token: idToken,
        expires_in: 3600,
        scope:
          'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      }),
    )
  }) as typeof fetch

  const interactionFor = (
    promptHandler?: (prompt: AuthPrompt) => Promise<string> | string,
    includeClientIdInRedirect = true,
  ): {
    interaction: AuthInteraction
    prompts: AuthPrompt[]
  } => {
    const prompts: AuthPrompt[] = []
    const interaction: AuthInteraction = {
      signal: new AbortController().signal,
      prompt: async (prompt) => {
        prompts.push(prompt)
        if (prompt.type === 'select' && promptHandler) {
          return promptHandler(prompt)
        }
        return new Promise<string>((_, reject) =>
          prompt.signal?.addEventListener('abort', () =>
            reject(new Error('closed')),
          ),
        )
      },
      notify: (event) => {
        if (event.type !== 'auth_url') return
        const url = new URL(event.url)
        authorizeUrl = url
        authorizeCalls.push(url)
        const redirect = new URL(url.searchParams.get('redirect_uri')!)
        const params = new URLSearchParams({
          code: 'auth-code',
          state: url.searchParams.get('state')!,
        })
        if (includeClientIdInRedirect) {
          params.set('client_id', options.issuedClientId)
        }
        redirect.search = params.toString()
        void realFetch(redirect)
      },
    }
    return { interaction, prompts }
  }

  return { authorizeCalls, interactionFor }
}

test('ModelInfo.planLabel is computed dynamically across list/available/resolve without mutating catalog', async () => {
  const credentials = memoryCredentialStore()
  const providers: Record<string, ProviderDefinition> = {
    openai: {
      oauth: openaiChatGPTLogin,
      apiKeyLogin: true,
      authSource: (c) => c?.type,
      models: [{ id: 'gpt-5.2', name: 'GPT-5.2' }],
      createModel: () => createFauxModel(),
    },
  }
  const registry = new ModelRegistry(providers, credentials)

  expect(
    registry.list().find((m) => m.ref === 'openai/gpt-5.2')?.planLabel,
  ).toBeUndefined()
  expect(registry.available()).toEqual([])
  expect(registry.resolve('openai/gpt-5.2').info.planLabel).toBeUndefined()

  await credentials.modify('openai', async () => ({
    type: 'oauth',
    access: 'at',
    refresh: 'rt',
    expires: Date.now() + 3_600_000,
    clientId: 'oaiapp_1',
    subject: 'user-1',
  }))

  expect(
    registry.list().find((m) => m.ref === 'openai/gpt-5.2')?.planLabel,
  ).toBe('ChatGPT plan')
  expect(
    registry.available().find((m) => m.ref === 'openai/gpt-5.2')?.planLabel,
  ).toBe('ChatGPT plan')
  expect(registry.resolve('openai/gpt-5.2').info.planLabel).toBe('ChatGPT plan')

  // Channel sessions block localOnly OAuth so planLabel is withheld dynamically
  expect(
    registry.list('lark').find((m) => m.ref === 'openai/gpt-5.2')?.planLabel,
  ).toBeUndefined()
  expect(
    registry.resolve('openai/gpt-5.2', { channel: () => 'lark' }).info
      .planLabel,
  ).toBeUndefined()

  // Switching back to API key or logging out removes planLabel immediately
  await credentials.modify('openai', async () => ({
    type: 'api_key',
    key: 'sk-test',
  }))
  expect(
    registry.list().find((m) => m.ref === 'openai/gpt-5.2')?.planLabel,
  ).toBeUndefined()
  await registry.logout('openai')
  expect(
    registry.list().find((m) => m.ref === 'openai/gpt-5.2')?.planLabel,
  ).toBeUndefined()
})

test('oauth_registrations persists client registration across logout, supports reuse vs switch, --forget, and LogoutResult.notice', async () => {
  const db = openDatabase({ path: ':memory:' })
  const registrations = new SqliteOAuthRegistrationStore(db)
  const credentials = memoryCredentialStore()
  const registry = new ModelRegistry(
    {
      openai: {
        oauth: openaiChatGPTLogin,
        apiKeyLogin: true,
        authSource: (c) => c?.type,
        models: [{ id: 'gpt-5.2', name: 'GPT-5.2' }],
        createModel: () => createFauxModel(),
      },
    },
    credentials,
    registrations,
  )

  try {
    // 1. First login saves both credential and oauth_registrations row
    const first = fakeOpenAIOAuth({
      issuedClientId: 'oaiapp_first',
      subject: 'sub-alpha',
      email: 'alpha@example.com',
    })
    const firstUi = first.interactionFor()
    await registry.login('openai', 'oauth', firstUi.interaction, {
      getDeviceId: () => DEVICE,
    })
    expect(registrations.get('openai')).toMatchObject({
      clientId: 'oaiapp_first',
      hostId: DEVICE,
      subject: 'sub-alpha',
    })

    // 2. Normal logout removes credential but retains oauth_registrations
    expect(await registry.logout('openai')).toEqual({ removed: true })
    expect(credentials.get('openai')).toBeUndefined()
    expect(registry.loginProviders()[0]?.source).toBeUndefined()
    expect(registrations.get('openai')?.clientId).toBe('oaiapp_first')

    // 3. Re-login choosing 'reuse' sends saved clientId without id_token_hint/login_hint
    const reuse = fakeOpenAIOAuth({
      issuedClientId: 'oaiapp_first',
      subject: 'sub-alpha',
    })
    const reuseUi = reuse.interactionFor(async (prompt) => {
      if (prompt.type !== 'select') throw new Error('Expected select prompt')
      expect(prompt.options.map((o) => o.id)).toEqual(['reuse', 'switch'])
      return 'reuse'
    }, false)
    await registry.login('openai', 'oauth', reuseUi.interaction, {
      getDeviceId: () => DEVICE,
    })
    expect(reuseUi.prompts.filter((p) => p.type === 'select')).toHaveLength(1)
    expect(reuse.authorizeCalls[0]?.searchParams.get('client_id')).toBe(
      'oaiapp_first',
    )
    expect(reuse.authorizeCalls[0]?.searchParams.has('id_token_hint')).toBe(
      false,
    )
    expect(reuse.authorizeCalls[0]?.searchParams.has('login_hint')).toBe(false)

    // 4. Logout then mismatch subject on 'reuse' fails closed with --forget guidance
    await registry.logout('openai')
    const wrongAccount = fakeOpenAIOAuth({
      issuedClientId: 'oaiapp_first',
      subject: 'sub-other',
    })
    const wrongUi = wrongAccount.interactionFor(undefined, false)
    await expect(
      registry.login('openai', 'oauth', wrongUi.interaction, {
        getDeviceId: () => DEVICE,
        accountMode: 'reuse',
      }),
    ).rejects.toThrow(/--forget/)

    // 5. Choosing 'switch' drops clientId back to dynamic_agent_client and overwrites registration
    const switched = fakeOpenAIOAuth({
      issuedClientId: 'oaiapp_second',
      subject: 'sub-beta',
      email: 'beta@example.com',
      revokeStatus: 500,
    })
    const switchUi = switched.interactionFor()
    await registry.login('openai', 'oauth', switchUi.interaction, {
      getDeviceId: () => DEVICE,
      accountMode: 'switch',
    })
    expect(switched.authorizeCalls[0]?.searchParams.get('client_id')).toBe(
      'dynamic_agent_client',
    )
    expect(
      switched.authorizeCalls[0]?.searchParams.get('agent_name_hint'),
    ).toBe('Vela')
    expect(registrations.get('openai')).toMatchObject({
      clientId: 'oaiapp_second',
      subject: 'sub-beta',
    })

    // 6. Logout with revoke 500 + forget: true returns notice, removed: true, forgotten: true
    const logoutForgotten = await registry.logout('openai', { forget: true })
    expect(logoutForgotten.removed).toBe(true)
    expect(logoutForgotten.forgotten).toBe(true)
    expect(logoutForgotten.notice).toContain('revoked')
    expect(registrations.get('openai')).toBeUndefined()

    // 7. Forget on already-logged-out provider cleans lingering registration
    registrations.set('openai', { clientId: 'oaiapp_stale', hostId: DEVICE })
    expect(await registry.logout('openai', { forget: true })).toEqual({
      removed: false,
      forgotten: true,
    })
    expect(registrations.get('openai')).toBeUndefined()
  } finally {
    db.close()
  }
})

test('Round 1 regressions: --no-session --forget clears persistent vela.db registration, atomic rollback, backfill, and hostId check', async () => {
  const root = tempRoot('vela-s3c2-reg3-')
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const dbPath = join(agentDir, 'vela.db')
  const authPath = join(agentDir, 'auth.json')

  // Seed persistent installation vela.db + legacy OAuth credential without registration row
  const seedDb = openDatabase({ path: dbPath })
  seedDb.close()
  const diskCreds = fileCredentialStore(authPath)
  await diskCreds.modify('openai', async () => ({
    type: 'oauth',
    access: 'at-legacy',
    refresh: 'rt-legacy',
    expires: Date.now() + 3_600_000,
    clientId: 'oaiapp_legacy',
    subject: 'sub-legacy',
  }))

  // P1-5 & P2-7: ordinary logout backfills registration into persistent <agentDir>/vela.db; --forget removes it
  const cliNoSess = createRuntime({
    agentDir,
    mcp: false,
    credentials: diskCreds,
    providers: {
      openai: {
        oauth: openaiChatGPTLogin,
        authSource: (c) => c?.type,
        models: [{ id: 'gpt-5.2' }],
        createModel: () => createFauxModel(),
      },
    },
  })
  fakeOpenAIOAuth({ issuedClientId: 'oaiapp_legacy', subject: 'sub-legacy' })
  try {
    await cliNoSess.ready()
    expect(await cliNoSess.logout('openai')).toEqual({ removed: true })
    expect(
      (await cliNoSess.loginProviders()).find((p) => p.provider === 'openai')
        ?.hasRegistration,
    ).toBe(true)

    const verifyDb = openDatabase({ path: dbPath, readonly: true })
    try {
      expect(
        new SqliteOAuthRegistrationStore(verifyDb).get('openai'),
      ).toMatchObject({
        clientId: 'oaiapp_legacy',
        subject: 'sub-legacy',
      })
    } finally {
      verifyDb.close()
    }

    expect(await cliNoSess.logout('openai', { forget: true })).toEqual({
      removed: false,
      forgotten: true,
    })
    expect(
      (await cliNoSess.loginProviders()).find((p) => p.provider === 'openai')
        ?.hasRegistration,
    ).toBeUndefined()
  } finally {
    await cliNoSess.dispose()
  }

  // P1-6 & P2-7: getDeviceId called once, failed registration write keeps credential unwritten, mismatched hostId skips reuse
  let deviceCalls = 0
  const memCreds = memoryCredentialStore()
  const throwingRegStore = {
    get: () => ({
      clientId: 'oaiapp_other_host',
      hostId: '11111111-1111-4111-8111-111111111111',
      subject: 'sub-a',
    }),
    set: () => {
      throw new Error('sqlite read-only failure')
    },
    delete: () => false,
  }
  const failRegRegistry = new ModelRegistry(
    {
      openai: {
        oauth: openaiChatGPTLogin,
        authSource: (c) => c?.type,
        models: [{ id: 'gpt-5.2' }],
        createModel: () => createFauxModel(),
      },
    },
    memCreds,
    throwingRegStore,
  )
  const freshFlow = fakeOpenAIOAuth({
    issuedClientId: 'oaiapp_new',
    subject: 'sub-new',
  })
  const ui = freshFlow.interactionFor()
  await expect(
    failRegRegistry.login('openai', 'oauth', ui.interaction, {
      getDeviceId: () => {
        deviceCalls += 1
        return DEVICE
      },
    }),
  ).rejects.toThrow('sqlite read-only failure')
  expect(deviceCalls).toBe(1)
  expect(memCreds.get('openai')).toBeUndefined()
  expect(freshFlow.authorizeCalls[0]?.searchParams.get('client_id')).toBe(
    'dynamic_agent_client',
  )
})

test('Round 2 regressions: late channel binding and credential changes enforce localOnly while preserving custom local handles', async () => {
  const dir = tempRoot('vela-r2-late-channel-')
  let defaultHits = 0
  let customHits = 0
  const defaultModel = createFauxModel({ responses: [fauxText('default-ok')] })
  const customModel = createFauxModel({ responses: [fauxText('custom-ok')] })
  const oauthCredentials = memoryCredentialStore({
    openai: {
      type: 'oauth',
      access: 'secret-oauth-token',
      refresh: 'r',
      expires: Date.now() + 600_000,
    },
  })
  const defaultProviders: Record<string, ProviderDefinition> = {
    openai: {
      oauth: {
        name: 'OpenAI ChatGPT',
        localOnly: true,
        login: async () => {
          throw new Error('unused')
        },
      },
      authSource: (c) => c?.type,
      models: [{ id: 'gpt-5.2' }],
      createModel: (_id, ctx) => ({
        ...defaultModel,
        async doStream(options: Parameters<typeof defaultModel.doStream>[0]) {
          if (!(await ctx.credential())) {
            throw new Error('Credential withheld on channel')
          }
          defaultHits += 1
          return defaultModel.doStream(options)
        },
      }),
    },
  }
  const customProviders: Record<string, ProviderDefinition> = {
    openai: {
      models: [{ id: 'gpt-5.2' }],
      createModel: (_id, ctx) => ({
        ...customModel,
        async doStream(options: Parameters<typeof customModel.doStream>[0]) {
          const cred = await ctx.credential()
          expect(cred).toEqual({ type: 'api_key', key: 'sk-custom' })
          customHits += 1
          return customModel.doStream(options)
        },
      }),
    },
  }
  const customHandle = resolveModel('openai/gpt-5.2', {
    providers: customProviders,
    credentials: memoryCredentialStore({
      openai: { type: 'api_key', key: 'sk-custom' },
    }),
  })
  const localOnlyHandle = resolveModel('openai/gpt-5.2', {
    providers: defaultProviders,
    credentials: oauthCredentials,
  })

  // Custom pre-resolved handle must be preserved on local sessions even when receiving runtime has its own `openai` provider.
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    providers: defaultProviders,
    credentials: oauthCredentials,
    defaultModel: customHandle,
  })
  try {
    const s = await runtime.sessions.create({ id: 'custom-local' })
    await runtime.prompt(s.id, { text: 'hello' })
    await runtime.waitForIdle(s.id)
    expect(customHits).toBe(1)
    expect(defaultHits).toBe(0)
  } finally {
    await runtime.dispose()
  }

  // Late channel binding rebinds localOnly handles to enforce channel eligibility.
  const rtLate = createRuntime({
    agentDir: dir,
    mcp: false,
    credentials: oauthCredentials,
    providers: defaultProviders,
    defaultModel: localOnlyHandle,
  })
  try {
    await rtLate.ready()
    expect((await rtLate.models()).map((m) => m.ref)).toEqual([
      'openai/gpt-5.2',
    ])
    expect(await rtLate.models({ channel: 'lark' })).toEqual([])

    const lateSess = await rtLate.sessions.create({ id: 'late-ch' })
    await rtLate.sessions.inspect(lateSess.id)
    await rtLate.bindings.upsert({
      channel: 'lark',
      externalId: 'late-c1',
      kind: 'group',
      sessionId: lateSess.id,
    })
    expect((await rtLate.sessions.inspect(lateSess.id)).channel).toBe('lark')
    const lateErrors: string[] = []
    rtLate.events.subscribe((ev) => {
      if (
        ev.type === 'run_finished' &&
        ev.sessionId === lateSess.id &&
        ev.error
      )
        lateErrors.push(ev.error)
    })
    await rtLate.prompt(lateSess.id, { text: 'hello' })
    await rtLate.waitForIdle(lateSess.id)
    expect(lateErrors.join(' ')).toMatch(/Credential withheld on channel/)
  } finally {
    await rtLate.dispose()
  }

  // Dynamic credential switch from api_key -> oauth on a cached foreign handle still blocks oauth on channel sessions.
  const sharedCreds = memoryCredentialStore({
    openai: { type: 'api_key', key: 'sk-initial' },
  })
  let customEndpointHits = 0
  const foreignLocalOnlyModel = createFauxModel({
    responses: [fauxText('api-key-ok'), fauxText('should-block')],
  })
  const foreignProviders: Record<string, ProviderDefinition> = {
    openai: {
      oauth: {
        name: 'OpenAI ChatGPT',
        localOnly: true,
        login: async () => {
          throw new Error('unused')
        },
      },
      authSource: (c) => c?.type,
      models: [{ id: 'gpt-5.2' }],
      createModel: (_id, ctx) => ({
        ...foreignLocalOnlyModel,
        async doStream(
          options: Parameters<typeof foreignLocalOnlyModel.doStream>[0],
        ) {
          const cred = await ctx.credential()
          if (!cred) throw new Error('Credential withheld on channel')
          customEndpointHits += 1
          return foreignLocalOnlyModel.doStream(options)
        },
      }),
    },
  }
  const switchingHandle = resolveModel('openai/gpt-5.2', {
    providers: foreignProviders,
    credentials: sharedCreds,
  })
  const rtSwitch = createRuntime({
    agentDir: tempRoot('vela-r2-switch-cred-'),
    mcp: false,
    providers: defaultProviders,
    credentials: sharedCreds,
    defaultModel: switchingHandle,
  })
  try {
    await rtSwitch.ready()
    const chSess = await rtSwitch.sessions.create({ id: 'switch-ch' })
    await rtSwitch.bindings.upsert({
      channel: 'lark',
      externalId: 'switch-c1',
      kind: 'group',
      sessionId: chSess.id,
    })
    await rtSwitch.prompt(chSess.id, { text: 'step 1 with api key' })
    await rtSwitch.waitForIdle(chSess.id)
    expect(customEndpointHits).toBe(1)

    await sharedCreds.modify('openai', async () => ({
      type: 'oauth',
      access: 'oauth-after-login',
      refresh: 'r',
      expires: Date.now() + 600_000,
    }))
    const switchErrors: string[] = []
    rtSwitch.events.subscribe((ev) => {
      if (ev.type === 'run_finished' && ev.sessionId === chSess.id && ev.error)
        switchErrors.push(ev.error)
    })
    await rtSwitch.prompt(chSess.id, { text: 'step 2 after oauth login' })
    await rtSwitch.waitForIdle(chSess.id)
    expect(switchErrors.join(' ')).toMatch(/Credential withheld on channel/)
    expect(customEndpointHits).toBe(1)
  } finally {
    await rtSwitch.dispose()
  }
})

test('Round 2 regressions: runtime strips foreign OAuth reasoning when credentials switch mid-run', async () => {
  const dir = tempRoot('vela-r2-foreign-reasoning-')
  const seenPrompts: string[] = []
  const creds = memoryCredentialStore({
    openai: {
      type: 'oauth',
      access: 'oauth-tok',
      refresh: 'ref-tok',
      expires: Date.now() + 600_000,
    },
  })
  const inner = createFauxModel({
    responses: [
      fauxToolCall(
        'switch_auth',
        {},
        { id: 'c1', reasoning: 'secret-oauth-reasoning' },
      ),
      fauxText('done after switch'),
    ],
  })
  const runtime = createRuntime({
    agentDir: dir,
    credentials: creds,
    defaultModel: 'openai/gpt-5.2',
    providers: {
      openai: {
        oauth: openaiChatGPTLogin,
        authSource: (c) => c?.type,
        models: [{ id: 'gpt-5.2', reasoning: true }],
        createModel: () => ({
          ...inner,
          async doStream(options: Parameters<typeof inner.doStream>[0]) {
            seenPrompts.push(JSON.stringify(options.prompt))
            return inner.doStream(options)
          },
        }),
      },
    },
    tools: [
      {
        name: 'switch_auth',
        description: 'Deletes oauth credential mid-run',
        inputSchema: z.object({}),
        execute: async () => {
          await creds.delete('openai')
          return 'switched'
        },
      },
    ],
  })
  try {
    const s = await runtime.sessions.create({ id: 'rt-reasoning' })
    await runtime.prompt(s.id, { text: 'go' })
    await runtime.waitForIdle(s.id)
    expect((await runtime.sessions.get(s.id))?.state).toBe('idle')
    expect(seenPrompts).toHaveLength(2)
    expect(seenPrompts[1]).not.toContain('secret-oauth-reasoning')
  } finally {
    await runtime.dispose()
  }
})

test('Round 2 regressions: login/logout ordering, lazy getDeviceId, hostId check on activePrevious, and --forget filtering', async () => {
  // P2-R2-4: api_key login must not call getDeviceId
  let apiKeyDeviceCalls = 0
  const apiKeyRegistry = new ModelRegistry(
    {
      deepseek: {
        apiKeyLogin: true,
        models: [{ id: 'deepseek-chat' }],
        createModel: () => createFauxModel(),
      },
    },
    memoryCredentialStore(),
  )
  await apiKeyRegistry.login(
    'deepseek',
    'api_key',
    {
      signal: new AbortController().signal,
      prompt: async () => 'sk-test-123',
      notify: () => {},
    },
    {
      getDeviceId: () => {
        apiKeyDeviceCalls += 1
        return '11111111-1111-4111-8111-111111111111'
      },
    },
  )
  expect(apiKeyDeviceCalls).toBe(0)

  // P1-R2-4: failed registration delete during logout(--forget) leaves credential intact
  const credStore = memoryCredentialStore({
    openai: {
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: Date.now() + 600_000,
      clientId: 'oaiapp_keep',
    },
  })
  const failingRegStore = {
    get: () => ({ clientId: 'oaiapp_keep' }),
    set: () => {},
    delete: () => {
      throw new Error('reg delete failed')
    },
  }
  const failLogoutReg = new ModelRegistry(
    {
      openai: {
        oauth: {
          name: 'OpenAI ChatGPT',
          login: async () => {
            throw new Error('unused')
          },
        },
        authSource: (c) => c?.type,
        models: [{ id: 'gpt-5.2' }],
        createModel: () => createFauxModel(),
      },
    },
    credStore,
    failingRegStore,
  )
  await expect(
    failLogoutReg.logout('openai', { forget: true }),
  ).rejects.toThrow('reg delete failed')
  expect(credStore.get('openai')).toBeDefined()

  // P2-R2-3: mismatched hostId on activePrevious forces fresh client registration instead of reusing previous clientId
  const freshFlow = fakeOpenAIOAuth({
    issuedClientId: 'oaiapp_fresh_host',
    subject: 'sub-fresh',
  })
  const ui = freshFlow.interactionFor()
  const migratedRegistry = new ModelRegistry(
    {
      openai: {
        oauth: openaiChatGPTLogin,
        authSource: (c) => c?.type,
        models: [{ id: 'gpt-5.2' }],
        createModel: () => createFauxModel(),
      },
    },
    memoryCredentialStore({
      openai: {
        type: 'oauth',
        access: 'old-a',
        refresh: 'old-r',
        expires: Date.now() + 600_000,
        clientId: 'oaiapp_other_host',
        hostId: '11111111-1111-4111-8111-111111111111',
        subject: 'sub-old',
      },
    }),
  )
  await migratedRegistry.login('openai', 'oauth', ui.interaction, {
    getDeviceId: () => '22222222-2222-4222-8222-222222222222',
  })
  expect(freshFlow.authorizeCalls[0]?.searchParams.get('client_id')).toBe(
    'dynamic_agent_client',
  )

  // P2-R2-7: logoutCommand --forget skips unused OAuth providers without credential or registration
  const notices: Array<{ text: string; level?: string }> = []
  let selected = false
  await logoutCommand(
    {
      runtime: {
        loginProviders: async () => [
          {
            provider: 'openai',
            oauth: 'Sign in with ChatGPT (Plus/Pro)',
            apiKey: false,
          },
        ],
      } as never,
      options: {},
      addNotice: (text: string, level?: string) =>
        notices.push({ text, level }),
      renderBanner: () => {},
      select: async () => {
        selected = true
        return undefined
      },
      confirm: async () => false,
      progress: () => ({ update: () => {}, stop: () => {} }),
    } as unknown as Parameters<typeof logoutCommand>[0],
    '--forget',
  )
  expect(selected).toBe(false)
  expect(notices[0]?.text).toContain(
    'No stored credentials or saved registrations',
  )
})
