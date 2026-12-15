import type { ComposerAttachment } from '../../shared/bridge.ts'
import { restoreDraft } from '../../shared/draft.ts'
import { errorMessage } from '../errors.ts'
import { type DraftFile, readyFile } from './draft-files.ts'

/** Only settled files can be saved in the encrypted restart snapshot. */
export const drafts = new Map<string, string>()
export const attachmentDrafts = new Map<string, ComposerAttachment[]>()
const composers = new Map<string, ComposerDraft>()

type Submission = {
  body: string
  command?: boolean
  files: DraftFile[]
  send: (
    body: string,
    files: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  isCurrent: () => boolean
}

class ComposerDraft {
  private listeners = new Set<() => void>()
  private revision = 0
  private submitting = 0
  private disposed = false
  rejected = false
  waiting?: Submission
  files: DraftFile[]
  constructor(private key: string) {
    this.files = attachmentDrafts.get(key)?.map(readyFile) ?? []
  }
  get text() {
    return drafts.get(this.key) ?? ''
  }
  get transient() {
    return (
      !!this.waiting ||
      this.submitting > 0 ||
      this.files.some((file) => !file.ready)
    )
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.revision
  private publish() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  write(text: string) {
    if (this.disposed) return
    this.rejected = false
    drafts.set(this.key, text)
    this.publish()
  }
  private changed() {
    const ready = this.files.flatMap((file) => file.ready ?? [])
    if (ready.length) attachmentDrafts.set(this.key, ready)
    else attachmentDrafts.delete(this.key)
    this.publish()
  }
  add(files: DraftFile[]) {
    if (this.disposed) return
    this.files.push(...files)
    this.changed()
    for (const file of files) if (file.read) void this.read(file)
  }
  private async read(file: DraftFile) {
    let result: ComposerAttachment[]
    try {
      result = await file.read!()
    } catch (cause) {
      if (this.disposed) return
      file.error = errorMessage(cause)
      if (this.waiting?.files.includes(file) && !this.waiting.command)
        this.cancel()
      else if (this.files.includes(file)) this.publish()
      return
    }
    if (this.disposed) return
    // Enter moves the original slots to the confirmed batch. A removed slot no longer belongs to either list.
    const files = this.waiting?.files.includes(file)
      ? this.waiting.files
      : this.files
    const index = files.indexOf(file)
    if (index < 0) return
    const paths = new Set(files.map((item) => item.ready?.path))
    const added = result.filter((item) => !item.path || !paths.has(item.path))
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
  private restore({ body, files }: Submission) {
    this.files.unshift(...files)
    if (body) drafts.set(this.key, restoreDraft(body, this.text))
  }
  cancel() {
    if (!this.waiting) return
    this.restore(this.waiting)
    this.waiting = undefined
    this.changed()
  }
  submit(
    body: string,
    send: Submission['send'],
    isCurrent: () => boolean,
    command?: () => Promise<boolean>,
    clear = true,
  ) {
    if (
      this.disposed ||
      this.waiting ||
      (!body && !this.files.length) ||
      (!command && this.files.some((file) => file.error))
    )
      return
    // Reserve before any await, including a slash command that may fall through to a prompt.
    this.rejected = false
    const batch = {
      body,
      files: this.files,
      send,
      isCurrent,
      command: !!command,
    }
    this.waiting = batch
    this.files = []
    if (clear) drafts.set(this.key, '')
    if (command) {
      void command().then(
        (handled) => {
          if (this.waiting !== batch) return
          batch.command = false
          if (handled) batch.body = ''
          if (handled || batch.files.some((file) => file.error)) this.cancel()
          else {
            this.flush()
            this.changed()
          }
        },
        () => {
          if (this.waiting === batch) this.cancel()
        },
      )
    } else this.flush()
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
      accepted = await batch.send(
        batch.body,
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
    }
  }
  dispose() {
    this.disposed = true
    this.waiting = undefined
    this.files = []
    this.publish()
  }
}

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
      composers.get(key)?.transient,
  )
}

export function seedComposerDraft(key: string, text: string) {
  drafts.set(key, text)
}

export function discardComposerDraft(key: string) {
  drafts.delete(key)
  attachmentDrafts.delete(key)
  composers.get(key)?.dispose()
  composers.delete(key)
}
