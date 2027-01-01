/**
 * JSON-Schema-safe Zod v4 wire DTO schemas for Herdr protocol models.
 * Binary PTY frames (`HERDR_ATTACH_EVENT` `data: Uint8Array` and
 * `HERDR_ATTACH_CONTROL` `data: string | Uint8Array`) are intentionally excluded.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import {
  CanonicalDisplaySegmentSchema,
  CanonicalTurnSchema,
  ChatMessageSchema,
} from './canonical-models.ts'
import {
  HerdrConnectionStateSchema,
  OK_ERROR_SWIFT_CASES,
  timestampMs,
} from './common.ts'
import {
  HerdrDisconnectedInfoSchema,
  HerdrReconnectDisconnectedModeSchema,
} from './herdr-disconnected-schemas.ts'
import {
  HerdrArchivedChatSchema,
  HerdrScheduledSendSchema,
} from './herdr-extras-schemas.ts'
import {
  HerdrPtyHeadroomSchema,
  HerdrSleepStateSchema,
  HerdrSleepTerminalResultSchema,
  HerdrTransportRetryStateSchema,
} from './herdr-ops-schemas.ts'
import { HerdrTerminalQueueStateSchema } from './herdr-queue-schemas.ts'
import {
  HerdrOngoingStateSchema,
  HerdrSnoozeStateSchema,
} from './herdr-snooze-ongoing-schemas.ts'
import {
  HerdrActiveSubagentsStateSchema,
  HerdrSubagentItemSchema,
} from './herdr-subagent-schemas.ts'

export {
  HerdrDisconnectedInfoSchema,
  HerdrPtyHeadroomSchema,
  HerdrReconnectDisconnectedModeSchema,
  HerdrSleepStateSchema,
  HerdrSleepTerminalResultSchema,
  HerdrTransportRetryStateSchema,
}

export const HerdrStatusSchema = z
  .object({
    state: z.string(),
    app: z.string().optional(),
    title: z.string().optional(),
    msg: z.string().optional(),
    kind: z.string().nullable().optional(),
    progress: z.number().nullable().optional(),
  })
  .meta({ id: 'HerdrStatus' })

const HerdrForegroundSchema = z
  .object({
    pid: z.number().int(),
    name: z.string(),
    argv: z.array(z.string()),
    cwd: z.string(),
  })
  .meta({ id: 'HerdrForeground' })

const HerdrFirstMessageSchema = z
  .object({
    sent: z.boolean(),
    reason: z.string().nullable().optional(),
    started: z.boolean().nullable().optional(),
    turn: z.number().int().nullable().optional(),
  })
  .meta({ id: 'HerdrFirstMessage' })

export const HerdrTerminalSchema = z
  .object({
    address: z.string(),
    machine: z.string().nullable(),
    engine: z.string().nullable(),
    name: z.string().nullable(),
    title: z.string(),
    labels: z.record(z.string(), z.string()),
    argv: z.array(z.string()),
    cwd: z.string(),
    state: z.string(),
    created_ms: timestampMs(),
    finished_ms: timestampMs().nullable(),
    pid: z.number().int().nullable(),
    parent: z.string().nullable(),
    cols: z.number().int(),
    rows: z.number().int(),
    keep: z.boolean(),
    reason: z.string().nullable(),
    exit_code: z.number().int().nullable(),
    signal: z.number().int().nullable(),
    turn: z.number().int(),
    reported: z.boolean(),
    status: HerdrStatusSchema.nullable(),
    status_ms: timestampMs().nullable(),
    records: z.record(z.string(), HerdrStatusSchema),
    foreground: HerdrForegroundSchema.nullable(),
    first_message: HerdrFirstMessageSchema.nullable(),
    template: z.string().nullable(),
    identity: z.string(),
  })
  .meta({ id: 'HerdrTerminal' })

export const HerdrMachineSchema = z
  .object({
    name: z.string(),
    target: z.string(),
    id: z.string(),
    host: z.string(),
    version: z.string(),
    state: z.string(),
    session: z.string().nullable(),
    temporary: z.boolean(),
    via: z.boolean(),
    since_ms: timestampMs().nullable(),
    why: z.string().nullable(),
    keeps_running_after_logout: z.boolean().nullable().optional(),
    logout_linger_user: z.string().nullable().optional(),
  })
  .meta({ id: 'HerdrMachine' })

const HerdrTabPaneSchema = z
  .object({
    paneId: z.string(),
    title: z.string().optional(),
  })
  .meta({ id: 'HerdrTabPane' })

const HerdrTabSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    terminals: z.array(z.string()),
    panes: z.record(z.string(), HerdrTabPaneSchema).optional(),
  })
  .meta({ id: 'HerdrTab' })

const HerdrSpaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    folder: z.string().nullable(),
    tabs: z.array(HerdrTabSchema),
  })
  .meta({ id: 'HerdrSpace' })

const HerdrAppDocSchema = z
  .object({
    machine: z.string().nullable(),
    version: z.number().int(),
    spaces: z.array(HerdrSpaceSchema),
  })
  .meta({ id: 'HerdrAppDoc' })

const HerdrTemplateSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    command: z.string(),
    error: z.string().nullable(),
  })
  .meta({ id: 'HerdrTemplate' })

const HerdrSidebarTerminalKindSchema = z
  .enum(['agent', 'process', 'shell'])
  .meta({ id: 'HerdrSidebarTerminalKind' })

const HerdrSidebarAgentToneSchema = z
  .enum(['waiting', 'working', 'unread', 'idle'])
  .meta({ id: 'HerdrSidebarAgentTone' })

const HerdrSidebarStatusMarkKindSchema = z
  .enum(['thinking', 'working', 'blocked', 'done'])
  .meta({ id: 'HerdrSidebarStatusMarkKind' })

const HerdrSidebarTreeItemSchema = z
  .object({
    terminal: HerdrTerminalSchema,
    kind: HerdrSidebarTerminalKindSchema,
    title: z.string(),
    engineTag: z.string(),
    tone: HerdrSidebarAgentToneSchema,
    statusMark: HerdrSidebarStatusMarkKindSchema.nullable(),
    pinned: z.boolean(),
    depth: z.number().int(),
    tabKey: z.string().optional(),
    paneDepth: z.number().int(),
    activityMs: timestampMs(),
    attentionRank: z.number().int(),
  })
  .meta({ id: 'HerdrSidebarTreeItem' })

const HerdrSidebarTreeSpaceSchema = z
  .object({
    key: z.string(),
    spaceId: z.string(),
    realSpaceId: z.string().nullable(),
    name: z.string(),
    folder: z.string().nullable(),
    machine: z.string().nullable(),
    inHerdrDoc: z.boolean(),
    items: z.array(HerdrSidebarTreeItemSchema),
    terminals: z.array(HerdrSidebarTreeItemSchema),
  })
  .meta({ id: 'HerdrSidebarTreeSpace' })

const HerdrSidebarTreeMachineGroupSchema = z
  .object({
    machine: z.string().nullable(),
    isLocal: z.boolean(),
    state: z.string(),
    host: z.string().nullable().optional(),
    spaces: z.array(HerdrSidebarTreeSpaceSchema),
  })
  .meta({ id: 'HerdrSidebarTreeMachineGroup' })

const HerdrSidebarTabPaneSchema = z
  .object({
    address: z.string(),
    index: z.number().int(),
    title: z.string(),
    kind: HerdrSidebarTerminalKindSchema,
  })
  .meta({ id: 'HerdrSidebarTabPane' })

const HerdrSidebarTreeSchema = z
  .object({
    machines: z.array(HerdrSidebarTreeMachineGroupSchema),
    other: z.array(HerdrSidebarTreeItemSchema),
    totalLive: z.number().int(),
    attentionAddresses: z.array(z.string()),
    tabPanesByAddress: z.record(z.string(), z.array(HerdrSidebarTabPaneSchema)),
  })
  .meta({ id: 'HerdrSidebarTree' })

export const HerdrSnapshotSchema = z
  .object({
    connection: HerdrConnectionStateSchema,
    socketPath: z.string().nullable(),
    version: z.string().nullable(),
    coreName: z.string().nullable(),
    features: z.array(z.string()),
    terminals: z.array(HerdrTerminalSchema),
    machines: z.array(HerdrMachineSchema),
    docs: z.record(z.string(), HerdrAppDocSchema),
    templates: z.array(HerdrTemplateSchema),
    herdrAppAvailable: z.boolean(),
    sessionTitles: z.record(z.string(), z.string()),
    sidebarTree: HerdrSidebarTreeSchema.optional(),
    queues: z.record(z.string(), HerdrTerminalQueueStateSchema).optional(),
    sleeping: z.record(z.string(), HerdrSleepStateSchema).optional(),
    transportRetries: z
      .record(z.string(), HerdrTransportRetryStateSchema)
      .optional(),
    ptyHeadroom: HerdrPtyHeadroomSchema.optional(),
    scheduledSends: z.record(z.string(), HerdrScheduledSendSchema).optional(),
    snoozed: z.record(z.string(), HerdrSnoozeStateSchema).optional(),
    ongoing: z.record(z.string(), HerdrOngoingStateSchema).optional(),
    activeSubagents: z
      .record(z.string(), HerdrActiveSubagentsStateSchema)
      .optional(),
    disconnected: z.record(z.string(), HerdrDisconnectedInfoSchema).optional(),
    archivedChats: z.array(HerdrArchivedChatSchema).optional(),
    pastChatsCount: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  })
  .meta({ id: 'HerdrSnapshot' })

export const HerdrSettingsSchema = z
  .object({
    suppressWhenHerdrFrontmost: z.boolean(),
    bypassPermissionsByDefault: z.boolean(),
    injectHostContext: z.boolean().optional(),
    notifyOnTurnComplete: z.boolean(),
    autoSleepMinutes: z.number().int().optional(),
    autoRetryTransport: z.boolean().optional(),
    defaultAgent: z.string().nullable().optional(),
    mutedTerminals: z.array(z.string()),
    mutedSpaces: z.array(z.string()),
  })
  .meta({ id: 'HerdrSettings' })

const HerdrAttachModeSchema = z
  .enum(['observe', 'interactive'])
  .meta({ id: 'HerdrAttachMode' })

export const HerdrAttachInfoSchema = z
  .object({
    streamId: z.string(),
    terminal: HerdrTerminalSchema,
    automaticInput: z.boolean(),
    resizeNotifications: z.boolean(),
    mode: HerdrAttachModeSchema,
  })
  .meta({ id: 'HerdrAttachInfo' })

export const HerdrSendResultSchema = z
  .object({
    turn: z.number().int(),
    started: z.boolean().nullable(),
    status: z.string().nullable(),
  })
  .meta({ id: 'HerdrSendResult' })

export const HerdrKeysResultSchema = z
  .object({
    turn: z.number().int(),
    status: z.string().nullable(),
  })
  .meta({ id: 'HerdrKeysResult' })

export const HerdrInterruptResultSchema = z
  .object({
    outcome: z.string(),
    key: z.string(),
  })
  .meta({ id: 'HerdrInterruptResult' })

export const HerdrPutResultSchema = z
  .object({
    path: z.string(),
    bytes: z.number().int(),
  })
  .meta({ id: 'HerdrPutResult' })

export const HerdrReadResultSchema = z
  .object({
    text: z.string(),
    plainText: z.string().optional(),
    complete: z.boolean(),
    how: z.string(),
    why: z.string().nullable(),
  })
  .meta({ id: 'HerdrReadResult' })

const HerdrTranscriptBindingSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('file'),
      engine: z.string(),
      sessionId: z.string(),
      source: z.string(),
    }),
    z.object({
      kind: z.literal('vela-rpc'),
      engine: z.string(),
      sessionId: z.string(),
      source: z.string(),
    }),
    z.object({
      kind: z.literal('pending'),
      engine: z.string(),
      sessionId: z.string().optional(),
      reason: z.string(),
    }),
    z.object({
      kind: z.literal('unbound'),
      engine: z.string(),
      reason: z.string(),
    }),
  ])
  .meta({ id: 'HerdrTranscriptBinding' })

export const HerdrTranscriptCandidateSchema = z
  .object({
    engine: z.string(),
    sessionId: z.string(),
    path: z.string(),
    title: z.string().optional(),
    cwd: z.string().optional(),
    updatedAtMs: z.number().optional(),
  })
  .meta({ id: 'HerdrTranscriptCandidate' })

export const HerdrResumeTerminalResultSchema = z
  .discriminatedUnion('resumed', [
    z.object({
      resumed: z.literal(true),
      terminal: HerdrTerminalSchema,
      reused: z.boolean(),
    }),
    z.object({
      resumed: z.literal(false),
      reason: z.enum(['not_found', 'no_session', 'unsupported_engine']),
    }),
  ])
  .meta({ id: 'HerdrResumeTerminalResult' })

export const HerdrWakeTerminalResultSchema = z
  .discriminatedUnion('woken', [
    z.object({
      woken: z.literal(true),
      terminal: HerdrTerminalSchema,
    }),
    z.object({
      woken: z.literal(false),
      reason: z.string(),
    }),
  ])
  .meta({ id: 'HerdrWakeTerminalResult' })

export const HerdrReconnectDisconnectedResultSchema = z
  .discriminatedUnion('reconnected', [
    z.object({
      reconnected: z.literal(true),
      terminal: HerdrTerminalSchema,
      mode: HerdrReconnectDisconnectedModeSchema,
    }),
    z.object({
      reconnected: z.literal(false),
      reason: z.string(),
    }),
  ])
  .meta({ id: 'HerdrReconnectDisconnectedResult' })

const HerdrContextUsageSchema = z
  .object({
    usedTokens: z.number().int(),
    maxTokens: z.number().int().nullable(),
    percent: z.number().nullable(),
  })
  .meta({ id: 'HerdrContextUsage' })

const HerdrSlashCommandSourceSchema = z
  .enum(['builtin', 'skill', 'prompt'])
  .meta({ id: 'HerdrSlashCommandSource' })

export const HerdrSlashCommandSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    source: HerdrSlashCommandSourceSchema,
    opensTerminal: z.boolean().optional(),
  })
  .meta({ id: 'HerdrSlashCommand' })

const HerdrLivePreviewPhaseSchema = z
  .enum(['streaming', 'settling'])
  .meta({ id: 'HerdrLivePreviewPhase' })

const HerdrLivePreviewSourceSchema = z
  .enum(['structured', 'pty'])
  .meta({ id: 'HerdrLivePreviewSource' })

export const HerdrLivePreviewSchema = z
  .object({
    terminal: z.string(),
    engine: z.string(),
    text: z.string().nullable(),
    thinking: z.string().nullable().optional(),
    source: HerdrLivePreviewSourceSchema.optional(),
    phase: HerdrLivePreviewPhaseSchema,
    baseTotalLines: z.number().int(),
    baseLastMessageId: z.string().nullable(),
    turn: z.number().int(),
    updatedAt: timestampMs(),
    displaySegments: z.array(CanonicalDisplaySegmentSchema).optional(),
    plainPreview: z.string().optional(),
  })
  .meta({ id: 'HerdrLivePreview' })

const CanonicalLiveTurnSchema = z
  .object({
    turn: z.number().int(),
    phase: HerdrLivePreviewPhaseSchema,
    text: z.string().nullable().optional(),
    thinking: z.string().nullable().optional(),
    showHeader: z.boolean(),
    displaySegments: z.array(CanonicalDisplaySegmentSchema).optional(),
    plainPreview: z.string().optional(),
  })
  .meta({ id: 'CanonicalLiveTurn' })

export const HerdrTranscriptStateSchema = z
  .object({
    terminal: z.string(),
    binding: HerdrTranscriptBindingSchema,
    messages: z.array(ChatMessageSchema),
    canonicalTurns: z.array(CanonicalTurnSchema).optional(),
    liveTurn: CanonicalLiveTurnSchema.nullable().optional(),
    model: z.string().optional(),
    sessionTitle: z.string().optional(),
    effort: z.string().optional(),
    permissionMode: z.string().optional(),
    contextUsage: HerdrContextUsageSchema.optional(),
    hasEarlier: z.boolean(),
    totalLines: z.number().int(),
    backgroundRefresh: z.boolean().optional(),
    chatBusyUntilMs: timestampMs().optional(),
    subagents: z.array(HerdrSubagentItemSchema).optional(),
    error: z.string().optional(),
  })
  .meta({ id: 'HerdrTranscriptState' })

const HerdrApprovalKindSchema = z
  .enum(['permission', 'question', 'auth'])
  .meta({ id: 'HerdrApprovalKind' })

const HerdrApprovalModeSchema = z
  .enum(['numbered', 'confirm', 'text-input', 'inline-terminal'])
  .meta({ id: 'HerdrApprovalMode' })

const HerdrApprovalContextSchema = z
  .object({
    title: z.string(),
    detail: z.array(z.string()),
    command: z.string().optional(),
    formattedCommand: z.string().optional(),
    commandDisplayRows: z.number().int().optional(),
    notes: z.array(z.string()),
    queue: z.string().optional(),
    clipped: z.boolean().optional(),
    raw: z.string().optional(),
    fromCall: z.boolean().optional(),
  })
  .meta({ id: 'HerdrApprovalContext' })

const HerdrApprovalSubmitSchema = z
  .object({
    label: z.string(),
    row: z.number().int(),
  })
  .meta({ id: 'HerdrApprovalSubmit' })

const HerdrApprovalOptionSchema = z
  .object({
    label: z.string(),
    keys: z.array(z.string()),
    primary: z.boolean().optional(),
    number: z.string().optional(),
    selected: z.boolean().optional(),
    checked: z.boolean().optional(),
    value: z.string().optional(),
    cycles: z.boolean().optional(),
    free: z.boolean().optional(),
    detail: z.string().optional(),
    freeText: z.boolean().optional(),
    isFreeTextPlaceholder: z.boolean().optional(),
  })
  .meta({ id: 'HerdrApprovalOption' })

const HerdrParsedApprovalSchema = z
  .object({
    kind: HerdrApprovalKindSchema,
    mode: HerdrApprovalModeSchema,
    title: z.string(),
    screen: z.string(),
    options: z.array(HerdrApprovalOptionSchema).optional(),
    header: z.string().optional(),
    context: HerdrApprovalContextSchema.optional(),
    submit: HerdrApprovalSubmitSchema.optional(),
    cursor: z.number().int().optional(),
    bare: z.boolean().optional(),
    cancel: z.boolean().optional(),
    hints: z.string().optional(),
    fromCall: z.boolean().optional(),
    spaceToggles: z.boolean().optional(),
    moreAbove: z.number().int().optional(),
    moreBelow: z.number().int().optional(),
  })
  .meta({ id: 'HerdrParsedApproval' })

export const HerdrApprovalSnapshotSchema = z
  .object({
    address: z.string(),
    foregroundPid: z.number().int().nullable(),
    turn: z.number().int(),
    statusKind: HerdrApprovalKindSchema.nullable(),
    parsed: HerdrParsedApprovalSchema,
    observedAtMs: timestampMs(),
    unreported: z.boolean().optional(),
    promptKey: z.string().optional(),
    askIdentityKey: z.string().optional(),
  })
  .meta({ id: 'HerdrApprovalSnapshot' })

export const HerdrResolveApprovalResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      via: z.enum(['automatic_input', 'keys', 'send']),
    }),
    z.object({
      ok: z.literal(false),
      stale: z.boolean(),
      reason: z.string(),
    }),
  ])
  .meta({
    id: 'HerdrResolveApprovalResult',
    'x-swift-cases': { true: 'ok', false: 'rejected' },
  })

const HerdrSideChatViaSchema = z
  .enum(['fork', 'native', 'summary'])
  .meta({ id: 'HerdrSideChatVia' })

const HerdrSideChatErrorCodeSchema = z
  .enum([
    'side_question_unsupported',
    'side_question_no_conversation',
    'side_question_busy',
    'side_question_invalid',
    'side_question_gone',
    'side_question_cancelled',
    'side_question_timeout',
    'side_question_failed',
  ])
  .meta({ id: 'HerdrSideChatErrorCode' })

export const HerdrSideChatAskResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      answer: z.string(),
      via: HerdrSideChatViaSchema,
      thread: z.string().nullable(),
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrSideChatErrorCodeSchema,
      message: z.string(),
    }),
  ])
  .meta({ id: 'HerdrSideChatAskResult', 'x-swift-cases': OK_ERROR_SWIFT_CASES })

const HerdrModelViaSchema = z
  .enum(['claude', 'agy', 'pi', 'codex', 'vela'])
  .meta({ id: 'HerdrModelVia' })

const HerdrControlCapabilitySchema = z
  .enum(['live', 'terminal_only', 'unsupported'])
  .meta({ id: 'HerdrControlCapability' })

const HerdrModelChoiceSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    efforts: z.array(z.string()).optional(),
    defaultEffort: z.string().optional(),
  })
  .meta({ id: 'HerdrModelChoice' })

const HerdrModeChoiceSchema = z
  .object({
    id: z.string(),
    label: z.string(),
  })
  .meta({ id: 'HerdrModeChoice' })

export const HerdrModelStateSchema = z
  .object({
    terminal: z.string(),
    via: HerdrModelViaSchema,
    binding: z.string(),
    capabilities: z
      .object({
        model: HerdrControlCapabilitySchema,
        effort: HerdrControlCapabilitySchema,
        mode: HerdrControlCapabilitySchema,
      })
      .meta({ id: 'HerdrModelCapabilities' }),
    models: z.array(HerdrModelChoiceSchema),
    efforts: z.array(z.string()),
    defaultEffort: z.string().optional(),
    modes: z.array(HerdrModeChoiceSchema),
    current: z
      .object({
        model: z.string().nullable(),
        effort: z.string().nullable(),
        mode: z.string().nullable(),
      })
      .meta({ id: 'HerdrModelCurrentSelection' }),
    persistsDefault: z.boolean().optional(),
    terminalHint: z.string().optional(),
    error: z.string().optional(),
  })
  .meta({ id: 'HerdrModelState' })

export const HerdrModelChangeErrorCodeSchema = z
  .enum([
    'busy',
    'blocked',
    'draft_present',
    'stale',
    'unsupported',
    'timeout',
    'failed',
  ])
  .meta({ id: 'HerdrModelChangeErrorCode' })

export const HerdrModelChangeResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      applied: z.boolean(),
      state: HerdrModelStateSchema,
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrModelChangeErrorCodeSchema,
      message: z.string(),
      state: HerdrModelStateSchema.optional(),
    }),
  ])
  .meta({ id: 'HerdrModelChangeResult', 'x-swift-cases': OK_ERROR_SWIFT_CASES })
