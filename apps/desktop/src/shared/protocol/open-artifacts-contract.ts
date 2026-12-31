/**
 * Zod v4 RPC contract for Open Artifacts (`scope: "openArtifacts"`,
 * `window.vela.openArtifacts`):
 * - Electron-free client/session/catalog/daemon methods have `exposure: 'bridge'`.
 * - Host-local agent installer mutations (`listAgentIntegrations`,
 *   `manageAgentIntegration`) are strictly `exposure: 'local-electron-only'`.
 */

import { z } from 'zod'
import {
  isValidOpenArtifactsThemeAccent,
  OPEN_ARTIFACTS_EXTERNAL_HARNESSES,
  OPEN_ARTIFACTS_HARNESS_NAME,
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
  type OpenArtifactsSessionCaller,
} from '../open-artifacts.ts'
import {
  boundedStringSchema,
  isPlainRecord,
  taggedUnionSchema,
  utf8ByteLength,
} from './common.ts'
import { defineRpcContract } from './contract.ts'
import { OPEN_ARTIFACTS_REQUEST } from './methods.ts'

const MAX_IDENTIFIER_LENGTH = 256
const MAX_WORKSPACE_LENGTH = 1024
const MAX_URL_LENGTH = 2048
const MAX_HASH_LENGTH = 512
const MAX_DESTINATIONS = 8
const MAX_EMBED_INPUT_BYTES = 262_144

const OpenArtifactsNativeHarnessSchema = z.enum(
  [...OPEN_ARTIFACTS_EXTERNAL_HARNESSES, OPEN_ARTIFACTS_HARNESS_NAME],
  { error: 'caller.nativeBinding.harness is not allowlisted' },
)

const OpenArtifactsNativeBindingSchema = z.object(
  {
    harness: OpenArtifactsNativeHarnessSchema,
    sessionId: boundedStringSchema(
      'caller.nativeBinding.sessionId',
      MAX_IDENTIFIER_LENGTH,
    ).refine((val) => val.trim().length > 0, {
      error: 'caller.nativeBinding.sessionId must be non-empty',
    }),
  },
  { error: 'caller.nativeBinding must be an object' },
)

function callerSchema(requireTarget: boolean) {
  const base = z.object(
    {
      session: boundedStringSchema('caller.session', MAX_IDENTIFIER_LENGTH)
        .nullable()
        .optional(),
      workspace: boundedStringSchema('caller.workspace', MAX_WORKSPACE_LENGTH)
        .nullable()
        .optional(),
      nativeBinding: OpenArtifactsNativeBindingSchema.optional(),
    },
    { error: 'caller must be an object' },
  )
  return base.superRefine((caller: OpenArtifactsSessionCaller, ctx) => {
    if (requireTarget && !caller.session && !caller.workspace) {
      ctx.addIssue({
        code: 'custom',
        message: 'caller must specify session or workspace',
      })
    }
  })
}

const OpenArtifactsSessionStatusSchema = z.enum(['idle', 'running'], {
  error: 'status must be "idle" or "running"',
})

const OpenArtifactsThemeSchema = z
  .object(
    {
      scheme: z.enum(['light', 'dark'], {
        error: 'theme.scheme must be "light" or "dark"',
      }),
      accent: z
        .string({ error: 'theme.accent must be a #rrggbb hex color' })
        .refine(isValidOpenArtifactsThemeAccent, {
          error: 'theme.accent must be a #rrggbb hex color',
        })
        .transform((val) => val.toLowerCase())
        .optional(),
    },
    { error: 'theme must be an object' },
  )
  .transform((val) =>
    val.accent !== undefined
      ? { scheme: val.scheme, accent: val.accent }
      : { scheme: val.scheme },
  )

const OpenArtifactsHostCapsSchema = z.object(
  {
    sessions: z
      .boolean({ error: 'command.caps.sessions must be a boolean' })
      .optional(),
    toolbar: z
      .boolean({ error: 'command.caps.toolbar must be a boolean' })
      .optional(),
    artifacts: z
      .boolean({ error: 'command.caps.artifacts must be a boolean' })
      .optional(),
    switcher: z
      .boolean({ error: 'command.caps.switcher must be a boolean' })
      .optional(),
    home: z
      .boolean({ error: 'command.caps.home must be a boolean' })
      .optional(),
    browser: z
      .boolean({ error: 'command.caps.browser must be a boolean' })
      .optional(),
  },
  { error: 'command.caps must be an object' },
)

const OpenArtifactsHostDestinationSchema = z.object({
  id: boundedStringSchema('command.destinations.id', MAX_IDENTIFIER_LENGTH),
  label: boundedStringSchema(
    'command.destinations.label',
    MAX_IDENTIFIER_LENGTH,
  ),
})

const OpenArtifactsHostHelloCommandSchema = z.object({
  openArtifacts: z.literal('host_hello'),
  caps: OpenArtifactsHostCapsSchema,
  agentName: boundedStringSchema(
    'command.agentName',
    MAX_IDENTIFIER_LENGTH,
  ).optional(),
  harness: boundedStringSchema(
    'command.harness',
    MAX_IDENTIFIER_LENGTH,
  ).optional(),
  protocol: z
    .number({ error: 'command.protocol must be a positive integer' })
    .int({ error: 'command.protocol must be a positive integer' })
    .min(1, { error: 'command.protocol must be a positive integer' })
    .max(100, { error: 'command.protocol must be a positive integer' })
    .optional(),
  theme: OpenArtifactsThemeSchema.optional(),
  destinations: z
    .array(OpenArtifactsHostDestinationSchema, {
      error: 'command.destinations must be an array',
    })
    .max(MAX_DESTINATIONS, {
      error: `command.destinations exceeds ${MAX_DESTINATIONS}`,
    })
    .optional(),
  sidebar: z.boolean({ error: 'command.sidebar must be a boolean' }).optional(),
})

const OpenArtifactsGotoCommandSchema = z.object({
  openArtifacts: z.literal('goto'),
  hash: boundedStringSchema('command.hash', MAX_HASH_LENGTH, {
    allowEmpty: true,
  }),
})

const OpenArtifactsEmbedInputCommandSchema = z.object({
  openArtifacts: z.literal('embed_input'),
  input: z.unknown().transform((raw, ctx): unknown => {
    let json: string
    try {
      json = JSON.stringify(raw ?? null)
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'command.input must be JSON-serializable',
      })
      return z.NEVER
    }
    if (utf8ByteLength(json) > MAX_EMBED_INPUT_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `command.input exceeds ${MAX_EMBED_INPUT_BYTES}-byte limit`,
      })
      return z.NEVER
    }
    return JSON.parse(json)
  }),
})

type OpenArtifactsShellCommandParsed =
  | z.infer<typeof OpenArtifactsHostHelloCommandSchema>
  | z.infer<typeof OpenArtifactsGotoCommandSchema>
  | z.infer<typeof OpenArtifactsEmbedInputCommandSchema>

const OpenArtifactsShellCommandSchema =
  taggedUnionSchema<OpenArtifactsShellCommandParsed>({
    getTag: (raw) =>
      isPlainRecord(raw) && typeof raw.openArtifacts === 'string'
        ? raw.openArtifacts
        : null,
    missingError: 'command must be a valid OpenArtifactsShellCommand',
    unsupportedError: (cmd) => `Unsupported shell command: ${cmd}`,
    branches: {
      host_hello: OpenArtifactsHostHelloCommandSchema,
      goto: OpenArtifactsGotoCommandSchema,
      embed_input: OpenArtifactsEmbedInputCommandSchema,
    },
  })

const OpenArtifactsListFilterSchema = z.object(
  {
    session: boundedStringSchema(
      'filter.session',
      MAX_IDENTIFIER_LENGTH,
    ).optional(),
    workspace: boundedStringSchema(
      'filter.workspace',
      MAX_WORKSPACE_LENGTH,
    ).optional(),
  },
  { error: 'filter must be an object' },
)

const OpenArtifactsReconnectOptionsSchema = z.object(
  {
    start: z.boolean({ error: 'options.start must be a boolean' }).optional(),
  },
  { error: 'reconnect options must be an object' },
)

const OpenArtifactsSessionMetaSchema = z.object(
  {
    title: boundedStringSchema('meta.title', MAX_IDENTIFIER_LENGTH).optional(),
    status: OpenArtifactsSessionStatusSchema.optional(),
  },
  { error: 'meta must be an object' },
)

const OpenArtifactsInstallableAgentSchema = z.enum(
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
  { error: 'agent id is not allowlisted' },
)

export const openArtifactsRpcContract = defineRpcContract({
  scope: 'openArtifacts',
  channel: OPEN_ARTIFACTS_REQUEST,
  label: 'Open Artifacts IPC',
  methods: {
    getStatus: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('getStatus') }),
      result: z.unknown(),
    },
    listArtifacts: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('listArtifacts'),
        filter: OpenArtifactsListFilterSchema.optional(),
      }),
      result: z.unknown(),
    },
    view: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('view'),
        url: boundedStringSchema('url', MAX_URL_LENGTH),
      }),
      result: z.unknown(),
    },
    sendShellCommand: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('sendShellCommand'),
        view: boundedStringSchema('view', MAX_IDENTIFIER_LENGTH),
        command: OpenArtifactsShellCommandSchema,
      }),
      result: z.void(),
    },
    getContext: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('getContext'),
        url: boundedStringSchema('url', MAX_URL_LENGTH),
        caller: callerSchema(false).optional(),
      }),
      result: z.unknown(),
    },
    reconnect: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('reconnect'),
        options: OpenArtifactsReconnectOptionsSchema.optional(),
      }),
      result: z.unknown(),
    },
    attachSession: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('attachSession'),
        caller: callerSchema(true),
        meta: OpenArtifactsSessionMetaSchema.optional(),
      }),
      result: z.unknown(),
    },
    detachSession: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('detachSession'),
        caller: callerSchema(true),
      }),
      result: z.void(),
    },
    setSessionStatus: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setSessionStatus'),
        caller: callerSchema(true),
        status: OpenArtifactsSessionStatusSchema,
      }),
      result: z.void(),
    },
    setTheme: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('setTheme'),
        theme: OpenArtifactsThemeSchema,
      }),
      result: z.void(),
    },
    listAgentIntegrations: {
      exposure: 'local-electron-only' as const,
      params: z.object({ method: z.literal('listAgentIntegrations') }),
      result: z.unknown(),
    },
    manageAgentIntegration: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('manageAgentIntegration'),
        id: OpenArtifactsInstallableAgentSchema,
        action: z.enum(['install', 'update', 'uninstall'], {
          error: 'agent action must be install, update, or uninstall',
        }),
      }),
      result: z.unknown(),
    },
  },
})
