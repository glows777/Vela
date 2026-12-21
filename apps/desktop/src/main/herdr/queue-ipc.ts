/**
 * Pure IPC request validation and dispatch helpers for Herdr queue & mid-turn steer.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import {
  HERDR_MAX_PUT_BYTES,
  HERDR_MAX_QUEUE_ATTACHMENTS,
  type HerdrEnqueueMessageInput,
  type HerdrQueueAttachmentInput,
  type HerdrQueueItemInput,
  type HerdrSendQueuedNowInput,
  type HerdrSteerMessageInput,
} from '../../shared/herdr.ts'
import { validatePutPayload } from './commands.ts'
import {
  assertIdentifier,
  assertIntRange,
  assertPutName,
  assertString,
  assertTerminal,
  MAX_TEXT_LENGTH,
} from './ipc-validate.ts'
import { isRecord } from './model.ts'
import type { HerdrQueueServiceLike } from './queue-service.ts'

const MAX_QUEUE_ID_LENGTH = 64
const MAX_MIME_LENGTH = 256

export type HerdrQueueRequestMethod =
  | 'enqueueMessage'
  | 'steerMessage'
  | 'sendQueuedNow'
  | 'takeQueuedMessage'
  | 'removeQueuedMessage'
  | 'clearQueue'

function assertQueueAttachments(
  value: unknown,
): HerdrQueueAttachmentInput[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new TypeError('attachments must be an array')
  }
  if (value.length > HERDR_MAX_QUEUE_ATTACHMENTS) {
    throw new RangeError(
      `attachments exceeds ${HERDR_MAX_QUEUE_ATTACHMENTS} items`,
    )
  }
  return value.map((entry, idx) => {
    if (!isRecord(entry)) {
      throw new TypeError(`attachments[${idx}] must be an object`)
    }
    const name = assertPutName(entry.name)
    if (typeof entry.isImage !== 'boolean') {
      throw new TypeError(`attachments[${idx}].isImage must be a boolean`)
    }
    const size = assertIntRange(
      entry.size,
      `attachments[${idx}].size`,
      0,
      HERDR_MAX_PUT_BYTES,
    )
    if (typeof entry.dataBase64 !== 'string') {
      throw new TypeError(`attachments[${idx}].dataBase64 must be a string`)
    }
    validatePutPayload(entry.dataBase64)
    const mimeType =
      entry.mimeType === undefined
        ? undefined
        : assertString(
            entry.mimeType,
            `attachments[${idx}].mimeType`,
            MAX_MIME_LENGTH,
          )
    return {
      name,
      ...(mimeType !== undefined ? { mimeType } : {}),
      isImage: entry.isImage,
      size,
      dataBase64: entry.dataBase64,
    }
  })
}

function assertQueueMessagePayload(
  value: unknown,
  method: 'enqueueMessage' | 'steerMessage',
): HerdrEnqueueMessageInput & HerdrSteerMessageInput {
  if (!isRecord(value)) {
    throw new TypeError(`${method} input must be an object`)
  }
  const terminal = assertTerminal(value.terminal)
  const text = assertString(value.text, 'text', MAX_TEXT_LENGTH)
  const wireText =
    value.wireText === undefined
      ? undefined
      : assertString(value.wireText, 'wireText', MAX_TEXT_LENGTH)
  const contextPrefix =
    value.contextPrefix === undefined
      ? undefined
      : assertString(value.contextPrefix, 'contextPrefix', MAX_TEXT_LENGTH)
  const attachments = assertQueueAttachments(value.attachments)
  if (!text.trim() && (!attachments || attachments.length === 0)) {
    throw new TypeError(`${method} requires text or at least one attachment`)
  }
  return {
    terminal,
    text,
    ...(wireText !== undefined ? { wireText } : {}),
    ...(contextPrefix !== undefined ? { contextPrefix } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  }
}

function assertSendQueuedNowInput(value: unknown): HerdrSendQueuedNowInput {
  if (!isRecord(value)) {
    throw new TypeError('sendQueuedNow input must be an object')
  }
  const terminal = assertTerminal(value.terminal)
  const id =
    value.id === undefined
      ? undefined
      : assertIdentifier(value.id, 'id', MAX_QUEUE_ID_LENGTH)
  return {
    terminal,
    ...(id !== undefined ? { id } : {}),
  }
}

function assertQueueItemInput(
  value: unknown,
  method: 'takeQueuedMessage' | 'removeQueuedMessage',
): HerdrQueueItemInput {
  if (!isRecord(value)) {
    throw new TypeError(`${method} input must be an object`)
  }
  return {
    terminal: assertTerminal(value.terminal),
    id: assertIdentifier(value.id, 'id', MAX_QUEUE_ID_LENGTH),
  }
}

export function dispatchHerdrQueueRequest(
  service: HerdrQueueServiceLike | undefined,
  method: HerdrQueueRequestMethod,
  request: Record<string, unknown>,
): unknown {
  if (!service) {
    throw new Error('Herdr queue service is unavailable')
  }
  switch (method) {
    case 'enqueueMessage':
      return service.enqueueMessage(
        assertQueueMessagePayload(request.input, 'enqueueMessage'),
      )
    case 'steerMessage':
      return service.steerMessage(
        assertQueueMessagePayload(request.input, 'steerMessage'),
      )
    case 'sendQueuedNow':
      return service.sendQueuedNow(assertSendQueuedNowInput(request.input))
    case 'takeQueuedMessage':
      return service.takeQueuedMessage(
        assertQueueItemInput(request.input, 'takeQueuedMessage'),
      )
    case 'removeQueuedMessage':
      return service.removeQueuedMessage(
        assertQueueItemInput(request.input, 'removeQueuedMessage'),
      )
    case 'clearQueue':
      service.clearQueue(assertTerminal(request.terminal))
      return
  }
}
