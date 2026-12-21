/**
 * Pure renderer-input validation and request dispatch for `window.vela.artifacts`.
 * Kept free of `electron` imports so unit tests exercise every validation boundary directly.
 */

import {
  ARTIFACT_INLINE_LANGUAGES,
  ARTIFACT_MAX_BYTES,
  type ArtifactInlineLanguage,
  type ArtifactRegisterInput,
  type ArtifactSessionHandle,
  type ArtifactUpdateInput,
  isAllowedArtifactMime,
} from '../../shared/artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  validateRelativePath,
  type WorkspaceResolverDeps,
} from '../workspace-inspector/resolve.ts'
import { type ArtifactRegistry, isValidArtifactToken } from './registry.ts'

const MAX_IDENTIFIER_LENGTH = 256
const MAX_TITLE_LENGTH = 256
const MAX_BLOCK_INDEX = 10_000
const MAX_INLINE_ASSETS = 64
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in IPC identifiers
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const INLINE_LANGUAGE_SET = new Set<string>(ARTIFACT_INLINE_LANGUAGES)

export type ArtifactsDispatchDeps = {
  registry: ArtifactRegistry
  getWorkspaceResolver?: () => WorkspaceResolverDeps
  openPopout?: (
    handle: ArtifactSessionHandle,
    title?: string,
  ) => boolean | Promise<boolean>
  closePopoutByToken?: (token: string) => void
  closePopoutByScope?: (scope: string) => void
  openInBrowser?: (token: string) => Promise<boolean>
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

/** Validates and executes a single Artifacts IPC request. */
export async function dispatchArtifactsRequest(
  request: unknown,
  deps: ArtifactsDispatchDeps,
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
      const handle = deps.registry.list().find((item) => item.token === token)
      if (!handle) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      return deps.openPopout(handle, title)
    }
    case 'openInBrowser': {
      const token = assertToken(request.token)
      if (!deps.openInBrowser) {
        throw new Error('Artifact external browser handler is unavailable')
      }
      if (!deps.registry.peek(token)) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      return deps.openInBrowser(token)
    }
    default:
      throw new Error(`Unsupported Artifacts IPC method: ${request.method}`)
  }
}
