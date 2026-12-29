/**
 * Zod v4 RPC contract for Local Integrations (`window.vela.integrations`).
 * Strictly `local-electron-only` (never exposed over the remote Mobile Bridge
 * or scoped project-token channels).
 */

import { z } from 'zod'
import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'
import { INTEGRATIONS_REQUEST } from './methods.ts'

const ManagedSkillIdSchema = z.enum(['intelligent-ui'], {
  error: 'Invalid integrations skill id',
})

const IntelligentUiSkillTargetSchema = z.enum(
  ['shared', 'vela', 'codex', 'claude', 'agy', 'pi'],
  { error: 'Invalid integrations skill target' },
)

const IntelligentUiSkillActionSchema = z.enum(
  ['install', 'update', 'replace', 'remove'],
  { error: 'Invalid integrations skill action' },
)

const DesktopEngineHookIdSchema = z.enum(['agy', 'claude', 'codex'], {
  error: 'Invalid integrations hook id',
})

const DesktopEngineHookActionSchema = z.enum(['install', 'update', 'remove'], {
  error: 'Invalid integrations hook action',
})

const OpenArtifactsInstallableAgentIdSchema = z.enum(
  ['vela', 'claude-code', 'codex', 'antigravity', 'pi'],
  { error: 'Invalid integrations open-artifacts agent id' },
)

const OpenArtifactsAgentActionSchema = z.enum(
  ['install', 'update', 'uninstall'],
  { error: 'Invalid integrations open-artifacts action' },
)

const TerminalActionSchema = z.enum(['status', 'install', 'remove'], {
  error: 'Invalid integrations CLI launcher action',
})

export const integrationsRpcContract = defineRpcContract({
  scope: 'integrations',
  channel: INTEGRATIONS_REQUEST,
  label: 'integrations IPC',
  methods: {
    getBadge: {
      exposure: 'local-electron-only' as const,
      params: z.object({ method: z.literal('getBadge') }),
      result: z.unknown(),
    },
    getSnapshot: {
      exposure: 'local-electron-only' as const,
      params: z.object({ method: z.literal('getSnapshot') }),
      result: z.unknown(),
    },
    manageSkill: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('manageSkill'),
        target: IntelligentUiSkillTargetSchema,
        action: IntelligentUiSkillActionSchema,
        skillId: ManagedSkillIdSchema.optional(),
      }),
      result: z.unknown(),
    },
    installMissingSkill: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('installMissingSkill'),
        skillId: ManagedSkillIdSchema.optional(),
      }),
      result: z.unknown(),
    },
    manageHook: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('manageHook'),
        id: DesktopEngineHookIdSchema,
        action: DesktopEngineHookActionSchema,
      }),
      result: z.unknown(),
    },
    manageOpenArtifacts: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('manageOpenArtifacts'),
        id: OpenArtifactsInstallableAgentIdSchema,
        action: OpenArtifactsAgentActionSchema,
      }),
      result: z.unknown(),
    },
    installMissingOpenArtifacts: {
      exposure: 'local-electron-only' as const,
      params: z.object({ method: z.literal('installMissingOpenArtifacts') }),
      result: z.unknown(),
    },
    manageCliLauncher: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('manageCliLauncher'),
        action: TerminalActionSchema,
      }),
      result: z.unknown(),
    },
    updateAll: {
      exposure: 'local-electron-only' as const,
      params: z.object({ method: z.literal('updateAll') }),
      result: z.unknown(),
    },
  },
})

export type IntegrationsContractRequest = InferContractParamsUnion<
  typeof integrationsRpcContract.methods
>
