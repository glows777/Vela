/**
 * Zod v4 schemas for canonical chat messages, reply blocks, tool calls, images,
 * and composer attachments shared across Desktop and VelaMobile.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'

const OutputImageRefSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('message'),
      messageId: z.string(),
      part: z.number().int(),
      callId: z.string().optional(),
      item: z.number().int().optional(),
    }),
    z.object({
      kind: z.literal('native'),
      messageId: z.string(),
      callId: z.string(),
      item: z.number().int(),
    }),
    z.object({
      kind: z.literal('event'),
      seq: z.number().int(),
      runId: z.string(),
      callId: z.string(),
      item: z.number().int(),
    }),
    z.object({
      kind: z.literal('delivered'),
      messageId: z.string(),
      blobId: z.string(),
      proof: z.string(),
    }),
  ])
  .meta({ id: 'OutputImageRef' })

const OutputImageSchema = z
  .object({
    name: z.string(),
    ref: OutputImageRefSchema.optional(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
  })
  .meta({ id: 'OutputImage' })

const ToolOutputBlockSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('text'),
      index: z.number().int(),
      text: z.string(),
    }),
    z.object({
      type: z.literal('image'),
      index: z.number().int(),
      image: OutputImageSchema,
    }),
  ])
  .meta({ id: 'ToolOutputBlock' })

const MessageToolCallStatusSchema = z
  .enum(['pending', 'running', 'done', 'error'])
  .meta({ id: 'MessageToolCallStatus' })

const MessageToolCallSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
    output: z.string().optional(),
    resultBlocks: z.array(ToolOutputBlockSchema).optional(),
    isError: z.boolean().optional(),
    background: z.boolean().optional(),
    durationMs: z.number().optional(),
    status: MessageToolCallStatusSchema,
  })
  .meta({ id: 'MessageToolCall' })

const ReplyBlockSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('text'),
      text: z.string(),
      index: z.number().int().optional(),
      commentary: z.boolean().optional(),
    }),
    z.object({
      type: z.literal('thinking'),
      text: z.string(),
      index: z.number().int().optional(),
      commentary: z.boolean().optional(),
    }),
    z.object({
      type: z.literal('tool'),
      id: z.string(),
      index: z.number().int().optional(),
    }),
    z.object({
      type: z.literal('image'),
      image: OutputImageSchema,
      index: z.number().int(),
    }),
  ])
  .meta({ id: 'ReplyBlock' })

const UserImageSchema = z
  .discriminatedUnion('source', [
    z.object({
      source: z.literal('original'),
      name: z.string(),
    }),
    z.object({
      source: z.literal('retained'),
      name: z.string(),
    }),
    z.object({
      source: z.literal('draft'),
      name: z.string(),
      preview: z.string(),
    }),
  ])
  .meta({ id: 'UserImage' })

const ChatMessageRoleSchema = z
  .enum(['user', 'assistant', 'system'])
  .meta({ id: 'ChatMessageRole' })

const ChatMessageNativePartSchema = z
  .object({
    runId: z.string(),
    final: z.boolean(),
    messageIds: z.array(z.string()).optional(),
  })
  .meta({ id: 'ChatMessageNativePart' })

export const ChatMessageSchema = z
  .object({
    images: z.array(UserImageSchema).optional(),
    id: z.string(),
    runId: z.string().optional(),
    blocks: z.array(ReplyBlockSchema).optional(),
    sessionId: z.string(),
    role: ChatMessageRoleSchema,
    text: z.string(),
    createdAt: z.string(),
    senderName: z.string().optional(),
    postedByApp: z.boolean().optional(),
    clientMessageId: z.string().optional(),
    clientMessageIds: z.array(z.string()).optional(),
    nativePart: ChatMessageNativePartSchema.optional(),
    thinking: z.string().optional(),
    tools: z.array(MessageToolCallSchema).optional(),
    durationMs: z.number().optional(),
    sourceMessageId: z.string().optional(),
    sourceRunId: z.string().optional(),
  })
  .meta({ id: 'ChatMessage' })

const ComposerAttachmentSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string().optional(),
    size: z.number().int(),
    isImage: z.boolean(),
    path: z.string().optional(),
    dataBase64: z.string().optional(),
  })
  .meta({ id: 'ComposerAttachment' })

const CanonicalStepItemSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('thought'),
      id: z.string(),
      text: z.string(),
    }),
    z.object({
      kind: z.literal('commentary'),
      id: z.string(),
      text: z.string(),
    }),
    z.object({
      kind: z.literal('tool'),
      id: z.string(),
      tool: MessageToolCallSchema,
    }),
  ])
  .meta({ id: 'CanonicalStepItem' })

export const HerdrLocalizedSummarySchema = z
  .object({
    en: z.string(),
    zh: z.string(),
  })
  .meta({ id: 'HerdrLocalizedSummary' })

const CanonicalAskCardStateSchema = z
  .enum(['waiting', 'answered', 'unanswered', 'dismissed'])
  .meta({ id: 'CanonicalAskCardState' })

const CanonicalAskCardOptionSchema = z
  .object({
    label: z.string(),
    displayLabel: z.string(),
    recommended: z.boolean(),
    description: z.string().optional(),
  })
  .meta({ id: 'CanonicalAskCardOption' })

const CanonicalAskCardQuestionSchema = z
  .object({
    question: z.string(),
    header: z.string().optional(),
    options: z.array(CanonicalAskCardOptionSchema),
    multiSelect: z.boolean(),
    isSecret: z.boolean().optional(),
  })
  .meta({ id: 'CanonicalAskCardQuestion' })

const CanonicalAskCardQuestionRowSchema = z
  .object({
    question: CanonicalAskCardQuestionSchema,
    selected: z.array(z.string()),
    custom: z.string(),
  })
  .meta({ id: 'CanonicalAskCardQuestionRow' })

const CanonicalAskCardSchema = z
  .object({
    id: z.string(),
    toolName: z.string(),
    state: CanonicalAskCardStateSchema,
    rows: z.array(CanonicalAskCardQuestionRowSchema),
    errorText: z.string().optional(),
  })
  .meta({ id: 'CanonicalAskCard' })

const CanonicalTurnDiffLineKindSchema = z
  .enum(['context', 'add', 'remove'])
  .meta({ id: 'CanonicalTurnDiffLineKind' })

const CanonicalTurnDiffLineSchema = z
  .object({
    kind: CanonicalTurnDiffLineKindSchema,
    text: z.string(),
  })
  .meta({ id: 'CanonicalTurnDiffLine' })

const CanonicalTurnEditHunkSchema = z
  .object({
    id: z.string(),
    filePath: z.string().optional(),
    startLine: z.number().int().optional(),
    previewLines: z.array(CanonicalTurnDiffLineSchema),
  })
  .meta({ id: 'CanonicalTurnEditHunk' })

const CanonicalTurnChangedFileSchema = z
  .object({
    path: z.string(),
    displayRel: z.string().optional(),
    displayDir: z.string().optional(),
    displayBase: z.string().optional(),
    added: z.number().int(),
    removed: z.number().int(),
    hunks: z.array(CanonicalTurnEditHunkSchema),
  })
  .meta({ id: 'CanonicalTurnChangedFile' })

const CanonicalTurnChangesSummarySchema = z
  .object({
    files: z.array(CanonicalTurnChangedFileSchema),
    totalAdded: z.number().int(),
    totalRemoved: z.number().int(),
  })
  .meta({ id: 'CanonicalTurnChangesSummary' })

const CanonicalSystemNoticeSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('compacted'),
      summary: z.string(),
    }),
    z.object({
      kind: z.literal('command_echo'),
      command: z.string(),
      output: z.string(),
      isEphemeral: z.boolean(),
    }),
  ])
  .meta({ id: 'CanonicalSystemNotice' })

const CanonicalTurnStepGroupSchema = z
  .object({
    id: z.string(),
    items: z.array(CanonicalStepItemSchema),
    thoughtCount: z.number().int(),
    commandCount: z.number().int(),
    runningCount: z.number().int(),
    errorCount: z.number().int(),
    summaryLabel: z.string(),
    segmentKey: z.string().optional(),
    localizedSummary: HerdrLocalizedSummarySchema.optional(),
    askCards: z.array(CanonicalAskCardSchema).optional(),
  })
  .meta({ id: 'CanonicalTurnStepGroup' })

const CanonicalTurnSegmentSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('steps'),
      id: z.string(),
      group: CanonicalTurnStepGroupSchema,
    }),
    z.object({
      kind: z.literal('markdown'),
      id: z.string(),
      text: z.string(),
    }),
    z.object({
      kind: z.literal('image'),
      id: z.string(),
      image: OutputImageSchema,
    }),
  ])
  .meta({ id: 'CanonicalTurnSegment' })

const CanonicalDisplayArtifactKindSchema = z
  .enum([
    'html',
    'svg',
    'jsx',
    'tsx',
    'mermaid',
    'markdown',
    'image',
    'pdf',
    'spreadsheet',
    'document',
    'presentation',
    'archive',
    'open-artifacts',
    'mcp-app',
    'code',
  ])
  .meta({ id: 'CanonicalDisplayArtifactKind' })

const CanonicalDisplayMdxModeSchema = z
  .enum(['mdx', 'fenced'])
  .meta({ id: 'CanonicalDisplayMdxMode' })

const CanonicalDisplayArtifactCardSchema = z
  .object({
    artifactId: z.string(),
    kind: CanonicalDisplayArtifactKindSchema,
    title: z.string(),
    language: z.string().optional(),
    lineCount: z.number().int(),
    byteLength: z.number().int(),
    isStreaming: z.boolean().optional(),
    previewRef: z.string().optional(),
    sourcePath: z.string().optional(),
    url: z.string().optional(),
    inlineSource: z.string().optional(),
    inlineSourceTruncated: z.boolean().optional(),
    mcpServer: z.string().optional(),
    mcpTool: z.string().optional(),
    resourceUri: z.string().optional(),
  })
  .meta({ id: 'CanonicalDisplayArtifactCard' })

const CanonicalProjectProposalStatusSchema = z
  .enum(['pending', 'started', 'dismissed', 'partial'])
  .meta({ id: 'CanonicalProjectProposalStatus' })

const CanonicalProjectThreadProposalItemStatusSchema = z
  .enum(['pending', 'started', 'dismissed'])
  .meta({ id: 'CanonicalProjectThreadProposalItemStatus' })

const CanonicalProjectThreadProposalItemSchema = z
  .object({
    itemId: z.string(),
    title: z.string(),
    description: z.string().optional(),
    prompt: z.string(),
    engine: z.string().optional(),
    repoId: z.string().optional(),
    branch: z.string().optional(),
    status: CanonicalProjectThreadProposalItemStatusSchema.optional(),
    threadId: z.string().optional(),
  })
  .meta({ id: 'CanonicalProjectThreadProposalItem' })

const CanonicalProjectP2PModeSchema = z
  .enum(['notify', 'ask'])
  .meta({ id: 'CanonicalProjectP2PMode' })

const CanonicalProjectP2PApprovalStatusSchema = z
  .enum(['pending', 'allowed_once', 'always_allowed', 'denied', 'expired'])
  .meta({ id: 'CanonicalProjectP2PApprovalStatus' })

const CanonicalProjectInlineSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('thread_pill'),
      threadId: z.string(),
      label: z.string().optional(),
      status: z.string().optional(),
      raw: z.string(),
    }),
    z.object({
      kind: z.literal('propose_threads_card'),
      proposalId: z.string(),
      projectSlug: z.string().optional(),
      title: z.string().optional(),
      status: CanonicalProjectProposalStatusSchema.optional(),
      items: z.array(CanonicalProjectThreadProposalItemSchema),
    }),
    z.object({
      kind: z.literal('p2p_approval_card'),
      requestId: z.string(),
      fromProject: z.string(),
      toProject: z.string(),
      mode: CanonicalProjectP2PModeSchema,
      messageBody: z.string(),
      correlationId: z.string().optional(),
      hop: z.number().int().optional(),
      status: CanonicalProjectP2PApprovalStatusSchema.optional(),
    }),
  ])
  .meta({ id: 'CanonicalProjectInline' })

export const CanonicalDisplaySegmentSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('prose'),
      id: z.string(),
      markdown: z.string(),
      hasMath: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('code'),
      id: z.string(),
      lang: z.string(),
      code: z.string(),
      isClosed: z.boolean(),
    }),
    z.object({
      kind: z.literal('mdx'),
      id: z.string(),
      source: z.string(),
      mode: CanonicalDisplayMdxModeSchema,
      isClosed: z.boolean(),
    }),
    z.object({
      kind: z.literal('artifact_card'),
      id: z.string(),
      card: CanonicalDisplayArtifactCardSchema,
    }),
    z.object({
      kind: z.literal('project_inline'),
      id: z.string(),
      inline: CanonicalProjectInlineSchema,
    }),
  ])
  .meta({ id: 'CanonicalDisplaySegment' })

export const CanonicalTurnSchema = z
  .object({
    id: z.string(),
    message: ChatMessageSchema,
    mergedMessageIds: z.array(z.string()),
    segments: z.array(CanonicalTurnSegmentSchema),
    displayText: z.string().optional(),
    displaySegments: z.array(CanonicalDisplaySegmentSchema).optional(),
    plainPreview: z.string().optional(),
    turnChanges: CanonicalTurnChangesSummarySchema.optional(),
    systemNotice: CanonicalSystemNoticeSchema.optional(),
  })
  .meta({ id: 'CanonicalTurn' })

export const CANONICAL_PROTOCOL_MODELS = {
  OutputImageRef: OutputImageRefSchema,
  OutputImage: OutputImageSchema,
  ToolOutputBlock: ToolOutputBlockSchema,
  MessageToolCallStatus: MessageToolCallStatusSchema,
  MessageToolCall: MessageToolCallSchema,
  ReplyBlock: ReplyBlockSchema,
  UserImage: UserImageSchema,
  ChatMessageRole: ChatMessageRoleSchema,
  ChatMessageNativePart: ChatMessageNativePartSchema,
  ChatMessage: ChatMessageSchema,
  ComposerAttachment: ComposerAttachmentSchema,
  CanonicalStepItem: CanonicalStepItemSchema,
  HerdrLocalizedSummary: HerdrLocalizedSummarySchema,
  CanonicalAskCardState: CanonicalAskCardStateSchema,
  CanonicalAskCardOption: CanonicalAskCardOptionSchema,
  CanonicalAskCardQuestion: CanonicalAskCardQuestionSchema,
  CanonicalAskCardQuestionRow: CanonicalAskCardQuestionRowSchema,
  CanonicalAskCard: CanonicalAskCardSchema,
  CanonicalTurnDiffLineKind: CanonicalTurnDiffLineKindSchema,
  CanonicalTurnDiffLine: CanonicalTurnDiffLineSchema,
  CanonicalTurnEditHunk: CanonicalTurnEditHunkSchema,
  CanonicalTurnChangedFile: CanonicalTurnChangedFileSchema,
  CanonicalTurnChangesSummary: CanonicalTurnChangesSummarySchema,
  CanonicalSystemNotice: CanonicalSystemNoticeSchema,
  CanonicalTurnStepGroup: CanonicalTurnStepGroupSchema,
  CanonicalTurnSegment: CanonicalTurnSegmentSchema,
  CanonicalDisplayArtifactKind: CanonicalDisplayArtifactKindSchema,
  CanonicalDisplayMdxMode: CanonicalDisplayMdxModeSchema,
  CanonicalDisplayArtifactCard: CanonicalDisplayArtifactCardSchema,
  CanonicalProjectProposalStatus: CanonicalProjectProposalStatusSchema,
  CanonicalProjectThreadProposalItemStatus:
    CanonicalProjectThreadProposalItemStatusSchema,
  CanonicalProjectThreadProposalItem: CanonicalProjectThreadProposalItemSchema,
  CanonicalProjectP2PMode: CanonicalProjectP2PModeSchema,
  CanonicalProjectP2PApprovalStatus: CanonicalProjectP2PApprovalStatusSchema,
  CanonicalProjectInline: CanonicalProjectInlineSchema,
  CanonicalDisplaySegment: CanonicalDisplaySegmentSchema,
  CanonicalTurn: CanonicalTurnSchema,
} as const
