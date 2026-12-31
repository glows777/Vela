/**
 * Zod v4 RPC contract for direct `~/.vela` Models & Provider configuration
 * (`scope: "models"`, `window.vela.modelsConfig`).
 *
 * Electron-free and exposed to both Electron `ipcMain` and Host Bridge /
 * Sidecar callers via `HostServiceRouter`.
 */

import { z } from 'zod'
import { THINKING_LEVELS } from '../bridge-settings.ts'
import { defineRpcContract } from './contract.ts'
import { MODELS_CONFIG_REQUEST } from './methods.ts'

const EngineIdSchema = z.enum(['vela', 'claude-code', 'codex', 'pi'], {
  error: 'Invalid models driver id',
})

const ProviderApiSchema = z.enum(
  ['openai-completions', 'openai-responses', 'anthropic-messages'],
  { error: 'Invalid provider API' },
)

const ThinkingLevelSchema = z.enum(THINKING_LEVELS, {
  error: 'Choose a supported thinking level',
})

const RESERVED_PROVIDER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const ModelSetupInputSchema = z.object(
  {
    provider: z
      .string({ error: 'Enter a provider' })
      .trim()
      .min(1, { error: 'Enter a provider' })
      .refine(
        (name) => !name.includes('/') && !RESERVED_PROVIDER_NAMES.has(name),
        { error: 'Invalid provider name' },
      ),
    model: z
      .string({ error: 'Enter a model' })
      .trim()
      .min(1, { error: 'Enter a model' }),
    key: z.string({ error: 'The API key must be text' }).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    custom: z
      .object(
        {
          api: ProviderApiSchema,
          baseUrl: z
            .string({
              error: 'Enter the base URL, such as https://example.com/v1',
            })
            .trim()
            .min(1, {
              error: 'Enter the base URL, such as https://example.com/v1',
            }),
        },
        { error: 'custom provider must be an object' },
      )
      .optional(),
  },
  { error: 'saveModel input must be an object' },
)

const DirectModelProviderInputSchema = z.object({
  name: z.string({ error: 'Provider name must be a string' }),
  api: ProviderApiSchema,
  baseUrl: z.string({ error: 'Provider baseUrl must be a string' }),
  models: z.array(
    z.object({
      id: z.string({ error: 'Model id must be a string' }),
      contextWindow: z.number().optional(),
      reasoning: z.boolean().optional(),
    }),
    { error: 'Provider models must be an array' },
  ),
  apiKey: z.string().optional(),
})

export const modelsRpcContract = defineRpcContract({
  scope: 'models',
  channel: MODELS_CONFIG_REQUEST,
  label: 'Models config IPC',
  methods: {
    getState: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('getState') }),
      result: z.unknown(),
    },
    saveModel: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('saveModel'),
        input: ModelSetupInputSchema,
        verify: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    upsertProvider: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('upsertProvider'),
        input: DirectModelProviderInputSchema,
      }),
      result: z.unknown(),
    },
    removeProvider: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('removeProvider'),
        provider: z.string({ error: 'provider must be a string' }),
        removeCredential: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    listDrivers: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('listDrivers') }),
      result: z.unknown(),
    },
    setDefaultDriver: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setDefaultDriver'),
        driver: EngineIdSchema,
      }),
      result: z.unknown(),
    },
    setUtilityModel: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setUtilityModel'),
        utilityModel: z.string().nullable(),
      }),
      result: z.unknown(),
    },
    listVelaModels: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('listVelaModels') }),
      result: z.unknown(),
    },
  },
})
