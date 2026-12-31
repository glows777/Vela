/**
 * Request dispatch for `window.vela.artifacts`, backed by `artifactsRpcContract`
 * Zod validation plus runtime registry/resolver checks.
 * Kept free of `electron` imports so unit tests exercise every boundary directly.
 */

import {
  ARTIFACT_MIME_ALLOWED_SAVE_EXTS,
  ARTIFACT_MIME_TYPES,
  type ArtifactSaveFileResult,
  type ArtifactSessionHandle,
  getArtifactMimeType,
  isTextReadableArtifactMime,
} from '../../shared/artifacts.ts'
import {
  artifactsRpcContract,
  decodeStrictBase64,
} from '../../shared/protocol/artifacts-contract.ts'
import { parseContractRequest } from '../../shared/protocol/contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import type { WorkspaceResolverDeps } from '../workspace-inspector/resolve.ts'
import {
  isValidOpenArtifactsPopoutUrl,
  type ResolvedMcpAppPopoutInput,
  type ResolvedUrlPopoutInput,
} from './popout-model.ts'
import { type ArtifactRegistry, isInternalPopoutHostEntry } from './registry.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip NUL and C0 controls from suggested save filenames
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]+/g
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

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

function assertWorkspaceResolverAvailable(
  target: WorkspaceInspectorTarget,
  getWorkspaceResolver?: () => WorkspaceResolverDeps,
): void {
  if (!getWorkspaceResolver) return
  const resolver = getWorkspaceResolver()
  if (target.kind === 'herdr' && !resolver.getHerdrClient?.()) {
    throw new Error('Herdr client is not available')
  }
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

function requireStandardArtifactEntry(
  registry: ArtifactRegistry,
  token: string,
  action: string,
) {
  const entry = registry.peek(token)
  if (!entry) {
    throw new Error(`Unknown artifact token: ${token}`)
  }
  if (entry.mode === 'mcp-app') {
    throw new Error(`MCP App artifacts cannot be ${action}`)
  }
  assertNotInternalPopoutHost(entry, action)
  return entry
}

function parseArtifactsRequest(request: unknown) {
  try {
    return parseContractRequest(artifactsRpcContract, request)
  } catch (error) {
    if (error instanceof BridgeRpcError && error.code === 'invalid_request') {
      throw new TypeError(error.message)
    }
    throw error
  }
}

/** Validates (unless `validated` is true) and executes a single Artifacts IPC request. */
export async function dispatchArtifactsRequest(
  request: unknown,
  deps: ArtifactsDispatchDeps,
  context?: ArtifactsDispatchContext,
  validated = false,
): Promise<unknown> {
  const valid = validated
    ? (request as ReturnType<typeof parseArtifactsRequest>)
    : parseArtifactsRequest(request)
  switch (valid.method) {
    case 'register': {
      if (valid.input.source.kind === 'workspace') {
        assertWorkspaceResolverAvailable(
          valid.input.source.target,
          deps.getWorkspaceResolver,
        )
      }
      return deps.registry.register(valid.input)
    }
    case 'update':
      return deps.registry.update(valid.input)
    case 'setNetwork':
      return deps.registry.setNetwork(valid.token, valid.allowNetwork)
    case 'revoke':
      deps.closePopoutByToken?.(valid.token)
      return deps.registry.revoke(valid.token)
    case 'revokeScope':
      deps.closePopoutByScope?.(valid.scope)
      return deps.registry.revokeScope(valid.scope)
    case 'list':
      return deps.registry.list(valid.scope)
    case 'openPopout': {
      if (!deps.openPopout) {
        throw new Error('Artifact pop-out window handler is unavailable')
      }
      assertNotInternalPopoutHost(
        deps.registry.peek(valid.token),
        'popped out directly',
      )
      const handle = deps.registry
        .list()
        .find((item) => item.token === valid.token)
      if (!handle) {
        throw new Error(`Unknown artifact token: ${valid.token}`)
      }
      return deps.openPopout(handle, valid.title)
    }
    case 'openPopoutUrl': {
      if (!deps.openPopoutUrl) {
        throw new Error('Artifact URL pop-out window handler is unavailable')
      }
      const activeOrigin = deps.getOpenArtifactsOrigin
        ? deps.getOpenArtifactsOrigin()
        : undefined
      if (!isValidOpenArtifactsPopoutUrl(valid.input.url, activeOrigin)) {
        throw new Error('Rejected disallowed Open Artifacts pop-out URL')
      }
      const daemonOrigin = activeOrigin ?? new URL(valid.input.url).origin
      return deps.openPopoutUrl({
        scope: valid.input.scope,
        artifactId: valid.input.artifactId,
        url: valid.input.url,
        daemonOrigin,
        ...(valid.input.title !== undefined
          ? { title: valid.input.title }
          : {}),
      })
    }
    case 'openMcpAppPopout': {
      if (!deps.openMcpAppPopout) {
        throw new Error('MCP App pop-out window handler is unavailable')
      }
      const { token, title, toolArguments, toolResult } = valid.input
      const theme = valid.input.theme ?? 'light'
      const entry = deps.registry.peek(token)
      if (!entry) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      if (entry.mode !== 'mcp-app') {
        throw new TypeError(
          'openMcpAppPopout requires an MCP App artifact token',
        )
      }
      const sourceHandle = deps.registry
        .list()
        .find((item) => item.token === token)
      if (!sourceHandle) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      return deps.openMcpAppPopout({
        sourceHandle,
        theme,
        ...(title !== undefined ? { title } : {}),
        ...(toolArguments !== undefined ? { toolArguments } : {}),
        ...(toolResult !== undefined ? { toolResult } : {}),
      })
    }
    case 'openInBrowser': {
      if (!deps.openInBrowser) {
        throw new Error('Artifact external browser handler is unavailable')
      }
      const entry = deps.registry.peek(valid.token)
      if (!entry) {
        throw new Error(`Unknown artifact token: ${valid.token}`)
      }
      assertNotInternalPopoutHost(entry, 'opened in an external browser')
      return deps.openInBrowser(valid.token)
    }
    case 'readText': {
      if (!deps.readText) {
        throw new Error('Artifact text reader handler is unavailable')
      }
      const entry = requireStandardArtifactEntry(
        deps.registry,
        valid.token,
        'read as text',
      )
      if (!isTextReadableArtifactMime(entry.mime)) {
        throw new TypeError(
          `Artifact MIME type ${entry.mime} is not readable as text`,
        )
      }
      return deps.readText(valid.token)
    }
    case 'saveFile': {
      if (!deps.saveFile) {
        throw new Error('Artifact save file handler is unavailable')
      }
      const input = valid.input
      if ('token' in input) {
        const entry = requireStandardArtifactEntry(
          deps.registry,
          input.token,
          'saved directly',
        )
        return deps.saveFile(
          {
            kind: 'token',
            token: input.token,
            suggestedName: sanitizeSaveFilename(
              input.suggestedName ?? entry.entryPath,
              entry.mime,
            ),
            mime: entry.mime,
          },
          context,
        )
      }
      let bytes: Uint8Array
      if ('dataBase64' in input) {
        bytes = decodeStrictBase64(input.dataBase64, 'dataBase64')
      } else {
        const encoded = Buffer.from(input.text, 'utf8')
        bytes = new Uint8Array(
          encoded.buffer,
          encoded.byteOffset,
          encoded.byteLength,
        )
      }
      const preliminaryName = sanitizeSaveFilename(
        input.suggestedName,
        input.mime,
      )
      const resolvedMime = input.mime ?? getArtifactMimeType(preliminaryName)
      return deps.saveFile(
        {
          kind: 'bytes',
          bytes,
          suggestedName: sanitizeSaveFilename(
            input.suggestedName,
            resolvedMime,
          ),
          mime: resolvedMime,
        },
        context,
      )
    }
    case 'copyImage': {
      if (!deps.copyImage) {
        throw new Error('Artifact clipboard image handler is unavailable')
      }
      const input = valid.input
      if ('token' in input) {
        requireStandardArtifactEntry(
          deps.registry,
          input.token,
          'copied as images',
        )
        return deps.copyImage({ kind: 'token', token: input.token })
      }
      return deps.copyImage({
        kind: 'png',
        bytes: decodeStrictBase64(input.pngBase64, 'pngBase64'),
      })
    }
  }
}
