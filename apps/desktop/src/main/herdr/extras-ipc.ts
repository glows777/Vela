/**
 * Pure IPC request validation and dispatch helpers for Herdr Scheduled Send
 * and Archived Chats. Kept free of `electron` imports for direct Bun testing.
 */

import type { z } from 'zod'
import {
  archiveIdSchema,
  HerdrSetScheduledSendInputSchema,
} from '../../shared/protocol/herdr-extras-schemas.ts'
import { terminalSchema } from '../../shared/protocol/herdr-input-schemas.ts'
import {
  HerdrSetPermissionModeInputSchema,
  HerdrTranscriptSearchInputSchema,
} from '../../shared/protocol/herdr-search-perm-schemas.ts'
import { HerdrSnoozeTerminalInputSchema } from '../../shared/protocol/herdr-snooze-ongoing-schemas.ts'
import type { HerdrArchiveServiceLike } from './archive-service.ts'
import type { HerdrPermissionServiceLike } from './permission-service.ts'
import type { HerdrScheduledSendServiceLike } from './scheduled-send.ts'
import type { HerdrSnoozeServiceLike } from './snooze-service.ts'
import type { HerdrTranscriptSearchServiceLike } from './transcript-search.ts'

export type HerdrScheduledSendRequestMethod =
  | 'setScheduledSend'
  | 'cancelScheduledSend'
  | 'sendScheduledNow'

export type HerdrSnoozeRequestMethod =
  | 'snoozeTerminal'
  | 'resumeSnoozedNow'
  | 'cancelSnooze'

export type HerdrArchiveRequestMethod =
  | 'archiveTerminal'
  | 'listArchivedChats'
  | 'getArchivedTranscript'
  | 'loadEarlierArchivedTranscript'
  | 'reopenArchivedChat'
  | 'forgetArchivedChat'

export type HerdrPermissionRequestMethod =
  | 'getPermissionState'
  | 'setPermissionMode'

function parseOrThrow<T>(
  schema: z.ZodType<T>,
  value: unknown,
  fallback: string,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? fallback
    if (message.includes('exceeds') || message.includes('must be >=')) {
      throw new RangeError(message)
    }
    throw new TypeError(message)
  }
  return parsed.data
}

export function dispatchHerdrScheduledSendRequest(
  service: HerdrScheduledSendServiceLike | undefined,
  method: HerdrScheduledSendRequestMethod,
  request: Record<string, unknown>,
): unknown {
  if (!service) {
    throw new Error('Herdr scheduled send service is unavailable')
  }
  switch (method) {
    case 'setScheduledSend': {
      const input = parseOrThrow(
        HerdrSetScheduledSendInputSchema,
        request.input,
        'setScheduledSend input must be an object',
      )
      return service.setScheduledSend(input)
    }
    case 'cancelScheduledSend': {
      const terminal = parseOrThrow(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      return service.cancelScheduledSend(terminal)
    }
    case 'sendScheduledNow': {
      const terminal = parseOrThrow(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      return service.sendScheduledNow(terminal)
    }
  }
}

export function dispatchHerdrArchiveRequest(
  service: HerdrArchiveServiceLike | undefined,
  method: HerdrArchiveRequestMethod,
  request: Record<string, unknown>,
): unknown {
  if (!service) {
    throw new Error('Herdr archive service is unavailable')
  }
  switch (method) {
    case 'listArchivedChats':
      return service.listArchivedChats()
    case 'archiveTerminal': {
      const terminal = parseOrThrow(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      return service.archiveTerminal(terminal)
    }
    case 'getArchivedTranscript': {
      const archiveId = parseOrThrow(
        archiveIdSchema,
        request.archiveId,
        'archiveId must be a non-empty valid identifier',
      )
      return service.getArchivedTranscript(archiveId)
    }
    case 'loadEarlierArchivedTranscript': {
      const archiveId = parseOrThrow(
        archiveIdSchema,
        request.archiveId,
        'archiveId must be a non-empty valid identifier',
      )
      return service.loadEarlierArchivedTranscript(archiveId)
    }
    case 'reopenArchivedChat': {
      const archiveId = parseOrThrow(
        archiveIdSchema,
        request.archiveId,
        'archiveId must be a non-empty valid identifier',
      )
      return service.reopenArchivedChat(archiveId)
    }
    case 'forgetArchivedChat': {
      const archiveId = parseOrThrow(
        archiveIdSchema,
        request.archiveId,
        'archiveId must be a non-empty valid identifier',
      )
      return service.forgetArchivedChat(archiveId)
    }
  }
}

export function dispatchHerdrSearchTranscriptsRequest(
  service: HerdrTranscriptSearchServiceLike | undefined,
  request: Record<string, unknown>,
  senderId: number,
): unknown {
  if (!service) {
    throw new Error('Herdr transcript search service is unavailable')
  }
  const input = parseOrThrow(
    HerdrTranscriptSearchInputSchema,
    request.input,
    'searchTranscripts input must be an object',
  )
  return service.search(input, senderId)
}

export function dispatchHerdrPermissionRequest(
  service: HerdrPermissionServiceLike | undefined,
  method: HerdrPermissionRequestMethod,
  request: Record<string, unknown>,
): unknown {
  if (!service) {
    throw new Error('Herdr permission service is unavailable')
  }
  switch (method) {
    case 'getPermissionState': {
      const terminal = parseOrThrow(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      return service.getPermissionState(terminal)
    }
    case 'setPermissionMode': {
      const input = parseOrThrow(
        HerdrSetPermissionModeInputSchema,
        request.input,
        'setPermissionMode input must be an object',
      )
      return service.setPermissionMode(input)
    }
  }
}

export function dispatchHerdrSnoozeRequest(
  service: HerdrSnoozeServiceLike | undefined,
  method: HerdrSnoozeRequestMethod,
  request: Record<string, unknown>,
): unknown {
  if (!service) {
    throw new Error('Herdr snooze service is unavailable')
  }
  switch (method) {
    case 'snoozeTerminal': {
      const input = parseOrThrow(
        HerdrSnoozeTerminalInputSchema,
        request.input,
        'snoozeTerminal input must be an object',
      )
      return service.snoozeTerminal(input)
    }
    case 'resumeSnoozedNow': {
      const terminal = parseOrThrow(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      return service.resumeSnoozedNow(terminal)
    }
    case 'cancelSnooze': {
      const terminal = parseOrThrow(
        terminalSchema,
        request.terminal,
        'terminal must be a non-empty valid identifier',
      )
      return service.cancelSnooze(terminal)
    }
  }
}
