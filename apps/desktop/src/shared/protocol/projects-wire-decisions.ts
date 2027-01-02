/**
 * Zod v4 wire DTO and input schemas for Projects v3 messages, attached outputs,
 * quoted snapshots, and structured 80/20 decision cards (`post_message`
 * `decisions`, persisted `decisionResolution`, and `submitProjectDecision`).
 *
 * Split from `projects-wire-schemas.ts` so every protocol module stays
 * strictly `< 550`L.
 */

import { z } from 'zod'
import { CanonicalDisplaySegmentSchema } from './canonical-models.ts'
import { PROTOCOL_CONTROL_CHARS_RE, timestampMs } from './common.ts'
import {
  PROJECT_DECISION_ID_MAX_CHARS,
  PROJECT_DECISION_MAX_OPTIONS,
  PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
} from './methods.ts'

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const DecisionIdParamSchema = z
  .string()
  .trim()
  .min(1, 'Decision ID cannot be empty')
  .max(
    PROJECT_DECISION_ID_MAX_CHARS,
    `Decision ID exceeds ${PROJECT_DECISION_ID_MAX_CHARS} characters`,
  )
  .refine(
    (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
    'Control characters are not allowed',
  )
  .refine(
    (v) => !FORBIDDEN_RECORD_KEYS.has(v),
    'Reserved property names are not allowed',
  )

const DecisionOptionKeyParamSchema = z
  .string()
  .trim()
  .min(1, 'Option key cannot be empty')
  .max(
    PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
    `Option key exceeds ${PROJECT_DECISION_OPTION_KEY_MAX_CHARS} characters`,
  )
  .refine(
    (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
    'Control characters are not allowed',
  )

const ProjectDecisionOptionSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    recommended: z.boolean().optional(),
  })
  .meta({ id: 'ProjectDecisionOption' })

const ProjectDecisionPromptSchema = z
  .object({
    id: z.string(),
    question: z.string(),
    options: z.array(ProjectDecisionOptionSchema),
    multiSelect: z.boolean().optional(),
  })
  .meta({ id: 'ProjectDecisionPrompt' })

const ProjectDecisionResolutionSchema = z
  .object({
    selections: z.record(z.string(), z.array(z.string())),
    replyMessageId: z.string().optional(),
    resolvedAt: timestampMs(),
  })
  .meta({ id: 'ProjectDecisionResolution' })

const ProjectDecisionSelectionSchema = z
  .object({
    decisionId: z.string(),
    optionKeys: z.array(z.string()),
  })
  .meta({ id: 'ProjectDecisionSelection' })

export const ProjectDecisionSelectionParamSchema = z
  .object({
    decisionId: DecisionIdParamSchema,
    optionKeys: z
      .array(DecisionOptionKeyParamSchema)
      .min(1)
      .max(PROJECT_DECISION_MAX_OPTIONS),
  })
  .meta({ 'x-swift-type': 'ProjectDecisionSelection' })

const ProjectAttachedOutputKindSchema = z
  .enum(['artifact', 'file', 'url'])
  .meta({ id: 'ProjectAttachedOutputKind' })

const ProjectAttachedOutputSchema = z
  .object({
    kind: ProjectAttachedOutputKindSchema,
    label: z.string(),
    pathOrUrl: z.string(),
    description: z.string().optional(),
  })
  .meta({ id: 'ProjectAttachedOutput' })

const ProjectMessageAuthorSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('human') }),
    z.object({
      kind: z.literal('coordinator'),
      threadId: z.string().optional(),
    }),
    z.object({
      kind: z.literal('thread'),
      threadId: z.string(),
      threadTitle: z.string().optional(),
    }),
    z.object({ kind: z.literal('system') }),
  ])
  .meta({ id: 'ProjectMessageAuthor' })

const ProjectQuotedMessageSnapshotSchema = z
  .object({
    id: z.string(),
    authorKind: z.enum(['human', 'coordinator', 'thread', 'system']),
    content: z.string(),
    timestamp: z.number().int(),
  })
  .meta({ id: 'ProjectQuotedMessageSnapshot' })

export const ProjectMessageSchema = z
  .object({
    id: z.string(),
    projectSlug: z.string(),
    target: z.string(),
    author: ProjectMessageAuthorSchema,
    content: z.string(),
    timestamp: z.number().int(),
    quotedMessageId: z.string().optional(),
    quotedMessage: ProjectQuotedMessageSnapshotSchema.optional(),
    attachedOutputs: z.array(ProjectAttachedOutputSchema).optional(),
    notify: z.boolean().optional(),
    decisions: z.array(ProjectDecisionPromptSchema).optional(),
    decisionResolution: ProjectDecisionResolutionSchema.optional(),
    displaySegments: z.array(CanonicalDisplaySegmentSchema).optional(),
  })
  .meta({ id: 'ProjectMessage' })

export const PROJECTS_MESSAGE_AND_DECISION_MODELS = {
  ProjectDecisionOption: ProjectDecisionOptionSchema,
  ProjectDecisionPrompt: ProjectDecisionPromptSchema,
  ProjectDecisionResolution: ProjectDecisionResolutionSchema,
  ProjectDecisionSelection: ProjectDecisionSelectionSchema,
  ProjectAttachedOutputKind: ProjectAttachedOutputKindSchema,
  ProjectAttachedOutput: ProjectAttachedOutputSchema,
  ProjectMessageAuthor: ProjectMessageAuthorSchema,
  ProjectQuotedMessageSnapshot: ProjectQuotedMessageSnapshotSchema,
  ProjectMessage: ProjectMessageSchema,
} as const
