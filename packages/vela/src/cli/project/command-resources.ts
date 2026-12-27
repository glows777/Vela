/**
 * Resource command executors (`memory`, `library`, `message`) and shared input
 * readers for `vela project`.
 */

import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import {
  formatLibraryOutput,
  formatMemoryOutput,
  formatMessageOutput,
} from './format.ts'
import {
  DEFAULT_RPC_TIMEOUT_MS,
  type ProjectRpcClient,
  ProjectRpcError,
} from './transport.ts'
import {
  MAX_INLINE_ARTIFACT_BYTES,
  type ProjectLibraryCommand,
  type ProjectMemoryCommand,
  type ProjectMessageCommand,
} from './types.ts'

export interface ProjectInputSource {
  cwd: string
  readStdin?: () => Promise<Buffer>
  isStdinTTY?: boolean
}

export class ProjectInputError extends Error {
  readonly exitCode = 2
  constructor(message: string) {
    super(message)
    this.name = 'ProjectInputError'
  }
}

async function readProcessStdin(): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export async function readTextInput(
  source: ProjectInputSource,
  explicitText: string | undefined,
  filePath: string | undefined,
  label: string,
): Promise<string> {
  if (explicitText !== undefined) return explicitText
  if (filePath !== undefined) {
    if (filePath === '-') {
      const buf = await (source.readStdin ?? readProcessStdin)()
      const text = buf.toString('utf8').trim()
      if (!text) throw new ProjectInputError(`Empty ${label} on stdin`)
      return text
    }
    const text = await readFile(resolve(source.cwd, filePath), 'utf8')
    if (!text.trim()) {
      throw new ProjectInputError(`File "${filePath}" for ${label} is empty`)
    }
    return text
  }
  const isTTY = source.isStdinTTY ?? Boolean(process.stdin.isTTY)
  if (!isTTY) {
    const buf = await (source.readStdin ?? readProcessStdin)()
    const text = buf.toString('utf8').trim()
    if (text) return text
  }
  throw new ProjectInputError(
    `Missing ${label}: pass it as an argument or via stdin`,
  )
}

function assertInlineArtifactSizeFits(
  sizeBytes: number,
  forceBase64: boolean,
  label: string,
): void {
  if (sizeBytes > MAX_INLINE_ARTIFACT_BYTES) {
    throw new ProjectInputError(
      `${label} exceeds ${MAX_INLINE_ARTIFACT_BYTES}-byte inline RPC limit (got ${sizeBytes} bytes).`,
    )
  }
  if (forceBase64) {
    const encodedSize = Math.ceil(sizeBytes / 3) * 4
    if (encodedSize > MAX_INLINE_ARTIFACT_BYTES) {
      throw new ProjectInputError(
        `Base64-encoded ${label} exceeds ${MAX_INLINE_ARTIFACT_BYTES}-byte inline RPC limit (got ${encodedSize} bytes).`,
      )
    }
  }
}

async function readLocalArtifactFile(
  absPath: string,
  forceBase64: boolean,
  displayPath: string,
): Promise<Buffer> {
  const info = await stat(absPath)
  if (!info.isFile()) {
    throw new ProjectInputError(
      `Artifact source "${displayPath}" is not a regular file.`,
    )
  }
  assertInlineArtifactSizeFits(
    info.size,
    forceBase64,
    `Artifact "${displayPath}"`,
  )
  return await readFile(absPath)
}

function encodeInlineBuffer(
  buf: Buffer,
  forceBase64: boolean,
): { content: string; encoding: 'utf8' | 'base64' } {
  if (forceBase64) {
    const content = buf.toString('base64')
    if (content.length > MAX_INLINE_ARTIFACT_BYTES) {
      throw new ProjectInputError(
        `Encoded artifact exceeds ${MAX_INLINE_ARTIFACT_BYTES}-byte inline RPC limit (got ${content.length} bytes).`,
      )
    }
    return { content, encoding: 'base64' }
  }
  if (!buf.includes(0)) {
    try {
      const text = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(buf)
      if (text.length > MAX_INLINE_ARTIFACT_BYTES) {
        throw new ProjectInputError(
          `Artifact content exceeds ${MAX_INLINE_ARTIFACT_BYTES}-character inline RPC limit (got ${text.length}).`,
        )
      }
      return { content: text, encoding: 'utf8' }
    } catch (error) {
      if (error instanceof ProjectInputError) throw error
    }
  }
  const content = buf.toString('base64')
  if (content.length > MAX_INLINE_ARTIFACT_BYTES) {
    throw new ProjectInputError(
      `Encoded binary artifact exceeds ${MAX_INLINE_ARTIFACT_BYTES}-byte inline RPC limit (got ${content.length} bytes).`,
    )
  }
  return { content, encoding: 'base64' }
}

export async function executeMemoryCommand(
  source: ProjectInputSource,
  client: ProjectRpcClient,
  command: ProjectMemoryCommand,
  projectSlug: string | undefined,
): Promise<{ data: unknown; text: string }> {
  const slugField = projectSlug ? { projectSlug } : {}
  const layerField = command.layer ? { layer: command.layer } : {}
  const defaultThreadId = client.envContext.threadId

  switch (command.action) {
    case 'list': {
      const data = await client.call({
        method: 'memory',
        action: 'list',
        ...slugField,
        ...layerField,
        ...(command.includeAccount !== undefined
          ? { includeAccount: command.includeAccount }
          : {}),
      })
      return { data, text: formatMemoryOutput('list', data) }
    }
    case 'read': {
      const data = await client.call({
        method: 'memory',
        action: 'read',
        ...slugField,
        ...layerField,
        filename: command.filename,
        ...(command.touchReadAt ? { touchReadAt: true } : {}),
      })
      if (data === null || data === undefined) {
        throw new ProjectRpcError({
          kind: 'rpc',
          status: 404,
          message: `Memory file "${command.filename}" not found.`,
        })
      }
      return { data, text: formatMemoryOutput('read', data) }
    }
    case 'search': {
      const data = await client.call({
        method: 'memory',
        action: 'search',
        ...slugField,
        ...layerField,
        query: command.query,
        ...(command.topK !== undefined ? { topK: command.topK } : {}),
        ...(command.includeAccount !== undefined
          ? { includeAccount: command.includeAccount }
          : {}),
      })
      return { data, text: formatMemoryOutput('search', data) }
    }
    case 'save': {
      const content = await readTextInput(
        source,
        command.content,
        command.file,
        'memory content (--content, --file, or stdin)',
      )
      const type =
        command.type ?? (command.layer === 'account' ? 'user' : 'project')
      const sourceThreadId = command.sourceThreadId ?? defaultThreadId
      const data = await client.call({
        method: 'memory',
        action: 'save',
        ...slugField,
        ...layerField,
        name: command.name,
        type,
        content,
        ...(command.description !== undefined
          ? { description: command.description }
          : {}),
        ...(command.filename !== undefined
          ? { filename: command.filename }
          : {}),
        ...(sourceThreadId ? { sourceThreadId } : {}),
        ...(command.sources?.length ? { sources: command.sources } : {}),
      })
      return { data, text: formatMemoryOutput('save', data) }
    }
    case 'add': {
      const text = await readTextInput(
        source,
        command.text,
        undefined,
        'memory note',
      )
      const sourceThreadId = command.sourceThreadId ?? defaultThreadId
      const data = await client.call({
        method: 'memory',
        action: 'quickAdd',
        ...slugField,
        ...layerField,
        text,
        ...(command.name !== undefined ? { name: command.name } : {}),
        ...(command.description !== undefined
          ? { description: command.description }
          : {}),
        ...(command.type ? { type: command.type } : {}),
        ...(sourceThreadId ? { sourceThreadId } : {}),
      })
      return { data, text: formatMemoryOutput('add', data) }
    }
    case 'delete': {
      const data = await client.call({
        method: 'memory',
        action: 'delete',
        ...slugField,
        ...layerField,
        filename: command.filename,
      })
      return { data, text: formatMemoryOutput('delete', data) }
    }
    case 'lint': {
      const data = await client.call({
        method: 'memory',
        action: 'lint',
        ...slugField,
        ...layerField,
        ...(command.includeAccount !== undefined
          ? { includeAccount: command.includeAccount }
          : {}),
      })
      return { data, text: formatMemoryOutput('lint', data) }
    }
  }
}

export async function executeLibraryCommand(
  source: ProjectInputSource,
  client: ProjectRpcClient,
  command: ProjectLibraryCommand,
  projectSlug: string | undefined,
): Promise<{ data: unknown; text: string }> {
  const slugField = projectSlug ? { projectSlug } : {}
  switch (command.action) {
    case 'list': {
      const data = await client.call({
        method: 'library',
        action: 'listTree',
        ...slugField,
        ...(command.type ? { type: command.type } : {}),
        ...(command.sortBy ? { sortBy: command.sortBy } : {}),
        ...(command.sortDir ? { sortDir: command.sortDir } : {}),
        ...(command.includeLinkedContents !== undefined
          ? { includeLinkedContents: command.includeLinkedContents }
          : {}),
        ...(command.maxDepth !== undefined
          ? { maxDepth: command.maxDepth }
          : {}),
      })
      return { data, text: formatLibraryOutput('list', data) }
    }
    case 'read': {
      const data = await client.call({
        method: 'library',
        action: 'readFile',
        ...slugField,
        targetPath: command.targetPath,
        ...(command.offset !== undefined ? { offset: command.offset } : {}),
        ...(command.maxBytes !== undefined
          ? { maxBytes: command.maxBytes }
          : {}),
        ...(command.linkedFolderId !== undefined
          ? { linkedFolderId: command.linkedFolderId }
          : {}),
      })
      return { data, text: formatLibraryOutput('read', data) }
    }
    case 'register-artifact': {
      const sourceThreadId =
        command.sourceThreadId ?? client.envContext.threadId
      const description =
        command.title && command.description
          ? `${command.title} — ${command.description}`
          : (command.title ?? command.description)

      let relativePath = command.relativePathOverride ?? command.targetPath
      let contentPayload:
        | { content: string; encoding: 'utf8' | 'base64' }
        | undefined

      if (command.content !== undefined) {
        if (command.content.length > MAX_INLINE_ARTIFACT_BYTES) {
          throw new ProjectInputError(
            `Artifact content exceeds ${MAX_INLINE_ARTIFACT_BYTES}-character inline RPC limit.`,
          )
        }
        contentPayload = {
          content: command.content,
          encoding: command.base64 ? 'base64' : 'utf8',
        }
      } else if (command.file !== undefined) {
        const buf =
          command.file === '-'
            ? await (source.readStdin ?? readProcessStdin)()
            : await readLocalArtifactFile(
                resolve(source.cwd, command.file),
                Boolean(command.base64),
                command.file,
              )
        contentPayload = encodeInlineBuffer(buf, Boolean(command.base64))
      } else if (command.sourcePath === undefined) {
        const candidatePath = resolve(source.cwd, command.targetPath)
        const info = await stat(candidatePath).catch(() => null)
        if (info?.isFile()) {
          assertInlineArtifactSizeFits(
            info.size,
            Boolean(command.base64),
            `Artifact "${command.targetPath}"`,
          )
          const buf = await readFile(candidatePath)
          contentPayload = encodeInlineBuffer(buf, Boolean(command.base64))
          if (!command.relativePathOverride) {
            const cleaned = command.targetPath.replace(/^\.\/+/, '')
            relativePath =
              isAbsolute(command.targetPath) || cleaned.startsWith('..')
                ? basename(candidatePath)
                : cleaned
          }
        }
      }

      const data = await client.call({
        method: 'library',
        action: 'registerArtifact',
        ...slugField,
        relativePath,
        ...(contentPayload ? contentPayload : {}),
        ...(command.sourcePath !== undefined
          ? { sourcePath: command.sourcePath }
          : {}),
        ...(sourceThreadId ? { sourceThreadId } : {}),
        ...(command.sourceThreadTitle
          ? { sourceThreadTitle: command.sourceThreadTitle }
          : {}),
        ...(description ? { description } : {}),
        ...(command.overwrite !== undefined
          ? { overwrite: command.overwrite }
          : {}),
      })
      return { data, text: formatLibraryOutput('register-artifact', data) }
    }
  }
}

export async function executeMessageCommand(
  source: ProjectInputSource,
  client: ProjectRpcClient,
  command: ProjectMessageCommand,
  projectSlug: string | undefined,
): Promise<{ data: unknown; text: string }> {
  const fromThreadId = client.envContext.threadId
  switch (command.action) {
    case 'notify': {
      const body = await readTextInput(
        source,
        command.body,
        undefined,
        'message body',
      )
      const data = await client.call({
        method: 'message',
        action: 'notify',
        ...(projectSlug ? { fromProjectSlug: projectSlug } : {}),
        toProjectSlug: command.targetSlug,
        body,
        ...(command.correlationId
          ? { correlationId: command.correlationId }
          : {}),
        ...(command.hop !== undefined ? { hop: command.hop } : {}),
        ...(fromThreadId ? { fromThreadId } : {}),
      })
      return { data, text: formatMessageOutput('notify', data) }
    }
    case 'ask': {
      const body = await readTextInput(
        source,
        command.body,
        undefined,
        'message body',
      )
      const askTimeout = command.timeoutMs ?? 120_000
      const transportTimeout = Math.max(
        client.envContext.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
        askTimeout + 15_000,
      )
      const data = await client.call(
        {
          method: 'message',
          action: 'ask',
          ...(projectSlug ? { fromProjectSlug: projectSlug } : {}),
          toProjectSlug: command.targetSlug,
          body,
          ...(command.timeoutMs !== undefined
            ? { timeoutMs: command.timeoutMs }
            : {}),
          ...(command.correlationId
            ? { correlationId: command.correlationId }
            : {}),
          ...(command.hop !== undefined ? { hop: command.hop } : {}),
          ...(fromThreadId ? { fromThreadId } : {}),
        },
        { timeoutMs: transportTimeout },
      )
      return { data, text: formatMessageOutput('ask', data) }
    }
    case 'reply': {
      const body = await readTextInput(
        source,
        command.body,
        undefined,
        'reply body',
      )
      const data = await client.call({
        method: 'message',
        action: 'reply',
        ...(projectSlug ? { fromProjectSlug: projectSlug } : {}),
        correlationId: command.correlationId,
        body,
        ...(fromThreadId ? { fromThreadId } : {}),
      })
      return { data, text: formatMessageOutput('reply', data) }
    }
    case 'pending': {
      const data = await client.call({
        method: 'message',
        action: 'listPendingApprovals',
        ...(projectSlug ? { projectSlug } : {}),
      })
      return { data, text: formatMessageOutput('pending', data) }
    }
    case 'grants': {
      const data = await client.call({
        method: 'message',
        action: 'listGrants',
        ...(projectSlug ? { projectSlug } : {}),
      })
      return { data, text: formatMessageOutput('grants', data) }
    }
  }
}
