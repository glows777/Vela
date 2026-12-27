/**
 * Direct Electron-free `~/.vela` (`<agentDir>/config.json` + `auth.json` +
 * `desktop-preferences.json`) service for `Settings › Models` and local Herdr
 * 5th-engine `vela` model catalog — zero `vela daemon` dependency.
 */

import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, join } from 'node:path'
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
  BUILTIN_PROVIDERS,
  DIRECT_PROVIDER_APIS,
  interpolateEnv,
  isPlainObject,
  mergeProviderModels,
  type RawProviderEntry,
  readRawAuth,
  readRawConfig,
  resolveCredentialSource,
  updateAuthJson,
  updateConfigJson,
} from './models-direct-store.ts'

const VERIFY_TIMEOUT_MS = 60_000
const VELA_THINKING_LEVELS: readonly (ThinkingLevel | 'max')[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export type DirectModelsConfigOptions = {
  agentDir: string
  userDataDir?: string
  env?: Record<string, string | undefined>
  fetchFn?: typeof fetch
  verifyModelFn?: (input: {
    provider: string
    model: string
    api: ProviderApi
    baseUrl: string
    apiKey: string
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

const RESERVED_PROVIDER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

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

async function defaultVerifyModel(input: {
  provider: string
  model: string
  api: ProviderApi
  baseUrl: string
  apiKey: string
  fetchFn?: typeof fetch
}): Promise<void> {
  const fetchImpl = input.fetchFn ?? fetch
  const base = input.baseUrl.replace(/\/+$/, '')
  const signal = AbortSignal.timeout(VERIFY_TIMEOUT_MS)
  let endpoint: string
  let headers: Record<string, string>
  let body: Record<string, unknown>

  if (input.api === 'anthropic-messages') {
    endpoint = `${base}/messages`
    headers = {
      'content-type': 'application/json',
      'x-api-key': input.apiKey,
      'anthropic-version': '2023-06-01',
    }
    body = {
      model: input.model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply OK.' }],
    }
  } else if (input.api === 'openai-responses') {
    endpoint = `${base}/responses`
    headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${input.apiKey}`,
    }
    body = {
      model: input.model,
      input: 'Reply OK.',
      max_output_tokens: 16,
    }
  } else {
    endpoint = `${base}/chat/completions`
    headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${input.apiKey}`,
    }
    body = {
      model: input.model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply OK.' }],
    }
  }

  let response: Response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      throw new Error('The provider did not answer within a minute')
    }
    throw new Error(
      `Could not reach ${input.provider}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).trim().slice(0, 240)
    throw new Error(
      detail
        ? `${input.provider} rejected the request (${response.status}): ${detail}`
        : `${input.provider} rejected the request (${response.status})`,
    )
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
    ? (config.providers as Record<string, RawProviderEntry>)
    : {}

  const names = new Set([
    ...Object.keys(BUILTIN_PROVIDERS),
    ...Object.keys(rawProviders),
  ])

  const providers: SettingsState['providers'] = []
  let hasAvailableModel = false

  for (const name of names) {
    const builtin = BUILTIN_PROVIDERS[name]
    const own = isPlainObject(rawProviders[name])
      ? (rawProviders[name] as RawProviderEntry)
      : undefined
    const models = mergeProviderModels(builtin?.models ?? [], own?.models)
    const { source } = resolveCredentialSource(name, own, builtin, auth, env)
    if (source && models.length > 0) hasAvailableModel = true
    providers.push({
      name,
      ...(source ? { credential: source } : {}),
      custom: own !== undefined,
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

/** Validates, optionally verifies, and atomically writes model/provider/key directly to `<agentDir>`. */
export async function saveDirectModelSetup(
  options: DirectModelsConfigOptions,
  rawInput: unknown,
  saveOptions?: { verify?: boolean },
): Promise<DirectModelsConfigState> {
  const env = options.env ?? process.env
  const input = validateModelSetup(rawInput)
  const config = readRawConfig(options.agentDir)
  const auth = readRawAuth(options.agentDir)
  const rawProviders = isPlainObject(config.providers)
    ? (config.providers as Record<string, RawProviderEntry>)
    : {}

  const existingBuiltin = BUILTIN_PROVIDERS[input.provider]
  const existingCustom = isPlainObject(rawProviders[input.provider])
    ? (rawProviders[input.provider] as RawProviderEntry)
    : undefined

  if (input.custom && (existingBuiltin || existingCustom)) {
    throw new Error(
      `A provider named ${input.provider} already exists. Pick it above to change its model or key.`,
    )
  }
  if (!input.custom && !existingBuiltin && !existingCustom) {
    throw new Error(`No provider named ${input.provider}`)
  }

  const existingCred = resolveCredentialSource(
    input.provider,
    existingCustom,
    existingBuiltin,
    auth,
    env,
  )
  const effectiveKey = input.key ?? existingCred.secret
  const authPath = join(options.agentDir, 'auth.json')
  if (!effectiveKey) {
    throw new Error(
      `No API key for ${input.provider}. Enter one; it is saved in ${authPath}.`,
    )
  }

  const api: ProviderApi =
    input.custom?.api ??
    (DIRECT_PROVIDER_APIS.includes(existingCustom?.api as ProviderApi)
      ? (existingCustom!.api as ProviderApi)
      : undefined) ??
    existingBuiltin?.api ??
    'openai-completions'

  const rawBaseUrl =
    input.custom?.baseUrl ??
    (typeof existingCustom?.baseUrl === 'string' && existingCustom.baseUrl
      ? interpolateEnv(existingCustom.baseUrl, env)
      : undefined) ??
    (input.provider === 'openai' && env.OPENAI_API_BASE_URL?.trim()
      ? env.OPENAI_API_BASE_URL.trim()
      : existingBuiltin?.baseUrl) ??
    ''

  if (saveOptions?.verify !== false) {
    if (options.verifyModelFn) {
      await options.verifyModelFn({
        provider: input.provider,
        model: input.model,
        api,
        baseUrl: rawBaseUrl,
        apiKey: effectiveKey,
      })
    } else {
      await defaultVerifyModel({
        provider: input.provider,
        model: input.model,
        api,
        baseUrl: rawBaseUrl,
        apiKey: effectiveKey,
        fetchFn: options.fetchFn,
      })
    }
  }

  if (input.key) {
    updateAuthJson(options.agentDir, (current) => ({
      ...current,
      [input.provider]: { type: 'api_key', key: input.key! },
    }))
  }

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
      !BUILTIN_PROVIDERS[name] &&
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
