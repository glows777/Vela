/**
 * Direct Electron-free `~/.vela` (`<agentDir>/config.json` + `auth.json` +
 * `desktop-preferences.json`) service for `Settings › Models` and local Herdr
 * 5th-engine `vela` model catalog — zero `vela daemon` dependency.
 *
 * Reuses `@glows777/vela`'s `loadModels`, `fileCredentialStore`, and
 * `memoryCredentialStore` directly so built-in models come from the full
 * catalog and verification preserves provider-specific adapters & OAuth
 * refresh/rotation (including OpenAI Sign in with ChatGPT).
 */

import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, join } from 'node:path'
import {
  type Credential,
  type CredentialStore,
  fileCredentialStore,
  loadModels,
  memoryCredentialStore,
  type OAuthCredential,
  type OAuthLogin,
  type ProviderConfig,
  type ProviderDefinition,
} from '@glows777/vela'
import {
  type ModelSetup,
  type ProviderApi,
  type SettingsState,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../../shared/bridge-settings.ts'
import {
  type EngineAvailability,
  type EngineId,
  engineLabel,
  isEngine,
} from '../../shared/engine.ts'
import type { HerdrModelChoice } from '../../shared/herdr-model.ts'
import type {
  DirectModelProviderInput,
  DirectModelsConfigState,
} from '../../shared/models-config.ts'
import { loadPreferences, savePreferences } from '../preferences.ts'
import {
  DIRECT_PROVIDER_APIS,
  interpolateEnv,
  isPlainObject,
  readRawAuth,
  readRawConfig,
  updateAuthJson,
  updateConfigJson,
} from './models-direct-store.ts'

const VERIFY_TIMEOUT_MS = 60_000
const OAUTH_MIN_VALIDITY_MS = 5 * 60 * 1000
const OAUTH_REFRESH_TIMEOUT_MS = 15_000
const VELA_THINKING_LEVELS: readonly (ThinkingLevel | 'max')[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const RESERVED_PROVIDER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export type DirectModelsConfigOptions = {
  agentDir: string
  userDataDir?: string
  env?: Record<string, string | undefined>
  /** Optional provider definitions merged for testing or host extensions. */
  extraProviders?: Record<string, ProviderDefinition>
  verifyModelFn?: (input: {
    provider: string
    model: string
    definition: ProviderDefinition
    credentials: CredentialStore
    signal: AbortSignal
  }) => Promise<void>
}

function normalizeHttpBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Enter the base URL, such as https://example.com/v1')
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('Enter the base URL, such as https://example.com/v1')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The base URL must start with http:// or https://')
  }
  return url.href
}

function normalizeProviderName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) throw new Error('Enter a provider')
  if (name.includes('/') || RESERVED_PROVIDER_NAMES.has(name)) {
    throw new Error(`Invalid provider name: ${name}`)
  }
  return name
}

function validateModelSetup(raw: unknown): ModelSetup {
  const value = isPlainObject(raw) ? raw : {}
  const text = (field: unknown, name: string): string => {
    if (typeof field !== 'string' || !field.trim()) {
      throw new Error(`Enter a ${name}`)
    }
    return field.trim()
  }
  const provider = normalizeProviderName(value.provider)
  const model = text(value.model, 'model')
  if (value.key !== undefined && typeof value.key !== 'string') {
    throw new Error('The API key must be text')
  }
  const thinkingLevel = value.thinkingLevel as ThinkingLevel | undefined
  if (
    thinkingLevel !== undefined &&
    !(THINKING_LEVELS as readonly string[]).includes(thinkingLevel)
  ) {
    throw new Error('Choose a supported thinking level')
  }
  let custom: ModelSetup['custom']
  if (value.custom !== undefined) {
    const entry = isPlainObject(value.custom) ? value.custom : {}
    if (!DIRECT_PROVIDER_APIS.includes(entry.api as ProviderApi)) {
      throw new Error(`Choose one of ${DIRECT_PROVIDER_APIS.join(', ')}`)
    }
    if (typeof entry.baseUrl !== 'string') {
      throw new Error('Enter the base URL, such as https://example.com/v1')
    }
    custom = {
      api: entry.api as ProviderApi,
      baseUrl: normalizeHttpBaseUrl(entry.baseUrl),
    }
  }
  return {
    provider,
    model,
    ...(typeof value.key === 'string' && value.key.trim()
      ? { key: value.key.trim() }
      : {}),
    ...(custom ? { custom } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  }
}

function expiresSoon(credential: OAuthCredential): boolean {
  return Date.now() + OAUTH_MIN_VALIDITY_MS >= credential.expires
}

function rotatedOAuth(
  stored: Credential | undefined,
  checked: Credential | undefined,
): Credential | undefined {
  if (stored?.type !== 'oauth' || checked?.type !== 'oauth') return undefined
  return checked.access === stored.access && checked.refresh === stored.refresh
    ? undefined
    : checked
}

async function resolveProviderCredential(
  store: CredentialStore,
  provider: string,
  oauth: OAuthLogin | undefined,
): Promise<Credential | undefined> {
  const stored = store.get(provider)
  if (stored?.type !== 'oauth' || !expiresSoon(stored)) return stored
  if (!oauth?.refresh) {
    throw new Error(
      `The OAuth token for ${provider} has expired and the provider cannot refresh it; run /login ${provider} to sign in again`,
    )
  }
  const refresh = oauth.refresh.bind(oauth)
  try {
    return await store.modify(provider, async (current) => {
      if (current?.type !== 'oauth' || !expiresSoon(current)) return undefined
      return refresh(current, AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS))
    })
  } catch (error) {
    throw new Error(
      `Refreshing the OAuth token for ${provider} failed: ${error instanceof Error ? error.message : String(error)}. Run /login ${provider} to sign in again`,
      { cause: error },
    )
  }
}

async function verifyProviderWithDefinition(input: {
  provider: string
  model: string
  definition: ProviderDefinition
  credentials: CredentialStore
  signal: AbortSignal
}): Promise<void> {
  const { provider, model, definition, credentials, signal } = input
  const resolved = definition.createModel(model, {
    provider,
    credential: () =>
      resolveProviderCredential(credentials, provider, definition.oauth),
    channel: () => undefined,
  })
  const verifiable = resolved as unknown as {
    doGenerate?: (options: Record<string, unknown>) => Promise<unknown>
  }
  if (
    typeof resolved !== 'object' ||
    resolved === null ||
    typeof verifiable.doGenerate !== 'function'
  ) {
    throw new Error(
      `Provider ${provider} did not return a verifiable language model for ${model}`,
    )
  }
  await verifiable.doGenerate({
    prompt: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Reply OK.' }],
      },
    ],
    maxOutputTokens: 16,
    abortSignal: signal,
  })
}

function loadProviderDefinitions(
  options: DirectModelsConfigOptions,
  rawProviders: Record<string, ProviderConfig>,
  overrides?: Record<string, ProviderConfig>,
): Record<string, ProviderDefinition> {
  const env = options.env ?? process.env
  const loaded = loadModels({
    agentDir: options.agentDir,
    env,
    providers: rawProviders,
    ...(overrides ? { overrides } : {}),
  })
  return {
    ...loaded,
    ...(overrides ? {} : (options.extraProviders ?? {})),
  }
}

/** Reads `~/.vela` (`<agentDir>/config.json` + `auth.json`) & preferences directly without `vela daemon`. */
export function readDirectModelsConfig(
  options: DirectModelsConfigOptions,
): DirectModelsConfigState {
  const env = options.env ?? process.env
  const config = readRawConfig(options.agentDir)
  const auth = readRawAuth(options.agentDir)
  const rawProviders = isPlainObject(config.providers)
    ? (config.providers as Record<string, ProviderConfig>)
    : {}
  const providersMap = loadProviderDefinitions(options, rawProviders)

  const providers: SettingsState['providers'] = []
  let hasAvailableModel = false

  for (const [name, definition] of Object.entries(providersMap)) {
    const models = (definition.models ?? []).map((item) => ({
      id: item.id,
      ...(item.contextWindow !== undefined
        ? { contextWindow: item.contextWindow }
        : {}),
      ...(item.reasoning !== undefined ? { reasoning: item.reasoning } : {}),
    }))
    const source = definition.authSource
      ? definition.authSource(auth[name])
      : undefined
    if (source && models.length > 0) hasAvailableModel = true
    providers.push({
      name,
      ...(source ? { credential: source } : {}),
      custom: Object.hasOwn(rawProviders, name),
      models,
    })
  }

  const rawModel =
    typeof config.model === 'string' && config.model.trim()
      ? interpolateEnv(config.model, env).trim() || undefined
      : undefined
  const rawThinking =
    typeof config.thinkingLevel === 'string' &&
    (VELA_THINKING_LEVELS as readonly string[]).includes(config.thinkingLevel)
      ? (config.thinkingLevel as ThinkingLevel | 'max')
      : undefined

  let setup: SettingsState['setup']
  if (!rawModel) {
    setup = hasAvailableModel
      ? { required: false }
      : { required: true, reason: 'no-model' }
  } else {
    const slash = rawModel.indexOf('/')
    const providerName = slash > 0 ? rawModel.slice(0, slash) : ''
    const modelId = slash > 0 ? rawModel.slice(slash + 1) : ''
    const matchedProvider = providers.find((p) => p.name === providerName)
    if (!providerName || !modelId || !matchedProvider) {
      setup = { required: true, reason: 'unknown-model' }
    } else if (!matchedProvider.credential) {
      setup = {
        required: true,
        reason: 'missing-credential',
        provider: providerName,
      }
    } else {
      setup = { required: false }
    }
  }

  const prefs = loadPreferences(options.userDataDir ?? options.agentDir)
  const defaultDriver: EngineId = isEngine(prefs.defaultDriver)
    ? prefs.defaultDriver
    : 'vela'

  return {
    folder: options.agentDir,
    files: {
      config: join(options.agentDir, 'config.json'),
      auth: join(options.agentDir, 'auth.json'),
    },
    ...(rawModel ? { model: rawModel } : {}),
    ...(rawThinking ? { thinkingLevel: rawThinking } : {}),
    defaultDriver,
    setup,
    providers,
  }
}

/** Validates, verifies via provider-aware adapter (preserving OAuth refresh/rotation), and atomically writes to `<agentDir>`. */
export async function saveDirectModelSetup(
  options: DirectModelsConfigOptions,
  rawInput: unknown,
  saveOptions?: { verify?: boolean },
): Promise<DirectModelsConfigState> {
  const input = validateModelSetup(rawInput)
  const config = readRawConfig(options.agentDir)
  const auth = readRawAuth(options.agentDir)
  const rawProviders = isPlainObject(config.providers)
    ? (config.providers as Record<string, ProviderConfig>)
    : {}

  const mergedBefore = loadProviderDefinitions(options, rawProviders)
  if (input.custom && mergedBefore[input.provider]) {
    throw new Error(
      `A provider named ${input.provider} already exists. Pick it above to change its model or key.`,
    )
  }

  const preset: ProviderConfig | undefined = input.custom
    ? {
        api: input.custom.api,
        baseUrl: input.custom.baseUrl,
        models: [{ id: input.model }],
      }
    : undefined
  const providersMap = loadProviderDefinitions(
    options,
    rawProviders,
    preset ? { [input.provider]: preset } : undefined,
  )
  const definition = providersMap[input.provider]
  if (!definition) {
    throw new Error(`No provider named ${input.provider}`)
  }

  const authPath = join(options.agentDir, 'auth.json')
  const activeCredStore = fileCredentialStore(authPath)
  const stored = auth[input.provider]
  const storedOrNew: Credential | undefined = input.key
    ? { type: 'api_key', key: input.key }
    : stored
  const memory = memoryCredentialStore(
    storedOrNew ? { [input.provider]: storedOrNew } : {},
  )
  const source = definition.authSource
    ? definition.authSource(storedOrNew)
    : 'configured'
  if (!source) {
    throw new Error(
      `No API key for ${input.provider}. Enter one; it is saved in ${authPath}.`,
    )
  }

  if (saveOptions?.verify !== false) {
    const signal = AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    const verifyImpl = options.verifyModelFn ?? verifyProviderWithDefinition
    try {
      await verifyImpl({
        provider: input.provider,
        model: input.model,
        definition,
        credentials: memory,
        signal,
      })
    } catch (error) {
      const kept =
        input.key === undefined
          ? rotatedOAuth(stored, memory.get(input.provider))
          : undefined
      if (kept) {
        await activeCredStore.modify(input.provider, async () => kept)
      }
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        throw new Error(
          kept
            ? 'The provider did not answer within a minute. The renewed sign-in was saved.'
            : 'The provider did not answer within a minute',
        )
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(
        kept ? `${message}. The renewed sign-in was saved.` : message,
      )
    }
  }

  const rotated =
    input.key === undefined
      ? rotatedOAuth(stored, memory.get(input.provider))
      : undefined
  if (input.key) {
    updateAuthJson(options.agentDir, (current) => ({
      ...current,
      [input.provider]: { type: 'api_key', key: input.key! },
    }))
  } else if (rotated) {
    await activeCredStore.modify(input.provider, async () => rotated)
  }

  const existingCustom = Object.hasOwn(rawProviders, input.provider)
  const ref = `${input.provider}/${input.model}`
  updateConfigJson(options.agentDir, (current) => {
    const next: Record<string, unknown> = { ...current, model: ref }
    if (input.thinkingLevel !== undefined) {
      next.thinkingLevel = input.thinkingLevel
    }
    if (input.custom) {
      const existingMap = isPlainObject(current.providers)
        ? (current.providers as Record<string, Record<string, unknown>>)
        : {}
      next.providers = {
        ...existingMap,
        [input.provider]: {
          ...existingMap[input.provider],
          api: input.custom.api,
          baseUrl: input.custom.baseUrl,
          models: [{ id: input.model }],
        },
      }
    } else if (existingCustom) {
      const existingMap = isPlainObject(current.providers)
        ? (current.providers as Record<string, Record<string, unknown>>)
        : {}
      const prevEntry = isPlainObject(existingMap[input.provider])
        ? existingMap[input.provider]!
        : {}
      const prevModels = Array.isArray(prevEntry.models)
        ? [...(prevEntry.models as Array<{ id?: string }>)]
        : []
      if (!prevModels.some((m) => m?.id === input.model)) {
        prevModels.push({ id: input.model })
      }
      next.providers = {
        ...existingMap,
        [input.provider]: {
          ...prevEntry,
          models: prevModels,
        },
      }
    }
    return next
  })

  return readDirectModelsConfig(options)
}

/** Adds or updates a custom provider definition directly in `<agentDir>/config.json` (and optional key in `auth.json`). */
export function upsertDirectProvider(
  options: DirectModelsConfigOptions,
  rawInput: DirectModelProviderInput | unknown,
): DirectModelsConfigState {
  if (!isPlainObject(rawInput)) {
    throw new Error('Invalid provider configuration payload')
  }
  const name = normalizeProviderName(rawInput.name)
  if (
    typeof rawInput.api !== 'string' ||
    !DIRECT_PROVIDER_APIS.includes(rawInput.api as ProviderApi)
  ) {
    throw new Error(`Choose one of ${DIRECT_PROVIDER_APIS.join(', ')}`)
  }
  const api = rawInput.api as ProviderApi
  if (typeof rawInput.baseUrl !== 'string') {
    throw new Error('Enter the base URL, such as https://example.com/v1')
  }
  const baseUrl = normalizeHttpBaseUrl(rawInput.baseUrl)
  if (!Array.isArray(rawInput.models)) {
    throw new Error('Provide a list of models')
  }
  if (rawInput.apiKey !== undefined && typeof rawInput.apiKey !== 'string') {
    throw new Error('The API key must be text')
  }
  const models = rawInput.models
    .map((m) => {
      if (!isPlainObject(m)) return { id: '' }
      return {
        id: typeof m.id === 'string' ? m.id.trim() : '',
        ...(typeof m.contextWindow === 'number' &&
        Number.isFinite(m.contextWindow) &&
        m.contextWindow > 0
          ? { contextWindow: Math.trunc(m.contextWindow) }
          : {}),
        ...(typeof m.reasoning === 'boolean' ? { reasoning: m.reasoning } : {}),
      }
    })
    .filter((m) => m.id.length > 0)
  if (models.length === 0) {
    throw new Error('Provide at least one model id')
  }

  if (typeof rawInput.apiKey === 'string' && rawInput.apiKey.trim()) {
    const trimmedKey = rawInput.apiKey.trim()
    updateAuthJson(options.agentDir, (current) => ({
      ...current,
      [name]: { type: 'api_key', key: trimmedKey },
    }))
  }

  updateConfigJson(options.agentDir, (current) => {
    const existingMap = isPlainObject(current.providers)
      ? (current.providers as Record<string, Record<string, unknown>>)
      : {}
    return {
      ...current,
      providers: {
        ...existingMap,
        [name]: {
          ...existingMap[name],
          api,
          baseUrl,
          models,
        },
      },
    }
  })

  return readDirectModelsConfig(options)
}

/** Removes a custom provider override from `<agentDir>/config.json` (and optionally its credential from `auth.json`). */
export function removeDirectProvider(
  options: DirectModelsConfigOptions,
  provider: string,
  removeOptions?: { removeCredential?: boolean },
): DirectModelsConfigState {
  const name = normalizeProviderName(provider)
  const builtins = loadModels({
    agentDir: options.agentDir,
    env: options.env ?? {},
    providers: {},
  })
  const isBuiltin = Object.hasOwn(builtins, name)

  updateConfigJson(options.agentDir, (current) => {
    const next: Record<string, unknown> = { ...current }
    if (isPlainObject(current.providers) && name in current.providers) {
      const rest: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(current.providers)) {
        if (key !== name) rest[key] = val
      }
      if (Object.keys(rest).length > 0) next.providers = rest
      else delete next.providers
    }
    if (
      !isBuiltin &&
      typeof next.model === 'string' &&
      next.model.startsWith(`${name}/`)
    ) {
      delete next.model
    }
    return next
  })

  if (removeOptions?.removeCredential === true) {
    updateAuthJson(options.agentDir, (current) => {
      if (!(name in current)) return current
      const { [name]: _, ...rest } = current
      return rest
    })
  }

  return readDirectModelsConfig(options)
}

function isExecutableOnPath(
  binary: string,
  env: Record<string, string | undefined>,
): boolean {
  const rawPath = env.PATH ?? env.Path ?? ''
  if (!rawPath) return false
  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    try {
      accessSync(join(trimmed, binary), fsConstants.X_OK)
      return true
    } catch {
      // Try next PATH entry.
    }
  }
  return false
}

/** Lists built-in + external engine CLI availability directly without `vela daemon`. */
export function listDirectDrivers(
  options?: Pick<DirectModelsConfigOptions, 'env'>,
): EngineAvailability[] {
  const env = options?.env ?? process.env
  const check = (id: EngineId, bin: string): EngineAvailability =>
    isExecutableOnPath(bin, env)
      ? { id, available: true }
      : {
          id,
          available: false,
          reason: `Install ${bin} and ensure it is in PATH.`,
        }
  return [
    { id: 'vela', available: true },
    check('claude-code', 'claude'),
    check('codex', 'codex'),
    check('pi', 'pi'),
  ]
}

/** Updates desktop `defaultDriver` preference directly without `vela daemon`. */
export function setDirectDefaultDriver(
  options: DirectModelsConfigOptions,
  driver: unknown,
): DirectModelsConfigState {
  if (!isEngine(driver)) {
    throw new Error('Choose a supported engine')
  }
  if (driver !== 'vela') {
    const drivers = listDirectDrivers(options)
    if (!drivers.some((entry) => entry.id === driver && entry.available)) {
      throw new Error(
        `${engineLabel(driver)} is unavailable on this computer. Check its installation or choose another engine.`,
      )
    }
  }
  savePreferences(
    { defaultDriver: driver },
    options.userDataDir ?? options.agentDir,
  )
  return readDirectModelsConfig(options)
}

/** Lists available local Vela models for Herdr's 5th `vela` engine directly from `<agentDir>`. */
export function listLocalVelaModelsDirect(
  options: DirectModelsConfigOptions,
): HerdrModelChoice[] {
  const state = readDirectModelsConfig(options)
  const seen = new Set<string>()
  const choices: HerdrModelChoice[] = []
  for (const provider of state.providers) {
    if (!provider.credential) continue
    for (const model of provider.models) {
      const ref = `${provider.name}/${model.id}`
      if (seen.has(ref)) continue
      seen.add(ref)
      choices.push({
        id: ref,
        label: ref,
        efforts:
          model.reasoning === false ? ['off'] : [...VELA_THINKING_LEVELS],
      })
    }
  }
  return choices
}
