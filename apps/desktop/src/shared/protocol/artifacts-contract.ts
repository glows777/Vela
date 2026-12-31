/**
 * Zod v4 RPC contract for Desktop Artifacts (`scope: "artifacts"`,
 * `window.vela.artifacts`):
 * - Electron-free data/registry operations (`register`, `update`, `setNetwork`,
 *   `revoke`, `revokeScope`, `list`, `readText`) have `exposure: 'bridge'`.
 * - Electron-only window popouts & OS save/clipboard chrome (`openPopout`,
 *   `openPopoutUrl`, `openMcpAppPopout`, `openInBrowser`, `saveFile`,
 *   `copyImage`) are strictly `exposure: 'local-electron-only'`.
 */

import { z } from 'zod'
import {
  ArtifactCopyImageInputSchema,
  ArtifactMcpAppPopoutInputSchema,
  ArtifactPopoutUrlInputSchema,
  ArtifactRegisterInputSchema,
  ArtifactSaveFileInputSchema,
  ArtifactUpdateInputSchema,
  artifactTokenSchema,
  decodeStrictBase64,
  optionalTitleSchema,
} from './artifacts-input-schemas.ts'
import { identifierSchema } from './common.ts'
import { defineRpcContract } from './contract.ts'
import { ARTIFACTS_REQUEST } from './methods.ts'

export { decodeStrictBase64 }

export const artifactsRpcContract = defineRpcContract({
  scope: 'artifacts',
  channel: ARTIFACTS_REQUEST,
  label: 'Artifacts IPC',
  methods: {
    register: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('register'),
        input: ArtifactRegisterInputSchema,
      }),
      result: z.unknown(),
    },
    update: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('update'),
        input: ArtifactUpdateInputSchema,
      }),
      result: z.unknown(),
    },
    setNetwork: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setNetwork'),
        token: artifactTokenSchema,
        allowNetwork: z.boolean({ error: 'allowNetwork must be a boolean' }),
      }),
      result: z.unknown(),
    },
    revoke: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('revoke'),
        token: artifactTokenSchema,
      }),
      result: z.boolean(),
    },
    revokeScope: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('revokeScope'),
        scope: identifierSchema('scope'),
      }),
      result: z.number(),
    },
    list: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('list'),
        scope: identifierSchema('scope').optional(),
      }),
      result: z.unknown(),
    },
    readText: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('readText'),
        token: artifactTokenSchema,
      }),
      result: z.string(),
    },
    openPopout: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openPopout'),
        token: artifactTokenSchema,
        title: optionalTitleSchema,
      }),
      result: z.boolean(),
    },
    openPopoutUrl: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openPopoutUrl'),
        input: ArtifactPopoutUrlInputSchema,
      }),
      result: z.boolean(),
    },
    openMcpAppPopout: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openMcpAppPopout'),
        input: ArtifactMcpAppPopoutInputSchema,
      }),
      result: z.boolean(),
    },
    openInBrowser: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openInBrowser'),
        token: artifactTokenSchema,
      }),
      result: z.boolean(),
    },
    saveFile: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('saveFile'),
        input: ArtifactSaveFileInputSchema,
      }),
      result: z.unknown(),
    },
    copyImage: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('copyImage'),
        input: ArtifactCopyImageInputSchema,
      }),
      result: z.boolean(),
    },
  },
})
