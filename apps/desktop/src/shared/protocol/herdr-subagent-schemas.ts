/**
 * Zod v4 wire DTO schemas and RPC contract subdomain for Herdr Sidechain
 * Subagent JSONL drill-down and Active Background Subagent `Working` keep-alive.
 */

import { z } from 'zod'
import { CanonicalTurnSchema, ChatMessageSchema } from './canonical-models.ts'
import { timestampMs } from './common.ts'
import type { RoutedRpcMethodMap } from './contract.ts'
import { identifierString, terminalSchema } from './herdr-input-schemas.ts'
import { type HerdrRoutingPolicy, routeByTerminal } from './routing.ts'

const HerdrActiveSubagentKindSchema = z
  .enum(['claude_bg', 'claude_teammate', 'pi', 'agy', 'codex'])
  .meta({ id: 'HerdrActiveSubagentKind' })

const HerdrActiveSubagentEntrySchema = z
  .object({
    id: z.string(),
    kind: HerdrActiveSubagentKindSchema,
    callId: z.string().optional(),
    agentId: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    launchedAtMs: timestampMs(),
  })
  .meta({ id: 'HerdrActiveSubagentEntry' })

export const HerdrActiveSubagentsStateSchema = z
  .object({
    count: z.number().int(),
    entries: z.array(HerdrActiveSubagentEntrySchema),
    checkedAtMs: timestampMs(),
  })
  .meta({ id: 'HerdrActiveSubagentsState' })

const HerdrSubagentStatusSchema = z
  .enum(['running', 'done', 'error'])
  .meta({ id: 'HerdrSubagentStatus' })

export const HerdrSubagentItemSchema = z
  .object({
    id: z.string(),
    toolUseId: z.string().optional(),
    title: z.string(),
    agentKind: z.string(),
    status: HerdrSubagentStatusSchema,
    background: z.boolean().optional(),
    prompt: z.string(),
    output: z.string(),
    startedAtMs: timestampMs().optional(),
    durationMs: z.number().optional(),
    childTerminalAddress: z.string().optional(),
  })
  .meta({ id: 'HerdrSubagentItem' })

const HerdrSubagentTranscriptStatusSchema = z
  .enum(['ready', 'missing', 'unsupported', 'error'])
  .meta({ id: 'HerdrSubagentTranscriptStatus' })

const SUBAGENT_TOOL_USE_ID_WIRE_RE = /^[A-Za-z0-9_.:-]{1,200}$/

export const subagentToolUseIdSchema = identifierString(
  'toolUseId',
  200,
).superRefine((val, ctx) => {
  if (
    !SUBAGENT_TOOL_USE_ID_WIRE_RE.test(val) ||
    val === '.' ||
    val === '..' ||
    val.includes('..')
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'toolUseId contains invalid characters',
    })
  }
})

const HerdrSubagentTranscriptInputSchema = z
  .object({
    terminal: terminalSchema,
    toolUseId: subagentToolUseIdSchema,
    limit: z
      .number({ error: 'limit must be an integer in [1, 1000]' })
      .int({ error: 'limit must be an integer in [1, 1000]' })
      .min(1, { error: 'limit must be an integer in [1, 1000]' })
      .max(1000, { error: 'limit must be an integer in [1, 1000]' })
      .optional(),
  })
  .meta({ id: 'HerdrSubagentTranscriptInput' })

export const HerdrSubagentTranscriptResultSchema = z
  .object({
    status: HerdrSubagentTranscriptStatusSchema,
    toolUseId: z.string(),
    engine: z.string().optional(),
    agentType: z.string().optional(),
    description: z.string().optional(),
    finished: z.boolean(),
    messages: z.array(ChatMessageSchema),
    canonicalTurns: z.array(CanonicalTurnSchema).optional(),
    totalLines: z.number().int(),
    hasEarlier: z.boolean(),
    toolCallCount: z.number().int().optional(),
    copyText: z.string().optional(),
    error: z.string().optional(),
  })
  .meta({ id: 'HerdrSubagentTranscriptResult' })

export const HERDR_SUBAGENT_METHODS = {
  getSubagentTranscript: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { unwrapInput: true },
    params: z.object({
      method: z.literal('getSubagentTranscript'),
      input: HerdrSubagentTranscriptInputSchema,
    }),
    result: HerdrSubagentTranscriptResultSchema,
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_SUBAGENT_MODELS = {
  HerdrActiveSubagentKind: HerdrActiveSubagentKindSchema,
  HerdrActiveSubagentEntry: HerdrActiveSubagentEntrySchema,
  HerdrActiveSubagentsState: HerdrActiveSubagentsStateSchema,
  HerdrSubagentStatus: HerdrSubagentStatusSchema,
  HerdrSubagentItem: HerdrSubagentItemSchema,
  HerdrSubagentTranscriptStatus: HerdrSubagentTranscriptStatusSchema,
  HerdrSubagentTranscriptInput: HerdrSubagentTranscriptInputSchema,
  HerdrSubagentTranscriptResult: HerdrSubagentTranscriptResultSchema,
}
