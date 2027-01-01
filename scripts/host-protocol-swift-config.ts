/**
 * Pure Swift-only codegen exceptions used by `scripts/generate-host-protocol.ts`
 * and `scripts/host-protocol-rpc-codegen.ts`:
 * - `SWIFT_KEYWORDS`: grammar keywords requiring backtick escaping;
 * - `ENUM_CASE_OVERRIDES`: legacy Swift enum case names that cannot be derived
 *   mechanically from wire strings (single-letter git codes, prefix stripping, acronyms);
 * - `STRUCT_INIT_DEFAULTS`: Swift ergonomic convenience default values for generated `init(...)`.
 *
 * All Int64 timestamp types, union case names, field overrides, Swift exclusions,
 * and `BridgeRPCClientHost` method bindings are auto-derived directly from
 * self-describing Zod v4 metadata on `HOST_PROTOCOL_CONTRACTS`.
 */

export const ENUM_CASE_OVERRIDES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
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
}

export const STRUCT_INIT_DEFAULTS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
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
