/**
 * Canonical Zod input schemas, MCP `tools/list` JSON Schemas, and role-based
 * allowlists for all 25 `vela-project-mcp` (Hearthbot) tools (Projects v3).
 */

import { basename, dirname } from 'node:path'
import { z } from 'zod'
import {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  P2P_MAX_BODY_CHARS,
  P2P_MAX_HOPS,
  PROJECT_DECISION_ID_MAX_CHARS,
  PROJECT_DECISION_MAX_OPTIONS,
  PROJECT_DECISION_MAX_QUESTIONS,
  PROJECT_DECISION_MIN_OPTIONS,
  PROJECT_DECISION_OPTION_KEY_MAX_CHARS,
  PROJECT_DECISION_OPTION_LABEL_MAX_CHARS,
  PROJECT_DECISION_QUESTION_MAX_CHARS,
  PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS,
  type ProjectAttachedOutput,
  type ProjectDecisionPrompt,
  type ProjectEngineId,
  type ProjectMessage,
  type ProjectRepo,
  type ProjectRole,
} from '../../shared/projects.ts'
import { PROTOCOL_CONTROL_CHARS_RE } from '../../shared/protocol/common.ts'
import {
  PRIVATE_FILE_MODE,
  readJsonStrict,
  withFileLock,
  writeJsonAtomic,
} from './atomic-fs.ts'
import { PR_ACTIVITY_EVENT_KINDS } from './event-watcher.ts'
import { assertContainedPath, resolveContainedPath } from './paths.ts'
import {
  VELA_PROJECT_TOOL_DESCRIPTIONS,
  VELA_PROJECT_TOOL_NAMES,
  type VelaProjectToolName,
} from './prompts.ts'

const MAX_TURN_STATE_BYTES = 16 * 1024

export type ProjectSessionTurnState = {
  wakeId: string | null
  closed: boolean
  terminated: boolean
  reason: string | null
  updatedAt: number
}

export type ProjectMcpTurnCloseEvent = {
  projectSlug: string
  threadId: string
  role: ProjectRole
  kind: 'post_message' | 'no_reply_needed'
  target?: 'channel' | string
  reason?:
    | 'nothing_to_add'
    | 'not_for_me'
    | 'asked_to_be_quiet'
    | 'holding_updates'
  message?: ProjectMessage
  lastMessage: boolean
  terminated: boolean
  timestamp: number
}

export type McpCreateThreadRequest = {
  projectSlug: string
  createdByThreadId: string
  title: string
  prompt: string
  quoteMessageId?: string
  repoId?: string
  engine?: ProjectEngineId
  model?: string
  effort?: string
  machine?: string | null
  baseRef?: string
}

export type McpProposeThreadsRequest = {
  projectSlug: string
  createdByThreadId: string
  summary?: string
  quoteMessageId?: string
  proposals: Array<{
    title: string
    description?: string
    prompt?: string
    repoId?: string
    machine?: string | null
    branchName?: string
    baseRef?: string
    engine?: ProjectEngineId
    model?: string
    effort?: string
  }>
}

export type McpResolveThreadRequest = {
  projectSlug: string
  threadId: string
  resolvedByThreadId?: string
  summary?: string
}

export type McpToolCallResult = {
  content: Array<{ type: 'text'; text: string }>
  isError: boolean
  _meta?: { terminateTurn: boolean }
}

export type McpToolDescriptor = {
  name: VelaProjectToolName
  description: string
  inputSchema: Record<string, unknown>
}

const ENGINE_ENUM = z.enum(['claude', 'codex', 'agy', 'pi', 'vela'])

const ATTACHED_OUTPUT_SCHEMA = z
  .object({
    kind: z.enum(['artifact', 'file', 'url']),
    label: z.string().trim().min(1).max(512),
    path_or_url: z.string().trim().min(1).max(4096),
    description: z.string().trim().max(2000).optional(),
  })
  .strict()

const FORBIDDEN_DECISION_IDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const DECISION_OPTION_SCHEMA = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(PROJECT_DECISION_OPTION_KEY_MAX_CHARS)
      .refine(
        (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
        'Control characters are not allowed in decision option key.',
      )
      .describe('Short monospace option key such as "1A" or "1B".'),
    label: z
      .string()
      .trim()
      .min(1)
      .max(PROJECT_DECISION_OPTION_LABEL_MAX_CHARS)
      .refine(
        (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
        'Control characters are not allowed in decision option label.',
      )
      .describe('Concise human-readable option label.'),
    recommended: z
      .boolean()
      .optional()
      .describe('Highlight this option with a subtle (Recommended) badge.'),
  })
  .strict()

const DECISION_PROMPT_SCHEMA = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(PROJECT_DECISION_ID_MAX_CHARS)
      .refine(
        (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
        'Control characters are not allowed in decision id.',
      )
      .refine(
        (v) => !FORBIDDEN_DECISION_IDS.has(v),
        'Reserved property names are not allowed in decision id.',
      )
      .describe('Stable unique decision question identifier (e.g. "1").'),
    question: z
      .string()
      .trim()
      .min(1)
      .max(PROJECT_DECISION_QUESTION_MAX_CHARS)
      .refine(
        (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
        'Control characters are not allowed in decision question.',
      )
      .describe('Concise question shown above the option pills.'),
    options: z
      .array(DECISION_OPTION_SCHEMA)
      .min(PROJECT_DECISION_MIN_OPTIONS)
      .max(PROJECT_DECISION_MAX_OPTIONS),
    multi_select: z
      .boolean()
      .optional()
      .describe('Allow selecting multiple options for this question.'),
  })
  .strict()
  .superRefine((val, ctx) => {
    const seen = new Set<string>()
    for (let i = 0; i < val.options.length; i++) {
      const key = val.options[i]!.key
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['options', i, 'key'],
          message: `Duplicate option key "${key}" in decision "${val.id}"`,
        })
      }
      seen.add(key)
    }
  })

const DECISIONS_ARRAY_SCHEMA = z
  .array(DECISION_PROMPT_SCHEMA)
  .min(1)
  .max(PROJECT_DECISION_MAX_QUESTIONS)
  .superRefine((items, ctx) => {
    const seen = new Set<string>()
    for (let i = 0; i < items.length; i++) {
      const id = items[i]!.id
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'id'],
          message: `Duplicate decision id "${id}"`,
        })
      }
      seen.add(id)
    }
  })
  .describe(
    'Optional structured 80/20 decision cards rendered interactively in channel messages and Overview -> Pending Decisions (channel target only).',
  )

const NO_REPLY_REASON_ENUM = z.enum([
  'nothing_to_add',
  'not_for_me',
  'asked_to_be_quiet',
  'holding_updates',
])

const PR_EVENT_ENUM = z.enum(PR_ACTIVITY_EVENT_KINDS)

const PROPOSAL_ITEM_SCHEMA = z
  .object({
    title: z.string().trim().min(1).max(240),
    description: z
      .string()
      .trim()
      .min(1)
      .max(PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS)
      .optional()
      .describe(
        'Concise one-line plain-text summary shown to the person on the proposal card; keep detailed worker instructions in prompt.',
      ),
    prompt: z.string().trim().min(1).max(32_000).optional(),
    repo_id: z.string().trim().min(1).max(128).optional(),
    machine: z.string().trim().min(1).max(128).nullable().optional(),
    branch_name: z.string().trim().min(1).max(200).optional(),
    base_ref: z.string().trim().min(1).max(200).optional(),
    engine: ENGINE_ENUM.optional(),
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(32).optional(),
  })
  .strict()

export const MCP_TOOL_SCHEMAS = {
  get_project_info: z.object({}).strict(),
  post_message: z
    .object({
      target: z.string().trim().min(1).max(128).optional(),
      content: z.string().trim().min(1).max(64_000),
      last_message: z.boolean().optional(),
      notify: z.boolean().optional(),
      attached_outputs: z.array(ATTACHED_OUTPUT_SCHEMA).max(32).optional(),
      quote_message_id: z.string().trim().min(1).max(128).optional(),
      decisions: DECISIONS_ARRAY_SCHEMA.optional(),
    })
    .strict(),
  no_reply_needed: z
    .object({
      reason: NO_REPLY_REASON_ENUM,
    })
    .strict(),
  create_thread: z
    .object({
      title: z.string().trim().min(1).max(240),
      prompt: z.string().trim().min(1).max(32_000),
      quote_message_id: z.string().trim().min(1).max(128).optional(),
      repo_id: z.string().trim().min(1).max(128).optional(),
      engine: ENGINE_ENUM.optional(),
      model: z.string().trim().min(1).max(128).optional(),
      effort: z.string().trim().min(1).max(32).optional(),
      machine: z.string().trim().min(1).max(128).nullable().optional(),
      base_ref: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
  read_channel_messages: z
    .object({
      limit: z.number().int().min(1).max(500).optional(),
      before_message_id: z.string().trim().min(1).max(128).optional(),
      around_message_id: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  read_thread_messages: z
    .object({
      thread_id: z.string().trim().min(1).max(128).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      before_message_id: z.string().trim().min(1).max(128).optional(),
      around_message_id: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  list_threads: z
    .object({
      include_done: z.boolean().optional(),
    })
    .strict(),
  resolve_thread: z
    .object({
      thread_id: z.string().trim().min(1).max(128),
      summary: z.string().trim().max(4000).optional(),
    })
    .strict(),
  propose_threads: z
    .object({
      summary: z
        .string()
        .trim()
        .max(4000)
        .optional()
        .describe(
          'Short one-line heading summarizing this batch of proposed threads.',
        ),
      quote_message_id: z.string().trim().min(1).max(128).optional(),
      proposals: z.array(PROPOSAL_ITEM_SCHEMA).min(1).max(16),
    })
    .strict(),
  subscribe_pr_activity: z
    .object({
      repo: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe('GitHub "owner/repo" or configured project repo_id'),
      pr_number: z.number().int().positive(),
      events: z.array(PR_EVENT_ENUM).min(1).max(6).optional(),
    })
    .strict(),
  unsubscribe_pr_activity: z
    .object({
      subscription_id: z.string().trim().min(1).max(128),
    })
    .strict(),
  watch_url: z
    .object({
      url: z.string().trim().min(1).max(4096),
      interval_sec: z.number().finite().positive().optional(),
      match_hint: z.string().trim().max(500).optional(),
    })
    .strict(),
  unwatch_url: z
    .object({
      watch_id: z.string().trim().min(1).max(128),
    })
    .strict(),
  memory_list: z
    .object({
      path_prefix: z
        .enum(['/channel_private/', '/channel_private/managed/', '/account/'])
        .optional(),
      include_preview: z.boolean().optional(),
    })
    .strict(),
  memory_read: z
    .object({
      path: z.string().trim().min(1).max(512),
    })
    .strict(),
  memory_write: z
    .object({
      path: z.string().trim().min(1).max(512),
      content: z.string().max(32_000),
      if_version: z.string().trim().min(1).max(64),
    })
    .strict(),
  memory_append: z
    .object({
      path: z.string().trim().min(1).max(512),
      content: z.string().min(1).max(32_000),
      if_version: z.string().trim().min(1).max(64),
    })
    .strict(),
  memory_str_replace: z
    .object({
      path: z.string().trim().min(1).max(512),
      old_str: z.string().min(1).max(32_000),
      new_str: z.string().max(32_000),
      if_version: z.string().trim().min(1).max(64),
    })
    .strict(),
  memory_delete: z
    .object({
      path: z.string().trim().min(1).max(512),
      if_version: z.string().trim().min(1).max(64),
    })
    .strict(),
  library_list: z
    .object({
      type: z
        .enum(['all', 'folders', 'markdown', 'json', 'code', 'image', 'other'])
        .optional(),
      sort_by: z.enum(['name', 'modifiedAt', 'size']).optional(),
      sort_dir: z.enum(['asc', 'desc']).optional(),
      include_linked_contents: z.boolean().optional(),
      max_depth: z.number().int().min(1).max(20).optional(),
    })
    .strict(),
  library_read: z
    .object({
      path: z.string().trim().min(1).max(1024),
      offset: z.number().int().min(0).optional(),
      max_bytes: z
        .number()
        .int()
        .min(LIBRARY_MIN_READ_CHUNK_BYTES)
        .max(LIBRARY_MAX_READ_CHUNK_BYTES)
        .optional(),
      linked_folder_id: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  register_artifact: z
    .object({
      relative_path: z.string().trim().min(1).max(512),
      content: z
        .string()
        .max(4 * 1024 * 1024)
        .optional(),
      description: z.string().trim().min(1).max(2000).optional(),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  message_notify: z
    .object({
      to_project_slug: z.string().trim().min(1).max(128),
      body: z.string().trim().min(1).max(P2P_MAX_BODY_CHARS),
      correlation_id: z.string().trim().min(1).max(128).optional(),
      hop: z.number().int().min(1).max(P2P_MAX_HOPS).optional(),
    })
    .strict(),
  message_ask: z
    .object({
      to_project_slug: z.string().trim().min(1).max(128),
      body: z.string().trim().min(1).max(P2P_MAX_BODY_CHARS),
      correlation_id: z.string().trim().min(1).max(128).optional(),
      hop: z.number().int().min(1).max(P2P_MAX_HOPS).optional(),
      timeout_ms: z.number().int().min(50).max(600_000).optional(),
    })
    .strict(),
  message_reply: z
    .object({
      correlation_id: z.string().trim().min(1).max(128),
      body: z.string().trim().min(1).max(P2P_MAX_BODY_CHARS),
    })
    .strict(),
} as const satisfies Record<VelaProjectToolName, z.ZodType>

const COORDINATOR_ONLY_MCP_TOOLS: ReadonlySet<VelaProjectToolName> =
  new Set<VelaProjectToolName>([
    'create_thread',
    'propose_threads',
    'resolve_thread',
    'message_notify',
    'message_ask',
    'message_reply',
  ])

const THREAD_ONLY_MCP_TOOLS: ReadonlySet<VelaProjectToolName> =
  new Set<VelaProjectToolName>([
    'subscribe_pr_activity',
    'unsubscribe_pr_activity',
    'watch_url',
    'unwatch_url',
  ])

const VALID_MCP_TOOL_NAMES: ReadonlySet<string> = new Set<string>(
  VELA_PROJECT_TOOL_NAMES,
)

export function isVelaProjectToolName(
  value: string,
): value is VelaProjectToolName {
  return VALID_MCP_TOOL_NAMES.has(value)
}

export function isMcpToolAllowedForRole(
  role: ProjectRole,
  toolName: VelaProjectToolName,
): boolean {
  if (role === 'main') return !THREAD_ONLY_MCP_TOOLS.has(toolName)
  if (role === 'thread') return !COORDINATOR_ONLY_MCP_TOOLS.has(toolName)
  return false
}

function zodToMcpJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>
  const { $schema: _omitted, ...rest } = raw
  return rest
}

const CACHED_DESCRIPTORS: ReadonlyMap<VelaProjectToolName, McpToolDescriptor> =
  new Map(
    VELA_PROJECT_TOOL_NAMES.map((name) => [
      name,
      {
        name,
        description: VELA_PROJECT_TOOL_DESCRIPTIONS[name],
        inputSchema: zodToMcpJsonSchema(MCP_TOOL_SCHEMAS[name]),
      },
    ]),
  )

/** Returns role-filtered MCP `tools/list` descriptors with stable cached JSON Schemas. */
export function listMcpToolsForRole(role: ProjectRole): McpToolDescriptor[] {
  const out: McpToolDescriptor[] = []
  for (const name of VELA_PROJECT_TOOL_NAMES) {
    if (!isMcpToolAllowedForRole(role, name)) continue
    out.push(CACHED_DESCRIPTORS.get(name)!)
  }
  return out
}

/** Validates raw tool arguments strictly against the canonical Zod schema. */
export function parseMcpToolArgs<K extends VelaProjectToolName>(
  toolName: K,
  rawArgs: unknown,
): z.infer<(typeof MCP_TOOL_SCHEMAS)[K]> {
  const schema = MCP_TOOL_SCHEMAS[toolName]
  const normalized = rawArgs === undefined ? {} : rawArgs
  const parsed = schema.safeParse(normalized)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : ''
    throw new TypeError(
      `Invalid arguments for "${toolName}": ${path}${issue?.message ?? parsed.error.message}`,
    )
  }
  return parsed.data as z.infer<(typeof MCP_TOOL_SCHEMAS)[K]>
}

function validateTurnState(
  raw: unknown,
  filePath: string,
): ProjectSessionTurnState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid turn-state file ${filePath}: expected object.`)
  }
  const r = raw as Record<string, unknown>
  if (
    (r.wakeId !== null && typeof r.wakeId !== 'string') ||
    typeof r.closed !== 'boolean' ||
    typeof r.terminated !== 'boolean' ||
    (r.reason !== null && typeof r.reason !== 'string') ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    throw new Error(`Invalid turn-state schema in ${filePath}.`)
  }
  return {
    wakeId: r.wakeId,
    closed: r.closed,
    terminated: r.terminated,
    reason: r.reason,
    updatedAt: r.updatedAt,
  }
}

export async function readProjectTurnState(
  filePath: string,
  rootBoundary: string,
): Promise<ProjectSessionTurnState | null> {
  return await readJsonStrict(filePath, validateTurnState, {
    rootBoundary,
    maxBytes: MAX_TURN_STATE_BYTES,
  })
}

export async function writeProjectTurnState(
  filePath: string,
  rootBoundary: string,
  state: ProjectSessionTurnState,
): Promise<void> {
  await writeJsonAtomic(filePath, state, {
    rootBoundary,
    mode: PRIVATE_FILE_MODE,
  })
}

/**
 * Serializes read-modify-write on per-session `turn-state.json` under a
 * contained `.turn-state.lock` file and fails loudly on symlink/corrupt files.
 */
export async function mutateProjectTurnState(
  filePath: string,
  rootBoundary: string,
  transform: (
    existing: ProjectSessionTurnState | null,
  ) => ProjectSessionTurnState | null,
): Promise<void> {
  const safeFile = assertContainedPath(rootBoundary, filePath)
  const lockFile = assertContainedPath(
    rootBoundary,
    resolveContainedPath(dirname(safeFile), `.${basename(safeFile)}.lock`),
  )
  await withFileLock(
    lockFile,
    async () => {
      const existing = await readProjectTurnState(safeFile, rootBoundary)
      const next = transform(existing)
      if (next !== null) {
        await writeProjectTurnState(safeFile, rootBoundary, next)
      }
    },
    { rootBoundary },
  )
}

const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

/**
 * Resolves `subscribe_pr_activity`'s `repo` parameter (`"owner/repo"` or
 * configured project `repo_id`) into a GitHub `"owner/repo"` slug.
 */
export async function resolveSubscribePrRepo(params: {
  projectSlug: string
  repoOrId: string
  projectRepos?: readonly ProjectRepo[]
  resolvePrRepo?: (projectSlug: string, repoOrId: string) => Promise<string>
}): Promise<string> {
  const trimmed = params.repoOrId.trim()
  if (GITHUB_REPO_RE.test(trimmed)) return trimmed
  if (params.resolvePrRepo) {
    return await params.resolvePrRepo(params.projectSlug, trimmed)
  }
  const matched = params.projectRepos?.find((r) => r.id === trimmed)
  if (matched?.label && GITHUB_REPO_RE.test(matched.label.trim())) {
    return matched.label.trim()
  }
  if (matched) {
    throw new Error(
      `Repository id "${trimmed}" in project "${params.projectSlug}" has no GitHub "owner/repo" mapping; pass "owner/repo" explicitly.`,
    )
  }
  return trimmed
}

export function toAttachedOutputs(
  raw:
    | ReadonlyArray<{
        kind: 'artifact' | 'file' | 'url'
        label: string
        path_or_url: string
        description?: string
      }>
    | undefined,
): ProjectAttachedOutput[] | undefined {
  if (!raw || raw.length === 0) return undefined
  return raw.map((item) => ({
    kind: item.kind,
    label: item.label,
    pathOrUrl: item.path_or_url,
    ...(item.description ? { description: item.description } : {}),
  }))
}

export function toProjectDecisions(
  raw:
    | ReadonlyArray<{
        id: string
        question: string
        options: ReadonlyArray<{
          key: string
          label: string
          recommended?: boolean
        }>
        multi_select?: boolean
      }>
    | undefined,
): ProjectDecisionPrompt[] | undefined {
  if (!raw || raw.length === 0) return undefined
  return raw.map((item) => ({
    id: item.id,
    question: item.question,
    options: item.options.map((opt) => ({
      key: opt.key,
      label: opt.label,
      ...(opt.recommended !== undefined
        ? { recommended: opt.recommended }
        : {}),
    })),
    ...(item.multi_select !== undefined
      ? { multiSelect: item.multi_select }
      : {}),
  }))
}
