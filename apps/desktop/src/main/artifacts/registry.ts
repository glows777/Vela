/**
 * Cryptographically isolated, LRU-bounded token registry for `vela-artifact://`.
 * Each active artifact receives a unique 128-bit hex token host so artifacts
 * are strictly cross-origin with the Desktop host and with one another.
 */

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_SCHEME,
  type ArtifactKind,
  type ArtifactRegisterInput,
  type ArtifactSessionHandle,
  type ArtifactSource,
  type ArtifactUpdateInput,
  assertInlineBinaryPayloadHeader,
  detectPreviewableKind,
  getArtifactMimeType,
  getInlineLanguageMeta,
  isAllowedArtifactMime,
  isValidArtifactToken,
  type McpUiCsp,
  resolveInlineBinaryArtifactKind,
} from '../../shared/artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { validateRelativePath } from '../workspace-inspector/resolve.ts'

export const DEFAULT_MAX_ARTIFACT_TOKENS = 64
const DEFAULT_MAX_TOTAL_INLINE_BYTES = 64 * 1024 * 1024
const MCP_APP_MAX_HTML_BYTES = 4 * 1024 * 1024
const MAX_INLINE_BINARY_BASE64_CHARS =
  Math.ceil((ARTIFACT_MAX_BYTES * 4) / 3) + 4

type InlineArtifactAsset = {
  bytes: Uint8Array
  mime: string
}

type InlineArtifactEntry = {
  mode: 'inline'
  token: string
  scope: string
  title: string
  kind: ArtifactKind
  entryPath: string
  mime: string
  allowNetwork: boolean
  /** Main-process-only exact child origin for read-only MCP App pop-out hosts. */
  allowedFrameOrigin?: string
  /** Main-process-only flag suppressing Vela bridge script injection on internal wrapper shells. */
  skipBridgeInjection?: boolean
  source: Extract<ArtifactSource, { kind: 'inline' | 'inline-binary' }>
  bytes: Uint8Array
  assets: Map<string, InlineArtifactAsset>
  totalBytes: number
  createdAt: number
  updatedAt: number
}

type WorkspaceArtifactEntry = {
  mode: 'workspace'
  token: string
  scope: string
  title: string
  kind: ArtifactKind
  entryPath: string
  mime: string
  mimeOverride?: string
  allowNetwork: boolean
  source: Extract<ArtifactSource, { kind: 'workspace' }>
  target: WorkspaceInspectorTarget
  createdAt: number
  updatedAt: number
}

type McpAppArtifactEntry = {
  mode: 'mcp-app'
  token: string
  scope: string
  title: string
  kind: 'mcp-app'
  entryPath: 'index.html'
  mime: 'text/html; charset=utf-8'
  allowNetwork: boolean
  mcpAppCsp: McpUiCsp
  source: Extract<ArtifactSource, { kind: 'mcp-app' }>
  bytes: Uint8Array
  totalBytes: number
  createdAt: number
  updatedAt: number
}

type McpAppArtifactRegisterInput = {
  scope: string
  title?: string
  source: Extract<ArtifactSource, { kind: 'mcp-app' }>
  html: string
  csp: McpUiCsp
}

type McpAppPopoutHostRegisterInput = {
  scope: string
  title: string
  html: string
  childOrigin: string
  source: Extract<ArtifactSource, { kind: 'mcp-app' }>
}

type ArtifactRegistryEntry =
  | InlineArtifactEntry
  | WorkspaceArtifactEntry
  | McpAppArtifactEntry

/** True when a registry entry is an internal main-process-only pop-out host shell. */
export function isInternalPopoutHostEntry(
  entry: ArtifactRegistryEntry | undefined,
): boolean {
  return Boolean(entry && entry.mode === 'inline' && entry.allowedFrameOrigin)
}

export type ArtifactRegistryOptions = {
  maxEntries?: number
  maxTotalInlineBytes?: number
  now?: () => number
  generateToken?: () => string
  onRevoke?: (token: string) => void
}

export type ArtifactRegistry = {
  register(input: ArtifactRegisterInput): ArtifactSessionHandle
  clone(token: string): ArtifactSessionHandle
  cloneMcpAppForPopout(token: string): ArtifactSessionHandle
  registerMcpAppPopoutHost(
    input: McpAppPopoutHostRegisterInput,
  ): ArtifactSessionHandle
  registerMcpApp(input: McpAppArtifactRegisterInput): ArtifactSessionHandle
  update(input: ArtifactUpdateInput): ArtifactSessionHandle
  setNetwork(token: string, allowNetwork: boolean): ArtifactSessionHandle
  get(token: string): ArtifactRegistryEntry | undefined
  peek(token: string): ArtifactRegistryEntry | undefined
  revoke(token: string): boolean
  revokeScope(scope: string): number
  list(scope?: string): ArtifactSessionHandle[]
  size(): number
  dispose(): void
}

export { isValidArtifactToken }

function isInlineRegisterInput(
  input: ArtifactRegisterInput,
): input is Extract<ArtifactRegisterInput, { content: string }> {
  return input.source.kind === 'inline'
}

function isInlineBinaryRegisterInput(
  input: ArtifactRegisterInput,
): input is Extract<ArtifactRegisterInput, { dataBase64: string }> {
  return input.source.kind === 'inline-binary'
}

function decodeInlineBinaryBase64(dataBase64: string): Uint8Array {
  if (typeof dataBase64 !== 'string') {
    throw new TypeError('inline-binary artifact dataBase64 must be a string')
  }
  if (dataBase64.length === 0) {
    throw new RangeError('inline-binary artifact dataBase64 must not be empty')
  }
  if (dataBase64.length > MAX_INLINE_BINARY_BASE64_CHARS) {
    throw new RangeError(
      `inline-binary artifact dataBase64 exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
    )
  }
  if (
    dataBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)
  ) {
    throw new TypeError('inline-binary artifact dataBase64 is invalid')
  }
  const buf = Buffer.from(dataBase64, 'base64')
  if (buf.byteLength === 0) {
    throw new RangeError('inline-binary artifact dataBase64 must not be empty')
  }
  if (buf.byteLength > ARTIFACT_MAX_BYTES) {
    throw new RangeError(
      `inline-binary artifact of ${buf.byteLength} bytes exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
    )
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function generateDefaultToken(): string {
  return randomBytes(16).toString('hex')
}

function encodeEntryPath(entryPath: string): string {
  return entryPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function toHandle(entry: ArtifactRegistryEntry): ArtifactSessionHandle {
  const origin = `${ARTIFACT_SCHEME}://${entry.token}`
  return {
    token: entry.token,
    scope: entry.scope,
    origin,
    url: `${origin}/${encodeEntryPath(entry.entryPath)}`,
    kind: entry.kind,
    title: entry.title,
    mime: entry.mime,
    allowNetwork: entry.allowNetwork,
    source: entry.source,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

function encodeInlineUtf8(text: string, label: string): Uint8Array {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.byteLength > ARTIFACT_MAX_BYTES) {
    throw new RangeError(
      `${label} of ${bytes.byteLength} bytes exceeds ${ARTIFACT_MAX_BYTES}-byte limit`,
    )
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function cloneMcpUiCsp(csp: McpUiCsp): McpUiCsp {
  return {
    ...(csp.connectDomains ? { connectDomains: [...csp.connectDomains] } : {}),
    ...(csp.resourceDomains
      ? { resourceDomains: [...csp.resourceDomains] }
      : {}),
    ...(csp.frameDomains ? { frameDomains: [...csp.frameDomains] } : {}),
    ...(csp.baseUriDomains ? { baseUriDomains: [...csp.baseUriDomains] } : {}),
  }
}

function buildInlineAssets(rawAssets: Record<string, string> | undefined): {
  assets: Map<string, InlineArtifactAsset>
  bytes: number
} {
  const assets = new Map<string, InlineArtifactAsset>()
  let total = 0
  if (!rawAssets) return { assets, bytes: 0 }
  for (const [rawPath, content] of Object.entries(rawAssets)) {
    const relPath = validateRelativePath(rawPath, 'asset path')
    const encoded = encodeInlineUtf8(content, `asset ${relPath}`)
    total += encoded.byteLength
    assets.set(relPath, {
      bytes: encoded,
      mime: getArtifactMimeType(relPath),
    })
  }
  return { assets, bytes: total }
}

/** Creates an LRU-bounded, scope-aware registry of `vela-artifact://` tokens. */
export function createArtifactRegistry(
  options: ArtifactRegistryOptions = {},
): ArtifactRegistry {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ARTIFACT_TOKENS
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxEntries must be a positive integer')
  }
  const maxTotalInlineBytes =
    options.maxTotalInlineBytes ?? DEFAULT_MAX_TOTAL_INLINE_BYTES
  const now = options.now ?? (() => Date.now())
  const genToken = options.generateToken ?? generateDefaultToken
  const onRevoke = options.onRevoke

  const entries = new Map<string, ArtifactRegistryEntry>()
  let totalInlineBytes = 0

  const deleteEntry = (token: string): boolean => {
    const existing = entries.get(token)
    if (!existing) return false
    entries.delete(token)
    if (existing.mode === 'inline' || existing.mode === 'mcp-app') {
      totalInlineBytes -= existing.totalBytes
    }
    onRevoke?.(token)
    return true
  }

  const evictForNewEntry = (
    incomingInlineBytes: number,
    preserveToken?: string,
  ) => {
    while (entries.size >= maxEntries) {
      let victim: string | undefined
      for (const key of entries.keys()) {
        if (key !== preserveToken) {
          victim = key
          break
        }
      }
      if (victim === undefined) victim = entries.keys().next().value
      if (victim === undefined) break
      deleteEntry(victim)
    }
    if (incomingInlineBytes > 0) {
      for (const [key, entry] of [...entries.entries()]) {
        if (totalInlineBytes + incomingInlineBytes <= maxTotalInlineBytes) break
        if (key === preserveToken) continue
        if (entry.mode === 'inline' || entry.mode === 'mcp-app') {
          deleteEntry(key)
        }
      }
    }
  }

  const evictForInlineGrowth = (
    additionalBytes: number,
    preserveToken: string,
  ) => {
    if (additionalBytes <= 0) return
    for (const [key, entry] of [...entries.entries()]) {
      if (totalInlineBytes + additionalBytes <= maxTotalInlineBytes) break
      if (key === preserveToken) continue
      if (entry.mode === 'inline' || entry.mode === 'mcp-app') {
        deleteEntry(key)
      }
    }
  }

  const prepareCloneInlineBudget = (
    payloadBytes: number,
    preserveToken: string,
  ) => {
    if (
      payloadBytes > maxTotalInlineBytes ||
      (maxEntries >= 2 && payloadBytes * 2 > maxTotalInlineBytes)
    ) {
      throw new RangeError(
        `Artifact payload (${payloadBytes} bytes) exceeds registry inline budget`,
      )
    }
    evictForNewEntry(payloadBytes, preserveToken)
    if (totalInlineBytes + payloadBytes > maxTotalInlineBytes) {
      throw new RangeError(
        `Artifact payload (${payloadBytes} bytes) exceeds registry inline budget`,
      )
    }
  }

  const mintToken = (): string => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = genToken()
      if (!isValidArtifactToken(candidate)) {
        throw new Error('Token generator must return 32 lowercase hex chars')
      }
      if (!entries.has(candidate)) return candidate
    }
    throw new Error('Failed to allocate unique artifact token')
  }

  return {
    register(input) {
      const ts = now()
      const allowNetwork = input.allowNetwork === true
      const token = mintToken()

      if (isInlineRegisterInput(input)) {
        const meta = getInlineLanguageMeta(input.source.language)
        const mime = input.mime ?? meta.mime
        if (!isAllowedArtifactMime(mime)) {
          throw new TypeError(`Unsupported artifact MIME type: ${mime}`)
        }
        const bytes = encodeInlineUtf8(input.content, 'inline artifact content')
        const { assets, bytes: assetBytes } = buildInlineAssets(input.assets)
        const entryTotalBytes = bytes.byteLength + assetBytes
        if (entryTotalBytes > maxTotalInlineBytes) {
          throw new RangeError(
            `Artifact payload (${entryTotalBytes} bytes) exceeds registry inline budget`,
          )
        }
        evictForNewEntry(entryTotalBytes)
        const entry: InlineArtifactEntry = {
          mode: 'inline',
          token,
          scope: input.scope,
          title: input.title?.trim() || meta.entryPath,
          kind: meta.kind,
          entryPath: meta.entryPath,
          mime,
          allowNetwork,
          source: { ...input.source },
          bytes,
          assets,
          totalBytes: entryTotalBytes,
          createdAt: ts,
          updatedAt: ts,
        }
        entries.set(token, entry)
        totalInlineBytes += entryTotalBytes
        return toHandle(entry)
      }

      if (isInlineBinaryRegisterInput(input)) {
        const entryPath = validateRelativePath(
          input.source.entryPath,
          'source.entryPath',
        )
        const mime = input.source.mime.trim().toLowerCase()
        if (!isAllowedArtifactMime(mime)) {
          throw new TypeError(`Unsupported artifact MIME type: ${mime}`)
        }
        const kind = resolveInlineBinaryArtifactKind(entryPath, mime)
        const bytes = decodeInlineBinaryBase64(input.dataBase64)
        assertInlineBinaryPayloadHeader(kind, mime, bytes, entryPath)
        if (bytes.byteLength > maxTotalInlineBytes) {
          throw new RangeError(
            `Artifact payload (${bytes.byteLength} bytes) exceeds registry inline budget`,
          )
        }
        evictForNewEntry(bytes.byteLength)
        const entry: InlineArtifactEntry = {
          mode: 'inline',
          token,
          scope: input.scope,
          title: input.title?.trim() || path.posix.basename(entryPath),
          kind,
          entryPath,
          mime,
          allowNetwork,
          source: { ...input.source, entryPath, mime },
          bytes,
          assets: new Map(),
          totalBytes: bytes.byteLength,
          createdAt: ts,
          updatedAt: ts,
        }
        entries.set(token, entry)
        totalInlineBytes += bytes.byteLength
        return toHandle(entry)
      }

      const relPath = validateRelativePath(input.source.path, 'source.path')
      const detectedKind = detectPreviewableKind(relPath)
      const mime = input.source.mime ?? getArtifactMimeType(relPath)
      if (!isAllowedArtifactMime(mime)) {
        throw new TypeError(`Unsupported artifact MIME type: ${mime}`)
      }
      const kind: ArtifactKind = detectedKind ?? 'html'
      const title = input.title?.trim() || path.posix.basename(relPath)
      evictForNewEntry(0)
      const entry: WorkspaceArtifactEntry = {
        mode: 'workspace',
        token,
        scope: input.scope,
        title,
        kind,
        entryPath: relPath,
        mime,
        ...(input.source.mime ? { mimeOverride: mime } : {}),
        allowNetwork,
        source: {
          kind: 'workspace',
          target: input.source.target,
          path: relPath,
          mime,
        },
        target: input.source.target,
        createdAt: ts,
        updatedAt: ts,
      }
      entries.set(token, entry)
      return toHandle(entry)
    },

    clone(token) {
      if (!isValidArtifactToken(token)) {
        throw new TypeError('Invalid artifact token')
      }
      const existing = entries.get(token)
      if (!existing) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      if (existing.mode === 'mcp-app') {
        throw new Error(
          'MCP App artifacts cannot be cloned into standalone pop-out windows',
        )
      }
      if (isInternalPopoutHostEntry(existing)) {
        throw new Error('Internal pop-out host shells cannot be cloned')
      }
      const ts = now()
      const clonedToken = mintToken()
      if (existing.mode === 'inline') {
        prepareCloneInlineBudget(existing.totalBytes, existing.token)
        const clonedAssets = new Map<
          string,
          { mime: string; bytes: Uint8Array }
        >()
        for (const [relPath, asset] of existing.assets.entries()) {
          clonedAssets.set(relPath, {
            mime: asset.mime,
            bytes: new Uint8Array(asset.bytes),
          })
        }
        const copy: InlineArtifactEntry = {
          ...existing,
          token: clonedToken,
          source: { ...existing.source },
          bytes: new Uint8Array(existing.bytes),
          assets: clonedAssets,
          createdAt: ts,
          updatedAt: ts,
        }
        entries.set(clonedToken, copy)
        totalInlineBytes += copy.totalBytes
        return toHandle(copy)
      }
      evictForNewEntry(0, existing.token)
      const copy: WorkspaceArtifactEntry = {
        ...existing,
        token: clonedToken,
        source: { ...existing.source },
        createdAt: ts,
        updatedAt: ts,
      }
      entries.set(clonedToken, copy)
      return toHandle(copy)
    },

    cloneMcpAppForPopout(token) {
      if (!isValidArtifactToken(token)) {
        throw new TypeError('Invalid artifact token')
      }
      const existing = entries.get(token)
      if (!existing) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      if (existing.mode !== 'mcp-app') {
        throw new TypeError('Artifact token does not reference an MCP App')
      }
      prepareCloneInlineBudget(existing.totalBytes, existing.token)
      const ts = now()
      const clonedToken = mintToken()
      const clonedCsp = cloneMcpUiCsp(existing.mcpAppCsp)
      const copy: McpAppArtifactEntry = {
        ...existing,
        token: clonedToken,
        mcpAppCsp: clonedCsp,
        source: { ...existing.source, csp: clonedCsp },
        bytes: new Uint8Array(existing.bytes),
        createdAt: ts,
        updatedAt: ts,
      }
      entries.set(clonedToken, copy)
      totalInlineBytes += copy.totalBytes
      return toHandle(copy)
    },

    registerMcpAppPopoutHost(input) {
      const childOriginMatch = new RegExp(
        `^${ARTIFACT_SCHEME}://([0-9a-f]{32})$`,
      ).exec(input.childOrigin)
      if (!childOriginMatch || !isValidArtifactToken(childOriginMatch[1])) {
        throw new TypeError(
          `Disallowed MCP App pop-out child origin: ${input.childOrigin}`,
        )
      }
      const ts = now()
      const token = mintToken()
      const bytes = encodeInlineUtf8(input.html, 'MCP App pop-out host HTML')
      if (bytes.byteLength > maxTotalInlineBytes) {
        throw new RangeError(
          `Artifact payload (${bytes.byteLength} bytes) exceeds registry inline budget`,
        )
      }
      evictForNewEntry(bytes.byteLength, childOriginMatch[1])
      const entry: InlineArtifactEntry = {
        mode: 'inline',
        token,
        scope: input.scope,
        title: input.title.trim() || 'App',
        kind: 'html',
        entryPath: 'index.html',
        mime: 'text/html; charset=utf-8',
        allowNetwork: false,
        allowedFrameOrigin: input.childOrigin,
        skipBridgeInjection: true,
        source: {
          kind: 'inline',
          messageId:
            `mcp-popout:${input.source.server}:${input.source.tool}`.slice(
              0,
              240,
            ),
          blockIndex: 0,
          language: 'html',
        },
        bytes,
        assets: new Map(),
        totalBytes: bytes.byteLength,
        createdAt: ts,
        updatedAt: ts,
      }
      entries.set(token, entry)
      totalInlineBytes += bytes.byteLength
      return toHandle(entry)
    },

    registerMcpApp(input) {
      const ts = now()
      const token = mintToken()
      const bytes = encodeInlineUtf8(input.html, 'MCP App HTML')
      if (bytes.byteLength > MCP_APP_MAX_HTML_BYTES) {
        throw new RangeError(
          `MCP App HTML (${bytes.byteLength} bytes) exceeds ${MCP_APP_MAX_HTML_BYTES}-byte limit`,
        )
      }
      if (bytes.byteLength > maxTotalInlineBytes) {
        throw new RangeError(
          `Artifact payload (${bytes.byteLength} bytes) exceeds registry inline budget`,
        )
      }
      const clonedCsp = cloneMcpUiCsp(input.csp)
      const allowNetwork = Boolean(
        clonedCsp.connectDomains?.length ||
          clonedCsp.resourceDomains?.length ||
          clonedCsp.frameDomains?.length,
      )
      evictForNewEntry(bytes.byteLength)
      const entry: McpAppArtifactEntry = {
        mode: 'mcp-app',
        token,
        scope: input.scope,
        title:
          input.title?.trim() || `${input.source.server}/${input.source.tool}`,
        kind: 'mcp-app',
        entryPath: 'index.html',
        mime: 'text/html; charset=utf-8',
        allowNetwork,
        mcpAppCsp: clonedCsp,
        source: {
          kind: 'mcp-app',
          server: input.source.server,
          tool: input.source.tool,
          resourceUri: input.source.resourceUri,
          csp: clonedCsp,
        },
        bytes,
        totalBytes: bytes.byteLength,
        createdAt: ts,
        updatedAt: ts,
      }
      entries.set(token, entry)
      totalInlineBytes += bytes.byteLength
      return toHandle(entry)
    },

    update(input) {
      if (!isValidArtifactToken(input.token)) {
        throw new TypeError('Invalid artifact token')
      }
      const existing = entries.get(input.token)
      if (!existing) {
        throw new Error(`Unknown artifact token: ${input.token}`)
      }
      if (existing.mode !== 'inline' || existing.source.kind !== 'inline') {
        throw new Error(
          'Only inline text artifacts can be updated in place; workspace and binary artifacts are immutable',
        )
      }
      if (isInternalPopoutHostEntry(existing)) {
        throw new Error('Internal pop-out host shells cannot be updated')
      }
      const nextMime = input.mime ?? existing.mime
      if (!isAllowedArtifactMime(nextMime)) {
        throw new TypeError(`Unsupported artifact MIME type: ${nextMime}`)
      }
      const nextBytes =
        input.content !== undefined
          ? encodeInlineUtf8(input.content, 'inline artifact content')
          : existing.bytes
      const builtAssets =
        input.assets !== undefined
          ? buildInlineAssets(input.assets)
          : {
              assets: existing.assets,
              bytes: existing.totalBytes - existing.bytes.byteLength,
            }
      const nextTotal = nextBytes.byteLength + builtAssets.bytes
      if (nextTotal > maxTotalInlineBytes) {
        throw new RangeError(
          `Artifact payload (${nextTotal} bytes) exceeds registry inline budget`,
        )
      }
      const delta = nextTotal - existing.totalBytes
      if (delta > 0) {
        evictForInlineGrowth(delta, existing.token)
      }
      totalInlineBytes += delta
      existing.bytes = nextBytes
      existing.assets = builtAssets.assets
      existing.totalBytes = nextTotal
      existing.mime = nextMime
      if (input.title !== undefined && input.title.trim().length > 0) {
        existing.title = input.title.trim()
      }
      existing.updatedAt = now()
      // Touch LRU position.
      entries.delete(existing.token)
      entries.set(existing.token, existing)
      return toHandle(existing)
    },

    setNetwork(token, allowNetwork) {
      if (!isValidArtifactToken(token)) {
        throw new TypeError('Invalid artifact token')
      }
      const existing = entries.get(token)
      if (!existing) {
        throw new Error(`Unknown artifact token: ${token}`)
      }
      if (existing.mode === 'mcp-app') {
        throw new Error(
          'Cannot override network policy on MCP App artifacts; CSP is fixed by validated resource metadata',
        )
      }
      if (isInternalPopoutHostEntry(existing)) {
        throw new Error(
          'Cannot override network policy on internal pop-out host shells',
        )
      }
      existing.allowNetwork = allowNetwork
      existing.updatedAt = now()
      entries.delete(token)
      entries.set(token, existing)
      return toHandle(existing)
    },

    get(token) {
      if (!isValidArtifactToken(token)) return undefined
      const existing = entries.get(token)
      if (!existing) return undefined
      // Refresh LRU recency.
      entries.delete(token)
      entries.set(token, existing)
      return existing
    },

    peek(token) {
      if (!isValidArtifactToken(token)) return undefined
      return entries.get(token)
    },

    revoke(token) {
      if (!isValidArtifactToken(token)) return false
      return deleteEntry(token)
    },

    revokeScope(scope) {
      let removed = 0
      for (const [token, entry] of [...entries.entries()]) {
        if (entry.scope === scope) {
          if (deleteEntry(token)) removed++
        }
      }
      return removed
    },

    list(scope) {
      const result: ArtifactSessionHandle[] = []
      for (const entry of entries.values()) {
        if (isInternalPopoutHostEntry(entry)) continue
        if (scope === undefined || entry.scope === scope) {
          result.push(toHandle(entry))
        }
      }
      return result
    },

    size() {
      return entries.size
    },

    dispose() {
      const tokens = [...entries.keys()]
      entries.clear()
      totalInlineBytes = 0
      for (const token of tokens) {
        onRevoke?.(token)
      }
    },
  }
}
