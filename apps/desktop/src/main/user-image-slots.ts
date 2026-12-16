import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import {
  attachmentMimeType,
  isImageMimeType,
} from '../shared/attachment-mime.ts'
import type { UserImage } from '../shared/bridge.ts'

type Slot = {
  image: UserImage
  mimeType?: string
  blobId?: string
  data?: string
}

type Row = Awaited<
  ReturnType<VelaRuntime['sessions']['messages']>
>['messages'][number]

export function userMedia({
  role,
  kind,
  content,
  details,
}: {
  kind: string
  role: string | null
  content: unknown
  details?: unknown
}) {
  const slots: Slot[] = []
  const files: string[] = []
  if (role !== 'user' || kind !== 'message') return { slots, files }
  if (
    details &&
    typeof details === 'object' &&
    'attachments' in details &&
    Array.isArray(details.attachments)
  ) {
    for (const att of details.attachments) {
      if (typeof att?.name !== 'string') continue
      const name = att.name.split(/[\\/]/).pop() || 'Image'
      const mimeType = attachmentMimeType(
        name,
        typeof att.mimeType === 'string' ? att.mimeType : undefined,
      )
      if (isImageMimeType(mimeType))
        slots.push({
          image: { source: 'original', name },
          mimeType,
          blobId: att.blobId,
        })
      else files.push(name)
    }
  }
  // Normalization can omit individual parts. Never zip surviving parts to originals.
  if (!slots.length && Array.isArray(content)) {
    for (const part of content)
      if (part?.type === 'image')
        slots.push({
          image: { source: 'retained', name: 'Retained image' },
          mimeType: part.mimeType,
          data: part.data,
        })
  }
  return { slots, files }
}

export function imageCommit(
  event: Extract<RuntimeEvent, { type: 'message_committed' }>,
) {
  return (
    !event.customType &&
    event.message.role === 'user' &&
    (event.details?.attachments?.length ||
      (Array.isArray(event.message.content) &&
        event.message.content.some(
          (p) =>
            p.type === 'image' ||
            (p.type === 'text' && p.text.startsWith('(image omitted: ')),
        )))
  )
}

export function withUserMessage<T>(
  rt: VelaRuntime,
  sessionId: string,
  messageId: string,
  read: (message: Row, current: () => boolean) => Promise<T>,
) {
  return withActiveMessage(rt, sessionId, messageId, async (row, current) =>
    row.role === 'user' ? read(row, current) : undefined,
  )
}

// Navigation may invalidate a lookup or a blob read already in flight.
export async function withActiveMessage<T>(
  rt: VelaRuntime,
  sessionId: string,
  messageId: string,
  read: (message: Row, current: () => boolean) => Promise<T>,
): Promise<T | undefined> {
  let active = true
  const unsubscribe = rt.events.subscribe((e) => {
    if (
      e.sessionId === sessionId &&
      (e.type === 'session_reset' ||
        (e.type === 'branch_changed' && e.navigation))
    )
      active = false
  })
  try {
    const {
      messages: [row],
    } = await rt.sessions.messages({
      sessionId,
      aroundMessageId: messageId,
      limit: 1,
    })
    if (
      !active ||
      row?.sessionId !== sessionId ||
      row.id !== messageId ||
      row.kind !== 'message'
    )
      return
    const result = await read(row, () => active)
    if (active) return result
  } catch (error) {
    if (
      active &&
      !(
        error instanceof Error &&
        error.message.includes('no longer on the active session branch')
      )
    )
      throw error
  } finally {
    unsubscribe()
  }
}
