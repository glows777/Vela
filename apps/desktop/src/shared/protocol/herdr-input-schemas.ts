/**
 * Zod v4 input & control-frame schemas for Herdr IPC requests.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { isValidGitRef, PROTOCOL_CONTROL_CHARS_RE } from './common.ts'

export const MAX_TERMINAL_LENGTH = 256
export const MAX_STREAM_ID_LENGTH = 128
export const MAX_LABEL_COUNT = 64
export const MAX_LABEL_KEY_LENGTH = 256
export const MAX_LABEL_VALUE_LENGTH = 16 * 1024
export const MAX_TEXT_LENGTH = 1024 * 1024
export const MAX_KEYS_COUNT = 1024
export const MAX_KEY_LENGTH = 64
const MAX_ARGV_COUNT = 256
const MAX_HISTORY_LINES = 1_000_000
export const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024
const MAX_MUTED_ENTRIES = 500
const MAX_MUTED_ENTRY_LENGTH = 512
const MAX_MACHINE_NAME_LENGTH = 64
const MAX_TARGET_LENGTH = 256
const MAX_VIA_LENGTH = 1024
const MAX_SESSION_LENGTH = 128
const MAX_SPACE_NAME_LENGTH = 1024
const SIDE_CHAT_MAX_QUESTION_CHARS = 4_000
const HERDR_MAX_PUT_BYTES = 8 * 1024 * 1024
export const MAX_PUT_BASE64_LENGTH =
  Math.ceil(HERDR_MAX_PUT_BYTES / 3) * 4 + 1024

const MACHINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls in strict tokens/identifiers
export const PROTOCOL_C0_C1_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls and whitespace in model/effort/mode tokens
const UNSAFE_TOKEN_RE = /[\s\x00-\x1f\x7f-\x9f]/

export function boundedString(name: string, maxLen: number) {
  return z
    .string({ error: `${name} must be a string` })
    .superRefine((val, ctx) => {
      if (val.length > maxLen) {
        ctx.addIssue({
          code: 'custom',
          message: `${name} exceeds ${maxLen} characters`,
        })
      }
    })
}

export function identifierString(
  name: string,
  maxLen: number,
  controlRe = PROTOCOL_CONTROL_CHARS_RE,
) {
  return boundedString(name, maxLen).superRefine((val, ctx) => {
    if (val.length === 0 || controlRe.test(val)) {
      ctx.addIssue({
        code: 'custom',
        message: `${name} must be a non-empty valid identifier`,
      })
    }
  })
}

function intRange(name: string, min: number, max: number) {
  const msg = `${name} must be an integer in [${min}, ${max}]`
  return z
    .number({ error: msg })
    .int({ error: msg })
    .min(min, { error: msg })
    .max(max, { error: msg })
}

export function optionalTimeoutSchema() {
  return z
    .number({ error: 'timeout must be a non-negative finite number' })
    .finite({ error: 'timeout must be a non-negative finite number' })
    .min(0, { error: 'timeout must be a non-negative finite number' })
    .optional()
}

export function stringRecordSchema(
  name: string,
  maxKeys: number,
  maxKeyLen: number,
  maxValLen: number,
) {
  return z
    .record(z.string(), z.unknown(), { error: `${name} must be an object` })
    .superRefine((obj, ctx) => {
      const entries = Object.entries(obj)
      if (entries.length > maxKeys) {
        ctx.addIssue({
          code: 'custom',
          message: `${name} exceeds ${maxKeys} entries`,
        })
        return
      }
      for (const [k, v] of entries) {
        if (
          k.length === 0 ||
          k.length > maxKeyLen ||
          PROTOCOL_CONTROL_CHARS_RE.test(k)
        ) {
          ctx.addIssue({ code: 'custom', message: `Invalid key in ${name}` })
          return
        }
        if (typeof v !== 'string') {
          ctx.addIssue({
            code: 'custom',
            message: `${name}.${k} must be a string`,
          })
          return
        }
        if (v.length > maxValLen) {
          ctx.addIssue({
            code: 'custom',
            message: `${name}.${k} exceeds ${maxValLen} characters`,
          })
          return
        }
      }
    }) as z.ZodType<Record<string, string>>
}

function validateAddressValue(address: string): boolean {
  return (
    address.length > 0 &&
    address.length <= MAX_TERMINAL_LENGTH &&
    !PROTOCOL_CONTROL_CHARS_RE.test(address) &&
    !address.startsWith('-')
  )
}

export const terminalSchema = identifierString('terminal', MAX_TERMINAL_LENGTH)

export const validatedAddressSchema = z
  .string({ error: 'Herdr terminal address must be a string' })
  .superRefine((val, ctx) => {
    if (!validateAddressValue(val)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid Herdr terminal address',
      })
    }
  })

export function safeGitRefSchema(field: string) {
  return boundedString(field, 256).superRefine((raw, ctx) => {
    if (!raw.trim()) {
      ctx.addIssue({ code: 'custom', message: `${field} must not be empty` })
      return
    }
    if (!isValidGitRef(raw)) {
      ctx.addIssue({
        code: 'custom',
        message: `${field} is not a valid Git ref`,
      })
    }
  })
}

export const HerdrRunInputSchema = z
  .object({
    argv: z
      .array(boundedString('argv', MAX_LABEL_VALUE_LENGTH), {
        error: 'argv must be an array of strings',
      })
      .max(MAX_ARGV_COUNT, { error: 'argv must be an array of strings' })
      .optional(),
    line: boundedString('line', MAX_TEXT_LENGTH).optional(),
    cwd: boundedString('cwd', 4096).optional(),
    env: stringRecordSchema('env', 128, 256, 32 * 1024).optional(),
    labels: stringRecordSchema(
      'labels',
      MAX_LABEL_COUNT,
      MAX_LABEL_KEY_LENGTH,
      MAX_LABEL_VALUE_LENGTH,
    ).optional(),
    name: boundedString('name', 256).optional(),
    on: boundedString('on', 256).optional(),
    parent: boundedString('parent', MAX_TERMINAL_LENGTH).optional(),
    keep: z.boolean({ error: 'keep must be a boolean' }).optional(),
    outliveParent: z
      .boolean({ error: 'outliveParent must be a boolean' })
      .optional(),
    noNotify: z.boolean({ error: 'noNotify must be a boolean' }).optional(),
    rm: z.boolean({ error: 'rm must be a boolean' }).optional(),
    size: z
      .object(
        {
          cols: intRange('size.cols', 1, 65_535),
          rows: intRange('size.rows', 1, 65_535),
        },
        { error: 'size must be an object' },
      )
      .meta({ id: 'HerdrTerminalSize' })
      .optional(),
    spaceId: boundedString('spaceId', 256).optional(),
    bypassPermissions: z
      .boolean({ error: 'bypassPermissions must be a boolean' })
      .optional(),
    injectHostContext: z
      .boolean({ error: 'injectHostContext must be a boolean' })
      .optional(),
    worktree: z.boolean({ error: 'worktree must be a boolean' }).optional(),
    worktreeBaseRef: safeGitRefSchema('worktreeBaseRef').optional(),
    background: z.boolean({ error: 'background must be a boolean' }).optional(),
  })
  .meta({ id: 'HerdrRunInput' })

export const HerdrLaunchAgentIntentSchema = z
  .object({
    agent: identifierString('agent', 256),
    machine: boundedString('machine', 256)
      .superRefine((val, ctx) => {
        if (PROTOCOL_CONTROL_CHARS_RE.test(val)) {
          ctx.addIssue({
            code: 'custom',
            message: 'machine contains invalid control characters',
          })
        }
      })
      .nullable()
      .optional(),
    folder: boundedString('folder', 4096)
      .superRefine((val, ctx) => {
        if (PROTOCOL_CONTROL_CHARS_RE.test(val)) {
          ctx.addIssue({
            code: 'custom',
            message: 'folder contains invalid control characters',
          })
        }
      })
      .optional(),
    name: boundedString('name', 256)
      .superRefine((val, ctx) => {
        if (PROTOCOL_CONTROL_CHARS_RE.test(val)) {
          ctx.addIssue({
            code: 'custom',
            message: 'name contains invalid control characters',
          })
        }
      })
      .optional(),
    firstMessage: boundedString('firstMessage', MAX_TEXT_LENGTH).optional(),
    spaceId: boundedString('spaceId', 256)
      .superRefine((val, ctx) => {
        if (PROTOCOL_CONTROL_CHARS_RE.test(val)) {
          ctx.addIssue({
            code: 'custom',
            message: 'spaceId contains invalid control characters',
          })
        }
      })
      .optional(),
    bypassPermissions: z
      .boolean({ error: 'bypassPermissions must be a boolean' })
      .optional(),
    injectHostContext: z
      .boolean({ error: 'injectHostContext must be a boolean' })
      .optional(),
    worktree: z.boolean({ error: 'worktree must be a boolean' }).optional(),
    worktreeBaseRef: safeGitRefSchema('worktreeBaseRef').optional(),
  })
  .meta({ id: 'HerdrLaunchAgentIntent' })

export const HerdrSendOptionsSchema = z
  .object({
    force: z.boolean({ error: 'force must be a boolean' }).optional(),
    if: z
      .enum(['idle', 'working'], {
        error: "opts.if must be 'idle' or 'working'",
      })
      .optional(),
    wait: z.boolean({ error: 'wait must be a boolean' }).optional(),
    timeout: optionalTimeoutSchema(),
  })
  .meta({ id: 'HerdrSendOptions' })

export const HerdrAttachOptionsSchema = z
  .object({
    terminal: terminalSchema,
    cols: intRange('cols', 0, 65_535),
    rows: intRange('rows', 0, 65_535),
    observe: z.boolean({ error: 'observe must be a boolean' }).optional(),
    resizeNotifications: z
      .boolean({ error: 'resizeNotifications must be a boolean' })
      .optional(),
    history: intRange('history', 0, MAX_HISTORY_LINES).optional(),
    resumed: z.boolean({ error: 'resumed must be a boolean' }).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.cols === 0) !== (value.rows === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: [value.cols === 0 ? 'cols' : 'rows'],
        message:
          'cols and rows must both be 0 (preserve size) or each must be an integer in [1, 65535]',
      })
    }
  })
  .meta({ id: 'HerdrAttachOptions' })

export const putNameSchema = identifierString('name', 256).superRefine(
  (name, ctx) => {
    if (
      name.includes('/') ||
      name.includes('\\') ||
      name === '.' ||
      name === '..'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'put name must be a plain filename',
      })
    }
  },
)

export const HerdrResolveApprovalInputSchema = z
  .object({
    terminal: terminalSchema,
    expectedForegroundPid: z
      .number({
        error: 'expectedForegroundPid must be null or a positive integer',
      })
      .int({
        error: 'expectedForegroundPid must be null or a positive integer',
      })
      .min(1, {
        error: 'expectedForegroundPid must be null or a positive integer',
      })
      .refine((n) => Number.isSafeInteger(n), {
        error: 'expectedForegroundPid must be null or a positive integer',
      })
      .nullable(),
    expectedTurn: z
      .number({ error: 'expectedTurn must be a non-negative integer' })
      .int({ error: 'expectedTurn must be a non-negative integer' })
      .min(0, { error: 'expectedTurn must be a non-negative integer' })
      .refine((n) => Number.isSafeInteger(n), {
        error: 'expectedTurn must be a non-negative integer',
      }),
    expectedPromptKey: boundedString('expectedPromptKey', 32_768).optional(),
    allowUnreported: z
      .boolean({ error: 'allowUnreported must be a boolean' })
      .optional(),
    action: z
      .discriminatedUnion(
        'kind',
        [
          z.object({
            kind: z.literal('keys'),
            keys: z
              .array(identifierString('action.keys', MAX_KEY_LENGTH), {
                error: 'action.keys must be a non-empty array of key names',
              })
              .min(1, {
                error: 'action.keys must be a non-empty array of key names',
              })
              .max(MAX_KEYS_COUNT, {
                error: 'action.keys must be a non-empty array of key names',
              }),
          }),
          z.object({
            kind: z.literal('text'),
            text: boundedString('action.text', MAX_TEXT_LENGTH),
          }),
          z.object({
            kind: z.literal('select'),
            optionIndex: intRange('action.optionIndex', 0, 500),
          }),
          z.object({
            kind: z.literal('toggle'),
            optionIndex: intRange('action.optionIndex', 0, 500),
          }),
          z.object({
            kind: z.literal('inline-text'),
            optionIndex: intRange('action.optionIndex', 0, 500),
            text: boundedString('action.text', MAX_TEXT_LENGTH),
          }),
          z.object({
            kind: z.literal('cycle'),
            optionIndex: intRange('action.optionIndex', 0, 500),
            direction: z.enum(['left', 'right'], {
              error: "action.direction must be 'left' or 'right'",
            }),
          }),
          z.object({
            kind: z.literal('scroll'),
            delta: intRange('action.delta', -500, 500),
            expectedMoreAbove: intRange(
              'action.expectedMoreAbove',
              0,
              500,
            ).optional(),
          }),
          z.object({
            kind: z.literal('submit'),
          }),
          z.object({
            kind: z.literal('cancel'),
          }),
        ],
        {
          error:
            "action.kind must be 'keys', 'text', 'select', 'toggle', 'inline-text', 'cycle', 'scroll', 'submit', or 'cancel'",
        },
      )
      .meta({ id: 'HerdrApprovalAction' }),
  })
  .meta({ id: 'HerdrResolveApprovalInput' })

function mutedListSchema(field: string, validateAddress = false) {
  return z
    .array(identifierString(field, MAX_MUTED_ENTRY_LENGTH), {
      error: `${field} must be an array of strings`,
    })
    .max(MAX_MUTED_ENTRIES, {
      error: `${field} exceeds ${MAX_MUTED_ENTRIES} entries`,
    })
    .transform((items, ctx) => {
      const out: string[] = []
      const seen = new Set<string>()
      for (let i = 0; i < items.length; i++) {
        const trimmed = items[i]!.trim()
        if (!trimmed) {
          ctx.addIssue({
            code: 'custom',
            message: `${field}[${i}] must not be empty`,
          })
          return z.NEVER
        }
        if (validateAddress && !validateAddressValue(trimmed)) {
          ctx.addIssue({
            code: 'custom',
            message: 'Invalid Herdr terminal address',
          })
          return z.NEVER
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed)
          out.push(trimmed)
        }
      }
      return out
    })
    .optional()
}

export const HerdrSettingsPatchSchema = z
  .object({
    suppressWhenHerdrFrontmost: z
      .boolean({ error: 'suppressWhenHerdrFrontmost must be a boolean' })
      .optional(),
    bypassPermissionsByDefault: z
      .boolean({ error: 'bypassPermissionsByDefault must be a boolean' })
      .optional(),
    injectHostContext: z
      .boolean({ error: 'injectHostContext must be a boolean' })
      .optional(),
    notifyOnTurnComplete: z
      .boolean({ error: 'notifyOnTurnComplete must be a boolean' })
      .optional(),
    autoSleepMinutes: intRange('autoSleepMinutes', 0, 1440).optional(),
    autoRetryTransport: z
      .boolean({ error: 'autoRetryTransport must be a boolean' })
      .optional(),
    defaultAgent: boundedString('defaultAgent', 128).nullable().optional(),
    mutedTerminals: mutedListSchema('mutedTerminals', true),
    mutedSpaces: mutedListSchema('mutedSpaces', false),
  })
  .meta({ id: 'HerdrSettingsPatch' })

export const HerdrSideChatAskInputSchema = z
  .object({
    terminal: terminalSchema,
    question: boundedString(
      'question',
      SIDE_CHAT_MAX_QUESTION_CHARS * 2,
    ).transform((raw, ctx) => {
      const trimmed = raw.trim()
      if (
        trimmed.length === 0 ||
        trimmed.length > SIDE_CHAT_MAX_QUESTION_CHARS
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `question must be 1..${SIDE_CHAT_MAX_QUESTION_CHARS} characters`,
        })
        return z.NEVER
      }
      return trimmed
    }),
    requestId: identifierString('requestId', MAX_STREAM_ID_LENGTH),
    thread: identifierString('thread', MAX_STREAM_ID_LENGTH).optional(),
  })
  .meta({ id: 'HerdrSideChatAskInput' })

export const HerdrSideChatCancelInputSchema = z
  .object({
    requestId: identifierString('requestId', MAX_STREAM_ID_LENGTH),
  })
  .meta({ id: 'HerdrSideChatCancelInput' })

export const HerdrSideChatCloseInputSchema = z
  .object({
    thread: identifierString('thread', MAX_STREAM_ID_LENGTH),
  })
  .meta({ id: 'HerdrSideChatCloseInput' })

export function machineNameSchema(field = 'machine') {
  return z
    .string({ error: `${field} must be a string` })
    .transform((raw, ctx) => {
      const trimmed = raw.trim()
      if (trimmed.length === 0) {
        ctx.addIssue({ code: 'custom', message: `${field} must not be empty` })
        return z.NEVER
      }
      if (trimmed.length > MAX_MACHINE_NAME_LENGTH) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} exceeds ${MAX_MACHINE_NAME_LENGTH} characters`,
        })
        return z.NEVER
      }
      if (PROTOCOL_CONTROL_CHARS_RE.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} contains invalid control characters`,
        })
        return z.NEVER
      }
      if (!MACHINE_NAME_RE.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must start with a letter or digit and use only letters, digits, '.', '-', or '_'`,
        })
        return z.NEVER
      }
      return trimmed
    })
}

function optionalTrimmedString(name: string, maxLen: number) {
  return z
    .unknown()
    .transform((raw, ctx): string | undefined => {
      if (raw === undefined) return undefined
      if (typeof raw !== 'string') {
        ctx.addIssue({ code: 'custom', message: `${name} must be a string` })
        return z.NEVER
      }
      const trimmed = raw.trim()
      if (!trimmed) return undefined
      if (trimmed.length > maxLen) {
        ctx.addIssue({
          code: 'custom',
          message: `${name} exceeds ${maxLen} characters`,
        })
        return z.NEVER
      }
      if (PROTOCOL_CONTROL_CHARS_RE.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `${name} contains invalid control characters`,
        })
        return z.NEVER
      }
      return trimmed
    })
    .optional()
}

export const HerdrMachineAddInputSchema = z
  .object({
    target: optionalTrimmedString('target', MAX_TARGET_LENGTH),
    via: optionalTrimmedString('via', MAX_VIA_LENGTH),
    name: optionalTrimmedString('name', MAX_MACHINE_NAME_LENGTH),
    session: optionalTrimmedString('session', MAX_SESSION_LENGTH),
    temporary: z.boolean({ error: 'temporary must be a boolean' }).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.target && !val.via) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide either an SSH target or a --via command',
      })
      return
    }
    if (val.target && val.via) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide either target or via, not both',
      })
      return
    }
    if (val.target?.startsWith('-')) {
      ctx.addIssue({
        code: 'custom',
        message: 'SSH target must not start with "-"',
      })
      return
    }
    if (val.name !== undefined && !MACHINE_NAME_RE.test(val.name)) {
      ctx.addIssue({
        code: 'custom',
        message:
          "name must start with a letter or digit and use only letters, digits, '.', '-', or '_'",
      })
      return
    }
    if (val.via && !val.name) {
      ctx.addIssue({
        code: 'custom',
        message: 'A machine name is required when using a --via command',
      })
      return
    }
    if (val.session?.startsWith('-')) {
      ctx.addIssue({
        code: 'custom',
        message: 'session must not start with "-"',
      })
    }
  })
  .meta({ id: 'HerdrMachineAddInput' })

export const HerdrMachineRenameInputSchema = z
  .object({
    machine: machineNameSchema('machine'),
    newName: machineNameSchema('newName'),
  })
  .superRefine((val, ctx) => {
    if (val.machine === val.newName) {
      ctx.addIssue({
        code: 'custom',
        message: 'New machine name must differ from the current name',
      })
    }
  })
  .meta({ id: 'HerdrMachineRenameInput' })

export const HerdrSpaceRenameInputSchema = z
  .object({
    spaceId: z
      .string({ error: 'Invalid Herdr space ID' })
      .transform((raw, ctx) => {
        const trimmed = raw.trim()
        if (
          trimmed.length === 0 ||
          trimmed.length > MAX_TERMINAL_LENGTH ||
          PROTOCOL_CONTROL_CHARS_RE.test(trimmed) ||
          trimmed.startsWith('-') ||
          trimmed.startsWith('folder:')
        ) {
          ctx.addIssue({ code: 'custom', message: 'Invalid Herdr space ID' })
          return z.NEVER
        }
        return trimmed
      }),
    name: boundedString('name', MAX_SPACE_NAME_LENGTH),
  })
  .meta({ id: 'HerdrSpaceRenameInput' })

function safeTokenString(name: string, maxLen: number) {
  return boundedString(name, maxLen).superRefine((val, ctx) => {
    if (val.length === 0 || UNSAFE_TOKEN_RE.test(val)) {
      ctx.addIssue({
        code: 'custom',
        message: `${name} must be a non-empty token without spaces or control characters`,
      })
    }
  })
}

export const HerdrModelChangeSchema = z
  .discriminatedUnion(
    'kind',
    [
      z.object({
        kind: z.literal('model'),
        model: safeTokenString('change.model', 256),
      }),
      z.object({
        kind: z.literal('effort'),
        effort: safeTokenString('change.effort', 64),
      }),
      z.object({
        kind: z.literal('mode'),
        mode: safeTokenString('change.mode', 64),
      }),
    ],
    { error: "change.kind must be 'model', 'effort', or 'mode'" },
  )
  .meta({ id: 'HerdrModelChange' })

export const HerdrModelChangeInputSchema = z
  .object({
    terminal: identifierString(
      'terminal',
      MAX_TERMINAL_LENGTH,
      PROTOCOL_C0_C1_CONTROL_CHARS_RE,
    ),
    binding: identifierString(
      'binding',
      MAX_TERMINAL_LENGTH,
      PROTOCOL_C0_C1_CONTROL_CHARS_RE,
    ),
    change: HerdrModelChangeSchema,
  })
  .meta({ id: 'HerdrModelChangeInput' })
