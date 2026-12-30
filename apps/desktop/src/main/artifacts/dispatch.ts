/**
 * Pure renderer-input validation and request dispatch for `window.vela.artifacts`.
 * Kept free of `electron` imports so unit tests exercise every validation boundary directly.
 */

import {
  ARTIFACT_INLINE_LANGUAGES,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MIME_ALLOWED_SAVE_EXTS,
  ARTIFACT_MIME_TYPES,
  type ArtifactInlineLanguage,
  type ArtifactRegisterInput,
  type ArtifactSaveFileResult,
  type ArtifactSessionHandle,
  type ArtifactUpdateInput,
  getArtifactMimeType,
  isAllowedArtifactMime,
  isTextReadableArtifactMime,
  resolveInlineBinaryArtifactKind,
} from '../../shared/artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  validateRelativePath,
  type WorkspaceResolverDeps,
} from '../workspace-inspector/resolve.ts'
import {
  isValidOpenArtifactsPopoutUrl,
  type ResolvedMcpAppPopoutInput,
  type ResolvedUrlPopoutInput,
} from './popout-model.ts'
import {
  type ArtifactRegistry,
  isInternalPopoutHostEntry,
  isValidArtifactToken,
} from './registry.ts'

const MAX_IDENTIFIER_LENGTH = 256
const MAX_TITLE_LENGTH = 256
const MAX_BLOCK_INDEX = 10_000
const MAX_INLINE_ASSETS = 64
const MAX_MCP_POPOUT_JSON_BYTES = 2 * 1024 * 1024
const MAX_BASE64_CHARS = Math.ceil((ARTIFACT_MAX_BYTES * 4) / 3) + 4
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in IPC identifiers
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip NUL and C0 controls from suggested save filenames
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]+/g
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const INLINE_LANGUAGE_SET = new Set<string>(ARTIFACT_INLINE_LANGUAGES)

export type ResolvedArtifactSaveInput =
  | {
      kind: 'token'
      token: string
      suggestedName: string
      mime: string
    }
  | {
      kind: 'bytes'
      bytes: Uint8Array
      suggestedName: string
      mime: string
    }

export type ResolvedArtifactCopyImageInput =
  | { kind: 'png'; bytes: Uint8Array }
  | { kind: 'token'; token: string }

export type ArtifactsDispatchContext = {
  senderWindow?: unknown
}

export type ArtifactsDispatchDeps = {
  registry: ArtifactRegistry
  getWorkspaceResolver?: () => WorkspaceResolverDeps
  getOpenArtifactsOrigin?: () => string | null
  openPopout?: (
    handle: ArtifactSessionHandle,
    title?: string,
  ) => boolean | Promise<boolean>
  openPopoutUrl?: (input: ResolvedUrlPopoutInput) => boolean | Promise<boolean>
  openMcpAppPopout?: (
    input: ResolvedMcpAppPopoutInput,
  ) => boolean | Promise<boolean>
  closePopoutByToken?: (token: string) => void
  closePopoutByScope?: (scope: string) => void
  openInBrowser?: (token: string) => Promise<boolean>
  readText?: (token: string) => Promise<string>
  saveFile?: (
    input: ResolvedArtifactSaveInput,
    context?: ArtifactsDispatchContext,
  ) => Promise<ArtifactSaveFileResult>
  copyImage?: (
    input: ResolvedArtifactCopyImageInput,
  ) => boolean | Promise<boolean>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertIdentifier(
  value: unknown,
  label: string,
  maxLen = MAX_IDENTIFIER_LENGTH,
): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`)
  }
  if (value.length === 0 || value.length > maxLen) {
    throw new RangeError(`${label} must be 1..${maxLen} characters`)
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`${label} contains forbidden control characters`)
  }
  return value
}

function assertOptionalTitle(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new TypeError('title must be a string')
  }
  if (value.length > MAX_TITLE_LENGTH) {
    throw new RangeError(`title exceeds ${MAX_TITLE_LENGTH} characters`)
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new TypeError('title contains forbidden control characters')
  }
  return value
}

function assertOptionalBoolean(
  value: unknown,
  label: string,
): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`${label} must be a boolean`)
  }
  return value
}

function assertToken(value: unknown): string {
  if (!isValidArtifactToken(value)) {
    throw new TypeError('token must be a 32-character lowercase hex string')
  }
  return value
}

function assertOptionalMime(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !isAllowedArtifactMime(value)) {
    throw new TypeError('mime must be an allowed artifact MIME type')
  }
  return value.trim()
}

function assertInlineContent(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`)
  }
  const byteLength = Buffer.byteLength(value, 'utf8')
  if (byteLength > ARTIFACT_MAX_BYTES) {
    throw new RangeError(
      `${label} of ${byteLength} bytes exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
    )
  }
  return value
}

function assertOptionalAssets(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new TypeError('assets must be a plain object mapping path to text')
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_INLINE_ASSETS) {
    throw new RangeError(`assets cannot exceed ${MAX_INLINE_ASSETS} files`)
  }
  const normalized: Record<string, string> = {}
  for (const [rawPath, content] of entries) {
    const relPath = validateRelativePath(rawPath, 'asset path')
    normalized[relPath] = assertInlineContent(content, `assets[${relPath}]`)
  }
  return normalized
}

function assertWorkspaceTarget(value: unknown): WorkspaceInspectorTarget {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw new TypeError(
      'source.target must be a valid WorkspaceInspectorTarget',
    )
  }
  if (value.kind === 'herdr') {
    return {
      kind: 'herdr',
      address: assertIdentifier(value.address, 'source.target.address'),
    }
  }
  if (value.kind === 'session') {
    return {
      kind: 'session',
      sessionId: assertIdentifier(value.sessionId, 'source.target.sessionId'),
    }
  }
  throw new TypeError(`Unsupported workspace target kind: ${value.kind}`)
}

function assertRegisterInput(value: unknown): ArtifactRegisterInput {
  if (!isRecord(value)) {
    throw new TypeError('register input must be an object')
  }
  const scope = assertIdentifier(value.scope, 'scope')
  const title = assertOptionalTitle(value.title)
  const allowNetwork = assertOptionalBoolean(value.allowNetwork, 'allowNetwork')
  if (!isRecord(value.source) || typeof value.source.kind !== 'string') {
    throw new TypeError('source must be a valid ArtifactSource')
  }

  if (value.source.kind === 'inline') {
    const messageId = assertIdentifier(
      value.source.messageId,
      'source.messageId',
    )
    const blockIndex = value.source.blockIndex
    if (
      typeof blockIndex !== 'number' ||
      !Number.isInteger(blockIndex) ||
      blockIndex < 0 ||
      blockIndex > MAX_BLOCK_INDEX
    ) {
      throw new RangeError(
        `source.blockIndex must be an integer in [0, ${MAX_BLOCK_INDEX}]`,
      )
    }
    const language = value.source.language
    if (typeof language !== 'string' || !INLINE_LANGUAGE_SET.has(language)) {
      throw new TypeError(
        `Unsupported inline artifact language: ${String(language)}`,
      )
    }
    const content = assertInlineContent(value.content, 'content')
    const mime = assertOptionalMime(value.mime)
    const assets = assertOptionalAssets(value.assets)
    return {
      scope,
      ...(title !== undefined ? { title } : {}),
      ...(allowNetwork !== undefined ? { allowNetwork } : {}),
      source: {
        kind: 'inline',
        messageId,
        blockIndex,
        language: language as ArtifactInlineLanguage,
      },
      content,
      ...(mime !== undefined ? { mime } : {}),
      ...(assets !== undefined ? { assets } : {}),
    }
  }

  if (value.source.kind === 'inline-binary') {
    const id = assertIdentifier(value.source.id, 'source.id')
    const entryPath = validateRelativePath(
      value.source.entryPath,
      'source.entryPath',
    )
    const mime = assertOptionalMime(value.source.mime)
    if (!mime) {
      throw new TypeError('inline-binary artifact requires a valid mime')
    }
    resolveInlineBinaryArtifactKind(entryPath, mime)
    decodeStrictBase64(value.dataBase64, 'dataBase64')
    return {
      scope,
      ...(title !== undefined ? { title } : {}),
      ...(allowNetwork !== undefined ? { allowNetwork } : {}),
      source: { kind: 'inline-binary', id, entryPath, mime },
      dataBase64: value.dataBase64 as string,
    }
  }

  if (value.source.kind === 'workspace') {
    const target = assertWorkspaceTarget(value.source.target)
    const relPath = validateRelativePath(value.source.path, 'source.path')
    if (relPath.split('/').some((seg) => seg.toLowerCase() === '.git')) {
      throw new Error('Access to .git metadata is forbidden')
    }
    const mime = assertOptionalMime(value.source.mime)
    return {
      scope,
      ...(title !== undefined ? { title } : {}),
      ...(allowNetwork !== undefined ? { allowNetwork } : {}),
      source: {
        kind: 'workspace',
        target,
        path: relPath,
        ...(mime !== undefined ? { mime } : {}),
      },
    }
  }

  throw new TypeError(
    `Unsupported register artifact source kind: ${value.source.kind}`,
  )
}

function assertUpdateInput(value: unknown): ArtifactUpdateInput {
  if (!isRecord(value)) {
    throw new TypeError('update input must be an object')
  }
  const token = assertToken(value.token)
  const content =
    value.content !== undefined
      ? assertInlineContent(value.content, 'content')
      : undefined
  const title = assertOptionalTitle(value.title)
  const mime = assertOptionalMime(value.mime)
  const assets = assertOptionalAssets(value.assets)
  return {
    token,
    ...(content !== undefined ? { content } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(mime !== undefined ? { mime } : {}),
    ...(assets !== undefined ? { assets } : {}),
  }
}

function assertWorkspaceResolverAvailable(
  target: WorkspaceInspectorTarget,
  getWorkspaceResolver?: () => WorkspaceResolverDeps,
): void {
  if (!getWorkspaceResolver) return
  const resolver = getWorkspaceResolver()
  if (target.kind === 'herdr' && !resolver.getHerdrClient?.()) {
    throw new Error('Herdr client is not available')
  }
  if (target.kind === 'session' && !resolver.resolveSessionCwd) {
    throw new Error('Vela session workspace resolver is unavailable')
  }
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

function decodeStrictBase64(value: unknown, label: string): Uint8Array {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a base64 string`)
  }
  if (value.length === 0) {
    throw new RangeError(`${label} must not be empty`)
  }
  if (value.length > MAX_BASE64_CHARS) {
    throw new RangeError(`${label} exceeds ${ARTIFACT_MAX_BYTES}-byte limit`)
  }
  if (value.length % 4 !== 0 || !STRICT_BASE64_RE.test(value)) {
    throw new TypeError(`${label} is not valid base64`)
  }
  const buf = Buffer.from(value, 'base64')
  if (buf.byteLength === 0) {
    throw new RangeError(`${label} must not be empty`)
  }
  if (buf.byteLength > ARTIFACT_MAX_BYTES) {
    throw new RangeError(
      `${label} of ${buf.byteLength} bytes exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
    )
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * Sanitizes a user/renderer-supplied export filename down to a safe basename
 * with control characters, path separators, traversal segments, and Windows
 * reserved device names removed, enforcing a MIME-consistent extension so
 * untrusted names cannot suggest executable extensions or drop version numbers.
 */
export function sanitizeSaveFilename(
  rawName: string | undefined,
  mime?: string,
): string {
  const cleaned = (rawName ?? '')
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replaceAll('\\', '/')
  const segments = cleaned
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.' && part !== '..')
  const rawBase = segments.at(-1) ?? ''
  const stripped = rawBase
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()

  const dotIdx = stripped.lastIndexOf('.')
  const hasCandidateExt =
    dotIdx > 0 &&
    dotIdx < stripped.length - 1 &&
    /^[a-z0-9]{1,8}$/i.test(stripped.slice(dotIdx + 1))
  const candidateExt = hasCandidateExt
    ? stripped.slice(dotIdx + 1).toLowerCase()
    : ''

  const mimeEssence = (mime?.split(';', 1)[0] ?? '').trim().toLowerCase()
  const allowedExts = ARTIFACT_MIME_ALLOWED_SAVE_EXTS[mimeEssence]

  let rawStem: string
  let ext: string
  if (allowedExts) {
    if (candidateExt && allowedExts.includes(candidateExt)) {
      rawStem = stripped.slice(0, dotIdx)
      ext = candidateExt
    } else {
      rawStem = stripped
      ext = allowedExts[0]!
    }
  } else if (candidateExt && Object.hasOwn(ARTIFACT_MIME_TYPES, candidateExt)) {
    rawStem = stripped.slice(0, dotIdx)
    ext = candidateExt
  } else {
    rawStem = stripped
    ext = ''
  }

  let stem = rawStem.slice(0, 120).replace(/[. ]+$/, '') || 'artifact'
  const firstSegment = stem.split('.', 1)[0] ?? ''
  if (
    WINDOWS_RESERVED_NAME_RE.test(stem) ||
    WINDOWS_RESERVED_NAME_RE.test(firstSegment)
  ) {
    stem = `_${stem}`
  }

  return ext ? `${stem}.${ext}` : stem
}

function assertNotInternalPopoutHost(
  entry: ReturnType<ArtifactRegistry['peek']>,
  action: string,
): void {
  if (isInternalPopoutHostEntry(entry)) {
    throw new Error(`Internal pop-out host shells cannot be ${action}`)
  }
}

function assertSaveFileInput(
  value: unknown,
  registry: ArtifactRegistry,
): ResolvedArtifactSaveInput {
  if (!isRecord(value)) {
    throw new TypeError('saveFile input must be an object')
  }
  if (value.token !== undefined) {
    if (value.dataBase64 !== undefined || value.text !== undefined) {
      throw new TypeError(
        'saveFile cannot combine token with dataBase64 or text',
      )
    }
    const token = assertToken(value.token)
    if (
      value.suggestedName !== undefined &&
      (typeof value.suggestedName !== 'string' ||
        value.suggestedName.length > MAX_TITLE_LENGTH)
    ) {
      throw new TypeError(
        `suggestedName must be a string up to ${MAX_TITLE_LENGTH} characters`,
      )
    }
    const entry = registry.peek(token)
    if (!entry) {
      throw new Error(`Unknown artifact token: ${token}`)
    }
    if (entry.mode === 'mcp-app') {
      throw new Error('MCP App artifacts cannot be saved directly')
    }
    assertNotInternalPopoutHost(entry, 'saved directly')
    const suggestedName = sanitizeSaveFilename(
      (value.suggestedName as string | undefined) ?? entry.entryPath,
      entry.mime,
    )
    return {
      kind: 'token',
      token,
      suggestedName,
      mime: entry.mime,
    }
  }

  if (
    typeof value.suggestedName !== 'string' ||
    value.suggestedName.trim().length === 0 ||
    value.suggestedName.length > MAX_TITLE_LENGTH
  ) {
    throw new TypeError(
      `suggestedName must be a non-empty string up to ${MAX_TITLE_LENGTH} characters`,
    )
  }
  const hasBase64 = value.dataBase64 !== undefined
  const hasText = value.text !== undefined
  if (hasBase64 === hasText) {
    throw new TypeError('saveFile requires exactly one of dataBase64 or text')
  }
  const explicitMime = assertOptionalMime(value.mime)
  let bytes: Uint8Array
  if (hasBase64) {
    bytes = decodeStrictBase64(value.dataBase64, 'dataBase64')
  } else {
    if (typeof value.text !== 'string' || value.text.length === 0) {
      throw new RangeError('text must be a non-empty string')
    }
    const encoded = Buffer.from(assertInlineContent(value.text, 'text'), 'utf8')
    bytes = new Uint8Array(
      encoded.buffer,
      encoded.byteOffset,
      encoded.byteLength,
    )
  }
  const preliminaryName = sanitizeSaveFilename(
    value.suggestedName,
    explicitMime,
  )
  const resolvedMime = explicitMime ?? getArtifactMimeType(preliminaryName)
  const suggestedName = sanitizeSaveFilename(value.suggestedName, resolvedMime)
  return {
    kind: 'bytes',
    bytes,
    suggestedName,
    mime: resolvedMime,
  }
}

function assertCopyImageInput(
  value: unknown,
  registry: ArtifactRegistry,
): ResolvedArtifactCopyImageInput {
  if (!isRecord(value)) {
    throw new TypeError('copyImage input must be an object')
  }
  if (value.token !== undefined) {
    if (value.pngBase64 !== undefined) {
      throw new TypeError('copyImage cannot combine token with pngBase64')
    }
    const token = assertToken(value.token)
    const entry = registry.peek(token)
    if (!entry) {
      throw new Error(`Unknown artifact token: ${token}`)
    }
    if (entry.mode === 'mcp-app') {
      throw new Error('MCP App artifacts cannot be copied as images')
    }
    assertNotInternalPopoutHost(entry, 'copied as images')
    return { kind: 'token', token }
  }
  const bytes = decodeStrictBase64(value.pngBase64, 'pngBase64')
  if (!isPngBytes(bytes)) {
    throw new TypeError('pngBase64 must contain valid PNG image data')
  }
  return { kind: 'png', bytes }
}

function assertBoundedJsonValue(value: unknown, label: string): unknown {
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(value)
  } catch {
    throw new TypeError(`${label} must be JSON-serializable`)
  }
  if (encoded === undefined) {
    throw new TypeError(`${label} must be JSON-serializable`)
  }
  const byteLength = Buffer.byteLength(encoded, 'utf8')
  if (byteLength > MAX_MCP_POPOUT_JSON_BYTES) {
    throw new RangeError(
      `${label} of ${byteLength} bytes exceeds ${MAX_MCP_POPOUT_JSON_BYTES}-byte limit`,
    )
  }
  return JSON.parse(encoded)
}

function assertPopoutUrlInput(
  value: unknown,
  getOpenArtifactsOrigin?: () => string | null,
): ResolvedUrlPopoutInput {
  if (!isRecord(value)) {
    throw new TypeError('openPopoutUrl input must be an object')
  }
  const scope = assertIdentifier(value.scope, 'scope')
  const artifactId = assertIdentifier(value.artifactId, 'artifactId')
  const title = assertOptionalTitle(value.title)
  const activeOrigin = getOpenArtifactsOrigin
    ? getOpenArtifactsOrigin()
    : undefined
  if (!isValidOpenArtifactsPopoutUrl(value.url, activeOrigin)) {
    throw new Error('Rejected disallowed Open Artifacts pop-out URL')
  }
  const daemonOrigin = activeOrigin ?? new URL(value.url).origin
  return {
    scope,
    artifactId,
    url: value.url,
    daemonOrigin,
    ...(title !== undefined ? { title } : {}),
  }
}

function assertMcpAppPopoutInput(
  value: unknown,
  registry: ArtifactRegistry,
): ResolvedMcpAppPopoutInput {
  if (!isRecord(value)) {
    throw new TypeError('openMcpAppPopout input must be an object')
  }
  const token = assertToken(value.token)
  const title = assertOptionalTitle(value.title)
  const theme = value.theme ?? 'light'
  if (theme !== 'light' && theme !== 'dark') {
    throw new TypeError('theme must be "light" or "dark"')
  }
  const entry = registry.peek(token)
  if (!entry) {
    throw new Error(`Unknown artifact token: ${token}`)
  }
  if (entry.mode !== 'mcp-app') {
    throw new TypeError('openMcpAppPopout requires an MCP App artifact token')
  }
  const sourceHandle = registry.list().find((item) => item.token === token)
  if (!sourceHandle) {
    throw new Error(`Unknown artifact token: ${token}`)
  }
  let toolArguments: Record<string, unknown> | undefined
  if (value.toolArguments !== undefined) {
    if (!isRecord(value.toolArguments)) {
      throw new TypeError('toolArguments must be a plain object')
    }
    toolArguments = assertBoundedJsonValue(
      value.toolArguments,
      'toolArguments',
    ) as Record<string, unknown>
  }
  const toolResult =
    value.toolResult !== undefined
      ? assertBoundedJsonValue(value.toolResult, 'toolResult')
      : undefined
  return {
    sourceHandle,
    theme,
    ...(title !== undefined ? { title } : {}),
    ...(toolArguments !== undefined ? { toolArguments } : {}),
    ...(toolResult !== undefined ? { toolResult } : {}),
  }
}

/** Validates and executes a single Artifacts IPC request. */
export async function dispatchArtifactsRequest(
  request: unknown,
  deps: ArtifactsDispatchDeps,
  context?: ArtifactsDispatchContext,
): Promise<unknown> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Artifacts IPC request')
  }

  switch (request.method) {
    case 'register': {
      const input = assertRegisterInput(request.input)
      if (input.source.kind === 'workspace') {
        assertWorkspaceResolverAvailable(
          input.source.target,
          deps.getWorkspaceResolver,
        )
      }
      return deps.registry.register(input)
    }
    case 'update': {
      const input = assertUpdateInput(request.input)
      return deps.registry.update(input)
    }
    case 'setNetwork': {
      const token = assertToken(request.token)
      if (typeof request.allowNetwork !== 'boolean') {
        throw new TypeError('allowNetwork must be a boolean')
      }
      return deps.registry.setNetwork(token, request.allowNetwork)
    }
    case 'revoke': {
      const token = assertToken(request.token)
      deps.closePopoutByToken?.(token)
      return deps.registry.revoke(token)
    }
    case 'revokeScope': {
      const scope = assertIdentifier(request.scope, 'scope')
      deps.closePopoutByScope?.(scope)
      return deps.registry.revokeScope(scope)
    }
    case 'list': {
      const scope =
        request.scope !== undefined
          ? assertIdentifier(request.scope, 'scope')
          : undefined
      return deps.registry.list(scope)
    }
    case 'openPopout': {
      const token = assertToken(request.token)
      const title = assertOptionalTitle(request.title)
      if (!deps.openPopout) {
        throw new Error('Artifact pop-out window handler is unavailable')
      }
      assertNotInternalPopoutHost(
        deps.registry.peek(token),
        'popped out directly',
      )
      const handle = deps.registry.list().find((item) => item.token === token)
      if (!handle) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      return deps.openPopout(handle, title)
    }
    case 'openPopoutUrl': {
      if (!deps.openPopoutUrl) {
        throw new Error('Artifact URL pop-out window handler is unavailable')
      }
      const input = assertPopoutUrlInput(
        request.input,
        deps.getOpenArtifactsOrigin,
      )
      return deps.openPopoutUrl(input)
    }
    case 'openMcpAppPopout': {
      if (!deps.openMcpAppPopout) {
        throw new Error('MCP App pop-out window handler is unavailable')
      }
      const input = assertMcpAppPopoutInput(request.input, deps.registry)
      return deps.openMcpAppPopout(input)
    }
    case 'openInBrowser': {
      const token = assertToken(request.token)
      if (!deps.openInBrowser) {
        throw new Error('Artifact external browser handler is unavailable')
      }
      const entry = deps.registry.peek(token)
      if (!entry) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      assertNotInternalPopoutHost(entry, 'opened in an external browser')
      return deps.openInBrowser(token)
    }
    case 'readText': {
      const token = assertToken(request.token)
      if (!deps.readText) {
        throw new Error('Artifact text reader handler is unavailable')
      }
      const entry = deps.registry.peek(token)
      if (!entry) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      if (entry.mode === 'mcp-app') {
        throw new Error('MCP App artifacts cannot be read as text')
      }
      assertNotInternalPopoutHost(entry, 'read as text')
      if (!isTextReadableArtifactMime(entry.mime)) {
        throw new TypeError(
          `Artifact MIME type ${entry.mime} is not readable as text`,
        )
      }
      return deps.readText(token)
    }
    case 'saveFile': {
      if (!deps.saveFile) {
        throw new Error('Artifact save file handler is unavailable')
      }
      const input = assertSaveFileInput(request.input, deps.registry)
      return deps.saveFile(input, context)
    }
    case 'copyImage': {
      if (!deps.copyImage) {
        throw new Error('Artifact clipboard image handler is unavailable')
      }
      const input = assertCopyImageInput(request.input, deps.registry)
      return deps.copyImage(input)
    }
    default:
      throw new Error(`Unsupported Artifacts IPC method: ${request.method}`)
  }
}
