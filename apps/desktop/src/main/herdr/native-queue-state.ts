/**
 * Shared primitives for `HerdrNativeQueueController` (`claude` and `agy`):
 * `PromptGate` (using unified `pollUntil`), `AskedRingBuffer`, and
 * containment-validated attachment restoration.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from 'node:fs'
import { attachmentMimeType } from '../../shared/attachment-mime.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrFileReadOptions,
  type HerdrFileReadResult,
  type HerdrQueueAttachmentInput,
  type HerdrQueuedItemSummary,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  parseHerdrAttachmentPath,
  parseHerdrMessageAttachments,
} from '../../shared/herdr-attachments.ts'
import { getMainTranslator } from '../i18n.ts'
import { REMOTE_READ_IMAGE_SCRIPT } from './attachment-images.ts'
import type { HerdrClient } from './client.ts'
import { resolveLocalHerdrAttachmentTarget } from './image-cache.ts'
import {
  DEFAULT_NATIVE_QUEUE_MESSAGES,
  HerdrNativeQueueError,
  type HerdrNativeQueueErrorCode,
  NATIVE_QUEUE_TAKE_STEP_MS,
  NATIVE_QUEUE_TAKE_WAIT_MS,
  type NativeQueuedMessage,
  stripLeadingPlainMark,
} from './native-queue-engines.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import { pollUntil } from './screen-state/index.ts'
import { buildNonResizingAttachOptions } from './submit-guard.ts'
import { toBindingTerminal } from './transcript-watch.ts'

const ASKED_TTL_MS = 2 * 60 * 60_000

export type HerdrNativeQueueClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'attach'
> & {
  readScreen?: HerdrClient['readScreen']
  fileRead?: (opts: HerdrFileReadOptions) => Promise<HerdrFileReadResult>
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
}

export const isNativeQueueItemId = (id: string | undefined): boolean =>
  Boolean(id?.startsWith('agy-queued-') || id?.startsWith('claude-queued-'))

export function localizedNativeQueueMessages(): Record<
  HerdrNativeQueueErrorCode,
  string
> {
  try {
    const t = getMainTranslator()
    return {
      queue_empty: t('main.herdr.queue.alreadyTaken'),
      queue_kept: t('main.herdr.queue.notReturned'),
      queue_cut: t('main.herdr.queue.cannotReadWhole'),
      queue_image: t('main.herdr.queue.terminalImageWouldBeLost'),
      agent_blocked: t('main.herdr.queue.agentBlocked'),
      agent_busy: t('main.herdr.queue.agentBusy'),
      cli_draft: t('main.herdr.queue.cliDraftBlocksSendNow'),
      not_supported: t('main.herdr.queue.takeUnsupported'),
    }
  } catch {
    return { ...DEFAULT_NATIVE_QUEUE_MESSAGES }
  }
}

export function localizedNoteRedeliveryWarning(): string {
  try {
    return getMainTranslator()('main.herdr.queue.noteRedeliveryPending')
  } catch {
    return 'A background note withdrawn with your message could not be re-sent yet; Vela will retry it automatically.'
  }
}

export function resolveNativeEngine(
  terminal: HerdrTerminal | undefined,
): 'agy' | 'claude' | null {
  if (!terminal) return null
  const det = detectTerminalEngine(toBindingTerminal(terminal))
  if (det === 'agy' || det === 'claude') return det
  const fb =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine)
  return fb === 'agy' || fb === 'claude' ? fb : null
}

export function toNativeSummaryItems(
  rawItems: readonly NativeQueuedMessage[],
  canSendNow: boolean,
  createdAt: number,
  prev?: readonly HerdrQueuedItemSummary[],
): HerdrQueuedItemSummary[] {
  const prevTs = new Map((prev ?? []).map((p) => [p.id, p.createdAt]))
  return rawItems.map((item) => {
    const split = parseHerdrMessageAttachments(stripLeadingPlainMark(item.text))
    return {
      id: item.id,
      text: split.text,
      createdAt: prevTs.get(item.id) ?? createdAt,
      attachments: split.attachments.map((a) => ({
        name: a.name,
        isImage: a.isImage,
        size: 0,
      })),
      native: true,
      editable: item.editable,
      canSendNow,
    }
  })
}

export const sameNativeSummaries = (
  a: readonly HerdrQueuedItemSummary[],
  b: readonly HerdrQueuedItemSummary[],
): boolean =>
  a.length === b.length &&
  a.every((l, i) => {
    const r = b[i]!
    return (
      l.id === r.id &&
      l.text === r.text &&
      l.native === r.native &&
      l.editable === r.editable &&
      l.canSendNow === r.canSendNow &&
      l.attachments.length === r.attachments.length &&
      l.attachments.every(
        (la, j) =>
          la.name === r.attachments[j]!.name &&
          la.isImage === r.attachments[j]!.isImage,
      )
    )
  })

export async function writeRawPtyText(
  client: HerdrNativeQueueClient,
  address: string,
  text: string,
): Promise<void> {
  const t = client.getSnapshot().terminals.find((i) => i.address === address)
  const h = await client.attach(buildNonResizingAttachOptions(address, t), {
    onData: () => {},
  })
  try {
    h.write(text, h.automaticInput)
  } finally {
    await h.close()
  }
}

type Pane = { sending: number; taking: Promise<void> | null }

export class PromptGate {
  private readonly panes = new Map<string, Pane>()
  get activePaneCount(): number {
    return this.panes.size
  }

  private pane(addr: string): Pane {
    let p = this.panes.get(addr)
    if (!p) {
      p = { sending: 0, taking: null }
      this.panes.set(addr, p)
    }
    return p
  }

  private drop(addr: string, p: Pane): void {
    if (p.sending === 0 && p.taking === null && this.panes.get(addr) === p)
      this.panes.delete(addr)
  }

  private once(addr: string, p: Pane, fn: () => void): () => void {
    let done = false
    return () => {
      if (done) return
      done = true
      fn()
      this.drop(addr, p)
    }
  }

  async acquireSend(address: string): Promise<() => void> {
    while (true) {
      const p = this.pane(address)
      if (p.taking === null) {
        p.sending++
        return this.once(address, p, () => {
          p.sending = Math.max(0, p.sending - 1)
        })
      }
      await p.taking
    }
  }

  tryTake(address: string): (() => void) | null {
    const p = this.pane(address)
    if (p.sending > 0 || p.taking !== null) {
      this.drop(address, p)
      return null
    }
    let release!: () => void
    p.taking = new Promise<void>((r) => {
      release = r
    })
    return this.once(address, p, () => {
      p.taking = null
      release()
    })
  }

  async acquireTake(
    address: string,
    opts?: {
      waitMs?: number
      stepMs?: number
      sleep?: (ms: number) => Promise<void>
      busyMessage?: string
    },
  ): Promise<() => void> {
    const done = await pollUntil<(() => void) | null>({
      timeoutMs: opts?.waitMs ?? NATIVE_QUEUE_TAKE_WAIT_MS,
      intervalMs: opts?.stepMs ?? NATIVE_QUEUE_TAKE_STEP_MS,
      clockMode: 'steps',
      sleep: opts?.sleep,
      step: () => {
        const rel = this.tryTake(address)
        return rel ? { done: true, value: rel } : { done: false }
      },
      fallback: () => null,
    })
    if (!done)
      throw new HerdrNativeQueueError(
        'agent_busy',
        opts?.busyMessage ?? DEFAULT_NATIVE_QUEUE_MESSAGES.agent_busy,
      )
    return done
  }

  clear(): void {
    this.panes.clear()
  }
}

export class AskedRingBuffer {
  private readonly asked = new Map<
    string,
    Array<{ at: number; text: string }>
  >()

  record(address: string, text: string, nowMs: number): void {
    if (!address || !text.trim() || text.length > 64 * 1024) return
    for (const [k, list] of this.asked)
      if (!list.length || list.at(-1)!.at < nowMs - ASKED_TTL_MS)
        this.asked.delete(k)
    const list = this.asked.get(address) ?? []
    list.push({ at: nowMs, text })
    if (list.length > 16) list.splice(0, list.length - 16)
    this.asked.set(address, list)
  }

  list(address: string, nowMs?: number): string[] {
    const entries = this.asked.get(address)
    if (!entries?.length) return []
    const cut = nowMs !== undefined ? nowMs - ASKED_TTL_MS : null
    return entries.filter((i) => cut === null || i.at >= cut).map((i) => i.text)
  }

  forget(address: string): void {
    this.asked.delete(address)
  }
  clear(): void {
    this.asked.clear()
  }
}

function readLocalBinaryNoFollow(targetPath: string): Buffer | null {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(targetPath, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > HERDR_MAX_PUT_BYTES)
      return null
    const buf = Buffer.allocUnsafe(st.size)
    let off = 0
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off)
      if (n <= 0) break
      off += n
    }
    return off > 0 ? buf.subarray(0, off) : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export async function restoreUploadedAttachmentsFromMessages(params: {
  messages: readonly string[]
  client: HerdrNativeQueueClient
  terminal: HerdrTerminal | undefined
  socketPath: string | null
  homeDir: string
  env: Record<string, string | undefined>
}): Promise<{ text: string; attachments: HerdrQueueAttachmentInput[] }> {
  const readBytes = async (rawPath: string): Promise<Buffer | null> => {
    const parsed = parseHerdrAttachmentPath(rawPath)
    if (!parsed) return null
    if (!params.terminal || params.terminal.machine === null) {
      const target = resolveLocalHerdrAttachmentTarget(
        params.socketPath,
        parsed,
        params.homeDir,
        params.env,
      )
      return target ? readLocalBinaryNoFollow(target) : null
    }
    if (!params.client.machineExec) return null
    const res = await params.client
      .machineExec({
        on: params.terminal.machine,
        argv: ['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', parsed.path],
        timeout: 10,
      })
      .catch(() => null)
    if (res?.code !== 0 || res.timed_out || res.truncated) return null
    const buf = Buffer.isBuffer(res.stdoutBytes)
      ? res.stdoutBytes
      : Buffer.from(
          res.stdoutBytes.buffer,
          res.stdoutBytes.byteOffset,
          res.stdoutBytes.byteLength,
        )
    return buf.byteLength > 0 && buf.byteLength <= HERDR_MAX_PUT_BYTES
      ? buf
      : null
  }

  const textParts: string[] = []
  const attachments: HerdrQueueAttachmentInput[] = []
  for (const rawMsg of params.messages) {
    const cleaned = stripLeadingPlainMark(rawMsg)
    const split = parseHerdrMessageAttachments(cleaned)
    if (split.attachments.length === 0) {
      if (cleaned.trim()) textParts.push(cleaned.trim())
      continue
    }
    const fallbackLines: string[] = []
    for (const att of split.attachments) {
      if (!att.path) continue
      const bytes = await readBytes(att.path)
      if (bytes) {
        const mimeType = attachmentMimeType(att.name)
        attachments.push({
          name: att.name,
          ...(mimeType ? { mimeType } : {}),
          isImage: att.isImage,
          size: bytes.byteLength,
          dataBase64: bytes.toString('base64'),
        })
      } else fallbackLines.push(att.path)
    }
    const combined = [split.text, ...fallbackLines].filter(Boolean).join('\n')
    if (combined) textParts.push(combined)
  }
  return { text: textParts.join('\n'), attachments }
}
