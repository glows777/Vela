/**
 * Swift codegen naming, default-initializer, and Int64 timestamp tables used
 * by `scripts/generate-host-protocol.ts`.
 */

export const TIMESTAMP_INT64_FIELDS = new Set([
  'created_ms',
  'finished_ms',
  'status_ms',
  'since_ms',
  'createdAt',
  'updatedAt',
  'archivedAt',
  'worktreeCleanedAt',
  'startedAt',
  'finishedAt',
  'handedOffAt',
  'dismissedAt',
  'lastWriteAt',
  'lastReadAt',
  'addedAt',
  'lastRunAt',
  'observedAt',
  'grantedAt',
  'resolvedAt',
  'deliveredAt',
  'repliedAt',
  'reconciledAt',
  'uptimeMs',
  'observedAtMs',
  'activityMs',
  'sleptAtMs',
  'nextRetryAtMs',
  'checkedAtMs',
  'fetchedAtMs',
  'syncedAtMs',
  'lastSyncMs',
  'resumeAtMs',
  'snoozedAtMs',
  'untilMs',
  'atMs',
  'sinceMs',
  'updatedAtMs',
  'nextAtMs',
  'lastAtMs',
  'launchedAtMs',
  'detectedAtMs',
])

export const ENUM_CASE_OVERRIDES: Record<string, Record<string, string>> = {
  WorkspaceFileStatusCode: {
    M: 'modified',
    A: 'added',
    D: 'deleted',
    R: 'renamed',
    C: 'copied',
    U: 'unmerged',
    '?': 'untracked',
  },
  HerdrSideChatErrorCode: {
    side_question_unsupported: 'unsupported',
    side_question_no_conversation: 'noConversation',
    side_question_busy: 'busy',
    side_question_invalid: 'invalid',
    side_question_gone: 'gone',
    side_question_cancelled: 'cancelled',
    side_question_timeout: 'timeout',
    side_question_failed: 'failed',
  },
  HerdrTranscriptBinding: {
    'vela-rpc': 'velaRPC',
  },
  HerdrResolveApprovalResult: {
    true: 'ok',
    false: 'rejected',
  },
  HerdrModelChangeResult: {
    true: 'ok',
    false: 'error',
  },
  HerdrSideChatAskResult: {
    true: 'ok',
    false: 'error',
  },
  HerdrSetPermissionModeResult: {
    true: 'ok',
    false: 'error',
  },
  HerdrRewindResult: {
    true: 'ok',
    false: 'error',
  },
  HerdrRewindForResendResult: {
    true: 'ok',
    false: 'error',
  },
  ProjectCleanupWorktreeResult: {
    true: 'cleaned',
    false: 'skipped',
  },
  HerdrBranchResult: {
    true: 'ok',
    false: 'error',
  },
  ProjectSleepThreadResult: {
    true: 'slept',
    false: 'skipped',
  },
  ProjectWakeThreadResult: {
    true: 'woken',
    false: 'failed',
  },
  ProjectReportThreadResult: {
    true: 'accepted',
    false: 'rateLimited',
  },
}

export const UNLABELED_SINGLE_PAYLOAD_ENUMS = new Set([
  'HerdrApprovalAction',
  'HerdrModelChange',
])

export const STRUCT_INIT_DEFAULTS: Record<string, Record<string, string>> = {
  HerdrTerminal: {
    labels: '[:]',
    argv: '[]',
    cwd: '""',
    state: '"live"',
    created_ms: '0',
    cols: '80',
    rows: '24',
    keep: 'false',
    turn: '0',
    reported: 'false',
    records: '[:]',
    identity: '""',
  },
  HerdrMachine: {
    temporary: 'false',
    via: 'false',
  },
  HerdrSpace: {
    tabs: '[]',
  },
  HerdrSnapshot: {
    features: '[]',
    terminals: '[]',
    machines: '[]',
    docs: '[:]',
    templates: '[]',
    herdrAppAvailable: 'false',
    sessionTitles: '[:]',
  },
  HerdrRunInput: {
    keep: 'true',
  },
  HerdrAttachOptions: {
    observe: 'false',
    resizeNotifications: 'true',
    resumed: 'true',
  },
  HerdrTranscriptState: {
    hasEarlier: 'false',
    totalLines: '0',
  },
  HerdrModelState: {
    defaultEffort: 'nil',
  },
}

export const SWIFT_KEYWORDS = new Set([
  'if',
  'in',
  'for',
  'switch',
  'case',
  'default',
  'class',
  'struct',
  'enum',
  'protocol',
  'extension',
  'func',
  'var',
  'let',
  'return',
  'import',
  'public',
  'private',
  'internal',
  'static',
  'self',
  'Self',
  'true',
  'false',
  'nil',
])
