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
import { defineRpcContract } from './contract.ts'
import { ARTIFACTS_REQUEST } from './methods.ts'

export const artifactsRpcContract = defineRpcContract({
  scope: 'artifacts',
  channel: ARTIFACTS_REQUEST,
  label: 'Artifacts IPC',
  methods: {
    register: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('register'),
        input: z.record(z.string(), z.unknown(), {
          error: 'register input must be an object',
        }),
      }),
      result: z.unknown(),
    },
    update: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('update'),
        input: z.record(z.string(), z.unknown(), {
          error: 'update input must be an object',
        }),
      }),
      result: z.unknown(),
    },
    setNetwork: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setNetwork'),
        token: z.string({ error: 'token must be a string' }),
        allowNetwork: z.boolean({ error: 'allowNetwork must be a boolean' }),
      }),
      result: z.unknown(),
    },
    revoke: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('revoke'),
        token: z.string({ error: 'token must be a string' }),
      }),
      result: z.boolean(),
    },
    revokeScope: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('revokeScope'),
        scope: z.string({ error: 'scope must be a string' }),
      }),
      result: z.number(),
    },
    list: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('list'),
        scope: z.string().optional(),
      }),
      result: z.unknown(),
    },
    readText: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('readText'),
        token: z.string({ error: 'token must be a string' }),
      }),
      result: z.string(),
    },
    openPopout: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openPopout'),
        token: z.string({ error: 'token must be a string' }),
        title: z.string().optional(),
      }),
      result: z.boolean(),
    },
    openPopoutUrl: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openPopoutUrl'),
        input: z.record(z.string(), z.unknown(), {
          error: 'openPopoutUrl input must be an object',
        }),
      }),
      result: z.boolean(),
    },
    openMcpAppPopout: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openMcpAppPopout'),
        input: z.record(z.string(), z.unknown(), {
          error: 'openMcpAppPopout input must be an object',
        }),
      }),
      result: z.boolean(),
    },
    openInBrowser: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('openInBrowser'),
        token: z.string({ error: 'token must be a string' }),
      }),
      result: z.boolean(),
    },
    saveFile: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('saveFile'),
        input: z.record(z.string(), z.unknown(), {
          error: 'saveFile input must be an object',
        }),
      }),
      result: z.unknown(),
    },
    copyImage: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('copyImage'),
        input: z.record(z.string(), z.unknown(), {
          error: 'copyImage input must be an object',
        }),
      }),
      result: z.boolean(),
    },
  },
})
