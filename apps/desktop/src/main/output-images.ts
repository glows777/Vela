import { createHash } from 'node:crypto'
import type { VelaRuntime } from '@glows777/vela'
import type { ReadOutputImageInput } from '../shared/images.ts'
import {
  decodeImageBytes,
  imageData,
  rasterDataUrl,
  record,
} from './image-data.ts'
import { historyOwner } from './message-search.ts'
import {
  isOutputImagePart,
  resultParts,
  verifiesDeliveredImage,
} from './output-image-parts.ts'
import { MAX_ATTACHMENT_BYTES } from './runtime-attachments.ts'
import { withActiveMessage } from './user-image-slots.ts'

type AuthorizedImageResolver = (
  identity: string,
  load: () => Promise<string | undefined>,
) => Promise<string | undefined>

async function readBlob(
  rt: VelaRuntime,
  sessionId: string,
  id: string,
  messageId?: string,
  current?: () => boolean,
  resolve?: AuthorizedImageResolver,
) {
  const blob = await rt.blobs.get(id)
  if (
    current?.() === false ||
    !blob ||
    blob.id !== id ||
    blob.sessionId !== sessionId ||
    blob.direction !== 'outbound' ||
    (blob.messageId !== null && blob.messageId !== messageId) ||
    blob.sizeBytes > MAX_ATTACHMENT_BYTES
  )
    return
  const load = async () => {
    const bytes = Buffer.from(await rt.blobs.read(id))
    if (
      current?.() === false ||
      bytes.length !== blob.sizeBytes ||
      createHash('sha256').update(bytes).digest('hex') !== blob.sha256
    )
      return
    return rasterDataUrl(bytes)
  }
  if (!resolve) return load()
  const identity = JSON.stringify([
    'out-blob',
    sessionId,
    messageId ?? '',
    id,
    blob.sha256,
    blob.sizeBytes,
  ])
  return resolve(identity, load)
}

async function imageUrl(
  rt: VelaRuntime,
  sessionId: string,
  part: unknown,
  messageId?: string,
  current?: () => boolean,
  resolve?: AuthorizedImageResolver,
) {
  if (!isOutputImagePart(part)) return
  const entry = record(part)
  if (entry?.type === 'image-ref') {
    if (typeof entry.blobId === 'string')
      return readBlob(rt, sessionId, entry.blobId, messageId, current, resolve)
    return
  }
  const bytes = decodeImageBytes(imageData(entry))
  if (!bytes) return
  if (!resolve) return rasterDataUrl(bytes)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const identity = JSON.stringify([
    'out-inline',
    sessionId,
    messageId ?? '',
    sha,
    bytes.length,
  ])
  return resolve(identity, async () => rasterDataUrl(bytes))
}

function position(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export async function readOutputImage(
  rt: VelaRuntime,
  input: ReadOutputImageInput,
  pinned: readonly string[],
  resolve?: AuthorizedImageResolver,
) {
  if (
    !input ||
    typeof input.sessionId !== 'string' ||
    !input.sessionId ||
    !record(input.ref)
  )
    return
  const { sessionId, ref } = input
  const [session, owner] = await Promise.all([
    rt.sessions.get(sessionId),
    historyOwner(rt, pinned),
  ])
  const scope = session && (await owner(session))
  if (!scope) return
  if (ref.kind === 'delivered') {
    if (
      scope.ownership.channel === 'lark' &&
      verifiesDeliveredImage(sessionId, ref)
    )
      return readBlob(
        rt,
        sessionId,
        ref.blobId,
        ref.messageId,
        undefined,
        resolve,
      )
    return
  }
  if (ref.kind === 'event') {
    if (!position(ref.item) || !position(ref.seq) || ref.seq === 0) return
    const [event] = await rt.events.list({
      sessionId,
      afterSeq: ref.seq - 1,
      limit: 1,
    })
    if (
      event?.type !== 'tool_finished' ||
      event.sessionId !== sessionId ||
      event.seq !== ref.seq ||
      event.runId !== ref.runId ||
      event.toolCallId !== ref.callId ||
      (await rt.sessions.status(sessionId)).activeRunId !== ref.runId
    )
      return
    const url = await imageUrl(
      rt,
      sessionId,
      resultParts(event.result, event.toolName)[ref.item],
      undefined,
      undefined,
      resolve,
    )
    if ((await rt.sessions.status(sessionId)).activeRunId === ref.runId)
      return url
    return
  }
  if (
    (ref.kind !== 'message' && ref.kind !== 'native') ||
    typeof ref.messageId !== 'string' ||
    !ref.messageId
  )
    return
  return withActiveMessage(
    rt,
    sessionId,
    ref.messageId,
    async (row, current) => {
      if (
        ref.kind === 'native' &&
        row.role === 'assistant' &&
        position(ref.item)
      ) {
        const tools = record(row.details)?.tools
        const tool = Array.isArray(tools)
          ? tools.find((tool) => record(tool)?.id === ref.callId)
          : undefined
        const name = typeof tool?.name === 'string' ? tool.name : undefined
        return imageUrl(
          rt,
          sessionId,
          resultParts(tool?.output ?? tool?.content, name)[ref.item],
          row.id,
          current,
          resolve,
        )
      }
      if (
        ref.kind !== 'message' ||
        !position(ref.part) ||
        !Array.isArray(row.content)
      )
        return
      const part = row.content[ref.part]
      if (ref.item === undefined && row.role === 'assistant')
        return imageUrl(rt, sessionId, part, row.id, current, resolve)
      if (
        typeof ref.item === 'number' &&
        position(ref.item) &&
        (row.role === 'tool' || row.role === 'assistant') &&
        part?.type === 'tool_result' &&
        part.toolCallId === ref.callId
      )
        return imageUrl(
          rt,
          sessionId,
          resultParts(part.output)[ref.item],
          row.id,
          current,
          resolve,
        )
    },
  )
}
