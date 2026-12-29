/**
 * Wire payload assembly, attachment upload, and engine-native mid-turn steer
 * execution for `HerdrQueueService` (`agy`, `claude`, `codex`, `pi`, `vela`).
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import {
  type HerdrEnqueueMessageInput,
  type HerdrQueueAttachmentInput,
  type HerdrQueuedItemSummary,
  type HerdrQueuePauseReason,
  type HerdrSendResult,
  type HerdrSteerMessageInput,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { deliverTerminalPrompt, validatePutPayload } from './commands.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  buildNonResizingAttachOptions,
  type HerdrMainSendDecorator,
  isSlashCommand,
} from './submit-guard.ts'
import { toBindingTerminal } from './transcript-watch.ts'

/** Kitty CSI `ctrl+enter` sequence verified on Claude Code to submit a queued turn immediately. */
export const CLAUDE_STEER_CSI = '\x1b[13;5u'

export type StoredQueueItem = {
  id: string
  text: string
  wireText?: string
  contextPrefix?: string
  attachments: HerdrQueueAttachmentInput[]
  createdAt: number
}

export type TerminalQueueEntry = {
  items: StoredQueueItem[]
  paused: boolean
  pausedReason?: HerdrQueuePauseReason
  lastError?: string
}

export type AwaitingTurnGuard = {
  sentAtTurn: number
}

export function buildMergedQueuesSnapshot(
  queues: ReadonlyMap<string, TerminalQueueEntry>,
  nativeAddresses: Iterable<string>,
  getNativeItems: (address: string) => HerdrQueuedItemSummary[],
): Record<string, HerdrTerminalQueueState> {
  const out: Record<string, HerdrTerminalQueueState> = {}
  const addresses = new Set([...queues.keys(), ...nativeAddresses])
  for (const address of addresses) {
    const nativeItems = getNativeItems(address)
    const entry = queues.get(address)
    const appItems = entry ? entry.items.map(summarizeQueueItem) : []
    const items =
      nativeItems.length > 0 ? [...nativeItems, ...appItems] : appItems
    if (items.length === 0) continue
    out[address] = {
      items,
      paused: entry?.paused ?? false,
      ...(entry?.pausedReason ? { pausedReason: entry.pausedReason } : {}),
      ...(entry?.lastError ? { lastError: entry.lastError } : {}),
    }
  }
  return out
}

export function shouldClearNextTurnGuard(
  terminal: HerdrTerminal,
  guard: AwaitingTurnGuard,
): boolean {
  const state = terminal.status?.state
  return (
    state === 'working' ||
    state === 'blocked' ||
    state === 'error' ||
    ((state === 'done' || state === 'idle') && terminal.turn > guard.sentAtTurn)
  )
}

export function upsertRestoredQueueItem(
  queues: Map<string, TerminalQueueEntry>,
  address: string,
  item: StoredQueueItem,
  index: number,
  pauseState?: {
    paused: boolean
    pausedReason?: HerdrQueuePauseReason
    lastError?: string | null
  },
): void {
  let entry = queues.get(address)
  if (!entry) {
    entry = { items: [], paused: pauseState?.paused ?? false }
    queues.set(address, entry)
  }
  const insertAt = Math.max(0, Math.min(index, entry.items.length))
  entry.items.splice(insertAt, 0, item)
  if (pauseState) {
    entry.paused = pauseState.paused
    if (pauseState.pausedReason !== undefined) {
      entry.pausedReason = pauseState.pausedReason
    }
    if (pauseState.lastError === null) entry.lastError = undefined
    else if (pauseState.lastError !== undefined) {
      entry.lastError = pauseState.lastError
    }
  }
}

export function locateStoredQueueItem(
  queues: ReadonlyMap<string, TerminalQueueEntry>,
  address: string,
  id?: string,
): { entry: TerminalQueueEntry; idx: number } | null {
  const entry = queues.get(address)
  if (!entry || entry.items.length === 0) return null
  const idx =
    id !== undefined ? entry.items.findIndex((item) => item.id === id) : 0
  return idx >= 0 && idx < entry.items.length ? { entry, idx } : null
}

export function takeStoredQueueItem(
  queues: Map<string, TerminalQueueEntry>,
  terminal: string,
  id: string,
): StoredQueueItem | null {
  const located = locateStoredQueueItem(queues, terminal, id)
  if (!located) return null
  const [item] = located.entry.items.splice(located.idx, 1)
  if (!item) return null
  if (located.entry.items.length === 0) queues.delete(terminal)
  return item
}

export function removeStoredQueueItem(
  queues: Map<string, TerminalQueueEntry>,
  drainRequested: Set<string>,
  terminal: string,
  id: string,
): boolean {
  const located = locateStoredQueueItem(queues, terminal, id)
  if (!located) return false
  located.entry.items.splice(located.idx, 1)
  if (located.entry.items.length === 0) {
    queues.delete(terminal)
    drainRequested.delete(terminal)
  }
  return true
}

export function reconcileObservedQueueEntries(
  queues: Map<string, TerminalQueueEntry>,
  awaitingNextTurn: Map<string, AwaitingTurnGuard>,
  drainRequested: Set<string>,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  bumpGeneration: (address: string) => void,
): { changed: boolean; drainCandidates: string[] } {
  let changed = false
  const drainCandidates: string[] = []

  for (const [address, entry] of [...queues]) {
    const terminal = byAddress.get(address)
    if (terminal?.state !== 'live') {
      bumpGeneration(address)
      queues.delete(address)
      awaitingNextTurn.delete(address)
      drainRequested.delete(address)
      changed = true
      continue
    }
    if (entry.items.length === 0) {
      queues.delete(address)
      drainRequested.delete(address)
      changed = true
      continue
    }

    const statusState = terminal.status?.state
    const guard = awaitingNextTurn.get(address)
    if (guard && shouldClearNextTurnGuard(terminal, guard)) {
      awaitingNextTurn.delete(address)
    }

    if (statusState === 'blocked' || statusState === 'error') {
      const reason: HerdrQueuePauseReason = statusState
      if (!entry.paused || entry.pausedReason !== reason) {
        entry.paused = true
        entry.pausedReason = reason
        if (reason === 'blocked') entry.lastError = undefined
        changed = true
      }
      continue
    }

    if (
      entry.paused &&
      (entry.pausedReason === 'blocked' ||
        (entry.pausedReason === 'error' && !entry.lastError))
    ) {
      entry.pausedReason = undefined
      changed = true
    }

    if (
      !entry.paused &&
      isReadyForAutoDrain(terminal) &&
      !awaitingNextTurn.has(address)
    ) {
      drainCandidates.push(address)
    }
  }

  return { changed, drainCandidates }
}

export function queueErrorText(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message
  return String(cause)
}

export function summarizeQueueItem(
  item: StoredQueueItem,
): HerdrQueuedItemSummary {
  return {
    id: item.id,
    text: item.text,
    createdAt: item.createdAt,
    attachments: item.attachments.map(({ name, isImage, size }) => ({
      name,
      isImage,
      size,
    })),
  }
}

export function isReadyForAutoDrain(
  terminal: HerdrTerminal | undefined,
): boolean {
  if (terminal?.state !== 'live') return false
  const state = terminal.status?.state
  return state === 'idle' || state === 'done'
}

function copyQueueAttachments(
  raw: readonly HerdrQueueAttachmentInput[] | undefined,
  maxAttachments: number,
): HerdrQueueAttachmentInput[] {
  if (!raw || raw.length === 0) return []
  if (raw.length > maxAttachments) {
    throw new RangeError(
      `At most ${maxAttachments} attachments per queued message are allowed`,
    )
  }
  return raw.map((att) => {
    const bytes = validatePutPayload(att.dataBase64)
    return {
      name: att.name,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      isImage: Boolean(att.isImage),
      size:
        typeof att.size === 'number' && Number.isFinite(att.size)
          ? att.size
          : bytes,
      dataBase64: att.dataBase64,
    }
  })
}

export function prepareQueueMessageInput(
  input: HerdrEnqueueMessageInput | HerdrSteerMessageInput,
  maxAttachments: number,
): {
  address: string
  text: string
  wireText?: string
  contextPrefix?: string
  attachments: HerdrQueueAttachmentInput[]
} {
  const attachments = copyQueueAttachments(input.attachments, maxAttachments)
  const text = input.text.trim()
  if (!text && attachments.length === 0) {
    throw new TypeError('Message requires text or at least one file')
  }
  const wireText = input.wireText?.trim() || undefined
  const contextPrefix = input.contextPrefix?.trim() || undefined
  return {
    address: input.terminal,
    text,
    ...(wireText && wireText !== text ? { wireText } : {}),
    ...(contextPrefix ? { contextPrefix } : {}),
    attachments,
  }
}

export type HerdrQueueDispatchClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'put' | 'attach'
> & {
  readScreen?: HerdrClient['readScreen']
}

export type HerdrDispatchPayloadOutcome = {
  dispatched: boolean
  steered: boolean
  engine: string | null
  uploadedPaths: string[]
  sendResult?: HerdrSendResult
  beforeTerminal?: HerdrTerminal
  wasWorking?: boolean
}

function resolveSteerEngine(
  terminal: HerdrTerminal | undefined,
): string | null {
  if (!terminal) return null
  const detected = detectTerminalEngine(toBindingTerminal(terminal))
  if (detected !== 'unknown' && detected !== 'shell') return detected
  return (
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    null
  )
}

export async function readLiveHerdrTerminal(
  client: Pick<HerdrClient, 'getSnapshot' | 'get'>,
  address: string,
): Promise<HerdrTerminal | undefined> {
  try {
    return await client.get(address)
  } catch {
    return client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
  }
}

async function triggerNativeMidTurnSteer(
  client: HerdrQueueDispatchClient,
  address: string,
  engine: string | null,
  beforeTurn: number,
): Promise<boolean> {
  if (engine === 'codex' || engine === 'pi' || engine === 'vela') {
    return true
  }
  if (engine !== 'agy' && engine !== 'claude') {
    return false
  }

  const live = await readLiveHerdrTerminal(client, address)
  if (
    live?.state !== 'live' ||
    live.status?.state !== 'working' ||
    live.turn !== beforeTurn
  ) {
    return false
  }

  if (engine === 'agy') {
    await client.keys(address, ['alt+m'])
    return true
  }

  // `herdr-core` viewers drop all input when `observe: true`; attach non-observing
  // with `resumed: true` and matching `cols`/`rows` so input lands without resizing.
  const handle = await client.attach(
    buildNonResizingAttachOptions(address, live),
    { onData: () => {} },
  )
  try {
    if (
      handle.terminal.state === 'live' &&
      handle.terminal.status?.state === 'working' &&
      handle.terminal.turn === beforeTurn
    ) {
      handle.write(CLAUDE_STEER_CSI, handle.automaticInput)
      return true
    }
    return false
  } finally {
    await handle.close()
  }
}

/** Uploads attachments, applies context prefix + `@mention` guard, sends to PTY, and runs native steer if requested. */
export async function dispatchHerdrQueuePayload(
  client: HerdrQueueDispatchClient,
  address: string,
  payload: {
    text: string
    wireText?: string
    contextPrefix?: string
    attachments: readonly HerdrQueueAttachmentInput[]
  },
  options: {
    steerIfWorking: boolean
    beforeTerminal?: HerdrTerminal
    notifySent?: (address: string) => void
    onBeforeSend?: () => boolean
    onSentToPty?: () => void
    prepareProjectMainSend?: HerdrMainSendDecorator
    withPromptSend?: <T>(
      address: string,
      wireText: string,
      task: () => Promise<T>,
    ) => Promise<T>
  },
): Promise<HerdrDispatchPayloadOutcome> {
  const uploadedPaths: string[] = []
  for (const attachment of payload.attachments) {
    const uploaded = await client.put(
      address,
      attachment.name,
      attachment.dataBase64,
    )
    uploadedPaths.push(uploaded.path)
  }

  if (options.onBeforeSend && !options.onBeforeSend()) {
    return {
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths,
    }
  }

  const trimmed = (payload.wireText ?? payload.text).trim()
  const bodyWithPaths =
    uploadedPaths.length === 0
      ? trimmed
      : trimmed
        ? `${trimmed}\n${uploadedPaths.join('\n')}`
        : uploadedPaths.join('\n')
  if (!bodyWithPaths) {
    return {
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths,
    }
  }

  const prefix = payload.contextPrefix?.trim()
  const withContext = prefix ? `${prefix}\n\n${bodyWithPaths}` : bodyWithPaths

  const before =
    options.beforeTerminal ?? (await readLiveHerdrTerminal(client, address))
  if (options.onBeforeSend && !options.onBeforeSend()) {
    return {
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths,
    }
  }
  if (before && before.state !== 'live') {
    throw new Error('Terminal is not live')
  }
  const piggyback =
    !isSlashCommand(trimmed) && !isSlashCommand(withContext)
      ? options.prepareProjectMainSend?.(address, withContext)
      : null
  const withUpdates = piggyback ? piggyback.wireText : withContext
  const wire = shouldCloseMentionForAddress(client, address)
    ? closeMention(withUpdates)
    : withUpdates
  const wasWorking =
    before?.state === 'live' && before.status?.state === 'working'
  const engine = resolveSteerEngine(before)

  const doDeliver = () =>
    deliverTerminalPrompt(client, address, wire, {
      terminal: before,
      skipEnsureSubmitted: wasWorking,
    })
  const sendResult = options.withPromptSend
    ? await options.withPromptSend(address, wire, doDeliver)
    : await doDeliver()
  piggyback?.onDelivered()
  options.onSentToPty?.()
  options.notifySent?.(address)

  const canSteerAfterSend =
    options.steerIfWorking &&
    wasWorking &&
    before !== undefined &&
    (sendResult.status === null || sendResult.status === 'working')

  if (!canSteerAfterSend) {
    return {
      dispatched: true,
      steered: false,
      engine,
      uploadedPaths,
      sendResult,
      beforeTerminal: before,
      wasWorking,
    }
  }

  // Message is already delivered to the PTY; never throw on follow-up steer key errors
  // so callers do not roll back or duplicate an already-sent message.
  let steered = false
  try {
    steered = await triggerNativeMidTurnSteer(
      client,
      address,
      engine,
      before.turn,
    )
  } catch {
    steered = false
  }
  return {
    dispatched: true,
    steered,
    engine,
    uploadedPaths,
    sendResult,
    beforeTerminal: before,
    wasWorking,
  }
}
