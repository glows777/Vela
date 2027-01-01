/**
 * Zod v4 wire DTO schemas for Herdr Slice C3 operations state:
 * sleeping terminals, wake/sleep RPC results, macOS PTY headroom, and transport retries.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'

export const HerdrSleepStateSchema = z
  .object({
    agent: z.string(),
    sessionId: z.string(),
    sleptAtMs: timestampMs(),
    resting: z.boolean(),
    cwd: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
  })
  .meta({ id: 'HerdrSleepState' })

export const HerdrPtyHeadroomSchema = z
  .object({
    used: z.number().int(),
    max: z.number().int(),
    free: z.number().int(),
    reserve: z.number().int(),
    low: z.boolean(),
  })
  .meta({ id: 'HerdrPtyHeadroom' })

export const HerdrTransportRetryStateSchema = z
  .object({
    attempt: z.number().int(),
    maxAttempts: z.number().int(),
    nextRetryAtMs: timestampMs().nullable(),
    error: z.string(),
    exhausted: z.boolean(),
  })
  .meta({ id: 'HerdrTransportRetryState' })

export const HerdrSleepTerminalResultSchema = z
  .discriminatedUnion('slept', [
    z.object({
      slept: z.literal(true),
      state: HerdrSleepStateSchema,
    }),
    z.object({
      slept: z.literal(false),
      reason: z.string(),
    }),
  ])
  .meta({ id: 'HerdrSleepTerminalResult' })
