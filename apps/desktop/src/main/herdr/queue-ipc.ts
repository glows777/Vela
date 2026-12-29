/**
 * Pure IPC request validation and dispatch helpers for Herdr queue & mid-turn steer.
 * Backed by the shared Zod v4 schemas in `shared/protocol/herdr-queue-schemas.ts`.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import type { z } from 'zod'
import { terminalSchema } from '../../shared/protocol/herdr-input-schemas.ts'
import {
  HerdrEnqueueMessageInputSchema,
  HerdrQueueItemInputSchema,
  HerdrSendQueuedNowInputSchema,
  HerdrSteerMessageInputSchema,
} from '../../shared/protocol/herdr-queue-schemas.ts'
import { validatePutPayload } from './commands.ts'
import type { HerdrQueueServiceLike } from './queue-service.ts'

export type HerdrQueueRequestMethod =
  | 'enqueueMessage'
  | 'steerMessage'
  | 'sendQueuedNow'
  | 'takeQueuedMessage'
  | 'removeQueuedMessage'
  | 'clearQueue'

function parseWithSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  fallback: string,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const message = issue?.message ?? fallback
    if (message.includes('exceeds') || message.includes('must be >=')) {
      throw new RangeError(message)
    }
    throw new TypeError(message)
  }
  return parsed.data
}

function validateQueueAttachmentsBase64(
  attachments: ReadonlyArray<{ dataBase64: string }> | undefined,
): void {
  if (!attachments) return
  for (const attachment of attachments) {
    validatePutPayload(attachment.dataBase64)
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
    case 'enqueueMessage': {
      const input = parseWithSchema(
        HerdrEnqueueMessageInputSchema,
        request.input,
        'enqueueMessage input must be an object',
      )
      validateQueueAttachmentsBase64(input.attachments)
      return service.enqueueMessage(input)
    }
    case 'steerMessage': {
      const input = parseWithSchema(
        HerdrSteerMessageInputSchema,
        request.input,
        'steerMessage input must be an object',
      )
      validateQueueAttachmentsBase64(input.attachments)
      return service.steerMessage(input)
    }
    case 'sendQueuedNow': {
      const input = parseWithSchema(
        HerdrSendQueuedNowInputSchema,
        request.input,
        'sendQueuedNow input must be an object',
      )
      return service.sendQueuedNow(input)
    }
    case 'takeQueuedMessage': {
      const input = parseWithSchema(
        HerdrQueueItemInputSchema,
        request.input,
        'takeQueuedMessage input must be an object',
      )
      return service.takeQueuedMessageAsync
        ? service.takeQueuedMessageAsync(input)
        : service.takeQueuedMessage(input)
    }
    case 'removeQueuedMessage': {
      const input = parseWithSchema(
        HerdrQueueItemInputSchema,
        request.input,
        'removeQueuedMessage input must be an object',
      )
      return service.removeQueuedMessage(input)
    }
    case 'clearQueue': {
      const terminal = parseWithSchema(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      service.clearQueue(terminal)
      return
    }
  }
}
