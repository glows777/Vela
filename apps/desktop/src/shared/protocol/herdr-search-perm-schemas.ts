/**
 * Zod v4 input and wire DTO schemas for Herdr Cross-Host Transcript Full-Text
 * Search (`searchTranscripts`) and Live Permission Tier control
 * (`getPermissionState` / `setPermissionMode`).
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { OK_ERROR_SWIFT_CASES, timestampMs } from './common.ts'
import type { RoutedRpcMethodMap } from './contract.ts'
import { boundedString, terminalSchema } from './herdr-input-schemas.ts'
import { HerdrTerminalSchema } from './herdr-wire-schemas.ts'
import {
  type HerdrRoutingPolicy,
  routeByTerminal,
  routeLocalOnly,
} from './routing.ts'

const MAX_SEARCH_QUERY_LENGTH = 200
const MAX_SEARCH_LIMIT = 60

const HerdrTranscriptSearchInputSchema = z
  .object({
    query: boundedString('query', MAX_SEARCH_QUERY_LENGTH).refine(
      (value) => value.trim().length > 0,
      { error: 'query must be non-empty' },
    ),
    limit: z
      .number({ error: `limit must be an integer in [1, ${MAX_SEARCH_LIMIT}]` })
      .int({ error: `limit must be an integer in [1, ${MAX_SEARCH_LIMIT}]` })
      .min(1, { error: `limit must be an integer in [1, ${MAX_SEARCH_LIMIT}]` })
      .max(MAX_SEARCH_LIMIT, {
        error: `limit must be an integer in [1, ${MAX_SEARCH_LIMIT}]`,
      })
      .optional(),
    includeFinished: z
      .boolean({ error: 'includeFinished must be a boolean' })
      .optional(),
  })
  .meta({ id: 'HerdrTranscriptSearchInput' })

const HerdrTranscriptSearchRoleSchema = z
  .enum(['user', 'assistant'])
  .meta({ id: 'HerdrTranscriptSearchRole' })

const HerdrTranscriptSearchAnchorSchema = z
  .object({
    messageId: z.string().optional(),
    byteOffset: z.number().int().min(0).optional(),
    excerpt: z.string().optional(),
  })
  .meta({ id: 'HerdrTranscriptSearchAnchor' })

const HerdrTranscriptSearchHitSchema = z
  .object({
    terminal: z.string(),
    engine: z.string(),
    machine: z.string().nullable(),
    title: z.string(),
    workspace: z.string().optional(),
    snippet: z.string(),
    role: HerdrTranscriptSearchRoleSchema,
    live: z.boolean(),
    updatedAt: timestampMs(),
    anchor: HerdrTranscriptSearchAnchorSchema.optional(),
  })
  .meta({ id: 'HerdrTranscriptSearchHit' })

const HerdrTranscriptSearchResultSchema = z
  .object({
    query: z.string(),
    hits: z.array(HerdrTranscriptSearchHitSchema),
    truncated: z.boolean(),
  })
  .meta({ id: 'HerdrTranscriptSearchResult' })

const HerdrPermissionTierSchema = z
  .enum(['ask', 'bypass'], { error: "tier must be 'ask' or 'bypass'" })
  .meta({ id: 'HerdrPermissionTier' })

const HerdrObservedPermissionTierSchema = z
  .enum(['ask', 'bypass', 'auto'])
  .meta({ id: 'HerdrObservedPermissionTier' })

const HerdrPermissionSourceSchema = z
  .enum(['label', 'argv', 'transcript', 'default'])
  .meta({ id: 'HerdrPermissionSource' })

const HerdrPermissionSwitchMechanismSchema = z
  .enum(['live_label', 'restart_resume', 'unsupported'])
  .meta({ id: 'HerdrPermissionSwitchMechanism' })

const HerdrPermissionStateSchema = z
  .object({
    terminal: z.string(),
    engine: z.string(),
    supported: z.boolean(),
    tier: HerdrObservedPermissionTierSchema,
    source: HerdrPermissionSourceSchema,
    switchMechanism: HerdrPermissionSwitchMechanismSchema,
    canSwitch: z.boolean(),
    reason: z.string().optional(),
  })
  .meta({ id: 'HerdrPermissionState' })

const HerdrSetPermissionModeInputSchema = z
  .object({
    terminal: terminalSchema,
    tier: HerdrPermissionTierSchema,
  })
  .meta({ id: 'HerdrSetPermissionModeInput' })

const HerdrSetPermissionModeErrorCodeSchema = z
  .enum(['unsupported', 'busy', 'blocked', 'not_found', 'no_session', 'failed'])
  .meta({ id: 'HerdrSetPermissionModeErrorCode' })

const HerdrPermissionAppliedViaSchema = z
  .enum(['live_label', 'restart_resume'])
  .meta({ id: 'HerdrPermissionAppliedVia' })

const HerdrSetPermissionModeResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      tier: HerdrPermissionTierSchema,
      appliedVia: HerdrPermissionAppliedViaSchema,
      terminal: HerdrTerminalSchema,
      restarted: z.boolean(),
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrSetPermissionModeErrorCodeSchema,
      message: z.string(),
    }),
  ])
  .meta({
    id: 'HerdrSetPermissionModeResult',
    'x-swift-cases': OK_ERROR_SWIFT_CASES,
  })

export const HERDR_SEARCH_PERM_METHODS = {
  searchTranscripts: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: {
      unwrapInput: true,
      paramDefaults: { limit: '25', includeFinished: 'true' },
    },
    params: z.object({
      method: z.literal('searchTranscripts'),
      input: HerdrTranscriptSearchInputSchema,
    }),
    result: HerdrTranscriptSearchResultSchema,
  },
  getPermissionState: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal-field'),
    swift: false as const,
    params: z.object({
      method: z.literal('getPermissionState'),
      terminal: terminalSchema,
    }),
    result: HerdrPermissionStateSchema.nullable(),
  },
  setPermissionMode: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'nested-terminal'),
    swift: false as const,
    params: z.object({
      method: z.literal('setPermissionMode'),
      input: HerdrSetPermissionModeInputSchema,
    }),
    result: HerdrSetPermissionModeResultSchema,
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_SEARCH_PERM_MODELS = {
  HerdrTranscriptSearchInput: HerdrTranscriptSearchInputSchema,
  HerdrTranscriptSearchAnchor: HerdrTranscriptSearchAnchorSchema,
  HerdrTranscriptSearchHit: HerdrTranscriptSearchHitSchema,
  HerdrTranscriptSearchResult: HerdrTranscriptSearchResultSchema,
  HerdrPermissionTier: HerdrPermissionTierSchema,
  HerdrObservedPermissionTier: HerdrObservedPermissionTierSchema,
  HerdrPermissionState: HerdrPermissionStateSchema,
  HerdrSetPermissionModeInput: HerdrSetPermissionModeInputSchema,
  HerdrSetPermissionModeErrorCode: HerdrSetPermissionModeErrorCodeSchema,
  HerdrSetPermissionModeResult: HerdrSetPermissionModeResultSchema,
}
