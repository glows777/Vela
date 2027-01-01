/**
 * Zod v4 input and wire DTO schemas for Herdr Scheduled Send and Archived Chats.
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import {
  boundedString,
  identifierString,
  MAX_TEXT_LENGTH,
  terminalSchema,
} from './herdr-input-schemas.ts'

const MAX_ARCHIVE_ID_LENGTH = 128

export const archiveIdSchema = identifierString(
  'archiveId',
  MAX_ARCHIVE_ID_LENGTH,
)

export const HerdrScheduledSendSchema = z
  .object({
    terminal: z.string(),
    text: z.string(),
    sendAt: z.number().int(),
    createdAt: timestampMs(),
    lastError: z.string().optional(),
  })
  .meta({ id: 'HerdrScheduledSend' })

export const HerdrSetScheduledSendInputSchema = z
  .object({
    terminal: terminalSchema,
    text: boundedString('text', MAX_TEXT_LENGTH).refine(
      (value) => value.trim().length > 0,
      { message: 'Scheduled prompt text must not be empty' },
    ),
    sendAt: z
      .number({ error: 'sendAt must be an integer timestamp' })
      .int({ error: 'sendAt must be an integer timestamp' })
      .min(0, { error: 'sendAt must be >= 0' }),
  })
  .meta({ id: 'HerdrSetScheduledSendInput' })

export const HerdrArchivedChatSourceSchema = z
  .enum(['archived', 'past'])
  .meta({ id: 'HerdrArchivedChatSource' })

export const HerdrArchivedChatSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    engine: z.string(),
    machine: z.string().nullable(),
    cwd: z.string(),
    spaceId: z.string().optional(),
    spaceName: z.string().optional(),
    sessionId: z.string().optional(),
    transcriptPath: z.string().optional(),
    terminalAddress: z.string(),
    archivedAt: timestampMs(),
    canReopen: z.boolean(),
    source: HerdrArchivedChatSourceSchema.optional(),
  })
  .meta({ id: 'HerdrArchivedChat' })
