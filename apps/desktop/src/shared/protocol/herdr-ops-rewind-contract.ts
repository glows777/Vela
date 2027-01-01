/**
 * Operations (resume/sleep/wake), follow-up queue, rewind/branch, scheduled send,
 * and archive RPC contract subdomain for Herdr.
 */

import { z } from 'zod'
import type { RoutedRpcMethodMap } from './contract.ts'
import {
  archiveIdSchema,
  HerdrArchivedChatSchema,
  HerdrArchivedChatSourceSchema,
  HerdrScheduledSendSchema,
  HerdrSetScheduledSendInputSchema,
} from './herdr-extras-schemas.ts'
import { terminalSchema } from './herdr-input-schemas.ts'
import {
  HerdrEnqueueMessageInputSchema,
  HerdrQueueAttachmentInputSchema,
  HerdrQueueAttachmentMetaSchema,
  HerdrQueuedItemSummarySchema,
  HerdrQueueItemInputSchema,
  HerdrQueuePauseReasonSchema,
  HerdrSendQueuedNowInputSchema,
  HerdrSendQueuedNowResultSchema,
  HerdrSteerMessageInputSchema,
  HerdrSteerMessageResultSchema,
  HerdrTakenQueuedItemSchema,
  HerdrTerminalQueueStateSchema,
} from './herdr-queue-schemas.ts'
import {
  HerdrBranchErrorCodeSchema,
  HerdrBranchInputSchema,
  HerdrBranchModeSchema,
  HerdrBranchResultSchema,
  HerdrRewindCheckpointSourceSchema,
  HerdrRewindErrorCodeSchema,
  HerdrRewindFilePreviewSchema,
  HerdrRewindFileStatusSchema,
  HerdrRewindForResendErrorCodeSchema,
  HerdrRewindForResendInputSchema,
  HerdrRewindForResendResultSchema,
  HerdrRewindInfoSchema,
  HerdrRewindInputSchema,
  HerdrRewindModeSchema,
  HerdrRewindPointSchema,
  HerdrRewindPreviewSchema,
  HerdrRewindResultSchema,
  rewindMessageIdSchema,
} from './herdr-rewind-schemas.ts'
import {
  HerdrDisconnectedInfoSchema,
  HerdrReconnectDisconnectedModeSchema,
  HerdrReconnectDisconnectedResultSchema,
  HerdrResumeTerminalResultSchema,
  HerdrSleepStateSchema,
  HerdrSleepTerminalResultSchema,
  HerdrTranscriptStateSchema,
  HerdrWakeTerminalResultSchema,
} from './herdr-wire-schemas.ts'
import {
  type HerdrRoutingPolicy,
  routeByTerminal,
  routeLocalOnly,
} from './routing.ts'

export const HERDR_OPS_REWIND_METHODS = {
  resumeTerminal: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'nested-terminal'),
    swift: { timeoutSeconds: 30, unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('resumeTerminal'),
      terminal: terminalSchema,
    }),
    result: HerdrResumeTerminalResultSchema,
  },
  sleepTerminal: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: { timeoutSeconds: 30, unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('sleepTerminal'),
      terminal: terminalSchema,
    }),
    result: HerdrSleepTerminalResultSchema,
  },
  wakeTerminal: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'nested-terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('wakeTerminal'),
      terminal: terminalSchema,
    }),
    result: HerdrWakeTerminalResultSchema,
  },
  reconnectDisconnected: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'nested-terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('reconnectDisconnected'),
      terminal: terminalSchema,
    }),
    result: HerdrReconnectDisconnectedResultSchema,
  },
  enqueueMessage: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('enqueueMessage'),
      input: HerdrEnqueueMessageInputSchema,
    }),
    result: HerdrQueuedItemSummarySchema,
  },
  steerMessage: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('steerMessage'),
      input: HerdrSteerMessageInputSchema,
    }),
    result: HerdrSteerMessageResultSchema,
  },
  sendQueuedNow: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { timeoutSeconds: 30, unwrapInput: true },
    params: z.object({
      method: z.literal('sendQueuedNow'),
      input: HerdrSendQueuedNowInputSchema,
    }),
    result: HerdrSendQueuedNowResultSchema,
  },
  takeQueuedMessage: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { timeoutSeconds: 30, unwrapInput: true },
    params: z.object({
      method: z.literal('takeQueuedMessage'),
      input: HerdrQueueItemInputSchema,
    }),
    result: HerdrTakenQueuedItemSchema.nullable(),
  },
  removeQueuedMessage: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal'),
    swift: { discardableResult: true, unwrapInput: true },
    params: z.object({
      method: z.literal('removeQueuedMessage'),
      input: HerdrQueueItemInputSchema,
    }),
    result: z.boolean(),
  },
  clearQueue: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    params: z.object({
      method: z.literal('clearQueue'),
      terminal: terminalSchema,
    }),
    result: z.void(),
  },
  listRewindPoints: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    params: z.object({
      method: z.literal('listRewindPoints'),
      terminal: terminalSchema,
    }),
    result: HerdrRewindInfoSchema,
  },
  previewRewind: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: { timeoutSeconds: 45 },
    params: z.object({
      method: z.literal('previewRewind'),
      terminal: terminalSchema,
      messageId: rewindMessageIdSchema,
    }),
    result: HerdrRewindPreviewSchema,
  },
  executeRewind: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'rewind-result'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('executeRewind'),
      input: HerdrRewindInputSchema,
    }),
    result: HerdrRewindResultSchema,
  },
  rewindForResend: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'rewind-result'),
    swift: false as const,
    params: z.object({
      method: z.literal('rewindForResend'),
      input: HerdrRewindForResendInputSchema,
    }),
    result: HerdrRewindForResendResultSchema,
  },
  branchSession: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'nested-terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('branchSession'),
      input: HerdrBranchInputSchema,
    }),
    result: HerdrBranchResultSchema,
  },
  setScheduledSend: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'terminal-field'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('setScheduledSend'),
      input: HerdrSetScheduledSendInputSchema,
    }),
    result: HerdrScheduledSendSchema,
  },
  cancelScheduledSend: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('cancelScheduledSend'),
      terminal: terminalSchema,
    }),
    result: z.boolean(),
  },
  sendScheduledNow: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal'),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('sendScheduledNow'),
      terminal: terminalSchema,
    }),
    result: z.boolean(),
  },
  archiveTerminal: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal-address-field'),
    swift: { unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('archiveTerminal'),
      terminal: terminalSchema,
    }),
    result: HerdrArchivedChatSchema,
  },
  listArchivedChats: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    params: z.object({ method: z.literal('listArchivedChats') }),
    result: z.array(HerdrArchivedChatSchema),
  },
  getArchivedTranscript: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: { returnType: 'HerdrTranscriptState<ChatMessage>' },
    params: z.object({
      method: z.literal('getArchivedTranscript'),
      archiveId: archiveIdSchema,
    }),
    result: HerdrTranscriptStateSchema,
  },
  loadEarlierArchivedTranscript: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: { returnType: 'HerdrTranscriptState<ChatMessage>' },
    params: z.object({
      method: z.literal('loadEarlierArchivedTranscript'),
      archiveId: archiveIdSchema,
    }),
    result: HerdrTranscriptStateSchema,
  },
  reopenArchivedChat: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: 'scope-only' as const,
    params: z.object({
      method: z.literal('reopenArchivedChat'),
      archiveId: archiveIdSchema,
    }),
    result: HerdrResumeTerminalResultSchema,
  },
  forgetArchivedChat: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: { discardableResult: true },
    params: z.object({
      method: z.literal('forgetArchivedChat'),
      archiveId: archiveIdSchema,
    }),
    result: z.boolean(),
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_OPS_REWIND_MODELS = {
  HerdrDisconnectedInfo: HerdrDisconnectedInfoSchema,
  HerdrReconnectDisconnectedMode: HerdrReconnectDisconnectedModeSchema,
  HerdrReconnectDisconnectedResult: HerdrReconnectDisconnectedResultSchema,
  HerdrResumeTerminalResult: HerdrResumeTerminalResultSchema,
  HerdrSleepState: HerdrSleepStateSchema,
  HerdrSleepTerminalResult: HerdrSleepTerminalResultSchema,
  HerdrWakeTerminalResult: HerdrWakeTerminalResultSchema,
  HerdrQueuePauseReason: HerdrQueuePauseReasonSchema,
  HerdrQueueAttachmentInput: HerdrQueueAttachmentInputSchema,
  HerdrQueueAttachmentMeta: HerdrQueueAttachmentMetaSchema,
  HerdrQueuedItemSummary: HerdrQueuedItemSummarySchema,
  HerdrTakenQueuedItem: HerdrTakenQueuedItemSchema,
  HerdrTerminalQueueState: HerdrTerminalQueueStateSchema,
  HerdrEnqueueMessageInput: HerdrEnqueueMessageInputSchema,
  HerdrSteerMessageInput: HerdrSteerMessageInputSchema,
  HerdrSteerMessageResult: HerdrSteerMessageResultSchema,
  HerdrSendQueuedNowInput: HerdrSendQueuedNowInputSchema,
  HerdrSendQueuedNowResult: HerdrSendQueuedNowResultSchema,
  HerdrQueueItemInput: HerdrQueueItemInputSchema,
  HerdrRewindMode: HerdrRewindModeSchema,
  HerdrRewindCheckpointSource: HerdrRewindCheckpointSourceSchema,
  HerdrRewindFileStatus: HerdrRewindFileStatusSchema,
  HerdrRewindPoint: HerdrRewindPointSchema,
  HerdrRewindInfo: HerdrRewindInfoSchema,
  HerdrRewindFilePreview: HerdrRewindFilePreviewSchema,
  HerdrRewindPreview: HerdrRewindPreviewSchema,
  HerdrRewindErrorCode: HerdrRewindErrorCodeSchema,
  HerdrRewindForResendErrorCode: HerdrRewindForResendErrorCodeSchema,
  HerdrRewindInput: HerdrRewindInputSchema,
  HerdrRewindResult: HerdrRewindResultSchema,
  HerdrRewindForResendInput: HerdrRewindForResendInputSchema,
  HerdrRewindForResendResult: HerdrRewindForResendResultSchema,
  HerdrBranchMode: HerdrBranchModeSchema,
  HerdrBranchErrorCode: HerdrBranchErrorCodeSchema,
  HerdrBranchInput: HerdrBranchInputSchema,
  HerdrBranchResult: HerdrBranchResultSchema,
  HerdrScheduledSend: HerdrScheduledSendSchema,
  HerdrSetScheduledSendInput: HerdrSetScheduledSendInputSchema,
  HerdrArchivedChatSource: HerdrArchivedChatSourceSchema,
  HerdrArchivedChat: HerdrArchivedChatSchema,
}
