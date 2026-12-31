/**
 * Swift codegen naming, default-initializer, field-override, RPC encoding, and
 * `BridgeRPCClientHost` method-binding tables used by `scripts/generate-host-protocol.ts`
 * and `scripts/host-protocol-rpc-codegen.ts`.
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
  'chatBusyUntilMs',
  'startedAtMs',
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
  ProjectRoutineUpsertInput: {
    enabled: 'true',
  },
}

/**
 * Explicit Swift field type overrides for generated struct properties whose Zod input schema
 * uses `z.unknown().transform(...)` or stricter validated inline objects mirroring canonical DTOs.
 */
export const STRUCT_FIELD_TYPE_OVERRIDES: Record<
  string,
  Record<
    string,
    { swiftType: string; isOptional?: boolean; isRequired?: boolean }
  >
> = {
  HerdrMachineAddInput: {
    target: { swiftType: 'String?', isOptional: true, isRequired: false },
    via: { swiftType: 'String?', isOptional: true, isRequired: false },
    name: { swiftType: 'String?', isOptional: true, isRequired: false },
    session: { swiftType: 'String?', isOptional: true, isRequired: false },
  },
  ProjectEngineDefaultsPatch: {
    coordinator: {
      swiftType: 'ProjectEngineTarget?',
      isOptional: true,
      isRequired: false,
    },
    defaultThread: {
      swiftType: 'ProjectEngineTarget?',
      isOptional: true,
      isRequired: false,
    },
  },
  ProjectUpdatePatch: {
    repos: { swiftType: '[ProjectRepo]?', isOptional: true, isRequired: false },
  },
  ProjectRoutineUpsertInput: {
    enabled: { swiftType: 'Bool', isOptional: false, isRequired: true },
    trigger: {
      swiftType: 'ProjectRoutineTrigger',
      isOptional: false,
      isRequired: true,
    },
    engine: {
      swiftType: 'ProjectEngineTarget?',
      isOptional: true,
      isRequired: false,
    },
  },
}

export interface RpcFieldEncodingRule {
  /** Override the resolved Swift parameter type (e.g. for `z.unknown().transform` fields). */
  swiftType?: string
  /** Override the Swift default expression (e.g. `'true'`, `'false'`, `'.fenced'`). */
  defaultExpr?: string
  /** Override optionality on the generated enum case parameter. */
  isOptional?: boolean
  /** Omit the JSON field when the string is empty or whitespace-only after trimming. */
  omitEmptyTrimmedString?: boolean
  /** Omit the JSON field when the string is empty (`!val.isEmpty`). */
  omitEmptyString?: boolean
  /** Omit the JSON field when the non-optional value equals this Swift expression. */
  omitWhenEqualTo?: string
}

/**
 * Per-scope-request field overrides keyed by `<RequestEnumName>.<caseName>.<fieldName>`.
 */
export const RPC_FIELD_OVERRIDES: Record<string, RpcFieldEncodingRule> = {
  'BridgeScopeRequest.saveNotificationSettings.patch': {
    swiftType: 'VelaProtocol.BridgeNotificationSettingsPatch',
    isOptional: false,
  },
  'BridgeScopeRequest.testNotification.channel': {
    swiftType: 'VelaProtocol.BridgeNotificationChannel?',
    isOptional: true,
    defaultExpr: 'nil',
  },
  'UIScopeRequest.compile.streaming': {
    swiftType: 'Bool',
    isOptional: false,
    defaultExpr: 'false',
  },
  'UIScopeRequest.compile.includeRuntime': {
    swiftType: 'Bool',
    isOptional: false,
    defaultExpr: 'false',
    omitWhenEqualTo: 'false',
  },
  'UIScopeRequest.compile.mode': {
    swiftType: 'VelaProtocol.VelaUiCompileMode',
    isOptional: false,
    defaultExpr: '.fenced',
    omitWhenEqualTo: '.fenced',
  },
  'UIScopeRequest.compile.ptySoftWrap': {
    swiftType: 'Bool',
    isOptional: false,
    defaultExpr: 'false',
    omitWhenEqualTo: 'false',
  },
  'WorkspaceScopeRequest.stage.paths': {
    swiftType: 'WorkspaceStagePaths',
    isOptional: false,
  },
  'WorkspaceScopeRequest.unstage.paths': {
    swiftType: 'WorkspaceStagePaths',
    isOptional: false,
  },
  'WorkspaceScopeRequest.listDir.dir': {
    swiftType: 'String?',
    isOptional: true,
    defaultExpr: 'nil',
    omitEmptyString: true,
  },
  'UsageScopeRequest.getStats.date': {
    omitEmptyTrimmedString: true,
  },
  'UsageScopeRequest.getStats.host': {
    omitEmptyTrimmedString: true,
  },
  'UsageScopeRequest.getStats.model': {
    omitEmptyTrimmedString: true,
  },
  'HerdrScopeRequest.label.labels': {
    swiftType: '[String: String]',
    isOptional: false,
  },
  'HerdrScopeRequest.getTranscript.watch': {
    swiftType: 'Bool',
    isOptional: false,
    defaultExpr: 'true',
  },
  'HerdrScopeRequest.getModelControl.refresh': {
    swiftType: 'Bool',
    isOptional: false,
    defaultExpr: 'false',
    omitWhenEqualTo: 'false',
  },
  'ProjectsScopeRequest.createProject.repos': {
    swiftType: '[ProjectRepo]?',
    isOptional: true,
    defaultExpr: 'nil',
  },
  'ProjectsScopeRequest.resolveApproval.action': {
    swiftType: 'HerdrApprovalAction',
    isOptional: false,
  },
  'ProjectsScopeRequest.handoff.deliveryMode': {
    swiftType: 'String?',
    isOptional: true,
    defaultExpr: 'nil',
  },
  'ProjectsScopeRequest.sendMessage.attachedOutputs': {
    swiftType: '[ProjectAttachedOutput]?',
    isOptional: true,
    defaultExpr: 'nil',
  },
  'ProjectsScopeRequest.rewindMessage.mode': {
    swiftType: 'HerdrRewindMode?',
    isOptional: true,
    defaultExpr: 'nil',
  },
}

/**
 * Bridge-exposed methods consumed only by Desktop-to-Desktop Remote Hosts (zero
 * iOS `VelaMobile` callers), omitted from generated Swift `*ScopeRequest` enums
 * and unreachable DTO structs while remaining `exposure: 'bridge'` on the wire.
 */
export const SWIFT_EXCLUDED_METHODS: Record<string, ReadonlySet<string>> = {
  herdr: new Set([
    'readAssistantImage',
    'setDraftTerminals',
    'rewindForResend',
    'getPermissionState',
    'setPermissionMode',
  ]),
}

/**
 * Bridge-restricted or host/agent-only sub-actions (`method.action`) omitted
 * from generated mobile `*ScopeRequest` enums.
 */
export const BRIDGE_EXCLUDED_SUBACTIONS: Record<string, ReadonlySet<string>> = {
  projects: new Set([
    'library.linkFolder',
    'library.unlinkFolder',
    'memory.search',
    'memory.save',
    'memory.lint',
    'memory.dream',
    'message.reply',
  ]),
}

/**
 * Unreferenced Projects/Canonical wire models whose owning RPC sub-actions or
 * local-only features are not emitted to iOS Swift.
 */
export const SWIFT_EXCLUDED_MODELS: ReadonlySet<string> = new Set([
  'ProjectMemorySearchHit',
  'ProjectMemoryLintIssueKind',
  'ProjectMemoryLintIssue',
  'ProjectMemoryLintReport',
  'ProjectMemoryDreamMergeReason',
  'ProjectMemoryDreamMergeGroup',
  'ProjectMemoryDreamReport',
  'ProjectP2PReplyResult',
])

/**
 * Bridge-restricted fields (`<caseName>.<fieldName>`) blocked for mobile callers.
 */
export const BRIDGE_EXCLUDED_FIELDS: Record<string, ReadonlySet<string>> = {
  projects: new Set([
    'libraryUpload.sourcePath',
    'libraryUpload.targetDir',
    'libraryRegisterArtifact.sourcePath',
  ]),
}

export interface ClientMethodParamSpec {
  /** External argument label (`'_'` for unlabeled). Defaults to `name`. */
  label?: string
  /** Swift parameter name (and matching request-case field unless `caseField` is set). */
  name: string
  /** Target field name in the `*ScopeRequest` case (or input struct when `wrapInput` is set). */
  caseField?: string
  /** Override Swift parameter type (defaults to the contract's resolved field type). */
  swiftType?: string
  /** Override Swift default expression (`undefined` inherits, `null` forces no default). */
  defaultExpr?: string | null
  /** Transform expression when forwarding to the request case (e.g. `'thumbnail ? true : nil'`). */
  forwardExpr?: string
}

export interface ClientMethodBindingSpec {
  /** Contract case name on `<Scope>ScopeRequest` (e.g. `'getBridgeInfo'`, `'memoryList'`). */
  requestCase: string
  /** Swift function name emitted on `BridgeRPCClientHost`. */
  swiftName: string
  /** Return Swift type (`'Void'` emits `sendVoidRequest`). When omitted, derived from contract `result`. */
  returnType?: string
  /** Optional `@discardableResult` attribute. */
  discardableResult?: boolean
  /** Fixed timeout expression in seconds (e.g. `'30'`, `'45'`, `'60'`). */
  timeoutSeconds?: string
  /** Optional exposed `timeoutSeconds` parameter with default expression. */
  timeoutParamDefault?: string
  /** Wait briefly during transient `reconnecting` windows before failing with `disconnected`. */
  waitForReconnect?: boolean
  /** Fixed field values passed into the `*ScopeRequest` case (not exposed as function params). */
  fixedCaseArgs?: Record<string, string>
  /** When set, constructs this generated input struct and passes it as `input: <Type>(...)`. */
  wrapInputStruct?: string
  /** Ordered parameter list. When omitted, mirrors all fields of `requestCase` verbatim. */
  params?: ClientMethodParamSpec[]
}

export const CLIENT_METHOD_BINDINGS: Readonly<
  Record<
    'bridge' | 'workspace' | 'usage' | 'herdr' | 'projects',
    readonly ClientMethodBindingSpec[]
  >
> = {
  bridge: [
    { requestCase: 'getBridgeInfo', swiftName: 'getBridgeInfo' },
    {
      requestCase: 'getNotificationSettings',
      swiftName: 'getNotificationSettings',
    },
    {
      requestCase: 'saveNotificationSettings',
      swiftName: 'saveNotificationSettings',
      params: [{ label: '_', name: 'patch' }],
    },
    {
      requestCase: 'testNotification',
      swiftName: 'testNotification',
      timeoutSeconds: '30',
    },
  ],
  workspace: [
    { requestCase: 'gitStatus', swiftName: 'workspaceGitStatus' },
    { requestCase: 'gitDiff', swiftName: 'workspaceGitDiff' },
    { requestCase: 'gitBranchDiff', swiftName: 'workspaceGitBranchDiff' },
    { requestCase: 'stage', swiftName: 'workspaceStage' },
    { requestCase: 'unstage', swiftName: 'workspaceUnstage' },
    { requestCase: 'discard', swiftName: 'workspaceDiscard' },
    {
      requestCase: 'commit',
      swiftName: 'workspaceCommit',
      timeoutSeconds: '60',
    },
    { requestCase: 'push', swiftName: 'workspacePush', timeoutSeconds: '60' },
    {
      requestCase: 'gitLog',
      swiftName: 'workspaceGitLog',
      params: [{ name: 'target' }, { name: 'limit', defaultExpr: '50' }],
    },
    { requestCase: 'gitCommitDetail', swiftName: 'workspaceCommitDetail' },
    { requestCase: 'gitCommitDiff', swiftName: 'workspaceCommitDiff' },
    { requestCase: 'listDir', swiftName: 'workspaceListDir' },
    { requestCase: 'searchFiles', swiftName: 'workspaceSearchFiles' },
    { requestCase: 'readFile', swiftName: 'workspaceReadFile' },
  ],
  usage: [
    {
      requestCase: 'getStats',
      swiftName: 'usageGetStats',
      timeoutSeconds: '30',
    },
    { requestCase: 'getQuotas', swiftName: 'usageGetQuotas' },
    {
      requestCase: 'refresh',
      swiftName: 'usageRefresh',
      timeoutSeconds: '45',
    },
    { requestCase: 'getPreferences', swiftName: 'usageGetPreferences' },
    {
      requestCase: 'setIncludedEngines',
      swiftName: 'usageSetIncludedEngines',
      params: [{ label: '_', name: 'includedEngines' }],
    },
  ],
  herdr: [
    {
      requestCase: 'rename',
      swiftName: 'renameTerminal',
      params: [
        { label: '_', name: 'address', caseField: 'terminal' },
        { name: 'title' },
      ],
    },
    {
      requestCase: 'setPinned',
      swiftName: 'setPinned',
      params: [
        { label: '_', name: 'address', caseField: 'terminal' },
        { name: 'pinned' },
      ],
    },
    {
      requestCase: 'markSeen',
      swiftName: 'markSeen',
      params: [
        { label: '_', name: 'address', caseField: 'terminal' },
        { name: 'again' },
      ],
    },
    {
      requestCase: 'markUnread',
      swiftName: 'markUnread',
      params: [{ label: '_', name: 'address', caseField: 'terminal' }],
    },
    {
      requestCase: 'interrupt',
      swiftName: 'interruptTerminal',
      params: [
        { label: '_', name: 'address', caseField: 'terminal' },
        { name: 'timeout' },
      ],
    },
    {
      requestCase: 'attach',
      swiftName: 'attachTerminal',
      params: [{ name: 'streamId' }, { name: 'options', caseField: 'opts' }],
    },
    { requestCase: 'send', swiftName: 'sendMessage', waitForReconnect: true },
    {
      requestCase: 'loadEarlierTranscript',
      swiftName: 'loadEarlierTranscript',
      returnType: 'HerdrTranscriptState<ChatMessage>',
    },
    {
      requestCase: 'listTranscriptCandidates',
      swiftName: 'listTranscriptCandidates',
    },
    {
      requestCase: 'bindTranscript',
      swiftName: 'bindTranscript',
      returnType: 'HerdrTranscriptState<ChatMessage>',
    },
    { requestCase: 'getApproval', swiftName: 'getApproval' },
    {
      requestCase: 'resolveApproval',
      swiftName: 'resolveApproval',
      params: [{ label: '_', name: 'input' }],
    },
    { requestCase: 'getModelControl', swiftName: 'getModelControl' },
    {
      requestCase: 'applyModelChange',
      swiftName: 'applyModelChange',
      params: [{ label: '_', name: 'input' }],
    },
    { requestCase: 'listCommands', swiftName: 'listCommands' },
    {
      requestCase: 'askSideChat',
      swiftName: 'askSideChat',
      timeoutParamDefault: '160',
      params: [{ label: '_', name: 'input' }],
    },
    {
      requestCase: 'enqueueMessage',
      swiftName: 'enqueueMessage',
      params: [{ label: '_', name: 'input' }],
    },
    {
      requestCase: 'steerMessage',
      swiftName: 'steerMessage',
      params: [{ label: '_', name: 'input' }],
    },
    {
      requestCase: 'sendQueuedNow',
      swiftName: 'sendQueuedNow',
      timeoutSeconds: '30',
      wrapInputStruct: 'HerdrSendQueuedNowInput',
      params: [
        { name: 'terminal', swiftType: 'String', defaultExpr: null },
        { name: 'id', swiftType: 'String?', defaultExpr: 'nil' },
      ],
    },
    {
      requestCase: 'takeQueuedMessage',
      swiftName: 'takeQueuedMessage',
      timeoutSeconds: '30',
      wrapInputStruct: 'HerdrQueueItemInput',
      params: [
        { name: 'terminal', swiftType: 'String', defaultExpr: null },
        { name: 'id', swiftType: 'String', defaultExpr: null },
      ],
    },
    {
      requestCase: 'removeQueuedMessage',
      swiftName: 'removeQueuedMessage',
      discardableResult: true,
      wrapInputStruct: 'HerdrQueueItemInput',
      params: [
        { name: 'terminal', swiftType: 'String', defaultExpr: null },
        { name: 'id', swiftType: 'String', defaultExpr: null },
      ],
    },
    { requestCase: 'clearQueue', swiftName: 'clearQueue' },
    {
      requestCase: 'getSubagentTranscript',
      swiftName: 'getSubagentTranscript',
      wrapInputStruct: 'HerdrSubagentTranscriptInput',
      params: [
        { name: 'terminal', swiftType: 'String', defaultExpr: null },
        { name: 'toolUseId', swiftType: 'String', defaultExpr: null },
        { name: 'limit', swiftType: 'Int?', defaultExpr: 'nil' },
      ],
    },
    { requestCase: 'readScreen', swiftName: 'readScreen' },
    {
      requestCase: 'readAttachmentImage',
      swiftName: 'readAttachmentImage',
      params: [
        { name: 'terminal' },
        { name: 'path' },
        {
          name: 'thumbnail',
          swiftType: 'Bool',
          defaultExpr: 'false',
          forwardExpr: 'thumbnail ? true : nil',
        },
      ],
    },
    { requestCase: 'getReplySuggestions', swiftName: 'getReplySuggestions' },
    { requestCase: 'getStepSummaries', swiftName: 'getStepSummaries' },
    {
      requestCase: 'resumeTerminal',
      swiftName: 'resumeTerminal',
      timeoutSeconds: '30',
      params: [{ label: '_', name: 'terminal' }],
    },
    {
      requestCase: 'sleepTerminal',
      swiftName: 'sleepTerminal',
      timeoutSeconds: '30',
      params: [{ label: '_', name: 'terminal' }],
    },
    { requestCase: 'listRewindPoints', swiftName: 'listRewindPoints' },
    {
      requestCase: 'previewRewind',
      swiftName: 'previewRewind',
      timeoutSeconds: '45',
    },
    {
      requestCase: 'snoozeTerminal',
      swiftName: 'snoozeTerminal',
      params: [{ label: '_', name: 'input' }],
    },
    {
      requestCase: 'resumeSnoozedNow',
      swiftName: 'resumeSnoozedNow',
      discardableResult: true,
      timeoutSeconds: '30',
    },
    {
      requestCase: 'cancelSnooze',
      swiftName: 'cancelSnooze',
      discardableResult: true,
    },
    {
      requestCase: 'archiveTerminal',
      swiftName: 'archiveTerminal',
      params: [{ label: '_', name: 'terminal' }],
    },
    { requestCase: 'listArchivedChats', swiftName: 'listArchivedChats' },
    {
      requestCase: 'getArchivedTranscript',
      swiftName: 'getArchivedTranscript',
      returnType: 'HerdrTranscriptState<ChatMessage>',
    },
    {
      requestCase: 'loadEarlierArchivedTranscript',
      swiftName: 'loadEarlierArchivedTranscript',
      returnType: 'HerdrTranscriptState<ChatMessage>',
    },
    {
      requestCase: 'forgetArchivedChat',
      swiftName: 'forgetArchivedChat',
      discardableResult: true,
    },
    {
      requestCase: 'searchTranscripts',
      swiftName: 'searchTranscripts',
      wrapInputStruct: 'HerdrTranscriptSearchInput',
      params: [
        { name: 'query', swiftType: 'String', defaultExpr: null },
        { name: 'limit', swiftType: 'Int?', defaultExpr: '25' },
        { name: 'includeFinished', swiftType: 'Bool?', defaultExpr: 'true' },
      ],
    },
    {
      requestCase: 'machineConnect',
      swiftName: 'machineConnect',
      returnType: 'Void',
      timeoutSeconds: '30',
      params: [{ label: '_', name: 'machine' }],
    },
    {
      requestCase: 'machineAdd',
      swiftName: 'machineAdd',
      returnType: 'Void',
      timeoutSeconds: '30',
      params: [{ label: '_', name: 'input' }],
    },
    {
      requestCase: 'machineRename',
      swiftName: 'machineRename',
      returnType: 'Void',
      params: [{ label: '_', name: 'input' }],
    },
    {
      requestCase: 'machineRm',
      swiftName: 'machineRm',
      returnType: 'Void',
      params: [{ label: '_', name: 'machine' }],
    },
    { requestCase: 'getSettings', swiftName: 'getHerdrSettings' },
    {
      requestCase: 'saveSettings',
      swiftName: 'saveHerdrSettings',
      params: [{ label: '_', name: 'patch' }],
    },
    {
      requestCase: 'getWorktreePrStatus',
      swiftName: 'getWorktreePrStatus',
      wrapInputStruct: 'HerdrGetWorktreePrStatusInput',
      params: [
        { name: 'machine', swiftType: 'String?', defaultExpr: null },
        { name: 'repoPath', swiftType: 'String', defaultExpr: null },
        { name: 'branch', swiftType: 'String?', defaultExpr: null },
        { name: 'refresh', swiftType: 'Bool?', defaultExpr: 'nil' },
      ],
    },
  ],
  projects: [
    {
      requestCase: 'listProjects',
      swiftName: 'listProjects',
      returnType: '[ProjectRecord]',
    },
    {
      requestCase: 'info',
      swiftName: 'projectInfo',
      returnType: 'ProjectInfoResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'includeOverview' },
      ],
    },
    {
      requestCase: 'createProject',
      swiftName: 'createProject',
      returnType: 'ProjectRecord',
    },
    {
      requestCase: 'updateProject',
      swiftName: 'updateProject',
      returnType: 'ProjectRecord',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'patch' },
      ],
    },
    {
      requestCase: 'archiveProject',
      swiftName: 'archiveProject',
      returnType: 'ProjectRecord',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
      ],
    },
    {
      requestCase: 'unarchiveProject',
      swiftName: 'unarchiveProject',
      returnType: 'ProjectRecord',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
      ],
    },
    {
      requestCase: 'threads',
      swiftName: 'listProjectThreadsWithProposals',
      returnType: 'ProjectThreadsWithProposalsResult',
      fixedCaseArgs: { includeProposals: 'true' },
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
      ],
    },
    {
      requestCase: 'dismissProposedThread',
      swiftName: 'dismissProposedThread',
      returnType: 'ProjectThreadProposal',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'proposalId' },
        { name: 'itemId' },
      ],
    },
    {
      requestCase: 'read',
      swiftName: 'readProjectThread',
      returnType: 'ProjectReadThreadResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
        { name: 'limit' },
        { name: 'includeScreen' },
        { name: 'fresh' },
      ],
    },
    {
      requestCase: 'steer',
      swiftName: 'steerProjectThread',
      returnType: 'ProjectSteerThreadResult',
      timeoutSeconds: '45',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
        { name: 'text' },
        { name: 'force' },
        { name: 'wakeIfSleeping', defaultExpr: 'true' },
      ],
    },
    {
      requestCase: 'resolve',
      swiftName: 'resolveProjectThread',
      returnType: 'ProjectThreadRef',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
      ],
    },
    {
      requestCase: 'getApproval',
      swiftName: 'getProjectThreadApproval',
      returnType: 'ProjectThreadApproval?',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
        { name: 'probeUnreported' },
      ],
    },
    {
      requestCase: 'resolveApproval',
      swiftName: 'resolveProjectThreadApproval',
      returnType: 'ProjectResolveApprovalResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
        { name: 'action' },
        { name: 'expectedVersion' },
        { name: 'promptFingerprint' },
        { name: 'expectedForegroundPid' },
        { name: 'expectedTurn' },
        { name: 'expectedPromptKey' },
        { name: 'allowUnreported' },
      ],
    },
    {
      requestCase: 'sleepThread',
      swiftName: 'sleepProjectThread',
      returnType: 'ProjectSleepThreadResult',
      timeoutSeconds: '45',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
        { name: 'manual', defaultExpr: 'true' },
        { name: 'reclaimZeroPty' },
      ],
    },
    {
      requestCase: 'instructionsRead',
      swiftName: 'readProjectInstructions',
      returnType: 'ProjectInstructionsReadResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
      ],
    },
    {
      requestCase: 'instructionsWrite',
      swiftName: 'writeProjectInstructions',
      returnType: 'ProjectInstructionsWriteResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'content' },
      ],
    },
    {
      requestCase: 'memoryList',
      swiftName: 'listProjectMemory',
      returnType: '[ProjectMemoryFileSummary]',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'layer' },
        { name: 'includeAccount' },
      ],
    },
    {
      requestCase: 'libraryListTree',
      swiftName: 'listProjectLibraryTree',
      returnType: 'ProjectLibraryTreeResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'type' },
        { name: 'sortBy' },
        { name: 'sortDir' },
        { name: 'includeLinkedContents', defaultExpr: 'true' },
        { name: 'maxDepth', defaultExpr: '6' },
      ],
    },
    {
      requestCase: 'libraryReadFile',
      swiftName: 'readProjectLibraryFile',
      returnType: 'ProjectLibraryReadFileResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'targetPath' },
        { name: 'offset' },
        {
          name: 'maxBytes',
          defaultExpr: 'ProjectsHelpers.defaultLibraryReadChunkBytes',
        },
        { name: 'linkedFolderId' },
      ],
    },
    {
      requestCase: 'libraryCreateFolder',
      swiftName: 'createProjectLibraryFolder',
      returnType: 'ProjectLibraryNode',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'relativePath' },
      ],
    },
    {
      requestCase: 'libraryRemoveEntry',
      swiftName: 'removeProjectLibraryEntry',
      returnType: 'ProjectRemovedResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'targetPath' },
      ],
    },
    {
      requestCase: 'messageNotify',
      swiftName: 'sendProjectP2PNotify',
      returnType: 'ProjectP2PDeliveryReceipt',
      timeoutSeconds: '45',
      params: [
        {
          name: 'fromSlug',
          caseField: 'fromProjectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        {
          name: 'toSlug',
          caseField: 'toProjectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'body' },
      ],
    },
    {
      requestCase: 'messageAsk',
      swiftName: 'sendProjectP2PAsk',
      returnType: 'ProjectP2PDeliveryReceipt',
      timeoutSeconds: '60',
      params: [
        {
          name: 'fromSlug',
          caseField: 'fromProjectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        {
          name: 'toSlug',
          caseField: 'toProjectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'body' },
        { name: 'timeoutMs' },
      ],
    },
    {
      requestCase: 'messageListPendingApprovals',
      swiftName: 'listPendingP2PApprovals',
      returnType: '[ProjectP2PApprovalRequest]',
      params: [{ name: 'slug', caseField: 'projectSlug' }],
    },
    {
      requestCase: 'messageResolveApproval',
      swiftName: 'resolveP2PApproval',
      returnType: 'ProjectP2PResolveApprovalResult',
      timeoutSeconds: '45',
      params: [{ name: 'approvalId' }, { name: 'decision' }],
    },
    {
      requestCase: 'messageListGrants',
      swiftName: 'listP2PGrants',
      returnType: '[ProjectP2PGrant]',
      params: [{ name: 'slug', caseField: 'projectSlug' }],
    },
    {
      requestCase: 'messageRevokeGrant',
      swiftName: 'revokeP2PGrant',
      returnType: 'ProjectRevokedResult',
      params: [
        { name: 'slugA', caseField: 'projectSlugA' },
        { name: 'slugB', caseField: 'projectSlugB' },
      ],
    },
    {
      requestCase: 'routinesList',
      swiftName: 'listProjectRoutines',
      returnType: 'ProjectRoutinesListResult',
      fixedCaseArgs: { includeRecentRuns: 'true' },
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
      ],
    },
    {
      requestCase: 'routinesUpsert',
      swiftName: 'upsertProjectRoutine',
      returnType: 'ProjectRoutine',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'routine' },
      ],
    },
    {
      requestCase: 'routinesDelete',
      swiftName: 'deleteProjectRoutine',
      returnType: 'ProjectDeletedResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'routineId' },
      ],
    },
    {
      requestCase: 'routinesRunNow',
      swiftName: 'runProjectRoutineNow',
      returnType: 'ProjectRoutineRunRecord',
      timeoutSeconds: '60',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'routineId' },
      ],
    },
    {
      requestCase: 'listMessages',
      swiftName: 'listProjectMessages',
      returnType: 'ProjectMessagesPageResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
        { name: 'limit' },
        { name: 'beforeMessageId' },
        { name: 'aroundMessageId' },
      ],
    },
    {
      requestCase: 'sendMessage',
      swiftName: 'sendProjectMessage',
      returnType: 'ProjectSendMessageResult',
      timeoutSeconds: '45',
      waitForReconnect: true,
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
        { name: 'content' },
        { name: 'quoteMessageId' },
        { name: 'attachedOutputs' },
        { name: 'attachments' },
        { name: 'deliveryMode' },
      ],
    },
    {
      requestCase: 'stopTurn',
      swiftName: 'stopProjectTurn',
      returnType: 'ProjectStopTurnResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
      ],
    },
    {
      requestCase: 'promoteQueuedMessage',
      swiftName: 'promoteQueuedProjectMessage',
      returnType: 'ProjectPromoteQueuedResult',
      timeoutSeconds: '45',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
        { name: 'itemId' },
      ],
    },
    {
      requestCase: 'cancelQueuedMessage',
      swiftName: 'cancelQueuedProjectMessage',
      returnType: 'ProjectCancelQueuedResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
        { name: 'itemId' },
      ],
    },
    {
      requestCase: 'listRewindPoints',
      swiftName: 'listProjectRewindPoints',
      returnType: 'ProjectRewindInfo',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
      ],
    },
    {
      requestCase: 'previewRewind',
      swiftName: 'previewProjectRewind',
      returnType: 'HerdrRewindPreview',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
        { name: 'messageId' },
      ],
    },
    {
      requestCase: 'rewindMessage',
      swiftName: 'rewindProjectMessage',
      returnType: 'ProjectRewindResult',
      timeoutSeconds: '45',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'target' },
        { name: 'messageId' },
        { name: 'mode' },
      ],
    },
    {
      requestCase: 'listSubscriptions',
      swiftName: 'listProjectSubscriptions',
      returnType: 'ProjectSubscriptionsListResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'threadId' },
      ],
    },
    {
      requestCase: 'setPresenceView',
      swiftName: 'setProjectPresenceView',
      returnType: 'ProjectPresenceViewResult',
      params: [
        {
          name: 'slug',
          caseField: 'projectSlug',
          swiftType: 'String',
          defaultExpr: null,
        },
        { name: 'view' },
        { name: 'threadId' },
        { name: 'hasMainDraft' },
      ],
    },
  ],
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
