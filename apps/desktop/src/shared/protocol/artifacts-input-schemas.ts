/**
 * Structured Zod v4 input schemas for Desktop Artifacts IPC methods
 * (`artifacts-contract.ts`), keeping the contract hub concise and electron/Node-free.
 */

import { z } from 'zod'
import {
  ARTIFACT_INLINE_LANGUAGES,
  ARTIFACT_MAX_BYTES,
  isAllowedArtifactMime,
  isValidArtifactToken,
  resolveInlineBinaryArtifactKind,
} from '../artifact-mime.ts'
import {
  boundedStringSchema,
  identifierSchema,
  isPlainRecord,
  PROTOCOL_CONTROL_CHARS_RE,
  relativePathSchema,
  taggedUnionSchema,
  utf8ByteLength,
} from './common.ts'
import { WorkspaceInspectorTargetSchema } from './workspace-contract.ts'

const MAX_TITLE_LENGTH = 256
const MAX_BLOCK_INDEX = 10_000
const MAX_INLINE_ASSETS = 64
const MAX_MCP_POPOUT_JSON_BYTES = 2 * 1024 * 1024
const MAX_POPOUT_URL_LENGTH = 2048
const MAX_BASE64_CHARS = Math.ceil((ARTIFACT_MAX_BYTES * 4) / 3) + 4
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

export const artifactTokenSchema = z
  .string({ error: 'token must be a 32-character lowercase hex string' })
  .refine(isValidArtifactToken, {
    error: 'token must be a 32-character lowercase hex string',
  })

export const optionalTitleSchema = boundedStringSchema(
  'title',
  MAX_TITLE_LENGTH,
  { allowEmpty: true },
).optional()

function allowedMimeSchema(errorMessage: string) {
  return z
    .string({ error: errorMessage })
    .superRefine((val, ctx) => {
      if (!isAllowedArtifactMime(val)) {
        ctx.addIssue({
          code: 'custom',
          message: 'mime must be an allowed artifact MIME type',
        })
      }
    })
    .transform((val) => val.trim())
}

const optionalMimeSchema = allowedMimeSchema(
  'mime must be an allowed artifact MIME type',
).optional()

function inlineContentSchema(label: string) {
  return z
    .string({ error: `${label} must be a string` })
    .superRefine((val, ctx) => {
      const byteLength = utf8ByteLength(val)
      if (byteLength > ARTIFACT_MAX_BYTES) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} of ${byteLength} bytes exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
        })
      }
    })
}

function isPngBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
}

export function decodeStrictBase64(value: string, label: string): Uint8Array {
  if (value.length === 0) {
    throw new RangeError(`${label} must not be empty`)
  }
  if (value.length > MAX_BASE64_CHARS) {
    throw new RangeError(`${label} exceeds ${ARTIFACT_MAX_BYTES}-byte limit`)
  }
  if (value.length % 4 !== 0 || !STRICT_BASE64_RE.test(value)) {
    throw new TypeError(`${label} is not valid base64`)
  }
  let binary: string
  try {
    binary = atob(value)
  } catch {
    throw new TypeError(`${label} is not valid base64`)
  }
  if (binary.length === 0) {
    throw new RangeError(`${label} must not be empty`)
  }
  if (binary.length > ARTIFACT_MAX_BYTES) {
    throw new RangeError(
      `${label} of ${binary.length} bytes exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
    )
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function strictBase64Schema(label: string, options?: { requirePng?: boolean }) {
  return z
    .string({ error: `${label} must be a base64 string` })
    .superRefine((val, ctx) => {
      let bytes: Uint8Array
      try {
        bytes = decodeStrictBase64(val, label)
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (options?.requirePng && !isPngBytes(bytes)) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must contain valid PNG image data`,
        })
      }
    })
}

const assetPathSchema = relativePathSchema('asset path')

const optionalAssetsSchema = z
  .unknown()
  .transform((raw, ctx): Record<string, string> | undefined => {
    if (raw === undefined) return undefined
    if (!isPlainRecord(raw)) {
      ctx.addIssue({
        code: 'custom',
        message: 'assets must be a plain object mapping path to text',
      })
      return z.NEVER
    }
    const entries = Object.entries(raw)
    if (entries.length > MAX_INLINE_ASSETS) {
      ctx.addIssue({
        code: 'custom',
        message: `assets cannot exceed ${MAX_INLINE_ASSETS} files`,
      })
      return z.NEVER
    }
    const normalized: Record<string, string> = {}
    for (const [rawPath, content] of entries) {
      const pathParsed = assetPathSchema.safeParse(rawPath)
      if (!pathParsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: pathParsed.error.issues[0]?.message ?? 'Invalid asset path',
        })
        return z.NEVER
      }
      const contentParsed = inlineContentSchema(
        `assets[${pathParsed.data}]`,
      ).safeParse(content)
      if (!contentParsed.success) {
        ctx.addIssue({
          code: 'custom',
          message:
            contentParsed.error.issues[0]?.message ?? 'Invalid asset content',
        })
        return z.NEVER
      }
      normalized[pathParsed.data] = contentParsed.data
    }
    return normalized
  })
  .optional()

const workspacePathSchema = relativePathSchema('source.path').superRefine(
  (relPath, ctx) => {
    if (relPath.split('/').some((seg) => seg.toLowerCase() === '.git')) {
      ctx.addIssue({
        code: 'custom',
        message: 'Access to .git metadata is forbidden',
      })
    }
  },
)

const inlineBinarySourceSchema = z
  .object({
    kind: z.literal('inline-binary'),
    id: identifierSchema('source.id'),
    entryPath: relativePathSchema('source.entryPath'),
    mime: allowedMimeSchema('inline-binary artifact requires a valid mime'),
  })
  .superRefine((source, ctx) => {
    try {
      resolveInlineBinaryArtifactKind(source.entryPath, source.mime)
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })

const registerBaseFields = {
  scope: identifierSchema('scope'),
  title: optionalTitleSchema,
  allowNetwork: z
    .boolean({ error: 'allowNetwork must be a boolean' })
    .optional(),
}

const ArtifactRegisterInlineInputSchema = z.object({
  ...registerBaseFields,
  source: z.object({
    kind: z.literal('inline'),
    messageId: identifierSchema('source.messageId'),
    blockIndex: z
      .number({
        error: `source.blockIndex must be an integer in [0, ${MAX_BLOCK_INDEX}]`,
      })
      .int({
        error: `source.blockIndex must be an integer in [0, ${MAX_BLOCK_INDEX}]`,
      })
      .min(0, {
        error: `source.blockIndex must be an integer in [0, ${MAX_BLOCK_INDEX}]`,
      })
      .max(MAX_BLOCK_INDEX, {
        error: `source.blockIndex must be an integer in [0, ${MAX_BLOCK_INDEX}]`,
      }),
    language: z.enum(ARTIFACT_INLINE_LANGUAGES, {
      error: 'Unsupported inline artifact language',
    }),
  }),
  content: inlineContentSchema('content'),
  mime: optionalMimeSchema,
  assets: optionalAssetsSchema,
})

const ArtifactRegisterInlineBinaryInputSchema = z.object({
  ...registerBaseFields,
  source: inlineBinarySourceSchema,
  dataBase64: strictBase64Schema('dataBase64'),
})

const ArtifactRegisterWorkspaceInputSchema = z.object({
  ...registerBaseFields,
  source: z.object({
    kind: z.literal('workspace'),
    target: WorkspaceInspectorTargetSchema,
    path: workspacePathSchema,
    mime: optionalMimeSchema,
  }),
})

type ArtifactRegisterParsed =
  | z.infer<typeof ArtifactRegisterInlineInputSchema>
  | z.infer<typeof ArtifactRegisterInlineBinaryInputSchema>
  | z.infer<typeof ArtifactRegisterWorkspaceInputSchema>

export const ArtifactRegisterInputSchema =
  taggedUnionSchema<ArtifactRegisterParsed>({
    getTag: (raw) =>
      isPlainRecord(raw) &&
      isPlainRecord(raw.source) &&
      typeof raw.source.kind === 'string'
        ? raw.source.kind
        : null,
    missingError: 'register input must include a valid ArtifactSource',
    unsupportedError: (kind) =>
      `Unsupported register artifact source kind: ${kind}`,
    branches: {
      inline: ArtifactRegisterInlineInputSchema,
      'inline-binary': ArtifactRegisterInlineBinaryInputSchema,
      workspace: ArtifactRegisterWorkspaceInputSchema,
    },
  })

export const ArtifactUpdateInputSchema = z.object({
  token: artifactTokenSchema,
  content: inlineContentSchema('content').optional(),
  title: optionalTitleSchema,
  mime: optionalMimeSchema,
  assets: optionalAssetsSchema,
})

export const ArtifactPopoutUrlInputSchema = z.object({
  scope: identifierSchema('scope'),
  artifactId: identifierSchema('artifactId'),
  url: z
    .string({ error: 'Rejected disallowed Open Artifacts pop-out URL' })
    .superRefine((val, ctx) => {
      if (
        val.length === 0 ||
        val.length > MAX_POPOUT_URL_LENGTH ||
        PROTOCOL_CONTROL_CHARS_RE.test(val)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Rejected disallowed Open Artifacts pop-out URL',
        })
      }
    }),
  title: optionalTitleSchema,
})

function boundedJsonSchema(label: string) {
  return z.unknown().transform((value, ctx): unknown => {
    let encoded: string | undefined
    try {
      encoded = JSON.stringify(value)
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: `${label} must be JSON-serializable`,
      })
      return z.NEVER
    }
    if (encoded === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `${label} must be JSON-serializable`,
      })
      return z.NEVER
    }
    const byteLength = utf8ByteLength(encoded)
    if (byteLength > MAX_MCP_POPOUT_JSON_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `${label} of ${byteLength} bytes exceeds ${MAX_MCP_POPOUT_JSON_BYTES}-byte limit`,
      })
      return z.NEVER
    }
    return JSON.parse(encoded)
  })
}

export const ArtifactMcpAppPopoutInputSchema = z.object({
  token: artifactTokenSchema,
  title: optionalTitleSchema,
  theme: z
    .enum(['light', 'dark'], { error: 'theme must be "light" or "dark"' })
    .optional(),
  toolArguments: z
    .unknown()
    .transform((value, ctx): Record<string, unknown> | undefined => {
      if (value === undefined) return undefined
      if (!isPlainRecord(value)) {
        ctx.addIssue({
          code: 'custom',
          message: 'toolArguments must be a plain object',
        })
        return z.NEVER
      }
      const parsed = boundedJsonSchema('toolArguments').safeParse(value)
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message:
            parsed.error.issues[0]?.message ??
            'toolArguments must be JSON-serializable',
        })
        return z.NEVER
      }
      return parsed.data as Record<string, unknown>
    })
    .optional(),
  toolResult: z
    .unknown()
    .transform((value, ctx): unknown => {
      if (value === undefined) return undefined
      const parsed = boundedJsonSchema('toolResult').safeParse(value)
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message:
            parsed.error.issues[0]?.message ??
            'toolResult must be JSON-serializable',
        })
        return z.NEVER
      }
      return parsed.data
    })
    .optional(),
})

const saveSuggestedNameTokenSchema = z
  .string({
    error: `suggestedName must be a string up to ${MAX_TITLE_LENGTH} characters`,
  })
  .max(MAX_TITLE_LENGTH, {
    error: `suggestedName must be a string up to ${MAX_TITLE_LENGTH} characters`,
  })
  .optional()

const saveSuggestedNameBytesSchema = z
  .string({
    error: `suggestedName must be a non-empty string up to ${MAX_TITLE_LENGTH} characters`,
  })
  .superRefine((val, ctx) => {
    if (val.trim().length === 0 || val.length > MAX_TITLE_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message: `suggestedName must be a non-empty string up to ${MAX_TITLE_LENGTH} characters`,
      })
    }
  })

const saveNonEmptyTextSchema = inlineContentSchema('text').superRefine(
  (val, ctx) => {
    if (val.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'text must be a non-empty string',
      })
    }
  },
)

type ArtifactSaveFileParsed =
  | { token: string; suggestedName?: string }
  | { suggestedName: string; dataBase64: string; mime?: string }
  | { suggestedName: string; text: string; mime?: string }

export const ArtifactSaveFileInputSchema = z
  .unknown()
  .transform((raw, ctx): ArtifactSaveFileParsed => {
    if (!isPlainRecord(raw)) {
      ctx.addIssue({
        code: 'custom',
        message: 'saveFile input must be an object',
      })
      return z.NEVER
    }
    if (raw.token !== undefined) {
      if (raw.dataBase64 !== undefined || raw.text !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'saveFile cannot combine token with dataBase64 or text',
        })
        return z.NEVER
      }
      const parsed = z
        .object({
          token: artifactTokenSchema,
          suggestedName: saveSuggestedNameTokenSchema,
        })
        .safeParse(raw)
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: parsed.error.issues[0]?.message ?? 'Invalid saveFile input',
        })
        return z.NEVER
      }
      return parsed.data
    }
    const nameParsed = saveSuggestedNameBytesSchema.safeParse(raw.suggestedName)
    if (!nameParsed.success) {
      ctx.addIssue({
        code: 'custom',
        message: nameParsed.error.issues[0]?.message ?? 'Invalid suggestedName',
      })
      return z.NEVER
    }
    const hasBase64 = raw.dataBase64 !== undefined
    const hasText = raw.text !== undefined
    if (hasBase64 === hasText) {
      ctx.addIssue({
        code: 'custom',
        message: 'saveFile requires exactly one of dataBase64 or text',
      })
      return z.NEVER
    }
    const mimeParsed = optionalMimeSchema.safeParse(raw.mime)
    if (!mimeParsed.success) {
      ctx.addIssue({
        code: 'custom',
        message:
          mimeParsed.error.issues[0]?.message ??
          'mime must be an allowed artifact MIME type',
      })
      return z.NEVER
    }
    if (hasBase64) {
      const b64 = strictBase64Schema('dataBase64').safeParse(raw.dataBase64)
      if (!b64.success) {
        ctx.addIssue({
          code: 'custom',
          message: b64.error.issues[0]?.message ?? 'Invalid dataBase64',
        })
        return z.NEVER
      }
      return {
        suggestedName: nameParsed.data,
        dataBase64: b64.data,
        ...(mimeParsed.data !== undefined ? { mime: mimeParsed.data } : {}),
      }
    }
    const textParsed = saveNonEmptyTextSchema.safeParse(raw.text)
    if (!textParsed.success) {
      ctx.addIssue({
        code: 'custom',
        message: textParsed.error.issues[0]?.message ?? 'Invalid text',
      })
      return z.NEVER
    }
    return {
      suggestedName: nameParsed.data,
      text: textParsed.data,
      ...(mimeParsed.data !== undefined ? { mime: mimeParsed.data } : {}),
    }
  })

type ArtifactCopyImageParsed = { token: string } | { pngBase64: string }

export const ArtifactCopyImageInputSchema = z
  .unknown()
  .transform((raw, ctx): ArtifactCopyImageParsed => {
    if (!isPlainRecord(raw)) {
      ctx.addIssue({
        code: 'custom',
        message: 'copyImage input must be an object',
      })
      return z.NEVER
    }
    if (raw.token !== undefined) {
      if (raw.pngBase64 !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'copyImage cannot combine token with pngBase64',
        })
        return z.NEVER
      }
      const parsed = artifactTokenSchema.safeParse(raw.token)
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: parsed.error.issues[0]?.message ?? 'Invalid token',
        })
        return z.NEVER
      }
      return { token: parsed.data }
    }
    const pngParsed = strictBase64Schema('pngBase64', {
      requirePng: true,
    }).safeParse(raw.pngBase64)
    if (!pngParsed.success) {
      ctx.addIssue({
        code: 'custom',
        message: pngParsed.error.issues[0]?.message ?? 'Invalid pngBase64',
      })
      return z.NEVER
    }
    return { pngBase64: pngParsed.data }
  })
