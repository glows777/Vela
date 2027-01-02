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

export const SkillSuggestionStatusSchema = z
  .enum(['analyzing', 'pending', 'accepted', 'dismissed'])
  .meta({ id: 'SkillSuggestionStatus' })

export const SkillSuggestionActionSchema = z
  .enum(['created', 'updated'])
  .meta({ id: 'SkillSuggestionAction' })

export const SkillSuggestionRecordSchema = z
  .object({
    id: z.string(),
    sessionKey: z.string(),
    terminal: z.string(),
    turnId: z.string(),
    status: SkillSuggestionStatusSchema,
    action: SkillSuggestionActionSchema,
    skillName: z.string(),
    skillDescription: z.string(),
    reasoning: z.string(),
    content: z.string(),
    existingPath: z.string().nullable().optional(),
    syncedEngines: z.array(z.string()).optional(),
    error: z.string().nullable().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .meta({ id: 'SkillSuggestionRecord' })

export const SkillExtractionSnapshotSchema = z
  .object({
    terminal: z.string(),
    sessionKey: z.string(),
    silenced: z.boolean(),
    quietUntilMs: z.number(),
    suggestions: z.array(SkillSuggestionRecordSchema),
  })
  .meta({ id: 'SkillExtractionSnapshot' })

export const SkillSuggestionUpdateSchema = z
  .object({
    terminal: z.string(),
    suggestion: SkillSuggestionRecordSchema,
  })
  .meta({ id: 'SkillSuggestionUpdate' })

export const SkillSuggestionActionResultSchema = z
  .object({
    ok: z.boolean(),
    suggestion: SkillSuggestionRecordSchema.nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .meta({ id: 'SkillSuggestionActionResult' })
