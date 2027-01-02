/**
 * Direct `~/.vela` background utility model helper (ZERO `vela daemon` dependency,
 * ZERO impact on agent Prompt Cache prefixes).
 *
 * Resolves the optional `utilityModel` preference (default `'deepseek-flash'`,
 * explicit `provider/model`, or `'off'`), calls the configured provider directly
 * via `@glows777/vela` credentials with tight timeout (`14s`), `AbortSignal`,
 * and minimal `maxOutputTokens`, and returns `null` silently on missing
 * credentials / unconfigured / error (never throwing into main chat).
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type Credential,
  type CredentialStore,
  fileCredentialStore,
  loadModels,
  memoryCredentialStore,
  type ProviderConfig,
  type ProviderDefinition,
} from '@glows777/vela'
import {
  loadPreferences,
  normalizeUtilityModelPreference,
} from '../preferences.ts'
import {
  detectRotatedOAuth,
  isPlainObject,
  readRawAuth,
  readRawConfig,
  resolveDirectProviderCredential,
} from '../settings/models-direct-store.ts'

export const DEFAULT_UTILITY_MODEL = 'deepseek-flash'
const DEFAULT_UTILITY_TIMEOUT_MS = 14_000
const DEFAULT_UTILITY_MAX_TOKENS = 220
const MAX_UTILITY_TIMEOUT_MS = 60_000
const MAX_UTILITY_MAX_TOKENS = 4_096

type UtilityModelTarget = {
  provider: string
  model: string
  ref: string
}

type UtilityModelCallInput = {
  system: string
  prompt: string
  maxOutputTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
}

type UtilityModelCallResult =
  | { ok: true; text: string; model: string }
  | {
      ok: false
      reason: 'disabled' | 'unconfigured' | 'aborted' | 'timeout' | 'error'
      error?: string
    }

export type UtilityModelRunner = {
  isConfigured(): boolean
  resolveTarget(): UtilityModelTarget | null
  generateDetailed(
    input: UtilityModelCallInput,
  ): Promise<UtilityModelCallResult>
  generate(
    input: UtilityModelCallInput,
  ): Promise<{ text: string; model: string } | null>
}

export type DirectUtilityModelOptions = {
  agentDir?: string
  userDataDir?: string
  env?: Record<string, string | undefined>
  /** Override utility model preference lookup (used in tests). */
  getUtilityModelPreference?: () => string | null | undefined
  /** Optional provider definitions merged for testing or host extensions. */
  extraProviders?: Record<string, ProviderDefinition>
  /** Optional override for model invocation (used in tests). */
  invokeModelFn?: (input: {
    provider: string
    model: string
    definition: ProviderDefinition
    credentials: CredentialStore
    system: string
    prompt: string
    maxOutputTokens: number
    signal: AbortSignal
  }) => Promise<string>
}

type ResolvedModelSpec =
  | { kind: 'disabled' }
  | { kind: 'unconfigured' }
  | {
      kind: 'ready'
      provider: string
      model: string
      ref: string
      definition: ProviderDefinition
      auth: Record<string, Credential>
      agentDir: string
    }

function extractGeneratedText(result: unknown): string {
  if (!result || typeof result !== 'object') return ''
  const rec = result as { content?: unknown; text?: unknown }
  if (Array.isArray(rec.content)) {
    const parts: string[] = []
    for (const part of rec.content) {
      if (
        part &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        parts.push((part as { text: string }).text)
      }
    }
    if (parts.length > 0) return parts.join('').trim()
  }
  if (typeof rec.text === 'string') return rec.text.trim()
  return ''
}

async function invokeProviderModel(input: {
  provider: string
  model: string
  definition: ProviderDefinition
  credentials: CredentialStore
  system: string
  prompt: string
  maxOutputTokens: number
  signal: AbortSignal
}): Promise<string> {
  const resolved = input.definition.createModel(input.model, {
    provider: input.provider,
    credential: () =>
      resolveDirectProviderCredential(
        input.credentials,
        input.provider,
        input.definition.oauth,
      ),
    channel: () => undefined,
  })
  const languageModel = resolved as unknown as {
    doGenerate?: (options: Record<string, unknown>) => Promise<unknown>
  }
  if (
    typeof resolved !== 'object' ||
    resolved === null ||
    typeof languageModel.doGenerate !== 'function'
  ) {
    throw new Error(
      `Provider ${input.provider} did not return a language model for ${input.model}`,
    )
  }
  const promptMessages: Array<Record<string, unknown>> = []
  if (input.system.trim()) {
    promptMessages.push({ role: 'system', content: input.system })
  }
  promptMessages.push({
    role: 'user',
    content: [{ type: 'text', text: input.prompt }],
  })
  const output = await languageModel.doGenerate({
    prompt: promptMessages,
    maxOutputTokens: input.maxOutputTokens,
    abortSignal: input.signal,
  })
  return extractGeneratedText(output)
}

function hasProviderCredential(
  definition: ProviderDefinition,
  stored: Credential | undefined,
): boolean {
  if (definition.authSource) {
    return Boolean(definition.authSource(stored))
  }
  return Boolean(stored)
}

function resolveUtilityModelSpec(
  options: DirectUtilityModelOptions,
): ResolvedModelSpec {
  const env = options.env ?? process.env
  const agentDir =
    options.agentDir?.trim() ||
    env.VELA_AGENT_DIR?.trim() ||
    env.VELA_DIR?.trim() ||
    join(homedir(), '.vela')
  const prefDir = options.userDataDir ?? agentDir

  let rawPref: string | null | undefined
  try {
    rawPref = options.getUtilityModelPreference
      ? options.getUtilityModelPreference()
      : loadPreferences(prefDir).utilityModel
  } catch {
    rawPref = undefined
  }
  const normalizedPref = normalizeUtilityModelPreference(rawPref)
  if (normalizedPref === 'off') {
    return { kind: 'disabled' }
  }

  let rawProviders: Record<string, ProviderConfig> = {}
  let auth: Record<string, Credential> = {}
  let providersMap: Record<string, ProviderDefinition>
  try {
    const config = readRawConfig(agentDir)
    auth = readRawAuth(agentDir)
    rawProviders = isPlainObject(config.providers)
      ? (config.providers as Record<string, ProviderConfig>)
      : {}
    providersMap = {
      ...loadModels({ agentDir, env, providers: rawProviders }),
      ...(options.extraProviders ?? {}),
    }
  } catch {
    return { kind: 'unconfigured' }
  }

  if (normalizedPref) {
    const slash = normalizedPref.indexOf('/')
    const provider = slash > 0 ? normalizedPref.slice(0, slash) : ''
    const model = slash > 0 ? normalizedPref.slice(slash + 1) : ''
    const definition = provider ? providersMap[provider] : undefined
    if (
      !provider ||
      !model ||
      !definition ||
      !hasProviderCredential(definition, auth[provider])
    ) {
      return { kind: 'unconfigured' }
    }
    return {
      kind: 'ready',
      provider,
      model,
      ref: `${provider}/${model}`,
      definition,
      auth,
      agentDir,
    }
  }

  // Default target: `deepseek-flash` via built-in `deepseek` provider if authenticated,
  // or any authenticated provider that explicitly declares a `deepseek-flash` model.
  const deepseekDef = providersMap.deepseek
  if (deepseekDef && hasProviderCredential(deepseekDef, auth.deepseek)) {
    return {
      kind: 'ready',
      provider: 'deepseek',
      model: DEFAULT_UTILITY_MODEL,
      ref: `deepseek/${DEFAULT_UTILITY_MODEL}`,
      definition: deepseekDef,
      auth,
      agentDir,
    }
  }

  for (const [provider, definition] of Object.entries(providersMap)) {
    if (!hasProviderCredential(definition, auth[provider])) continue
    const match = (definition.models ?? []).find(
      (entry) =>
        entry.id === DEFAULT_UTILITY_MODEL ||
        entry.id === `deepseek/${DEFAULT_UTILITY_MODEL}`,
    )
    if (match) {
      return {
        kind: 'ready',
        provider,
        model: match.id,
        ref: `${provider}/${match.id}`,
        definition,
        auth,
        agentDir,
      }
    }
  }

  return { kind: 'unconfigured' }
}

function combineAbortSignals(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(
      new DOMException('Utility model request timed out', 'TimeoutError'),
    )
  }, timeoutMs)
  timer.unref?.()

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason)
  }
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer)
      controller.abort(callerSignal.reason)
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      callerSignal?.removeEventListener('abort', onCallerAbort)
    },
  }
}

/**
 * Creates a reusable direct `~/.vela` utility-model runner for Herdr background
 * intelligence (ReplyChips and settled step-group summaries).
 */
export function createDirectUtilityModelRunner(
  options: DirectUtilityModelOptions = {},
): UtilityModelRunner {
  const resolveTarget = (): UtilityModelTarget | null => {
    const spec = resolveUtilityModelSpec(options)
    if (spec.kind !== 'ready') return null
    return { provider: spec.provider, model: spec.model, ref: spec.ref }
  }

  const generateDetailed = async (
    input: UtilityModelCallInput,
  ): Promise<UtilityModelCallResult> => {
    if (input.signal?.aborted) {
      return { ok: false, reason: 'aborted' }
    }
    const spec = resolveUtilityModelSpec(options)
    if (spec.kind === 'disabled') {
      return { ok: false, reason: 'disabled' }
    }
    if (spec.kind === 'unconfigured') {
      return { ok: false, reason: 'unconfigured' }
    }

    const timeoutMs = Math.max(
      1_000,
      Math.min(
        MAX_UTILITY_TIMEOUT_MS,
        input.timeoutMs ?? DEFAULT_UTILITY_TIMEOUT_MS,
      ),
    )
    const maxOutputTokens = Math.max(
      16,
      Math.min(
        MAX_UTILITY_MAX_TOKENS,
        input.maxOutputTokens ?? DEFAULT_UTILITY_MAX_TOKENS,
      ),
    )
    const stored = spec.auth[spec.provider]
    const memoryStore = memoryCredentialStore(
      stored ? { [spec.provider]: stored } : {},
    )
    const authPath = join(spec.agentDir, 'auth.json')
    const { signal, cleanup, didTimeout } = combineAbortSignals(
      timeoutMs,
      input.signal,
    )
    const invoke = options.invokeModelFn ?? invokeProviderModel

    try {
      const text = await invoke({
        provider: spec.provider,
        model: spec.model,
        definition: spec.definition,
        credentials: memoryStore,
        system: input.system,
        prompt: input.prompt,
        maxOutputTokens,
        signal,
      })
      const rotated = detectRotatedOAuth(stored, memoryStore.get(spec.provider))
      if (rotated) {
        await fileCredentialStore(authPath)
          .modify(spec.provider, async () => rotated)
          .catch(() => {})
      }
      const trimmed = text.trim()
      if (!trimmed) {
        return { ok: false, reason: 'error', error: 'Empty model output' }
      }
      return { ok: true, text: trimmed, model: spec.ref }
    } catch (error) {
      const rotated = detectRotatedOAuth(stored, memoryStore.get(spec.provider))
      if (rotated) {
        await fileCredentialStore(authPath)
          .modify(spec.provider, async () => rotated)
          .catch(() => {})
      }
      if (input.signal?.aborted) {
        return { ok: false, reason: 'aborted' }
      }
      if (
        didTimeout() ||
        (error instanceof Error &&
          (error.name === 'TimeoutError' || error.name === 'AbortError'))
      ) {
        return {
          ok: false,
          reason: 'timeout',
          error: 'Utility model timed out',
        }
      }
      return {
        ok: false,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      cleanup()
    }
  }

  return {
    isConfigured: () => resolveTarget() !== null,
    resolveTarget,
    generateDetailed,
    async generate(input) {
      const res = await generateDetailed(input)
      return res.ok ? { text: res.text, model: res.model } : null
    },
  }
}
