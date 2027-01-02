/**
 * Transcript, approvals, side-chat, and slash-command RPC contract subdomain for Herdr.
 */

import { z } from 'zod'
import type { RoutedRpcMethodMap } from './contract.ts'
import {
  boundedString,
  HerdrResolveApprovalInputSchema,
  HerdrSideChatAskInputSchema,
  HerdrSideChatCancelInputSchema,
  HerdrSideChatCloseInputSchema,
  identifierString,
  terminalSchema,
} from './herdr-input-schemas.ts'
import {
  HerdrLocalizedSummarySchema,
  HerdrReplySuggestionsStateSchema,
  HerdrStepSummariesResultSchema,
  HerdrStepSummaryUpdateSchema,
  SkillExtractionSnapshotSchema,
  SkillSuggestionActionResultSchema,
  SkillSuggestionActionSchema,
  SkillSuggestionRecordSchema,
  SkillSuggestionStatusSchema,
  SkillSuggestionUpdateSchema,
} from './herdr-intelligence-schemas.ts'
import {
  HerdrApprovalSnapshotSchema,
  HerdrLivePreviewSchema,
  HerdrResolveApprovalResultSchema,
  HerdrSideChatAskResultSchema,
  HerdrSlashCommandSchema,
  HerdrTranscriptCandidateSchema,
  HerdrTranscriptStateSchema,
} from './herdr-wire-schemas.ts'
import {
  type HerdrRoutingPolicy,
  routeByTerminal,
  routeCustom,
} from './routing.ts'

export const HERDR_TRANSCRIPT_METHODS = {
  getTranscript: {
    exposure: 'bridge' as const,
    routing: routeCustom(
      'tracks per-sender transcript watch subscription',
      'terminal-field',
    ),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('getTranscript'),
      terminal: terminalSchema,
      watch: z.boolean({ error: 'watch must be a boolean' }).optional().meta({
        'x-swift-type': 'Bool',
        'x-swift-optional': false,
        'x-swift-default': 'true',
      }),
    }),
    result: HerdrTranscriptStateSchema,
  },
  unwatchTranscript: {
    exposure: 'bridge' as const,
    routing: routeCustom('tracks per-sender transcript watch refcount'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('unwatchTranscript'),
      terminal: terminalSchema,
    }),
    result: z.void(),
  },
  loadEarlierTranscript: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal-field'),
    swift: { returnType: 'HerdrTranscriptState<ChatMessage>' },
    params: z.object({
      method: z.literal('loadEarlierTranscript'),
      terminal: terminalSchema,
    }),
    result: HerdrTranscriptStateSchema,
  },
  listTranscriptCandidates: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    params: z.object({
      method: z.literal('listTranscriptCandidates'),
      terminal: terminalSchema,
    }),
    result: z.array(HerdrTranscriptCandidateSchema),
  },
  bindTranscript: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal-field'),
    swift: { returnType: 'HerdrTranscriptState<ChatMessage>' },
    params: z.object({
      method: z.literal('bindTranscript'),
      terminal: terminalSchema,
      sessionId: identifierString('sessionId', 128),
      path: boundedString('path', 4096),
    }),
    result: HerdrTranscriptStateSchema,
  },
  getApproval: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'address-field'),
    preload: { pickFromLast: ['probeUnreported'] },
    params: z.object({
      method: z.literal('getApproval'),
      terminal: terminalSchema,
      probeUnreported: z
        .boolean({ error: 'probeUnreported must be a boolean' })
        .optional(),
    }),
    result: HerdrApprovalSnapshotSchema.nullable(),
  },
  resolveApproval: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('resolveApproval'),
      input: HerdrResolveApprovalInputSchema,
    }),
    result: HerdrResolveApprovalResultSchema,
  },
  askSideChat: {
    exposure: 'bridge' as const,
    routing: routeCustom('tracks side-chat requestId and thread host affinity'),
    swift: { timeoutParamDefault: 160, unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('askSideChat'),
      input: HerdrSideChatAskInputSchema,
    }),
    result: HerdrSideChatAskResultSchema,
  },
  cancelSideChat: {
    exposure: 'bridge' as const,
    routing: routeCustom('routes by tracked side-chat requestId host affinity'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('cancelSideChat'),
      input: HerdrSideChatCancelInputSchema,
    }),
    result: z.void(),
  },
  closeSideChat: {
    exposure: 'bridge' as const,
    routing: routeCustom('routes by tracked side-chat thread host affinity'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('closeSideChat'),
      input: HerdrSideChatCloseInputSchema,
    }),
    result: z.void(),
  },
  listCommands: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    params: z.object({
      method: z.literal('listCommands'),
      terminal: terminalSchema,
    }),
    result: z.array(HerdrSlashCommandSchema),
  },
  getReplySuggestions: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal-field'),
    params: z.object({
      method: z.literal('getReplySuggestions'),
      terminal: terminalSchema,
    }),
    result: HerdrReplySuggestionsStateSchema,
  },
  getStepSummaries: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    params: z.object({
      method: z.literal('getStepSummaries'),
      terminal: terminalSchema,
      keys: z
        .array(identifierString('keys', 64), {
          error: 'keys must be an array of segment keys',
        })
        .max(100, { error: 'keys exceeds 100 entries' }),
    }),
    result: HerdrStepSummariesResultSchema,
  },
  getSkillSuggestions: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'skill-extraction-snapshot'),
    params: z.object({
      method: z.literal('getSkillSuggestions'),
      terminal: terminalSchema,
    }),
    result: SkillExtractionSnapshotSchema,
  },
  acceptSkillSuggestion: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'skill-suggestion-action'),
    params: z.object({
      method: z.literal('acceptSkillSuggestion'),
      terminal: terminalSchema,
      id: identifierString('id', 128),
    }),
    result: SkillSuggestionActionResultSchema,
  },
  dismissSkillSuggestion: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'skill-suggestion-action'),
    params: z.object({
      method: z.literal('dismissSkillSuggestion'),
      terminal: terminalSchema,
      id: identifierString('id', 128),
    }),
    result: SkillSuggestionActionResultSchema,
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_TRANSCRIPT_MODELS = {
  HerdrLivePreview: HerdrLivePreviewSchema,
  HerdrTranscriptState: HerdrTranscriptStateSchema,
  HerdrTranscriptCandidate: HerdrTranscriptCandidateSchema,
  HerdrSlashCommand: HerdrSlashCommandSchema,
  HerdrReplySuggestionsState: HerdrReplySuggestionsStateSchema,
  HerdrLocalizedSummary: HerdrLocalizedSummarySchema,
  HerdrStepSummaryUpdate: HerdrStepSummaryUpdateSchema,
  HerdrStepSummariesResult: HerdrStepSummariesResultSchema,
  SkillSuggestionStatus: SkillSuggestionStatusSchema,
  SkillSuggestionAction: SkillSuggestionActionSchema,
  SkillSuggestionRecord: SkillSuggestionRecordSchema,
  SkillExtractionSnapshot: SkillExtractionSnapshotSchema,
  SkillSuggestionUpdate: SkillSuggestionUpdateSchema,
  SkillSuggestionActionResult: SkillSuggestionActionResultSchema,
  HerdrApprovalSnapshot: HerdrApprovalSnapshotSchema,
  HerdrResolveApprovalInput: HerdrResolveApprovalInputSchema,
  HerdrResolveApprovalResult: HerdrResolveApprovalResultSchema,
  HerdrSideChatAskInput: HerdrSideChatAskInputSchema,
  HerdrSideChatAskResult: HerdrSideChatAskResultSchema,
  HerdrSideChatCancelInput: HerdrSideChatCancelInputSchema,
  HerdrSideChatCloseInput: HerdrSideChatCloseInputSchema,
}
