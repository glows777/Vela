/**
 * Zod v4 RPC contract for Open Artifacts (`scope: "openArtifacts"`,
 * `window.vela.openArtifacts`):
 * - Electron-free client/session/catalog/daemon methods have `exposure: 'bridge'`.
 * - Host-local agent installer mutations (`listAgentIntegrations`,
 *   `manageAgentIntegration`) are strictly `exposure: 'local-electron-only'`.
 */

import { z } from 'zod'
import { defineRpcContract } from './contract.ts'
import { OPEN_ARTIFACTS_REQUEST } from './methods.ts'

export const openArtifactsRpcContract = defineRpcContract({
  scope: 'openArtifacts',
  channel: OPEN_ARTIFACTS_REQUEST,
  label: 'Open Artifacts IPC',
  methods: {
    getStatus: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('getStatus') }),
      result: z.unknown(),
    },
    listArtifacts: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('listArtifacts'),
        filter: z.record(z.string(), z.unknown()).optional(),
      }),
      result: z.unknown(),
    },
    view: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('view'),
        url: z.string({ error: 'url must be a string' }),
      }),
      result: z.unknown(),
    },
    sendShellCommand: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('sendShellCommand'),
        view: z.string({ error: 'view must be a string' }),
        command: z.record(z.string(), z.unknown(), {
          error: 'command must be an object',
        }),
      }),
      result: z.void(),
    },
    getContext: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('getContext'),
        url: z.string({ error: 'url must be a string' }),
        caller: z.record(z.string(), z.unknown()).optional(),
      }),
      result: z.unknown(),
    },
    reconnect: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('reconnect'),
        options: z.record(z.string(), z.unknown()).optional(),
      }),
      result: z.unknown(),
    },
    attachSession: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('attachSession'),
        caller: z.record(z.string(), z.unknown(), {
          error: 'caller must be an object',
        }),
        meta: z.record(z.string(), z.unknown()).optional(),
      }),
      result: z.unknown(),
    },
    detachSession: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('detachSession'),
        caller: z.record(z.string(), z.unknown(), {
          error: 'caller must be an object',
        }),
      }),
      result: z.void(),
    },
    setSessionStatus: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setSessionStatus'),
        caller: z.record(z.string(), z.unknown(), {
          error: 'caller must be an object',
        }),
        status: z.enum(['idle', 'running'], {
          error: 'status must be "idle" or "running"',
        }),
      }),
      result: z.void(),
    },
    setTheme: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setTheme'),
        theme: z.record(z.string(), z.unknown(), {
          error: 'theme must be an object',
        }),
      }),
      result: z.void(),
    },
    listAgentIntegrations: {
      exposure: 'local-electron-only' as const,
      params: z.object({ method: z.literal('listAgentIntegrations') }),
      result: z.unknown(),
    },
    manageAgentIntegration: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('manageAgentIntegration'),
        id: z.string({ error: 'agent id must be a string' }),
        action: z.enum(['install', 'update', 'uninstall'], {
          error: 'agent action must be install, update, or uninstall',
        }),
      }),
      result: z.unknown(),
    },
  },
})
