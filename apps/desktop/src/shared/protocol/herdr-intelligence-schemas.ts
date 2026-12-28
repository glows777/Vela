/**
 * Zod v4 wire schemas for Herdr background intelligence (all-engine ReplyChips
 * and settled collapsed step-group LLM summaries).
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { HerdrLocalizedSummarySchema } from './canonical-models.ts'

export { HerdrLocalizedSummarySchema }

export const HerdrReplySuggestionsStateSchema = z
  .object({
    terminal: z.string(),
    turnHash: z.string(),
    chips: z.array(z.string()),
    pending: z.boolean(),
  })
  .meta({ id: 'HerdrReplySuggestionsState' })

export const HerdrStepSummaryUpdateSchema = z
  .object({
    terminal: z.string(),
    segmentKey: z.string(),
    summary: HerdrLocalizedSummarySchema,
  })
  .meta({ id: 'HerdrStepSummaryUpdate' })

export const HerdrStepSummariesResultSchema = z
  .object({
    summaries: z.record(z.string(), HerdrLocalizedSummarySchema),
    pending: z.array(z.string()),
  })
  .meta({ id: 'HerdrStepSummariesResult' })
