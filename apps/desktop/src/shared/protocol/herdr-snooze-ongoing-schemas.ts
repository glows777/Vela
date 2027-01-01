/**
 * Zod v4 wire DTO schemas and RPC contract subdomain for Herdr Rate-Limit
 * `Snoozed` Auto-Resume and `/goal`/`/loop` Ongoing Autonomous Work awareness.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import type { RoutedRpcMethodMap } from './contract.ts'
import {
  boundedString,
  MAX_TEXT_LENGTH,
  terminalSchema,
} from './herdr-input-schemas.ts'
import { type HerdrRoutingPolicy, routeByTerminal } from './routing.ts'

const HerdrSnoozeReasonSchema = z
  .enum(['usage_limit', 'manual'])
  .meta({ id: 'HerdrSnoozeReason' })

const HerdrUsageLimitWindowSchema = z
  .enum(['five_hour', 'session', 'daily', 'weekly', 'monthly'])
  .meta({ id: 'HerdrUsageLimitWindow' })

export const HerdrSnoozeStateSchema = z
  .object({
    terminal: z.string(),
    resumeAtMs: timestampMs(),
    snoozedAtMs: timestampMs(),
    reason: HerdrSnoozeReasonSchema,
    auto: z.boolean(),
    prompt: z.string().optional(),
    detail: z.string().optional(),
    windowKind: HerdrUsageLimitWindowSchema.optional(),
    attempt: z.number().int().optional(),
    maxAttempts: z.number().int().optional(),
    lastError: z.string().optional(),
  })
  .meta({ id: 'HerdrSnoozeState' })

const HerdrSnoozeTerminalInputSchema = z
  .object({
    terminal: terminalSchema,
    untilMs: timestampMs({
      error: 'untilMs must be an integer timestamp',
      min: 0,
      minError: 'untilMs must be >= 0',
    }),
    prompt: boundedString('prompt', MAX_TEXT_LENGTH).optional(),
  })
  .meta({ id: 'HerdrSnoozeTerminalInput' })

const HerdrOngoingGoalStatusSchema = z
  .enum([
    'active',
    'met',
    'failed',
    'paused',
    'blocked',
    'usage_limited',
    'budget_limited',
    'complete',
  ])
  .meta({ id: 'HerdrOngoingGoalStatus' })

const HerdrOngoingGoalCheckSchema = z
  .object({
    atMs: timestampMs(),
    met: z.boolean(),
    reason: z.string(),
  })
  .meta({ id: 'HerdrOngoingGoalCheck' })

const HerdrOngoingGoalSchema = z
  .object({
    objective: z.string(),
    status: HerdrOngoingGoalStatusSchema,
    sinceMs: timestampMs(),
    updatedAtMs: timestampMs(),
    checks: z.number().int().optional(),
    lastCheck: HerdrOngoingGoalCheckSchema.optional(),
    tokenBudget: z.number().int().optional(),
    tokensUsed: z.number().int().optional(),
    timeUsedSeconds: z.number().int().optional(),
  })
  .meta({ id: 'HerdrOngoingGoal' })

const HerdrOngoingLoopSchema = z
  .object({
    prompt: z.string(),
    everySeconds: z.number().int().optional(),
    cron: z.string().optional(),
    nextAtMs: timestampMs().optional(),
    runs: z.number().int().optional(),
    sinceMs: timestampMs(),
    lastAtMs: timestampMs().optional(),
  })
  .meta({ id: 'HerdrOngoingLoop' })

export const HerdrOngoingStateSchema = z
  .object({
    goal: HerdrOngoingGoalSchema.optional(),
    loop: HerdrOngoingLoopSchema.optional(),
    blocksAutoSleep: z.boolean(),
  })
  .meta({ id: 'HerdrOngoingState' })

export const HERDR_SNOOZE_METHODS = {
  snoozeTerminal: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'terminal-field'),
    swift: { unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('snoozeTerminal'),
      input: HerdrSnoozeTerminalInputSchema,
    }),
    result: HerdrSnoozeStateSchema,
  },
  resumeSnoozedNow: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: { discardableResult: true, timeoutSeconds: 30 },
    params: z.object({
      method: z.literal('resumeSnoozedNow'),
      terminal: terminalSchema,
    }),
    result: z.boolean(),
  },
  cancelSnooze: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: { discardableResult: true },
    params: z.object({
      method: z.literal('cancelSnooze'),
      terminal: terminalSchema,
    }),
    result: z.boolean(),
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_SNOOZE_MODELS = {
  HerdrSnoozeReason: HerdrSnoozeReasonSchema,
  HerdrUsageLimitWindow: HerdrUsageLimitWindowSchema,
  HerdrSnoozeState: HerdrSnoozeStateSchema,
  HerdrSnoozeTerminalInput: HerdrSnoozeTerminalInputSchema,
  HerdrOngoingGoalStatus: HerdrOngoingGoalStatusSchema,
  HerdrOngoingGoalCheck: HerdrOngoingGoalCheckSchema,
  HerdrOngoingGoal: HerdrOngoingGoalSchema,
  HerdrOngoingLoop: HerdrOngoingLoopSchema,
  HerdrOngoingState: HerdrOngoingStateSchema,
}
