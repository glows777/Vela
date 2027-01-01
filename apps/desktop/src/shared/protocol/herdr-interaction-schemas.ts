/**
 * Zod v4 wire DTO schemas and RPC contract subdomain for Host-pushed live
 * interaction state (`HerdrInteractionState`: G1 false-blocked arbitration,
 * scroll-merged approval/unreported snapshots, post-resolve follow-ups, and
 * watched subagent live details).
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import type { RoutedRpcMethodMap } from './contract.ts'
import { identifierString, terminalSchema } from './herdr-input-schemas.ts'
import {
  HerdrSubagentTranscriptResultSchema,
  subagentToolUseIdSchema,
} from './herdr-subagent-schemas.ts'
import { HerdrApprovalSnapshotSchema } from './herdr-wire-schemas.ts'
import {
  type HerdrRoutingPolicy,
  routeByTerminal,
  routeCustom,
} from './routing.ts'

const HerdrArbitratedStateSchema = z
  .enum(['blocked', 'working', 'done'])
  .meta({ id: 'HerdrArbitratedState' })

const HerdrWatchSubagentInputSchema = z
  .object({
    terminal: terminalSchema,
    subagentId: identifierString('subagentId', 256),
    toolUseId: subagentToolUseIdSchema.optional(),
    childTerminal: terminalSchema.optional(),
    limit: z
      .number({ error: 'limit must be an integer in [1, 1000]' })
      .int({ error: 'limit must be an integer in [1, 1000]' })
      .min(1, { error: 'limit must be an integer in [1, 1000]' })
      .max(1000, { error: 'limit must be an integer in [1, 1000]' })
      .optional(),
  })
  .meta({ id: 'HerdrWatchSubagentInput' })

const HerdrSubagentDetailStateSchema = z
  .object({
    terminal: z.string(),
    subagentId: z.string(),
    toolUseId: z.string().optional(),
    childTerminal: z.string().optional(),
    loading: z.boolean(),
    transcript: HerdrSubagentTranscriptResultSchema.nullable().optional(),
    childScreenText: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
    updatedAtMs: timestampMs(),
  })
  .meta({ id: 'HerdrSubagentDetailState' })

const HerdrInteractionStateSchema = z
  .object({
    terminal: z.string(),
    arbitratedState: HerdrArbitratedStateSchema.nullable(),
    approvalChecked: z.boolean(),
    approvalSnapshot: HerdrApprovalSnapshotSchema.nullable(),
    approvalLoading: z.boolean(),
    approvalError: z.string().nullable(),
    unreportedSnapshot: HerdrApprovalSnapshotSchema.nullable(),
    subagentDetails: z
      .record(z.string(), HerdrSubagentDetailStateSchema)
      .optional(),
    updatedAtMs: timestampMs(),
  })
  .meta({ id: 'HerdrInteractionState' })

export const HERDR_INTERACTION_METHODS = {
  watchInteraction: {
    exposure: 'bridge' as const,
    routing: routeCustom(
      'tracks per-sender live interaction watch subscription',
      'interaction-state',
    ),
    preload: { pickFromLast: ['probeUnreported'] },
    params: z.object({
      method: z.literal('watchInteraction'),
      terminal: terminalSchema,
      probeUnreported: z
        .boolean({ error: 'probeUnreported must be a boolean' })
        .optional(),
    }),
    result: HerdrInteractionStateSchema,
  },
  unwatchInteraction: {
    exposure: 'bridge' as const,
    routing: routeCustom('tracks per-sender live interaction watch refcount'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('unwatchInteraction'),
      terminal: terminalSchema,
    }),
    result: z.void(),
  },
  refreshInteraction: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'interaction-state'),
    params: z.object({
      method: z.literal('refreshInteraction'),
      terminal: terminalSchema,
    }),
    result: HerdrInteractionStateSchema,
  },
  watchSubagent: {
    exposure: 'bridge' as const,
    routing: routeCustom(
      'tracks per-sender live subagent watch and rewrites childTerminal',
      'subagent-detail',
    ),
    swift: { unwrapInput: true },
    params: z.object({
      method: z.literal('watchSubagent'),
      input: HerdrWatchSubagentInputSchema,
    }),
    result: HerdrSubagentDetailStateSchema,
  },
  unwatchSubagent: {
    exposure: 'bridge' as const,
    routing: routeCustom('tracks per-sender live subagent watch refcount'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('unwatchSubagent'),
      terminal: terminalSchema,
      subagentId: identifierString('subagentId', 256).optional(),
    }),
    result: z.void(),
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_INTERACTION_MODELS = {
  HerdrArbitratedState: HerdrArbitratedStateSchema,
  HerdrWatchSubagentInput: HerdrWatchSubagentInputSchema,
  HerdrSubagentDetailState: HerdrSubagentDetailStateSchema,
  HerdrInteractionState: HerdrInteractionStateSchema,
}
