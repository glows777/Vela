/**
 * Zod v4 RPC contract for Herdr (`window.vela.herdr`, Bridge `scope: "herdr"`).
 * Preserves all bounds, control-char, path, and size checks from `ipc-validate.ts`.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { isPlainRecord } from './common.ts'
import { defineRpcContract } from './contract.ts'
import {
  archiveIdSchema,
  HerdrArchivedChatSchema,
  HerdrScheduledSendSchema,
  HerdrSetScheduledSendInputSchema,
} from './herdr-extras-schemas.ts'
import {
  boundedString,
  HerdrAttachOptionsSchema,
  HerdrLaunchAgentIntentSchema,
  HerdrMachineAddInputSchema,
  HerdrMachineRenameInputSchema,
  HerdrModelChangeInputSchema,
  HerdrModelChangeSchema,
  HerdrResolveApprovalInputSchema,
  HerdrRunInputSchema,
  HerdrSendOptionsSchema,
  HerdrSettingsPatchSchema,
  HerdrSideChatAskInputSchema,
  HerdrSideChatCancelInputSchema,
  HerdrSideChatCloseInputSchema,
  HerdrSpaceRenameInputSchema,
  identifierString,
  MAX_FRAME_PAYLOAD_BYTES,
  MAX_KEY_LENGTH,
  MAX_KEYS_COUNT,
  MAX_LABEL_COUNT,
  MAX_LABEL_KEY_LENGTH,
  MAX_LABEL_VALUE_LENGTH,
  MAX_PUT_BASE64_LENGTH,
  MAX_STREAM_ID_LENGTH,
  MAX_TERMINAL_LENGTH,
  MAX_TEXT_LENGTH,
  machineNameSchema,
  optionalTimeoutSchema,
  PROTOCOL_C0_C1_CONTROL_CHARS_RE,
  putNameSchema,
  stringRecordSchema,
  terminalSchema,
  validatedAddressSchema,
} from './herdr-input-schemas.ts'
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
  HerdrObservedPermissionTierSchema,
  HerdrPermissionStateSchema,
  HerdrPermissionTierSchema,
  HerdrSetPermissionModeErrorCodeSchema,
  HerdrSetPermissionModeInputSchema,
  HerdrSetPermissionModeResultSchema,
  HerdrTranscriptSearchHitSchema,
  HerdrTranscriptSearchInputSchema,
  HerdrTranscriptSearchResultSchema,
} from './herdr-search-perm-schemas.ts'
import {
  HerdrApprovalSnapshotSchema,
  HerdrAttachInfoSchema,
  HerdrInterruptResultSchema,
  HerdrKeysResultSchema,
  HerdrLivePreviewSchema,
  HerdrMachineSchema,
  HerdrModelChangeErrorCodeSchema,
  HerdrModelChangeResultSchema,
  HerdrModelStateSchema,
  HerdrPutResultSchema,
  HerdrReadResultSchema,
  HerdrResolveApprovalResultSchema,
  HerdrResumeTerminalResultSchema,
  HerdrSendResultSchema,
  HerdrSettingsSchema,
  HerdrSideChatAskResultSchema,
  HerdrSlashCommandSchema,
  HerdrSnapshotSchema,
  HerdrTerminalSchema,
  HerdrTranscriptCandidateSchema,
  HerdrTranscriptStateSchema,
} from './herdr-wire-schemas.ts'
import { HERDR_REQUEST } from './methods.ts'

const UTF8_ENCODER = new TextEncoder()

function assertAttachWritePayload(value: unknown): string | Uint8Array {
  if (typeof value === 'string') {
    if (
      value.length > MAX_FRAME_PAYLOAD_BYTES ||
      (value.length * 3 > MAX_FRAME_PAYLOAD_BYTES &&
        UTF8_ENCODER.encode(value).byteLength > MAX_FRAME_PAYLOAD_BYTES)
    ) {
      throw new RangeError('attach write payload exceeds frame limit')
    }
    return value
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
      throw new RangeError('attach write payload exceeds frame limit')
    }
    return value
  }
  throw new TypeError('attach write payload must be a string or Uint8Array')
}

function assertAttachControlIntRange(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`)
  }
  return value
}

export function validateAttachControlPayload(payload: unknown):
  | {
      type: 'write'
      streamId: string
      data: string | Uint8Array
      automatic: boolean
    }
  | { type: 'resize'; streamId: string; cols: number; rows: number }
  | { type: 'focus'; streamId: string; focused: boolean }
  | { type: 'ack'; streamId: string; bytes: number }
  | null {
  if (!isPlainRecord(payload)) return null
  const streamId = typeof payload.streamId === 'string' ? payload.streamId : ''
  if (!streamId) return null
  switch (payload.type) {
    case 'write':
      return {
        type: 'write',
        streamId,
        data: assertAttachWritePayload(payload.data),
        automatic: payload.automatic === true,
      }
    case 'resize': {
      const cols = assertAttachControlIntRange(payload.cols, 'cols', 0, 65_535)
      const rows = assertAttachControlIntRange(payload.rows, 'rows', 0, 65_535)
      if ((cols === 0) !== (rows === 0)) {
        throw new RangeError(
          'cols and rows must both be 0 (release size) or each must be an integer in [1, 65535]',
        )
      }
      return { type: 'resize', streamId, cols, rows }
    }
    case 'focus':
      if (typeof payload.focused !== 'boolean') return null
      return { type: 'focus', streamId, focused: payload.focused }
    case 'ack':
      return {
        type: 'ack',
        streamId,
        bytes: assertAttachControlIntRange(
          payload.bytes,
          'bytes',
          0,
          0xffff_ffff,
        ),
      }
    default:
      return null
  }
}

export const herdrRpcContract = defineRpcContract({
  scope: 'herdr',
  channel: HERDR_REQUEST,
  label: 'Herdr IPC',
  methods: {
    getSnapshot: {
      params: z.object({ method: z.literal('getSnapshot') }),
      result: HerdrSnapshotSchema,
    },
    reconnect: {
      params: z.object({ method: z.literal('reconnect') }),
      result: z.void(),
    },
    run: {
      params: z.object({
        method: z.literal('run'),
        input: HerdrRunInputSchema,
      }),
      result: HerdrTerminalSchema,
    },
    launchAgent: {
      params: z.object({
        method: z.literal('launchAgent'),
        intent: HerdrLaunchAgentIntentSchema,
      }),
      result: HerdrTerminalSchema,
    },
    resumeTerminal: {
      params: z.object({
        method: z.literal('resumeTerminal'),
        terminal: terminalSchema,
      }),
      result: HerdrResumeTerminalResultSchema,
    },
    get: {
      params: z.object({
        method: z.literal('get'),
        terminal: terminalSchema,
      }),
      result: HerdrTerminalSchema,
    },
    kill: {
      params: z.object({
        method: z.literal('kill'),
        terminal: terminalSchema,
      }),
      result: HerdrTerminalSchema,
    },
    rm: {
      params: z.object({
        method: z.literal('rm'),
        terminal: terminalSchema,
      }),
      result: z.void(),
    },
    label: {
      params: z.object({
        method: z.literal('label'),
        terminal: terminalSchema,
        labels: stringRecordSchema(
          'labels',
          MAX_LABEL_COUNT,
          MAX_LABEL_KEY_LENGTH,
          MAX_LABEL_VALUE_LENGTH,
        ),
      }),
      result: HerdrTerminalSchema,
    },
    rename: {
      params: z.object({
        method: z.literal('rename'),
        terminal: terminalSchema,
        title: boundedString('title', 1024),
      }),
      result: HerdrTerminalSchema,
    },
    markSeen: {
      params: z.object({
        method: z.literal('markSeen'),
        terminal: terminalSchema,
        again: z.boolean({ error: 'again must be a boolean' }).optional(),
      }),
      result: z.void(),
    },
    markUnread: {
      params: z.object({
        method: z.literal('markUnread'),
        terminal: terminalSchema,
      }),
      result: z.void(),
    },
    setPinned: {
      params: z.object({
        method: z.literal('setPinned'),
        terminal: terminalSchema,
        pinned: z.boolean({ error: 'pinned must be a boolean' }),
      }),
      result: HerdrTerminalSchema,
    },
    send: {
      params: z.object({
        method: z.literal('send'),
        terminal: terminalSchema,
        text: boundedString('text', MAX_TEXT_LENGTH),
        opts: HerdrSendOptionsSchema.optional(),
      }),
      result: HerdrSendResultSchema,
    },
    keys: {
      params: z.object({
        method: z.literal('keys'),
        terminal: terminalSchema,
        keys: z
          .array(identifierString('keys', MAX_KEY_LENGTH), {
            error: 'keys must be a non-empty array of key names',
          })
          .min(1, { error: 'keys must be a non-empty array of key names' })
          .max(MAX_KEYS_COUNT, {
            error: 'keys must be a non-empty array of key names',
          }),
      }),
      result: HerdrKeysResultSchema,
    },
    interrupt: {
      params: z.object({
        method: z.literal('interrupt'),
        terminal: terminalSchema,
        timeout: optionalTimeoutSchema(),
      }),
      result: HerdrInterruptResultSchema,
    },
    put: {
      params: z.object({
        method: z.literal('put'),
        terminal: terminalSchema,
        name: putNameSchema,
        dataBase64: boundedString('dataBase64', MAX_PUT_BASE64_LENGTH),
      }),
      result: HerdrPutResultSchema,
    },
    readAttachmentImage: {
      params: z.object({
        method: z.literal('readAttachmentImage'),
        terminal: validatedAddressSchema,
        path: identifierString('path', 4096),
        thumbnail: z
          .boolean({ error: 'thumbnail must be a boolean' })
          .optional(),
      }),
      result: z.string().optional(),
    },
    readAssistantImage: {
      params: z.object({
        method: z.literal('readAssistantImage'),
        terminal: validatedAddressSchema,
        path: identifierString('path', 4096),
        thumbnail: z
          .boolean({ error: 'thumbnail must be a boolean' })
          .optional(),
      }),
      result: z.string().optional(),
    },
    readScreen: {
      params: z.object({
        method: z.literal('readScreen'),
        terminal: terminalSchema,
      }),
      result: HerdrReadResultSchema,
    },
    openInHerdr: {
      params: z.object({
        method: z.literal('openInHerdr'),
        terminal: terminalSchema,
      }),
      result: z.void(),
    },
    renameSpace: {
      params: z.object({
        method: z.literal('renameSpace'),
        input: HerdrSpaceRenameInputSchema,
      }),
      result: z.void(),
    },
    machineConnect: {
      params: z.object({
        method: z.literal('machineConnect'),
        machine: identifierString('machine', 256),
      }),
      result: HerdrMachineSchema,
    },
    machineAdd: {
      params: z.object({
        method: z.literal('machineAdd'),
        input: HerdrMachineAddInputSchema,
      }),
      result: HerdrMachineSchema,
    },
    machineRename: {
      params: z.object({
        method: z.literal('machineRename'),
        input: HerdrMachineRenameInputSchema,
      }),
      result: HerdrMachineSchema,
    },
    machineRm: {
      params: z.object({
        method: z.literal('machineRm'),
        machine: machineNameSchema('machine'),
      }),
      result: z.void(),
    },
    attach: {
      params: z.object({
        method: z.literal('attach'),
        streamId: identifierString('streamId', MAX_STREAM_ID_LENGTH),
        opts: HerdrAttachOptionsSchema,
      }),
      result: HerdrAttachInfoSchema,
    },
    detach: {
      params: z.object({
        method: z.literal('detach'),
        streamId: identifierString('streamId', MAX_STREAM_ID_LENGTH),
      }),
      result: z.void(),
    },
    getTranscript: {
      params: z.object({
        method: z.literal('getTranscript'),
        terminal: terminalSchema,
        watch: z.boolean({ error: 'watch must be a boolean' }).optional(),
      }),
      result: HerdrTranscriptStateSchema,
    },
    unwatchTranscript: {
      params: z.object({
        method: z.literal('unwatchTranscript'),
        terminal: terminalSchema,
      }),
      result: z.void(),
    },
    loadEarlierTranscript: {
      params: z.object({
        method: z.literal('loadEarlierTranscript'),
        terminal: terminalSchema,
      }),
      result: HerdrTranscriptStateSchema,
    },
    listTranscriptCandidates: {
      params: z.object({
        method: z.literal('listTranscriptCandidates'),
        terminal: terminalSchema,
      }),
      result: z.array(HerdrTranscriptCandidateSchema),
    },
    bindTranscript: {
      params: z.object({
        method: z.literal('bindTranscript'),
        terminal: terminalSchema,
        sessionId: identifierString('sessionId', 128),
        path: boundedString('path', 4096),
      }),
      result: HerdrTranscriptStateSchema,
    },
    getApproval: {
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
      params: z.object({
        method: z.literal('resolveApproval'),
        input: HerdrResolveApprovalInputSchema,
      }),
      result: HerdrResolveApprovalResultSchema,
    },
    setActiveTerminal: {
      params: z.object({
        method: z.literal('setActiveTerminal'),
        terminal: terminalSchema.nullable(),
      }),
      result: z.void(),
    },
    getSettings: {
      params: z.object({ method: z.literal('getSettings') }),
      result: HerdrSettingsSchema,
    },
    saveSettings: {
      params: z.object({
        method: z.literal('saveSettings'),
        patch: HerdrSettingsPatchSchema,
      }),
      result: HerdrSettingsSchema,
    },
    askSideChat: {
      params: z.object({
        method: z.literal('askSideChat'),
        input: HerdrSideChatAskInputSchema,
      }),
      result: HerdrSideChatAskResultSchema,
    },
    cancelSideChat: {
      params: z.object({
        method: z.literal('cancelSideChat'),
        input: HerdrSideChatCancelInputSchema,
      }),
      result: z.void(),
    },
    closeSideChat: {
      params: z.object({
        method: z.literal('closeSideChat'),
        input: HerdrSideChatCloseInputSchema,
      }),
      result: z.void(),
    },
    getModelControl: {
      params: z.object({
        method: z.literal('getModelControl'),
        terminal: identifierString(
          'terminal',
          MAX_TERMINAL_LENGTH,
          PROTOCOL_C0_C1_CONTROL_CHARS_RE,
        ),
        refresh: z.boolean({ error: 'refresh must be a boolean' }).optional(),
      }),
      result: HerdrModelStateSchema.nullable(),
    },
    applyModelChange: {
      params: z.object({
        method: z.literal('applyModelChange'),
        input: HerdrModelChangeInputSchema,
      }),
      result: HerdrModelChangeResultSchema,
    },
    listCommands: {
      params: z.object({
        method: z.literal('listCommands'),
        terminal: terminalSchema,
      }),
      result: z.array(HerdrSlashCommandSchema),
    },
    enqueueMessage: {
      params: z.object({
        method: z.literal('enqueueMessage'),
        input: HerdrEnqueueMessageInputSchema,
      }),
      result: HerdrQueuedItemSummarySchema,
    },
    steerMessage: {
      params: z.object({
        method: z.literal('steerMessage'),
        input: HerdrSteerMessageInputSchema,
      }),
      result: HerdrSteerMessageResultSchema,
    },
    sendQueuedNow: {
      params: z.object({
        method: z.literal('sendQueuedNow'),
        input: HerdrSendQueuedNowInputSchema,
      }),
      result: HerdrSendQueuedNowResultSchema,
    },
    takeQueuedMessage: {
      params: z.object({
        method: z.literal('takeQueuedMessage'),
        input: HerdrQueueItemInputSchema,
      }),
      result: HerdrTakenQueuedItemSchema.nullable(),
    },
    removeQueuedMessage: {
      params: z.object({
        method: z.literal('removeQueuedMessage'),
        input: HerdrQueueItemInputSchema,
      }),
      result: z.boolean(),
    },
    clearQueue: {
      params: z.object({
        method: z.literal('clearQueue'),
        terminal: terminalSchema,
      }),
      result: z.void(),
    },
    listRewindPoints: {
      params: z.object({
        method: z.literal('listRewindPoints'),
        terminal: terminalSchema,
      }),
      result: HerdrRewindInfoSchema,
    },
    previewRewind: {
      params: z.object({
        method: z.literal('previewRewind'),
        terminal: terminalSchema,
        messageId: rewindMessageIdSchema,
      }),
      result: HerdrRewindPreviewSchema,
    },
    executeRewind: {
      params: z.object({
        method: z.literal('executeRewind'),
        input: HerdrRewindInputSchema,
      }),
      result: HerdrRewindResultSchema,
    },
    rewindForResend: {
      params: z.object({
        method: z.literal('rewindForResend'),
        input: HerdrRewindForResendInputSchema,
      }),
      result: HerdrRewindForResendResultSchema,
    },
    branchSession: {
      params: z.object({
        method: z.literal('branchSession'),
        input: HerdrBranchInputSchema,
      }),
      result: HerdrBranchResultSchema,
    },
    setScheduledSend: {
      params: z.object({
        method: z.literal('setScheduledSend'),
        input: HerdrSetScheduledSendInputSchema,
      }),
      result: HerdrScheduledSendSchema,
    },
    cancelScheduledSend: {
      params: z.object({
        method: z.literal('cancelScheduledSend'),
        terminal: terminalSchema,
      }),
      result: z.boolean(),
    },
    sendScheduledNow: {
      params: z.object({
        method: z.literal('sendScheduledNow'),
        terminal: terminalSchema,
      }),
      result: z.boolean(),
    },
    archiveTerminal: {
      params: z.object({
        method: z.literal('archiveTerminal'),
        terminal: terminalSchema,
      }),
      result: HerdrArchivedChatSchema,
    },
    listArchivedChats: {
      params: z.object({ method: z.literal('listArchivedChats') }),
      result: z.array(HerdrArchivedChatSchema),
    },
    getArchivedTranscript: {
      params: z.object({
        method: z.literal('getArchivedTranscript'),
        archiveId: archiveIdSchema,
      }),
      result: HerdrTranscriptStateSchema,
    },
    loadEarlierArchivedTranscript: {
      params: z.object({
        method: z.literal('loadEarlierArchivedTranscript'),
        archiveId: archiveIdSchema,
      }),
      result: HerdrTranscriptStateSchema,
    },
    reopenArchivedChat: {
      params: z.object({
        method: z.literal('reopenArchivedChat'),
        archiveId: archiveIdSchema,
      }),
      result: HerdrResumeTerminalResultSchema,
    },
    forgetArchivedChat: {
      params: z.object({
        method: z.literal('forgetArchivedChat'),
        archiveId: archiveIdSchema,
      }),
      result: z.boolean(),
    },
    searchTranscripts: {
      params: z.object({
        method: z.literal('searchTranscripts'),
        input: HerdrTranscriptSearchInputSchema,
      }),
      result: HerdrTranscriptSearchResultSchema,
    },
    getPermissionState: {
      params: z.object({
        method: z.literal('getPermissionState'),
        terminal: terminalSchema,
      }),
      result: HerdrPermissionStateSchema.nullable(),
    },
    setPermissionMode: {
      params: z.object({
        method: z.literal('setPermissionMode'),
        input: HerdrSetPermissionModeInputSchema,
      }),
      result: HerdrSetPermissionModeResultSchema,
    },
  },
  models: {
    HerdrRunInput: HerdrRunInputSchema,
    HerdrLaunchAgentIntent: HerdrLaunchAgentIntentSchema,
    HerdrSendOptions: HerdrSendOptionsSchema,
    HerdrAttachOptions: HerdrAttachOptionsSchema,
    HerdrAttachInfo: HerdrAttachInfoSchema,
    HerdrSnapshot: HerdrSnapshotSchema,
    HerdrSettings: HerdrSettingsSchema,
    HerdrSendResult: HerdrSendResultSchema,
    HerdrKeysResult: HerdrKeysResultSchema,
    HerdrInterruptResult: HerdrInterruptResultSchema,
    HerdrPutResult: HerdrPutResultSchema,
    HerdrReadResult: HerdrReadResultSchema,
    HerdrLivePreview: HerdrLivePreviewSchema,
    HerdrTranscriptState: HerdrTranscriptStateSchema,
    HerdrTranscriptCandidate: HerdrTranscriptCandidateSchema,
    HerdrResumeTerminalResult: HerdrResumeTerminalResultSchema,
    HerdrSlashCommand: HerdrSlashCommandSchema,
    HerdrApprovalSnapshot: HerdrApprovalSnapshotSchema,
    HerdrResolveApprovalInput: HerdrResolveApprovalInputSchema,
    HerdrResolveApprovalResult: HerdrResolveApprovalResultSchema,
    HerdrSideChatAskInput: HerdrSideChatAskInputSchema,
    HerdrSideChatAskResult: HerdrSideChatAskResultSchema,
    HerdrSideChatCancelInput: HerdrSideChatCancelInputSchema,
    HerdrSideChatCloseInput: HerdrSideChatCloseInputSchema,
    HerdrModelState: HerdrModelStateSchema,
    HerdrModelChange: HerdrModelChangeSchema,
    HerdrModelChangeErrorCode: HerdrModelChangeErrorCodeSchema,
    HerdrModelChangeInput: HerdrModelChangeInputSchema,
    HerdrModelChangeResult: HerdrModelChangeResultSchema,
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
    HerdrArchivedChat: HerdrArchivedChatSchema,
    HerdrTranscriptSearchInput: HerdrTranscriptSearchInputSchema,
    HerdrTranscriptSearchHit: HerdrTranscriptSearchHitSchema,
    HerdrTranscriptSearchResult: HerdrTranscriptSearchResultSchema,
    HerdrPermissionTier: HerdrPermissionTierSchema,
    HerdrObservedPermissionTier: HerdrObservedPermissionTierSchema,
    HerdrPermissionState: HerdrPermissionStateSchema,
    HerdrSetPermissionModeInput: HerdrSetPermissionModeInputSchema,
    HerdrSetPermissionModeErrorCode: HerdrSetPermissionModeErrorCodeSchema,
    HerdrSetPermissionModeResult: HerdrSetPermissionModeResultSchema,
  },
})
