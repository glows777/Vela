import type { ComposerAttachment } from '../../shared/bridge.ts'
import { restoreDraft } from '../../shared/draft.ts'
import { errorMessage } from '../errors.ts'
import {
  isPersistableDraftKey,
  loadPersistedDraftAttachments,
  loadPersistedDrafts,
  savePersistedDrafts,
} from '../frame/ui-persistence.ts'
import { type DraftFile, readyFile } from './draft-files.ts'
import { composeReplyMessage } from './markdown-plain.ts'

export type ReplyQuote = {
  messageId: string
  authorLabel: string
  timestamp?: string
  text: string
}

/** Only settled files can be saved in the encrypted restart snapshot. */
export const drafts = loadPersistedDrafts()
export const attachmentDrafts = new Map<string, ComposerAttachment[]>()
const missingAttachmentNames = loadPersistedDraftAttachments()
const composers = new Map<string, ComposerDraft>()
const draftPresenceListeners = new Set<() => void>()
const presentDraftKeys = new Set<string>()
let draftPresenceRevision = 0
let nextOrder = 0
let persistTimer: ReturnType<typeof setTimeout> | undefined
let pendingFocusSessionId: string | undefined

for (const [key, text] of drafts) {
  if (text.trim()) presentDraftKeys.add(key)
}
for (const [key, files] of missingAttachmentNames) {
  if (files.length > 0) presentDraftKeys.add(key)
}

function syncDraftPresence(key: string) {
  const present = hasComposerDraft(key)
  const had = presentDraftKeys.has(key)
  if (present === had) return
  if (present) presentDraftKeys.add(key)
  else presentDraftKeys.delete(key)
  draftPresenceRevision += 1
  for (const listener of draftPresenceListeners) listener()
}

export function subscribeComposerDraftPresence(
  listener: () => void,
): () => void {
  draftPresenceListeners.add(listener)
  return () => {
    draftPresenceListeners.delete(listener)
  }
}

export function getComposerDraftPresenceRevision(): number {
  return draftPresenceRevision
}

const HERDR_DRAFT_PREFIX = 'herdr:'

export function listHerdrDraftAddresses(): string[] {
  const out: string[] = []
  for (const key of presentDraftKeys) {
    if (!key.startsWith(HERDR_DRAFT_PREFIX)) continue
    const address = key.slice(HERDR_DRAFT_PREFIX.length)
    if (address) out.push(address)
  }
  out.sort()
  return out
}

const PERSIST_DEBOUNCE_MS = 120

function persistedAttachmentNames() {
  const names = new Map<string, string[]>(missingAttachmentNames)
  for (const [key, files] of attachmentDrafts) {
    if (files.length > 0)
      names.set(
        key,
        files.map((file) => file.name),
      )
  }
  return names
}

function flushPersistedDrafts() {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer)
    persistTimer = undefined
  }
  savePersistedDrafts(drafts, persistedAttachmentNames())
}

function clearPersistedMissingAttachments(key: string) {
  if (!missingAttachmentNames.delete(key)) return false
  schedulePersist(key, true)
  return true
}

function schedulePersist(key: string, immediate: boolean) {
  if (!isPersistableDraftKey(key)) return
  if (immediate || typeof window === 'undefined') {
    flushPersistedDrafts()
    return
  }
  if (persistTimer !== undefined) clearTimeout(persistTimer)
  persistTimer = setTimeout(flushPersistedDrafts, PERSIST_DEBOUNCE_MS)
}

function setDraftText(key: string, text: string, immediate = false) {
  drafts.delete(key)
  drafts.set(key, text)
  schedulePersist(key, immediate || !text.trim())
  syncDraftPresence(key)
}

if (typeof window !== 'undefined') {
  const flushIfPending = () => {
    if (persistTimer !== undefined) flushPersistedDrafts()
  }
  window.addEventListener('pagehide', flushIfPending)
  window.addEventListener('beforeunload', flushIfPending)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushIfPending()
    })
  }
}

type Submission = {
  order: number
  body: string
  outboundBody?: string
  replyQuote?: ReplyQuote | null
  command?: boolean
  files: DraftFile[]
  send: (
    body: string,
    files: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  isCurrent: () => boolean
}

type DraftCommandOutcome =
  | boolean
  | { handled: boolean; rewrittenBody?: string }

class ComposerDraft {
  private listeners = new Set<() => void>()
  private revision = 0
  private submitting = 0
  private recovered: Pick<Submission, 'order' | 'body' | 'files'>[] = []
  get sendingEdit() {
    return this.submitting > 0 && this.key.startsWith('edit:')
  }
  private disposed = false
  rejected = false
  waiting?: Submission
  files: DraftFile[]
  replyQuote: ReplyQuote | null = null
  constructor(private key: string) {
    const restored = attachmentDrafts.get(key)
    if (restored?.length) clearPersistedMissingAttachments(key)
    this.files = restored?.map(readyFile) ?? []
  }
  get text() {
    return drafts.get(this.key) ?? ''
  }
  get missingAttachments(): readonly string[] {
    return missingAttachmentNames.get(this.key) ?? []
  }
  dismissMissingAttachments = () => {
    if (this.disposed || !clearPersistedMissingAttachments(this.key)) return
    this.publish()
  }
  // A confirmed batch already has an order while its attachments are still reading.
  private get pending() {
    return !!this.waiting || this.submitting > 0
  }
  get transient() {
    return this.pending || this.files.some((file) => !file.ready)
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.revision
  publish = () => {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  write(text: string) {
    if (this.disposed) return
    this.rejected = false
    setDraftText(this.key, text)
    this.publish()
  }
  setReplyQuote(quote: ReplyQuote | null) {
    if (this.disposed) return
    this.rejected = false
    this.replyQuote = quote
    this.publish()
  }
  private changed() {
    const ready = this.files.flatMap((file) => file.ready ?? [])
    if (ready.length) {
      attachmentDrafts.set(this.key, ready)
      // Only a confirmed ready attachment clears the dropped-attachment notice;
      // a canceled picker or failed/oversized file never counts as re-attaching.
      missingAttachmentNames.delete(this.key)
    } else attachmentDrafts.delete(this.key)
    schedulePersist(this.key, true)
    syncDraftPresence(this.key)
    this.publish()
  }
  add(files: DraftFile[]) {
    if (this.disposed) return
    this.files.push(...files)
    this.changed()
    for (const file of files) if (file.read) void this.read(file)
  }
  private async read(file: DraftFile) {
    let result: ComposerAttachment[] | undefined
    try {
      result = await file.read!()
    } catch (cause) {
      file.error = errorMessage(cause)
    }
    // An accepted edit can hand its next, still-reading draft to the regular composer.
    const owner = fileOwners.get(file) ?? this
    fileOwners.delete(file)
    owner.finishRead(file, result)
  }
  private finishRead(file: DraftFile, result?: ComposerAttachment[]) {
    if (this.disposed) return
    if (!result) {
      if (this.waiting?.files.includes(file) && !this.waiting.command)
        this.cancel()
      else if (this.files.includes(file)) this.publish()
      return
    }
    // Enter moves the original slots to the confirmed batch. A removed slot no longer belongs to either list.
    const files = this.waiting?.files.includes(file)
      ? this.waiting.files
      : this.files
    const index = files.indexOf(file)
    if (index < 0) return
    const added = result.filter(
      (item) =>
        !item.path ||
        !files.some(
          ({ ready }) =>
            ready?.path === item.path &&
            (!item.isImage || ready?.dataBase64 === item.dataBase64),
        ),
    )
    files.splice(index, 1, ...added.map(readyFile))
    if (files === this.waiting?.files) {
      if (!result.length) return this.cancel()
      this.flush()
    }
    this.changed()
  }
  retry(file: DraftFile) {
    if (!file.error || !file.read || !this.files.includes(file)) return
    file.error = undefined
    this.publish()
    void this.read(file)
  }
  remove(file: DraftFile) {
    if (this.waiting?.files.includes(file)) this.cancel()
    this.files = this.files.filter((item) => item !== file)
    this.changed()
  }
  private restore({ order, body, replyQuote, files }: Submission) {
    // Failed sends form an ordered prefix ahead of whatever is being typed now.
    const earlier = this.recovered.filter((r) => r.order < order)
    const prefix = earlier
      .map((r) => r.body)
      .filter(Boolean)
      .join('\n')
    const index = earlier
      .flatMap((r) => r.files)
      .filter((f) => this.files.includes(f)).length
    this.files.splice(index, 0, ...files)
    if (replyQuote && !this.replyQuote) {
      this.replyQuote = replyQuote
    }
    if (body) {
      const current = this.text
      const offset =
        prefix && (current === prefix || current.startsWith(`${prefix}\n`))
          ? prefix.length
          : 0
      setDraftText(
        this.key,
        offset
          ? `${prefix}\n${body}${current.slice(offset)}`
          : restoreDraft(body, current),
        true,
      )
    }
    if (this.pending)
      this.recovered.splice(earlier.length, 0, { order, body, files })
    else this.recovered = []
  }
  moveInputTo(key: string) {
    const target = composerDraft(key)
    for (const file of this.files)
      if (!file.ready && !file.error) fileOwners.set(file, target)
    if (this.text)
      target.write(
        target.text ? restoreDraft(target.text, this.text) : this.text,
      )
    if (this.replyQuote && !target.replyQuote) {
      target.replyQuote = this.replyQuote
    }
    const missing = missingAttachmentNames.get(this.key)
    if (missing?.length) missingAttachmentNames.set(key, missing)
    missingAttachmentNames.delete(this.key)
    target.files.push(...this.files)
    target.changed()
  }
  get hasInput() {
    return !!(this.text || this.files.length || this.waiting)
  }
  cancel() {
    const batch = this.waiting
    if (!batch) return
    this.waiting = undefined
    this.restore(batch)
    this.changed()
  }
  submit(
    body: string,
    send: Submission['send'],
    isCurrent: () => boolean,
    command?: () => Promise<DraftCommandOutcome>,
    clear = true,
    onConfirm?: () => void,
  ) {
    if (
      this.disposed ||
      this.sendingEdit ||
      this.waiting ||
      (!body && !this.files.length) ||
      (!command && this.files.some((file) => file.error))
    )
      return
    // Reserve before any await, including a slash command that may fall through to a prompt.
    this.rejected = false
    this.recovered = []
    missingAttachmentNames.delete(this.key)
    const attachQuote =
      clear && this.replyQuote && !body.startsWith('/') ? this.replyQuote : null
    const batch: Submission = {
      order: ++nextOrder,
      body,
      replyQuote: attachQuote,
      files: this.files,
      send,
      isCurrent,
      command: !!command,
    }
    this.waiting = batch
    this.files = []
    if (attachQuote) this.replyQuote = null
    if (clear) setDraftText(this.key, '', true)
    if (command) {
      void command().then(
        (outcome) => {
          if (this.waiting !== batch) return
          const handled =
            typeof outcome === 'boolean' ? outcome : outcome.handled
          const rewrittenBody =
            typeof outcome === 'boolean' ? undefined : outcome.rewrittenBody
          batch.command = false
          if (handled) batch.body = ''
          else if (rewrittenBody !== undefined) {
            batch.outboundBody = rewrittenBody
          }
          if (handled || batch.files.some((file) => file.error)) this.cancel()
          else {
            if (isCurrent()) onConfirm?.()
            this.flush()
            this.changed()
          }
        },
        () => {
          if (this.waiting === batch) this.cancel()
        },
      )
    } else {
      onConfirm?.()
      this.flush()
    }
    this.changed()
  }
  private flush() {
    const batch = this.waiting!
    if (batch.command || batch.files.some((file) => !file.ready)) return
    this.waiting = undefined
    this.submitting++
    void this.deliver(batch)
  }
  private async deliver(batch: Submission) {
    let accepted = false
    try {
      const attachments = batch.files.map((file) => file.ready!)
      const textBody = batch.outboundBody ?? batch.body
      const outboundBody = batch.replyQuote
        ? composeReplyMessage(batch.replyQuote.text, textBody)
        : textBody
      accepted = await batch.send(
        outboundBody,
        attachments.length ? attachments : undefined,
        batch.isCurrent,
      )
    } catch {
      // The submit actions classify uncertain delivery as accepted to prevent replay.
      accepted = false
    }
    this.submitting--
    if (!this.disposed && !accepted) {
      // A mounted sender already reports the specific error in its own view.
      this.rejected = !batch.isCurrent()
      this.restore(batch)
      this.changed()
    } else if (!this.pending) this.recovered = []
  }
  dispose() {
    this.disposed = true
    this.waiting = undefined
    this.files = []
    this.replyQuote = null
    missingAttachmentNames.delete(this.key)
    this.publish()
  }
}

const fileOwners = new WeakMap<DraftFile, ComposerDraft>()

export function composerDraft(key: string) {
  let draft = composers.get(key)
  if (!draft) {
    draft = new ComposerDraft(key)
    composers.set(key, draft)
  }
  return draft
}

export function cancelPendingSend(key: string) {
  composers.get(key)?.cancel()
}

export function hasTransientDrafts() {
  return Array.from(composers.values()).some((draft) => draft.transient)
}

export function hasComposerDraft(key: string) {
  return Boolean(
    drafts.get(key)?.trim() ||
      attachmentDrafts.get(key)?.length ||
      missingAttachmentNames.get(key)?.length ||
      composers.get(key)?.transient,
  )
}

/** Clears dropped-attachment metadata once an update snapshot restored the attachments. */
export function clearRestoredAttachmentNotice(key: string) {
  if (missingAttachmentNames.delete(key)) schedulePersist(key, true)
  composers.get(key)?.publish()
}

export function seedComposerDraft(key: string, text: string) {
  drafts.set(key, text)
  syncDraftPresence(key)
}

export function discardComposerDraft(key: string) {
  drafts.delete(key)
  attachmentDrafts.delete(key)
  missingAttachmentNames.delete(key)
  composers.get(key)?.dispose()
  composers.delete(key)
  schedulePersist(key, true)
  syncDraftPresence(key)
}

/** Moves unsent text and attachments when switching Home targets, without touching in-flight sends. */
export function transferComposerDraft(fromKey: string, toKey: string) {
  if (fromKey === toKey) return
  const from = composers.get(fromKey)
  if (from) {
    if (
      !from.text &&
      from.files.length === 0 &&
      !from.replyQuote &&
      from.missingAttachments.length === 0
    )
      return
    from.moveInputTo(toKey)
    drafts.delete(fromKey)
    from.files = []
    from.replyQuote = null
    attachmentDrafts.delete(fromKey)
    missingAttachmentNames.delete(fromKey)
    from.write('')
    schedulePersist(toKey, true)
    return
  }
  const text = drafts.get(fromKey)
  const files = attachmentDrafts.get(fromKey)
  const missing = missingAttachmentNames.get(fromKey)
  if (!text && !files?.length && !missing?.length) return
  const target = composerDraft(toKey)
  if (text) target.write(target.text ? restoreDraft(target.text, text) : text)
  if (files?.length) target.add(files.map(readyFile))
  if (missing?.length) missingAttachmentNames.set(toKey, missing)
  drafts.delete(fromKey)
  attachmentDrafts.delete(fromKey)
  missingAttachmentNames.delete(fromKey)
  schedulePersist(fromKey, true)
  schedulePersist(toKey, true)
}

/** Drops stale persisted drafts for sessions or projects that no longer exist. */
export function prunePersistedDrafts(
  sessionIds: ReadonlySet<string>,
  projectIds: ReadonlySet<string>,
) {
  let removed = false
  for (const key of new Set([
    ...drafts.keys(),
    ...missingAttachmentNames.keys(),
  ])) {
    if (composers.get(key)?.transient) continue
    let stale = false
    if (key.startsWith('session:')) {
      stale = !sessionIds.has(key.slice('session:'.length))
    } else if (key.startsWith('project:')) {
      stale = !projectIds.has(key.slice('project:'.length))
    } else if (key.startsWith('home:') && !key.startsWith('home:ws:')) {
      stale = !projectIds.has(key.slice('home:'.length))
    }
    if (!stale) continue
    drafts.delete(key)
    attachmentDrafts.delete(key)
    missingAttachmentNames.delete(key)
    syncDraftPresence(key)
    removed = true
  }
  if (removed) flushPersistedDrafts()
}

const focusListeners = new Set<(sessionId: string) => void>()

export function requestSessionFocus(sessionId: string) {
  pendingFocusSessionId = sessionId
  for (const listener of focusListeners) listener(sessionId)
}

export function subscribeSessionFocus(listener: (sessionId: string) => void) {
  focusListeners.add(listener)
  return () => {
    focusListeners.delete(listener)
  }
}

export function takeSessionFocus(sessionId: string): boolean {
  if (pendingFocusSessionId !== sessionId) return false
  pendingFocusSessionId = undefined
  return true
}

/** Appends `@<relPath> ` into a session's Composer draft and requests Composer focus. */
export function appendSessionFileMention(sessionId: string, relPath: string) {
  const trimmed = relPath.trim()
  if (!trimmed) return
  const draft = composerDraft(`session:${sessionId}`)
  const current = draft.text
  const sep = current.length === 0 || /\s$/.test(current) ? '' : ' '
  draft.write(`${current}${sep}@${trimmed} `)
  requestSessionFocus(sessionId)
}
